import { RareApiError, RareAuthError, type RareAccountClient, type CartCheckoutPreparation } from '@rareprotocol/rare-sdk';
import { z } from 'zod';

const hostedCheckoutSchema = z.object({
  data: z.object({
    checkoutJwtToken: z.string().min(1),
    sessionKey: z.string().min(1),
    config: z.object({ merchantId: z.string(), env: z.enum(['sandbox', 'prod']) }),
    preparedPurchase: z.object({
      executePurchase: z.object({
        order: z.object({ orderId: z.string() }).passthrough(),
        lines: z.array(z.object({ listingDigest: z.string(), quantity: z.string() }).passthrough()),
      }).passthrough(),
    }).passthrough(),
  }).passthrough(),
});
const cartErrorSchema = z.object({
  error: z.union([z.string(), z.object({ message: z.string(), code: z.string() })]),
});

export type CartHostedCheckout = z.infer<typeof hostedCheckoutSchema>['data'];

export async function createHostedCartCheckout(input: {
  auth: RareAccountClient['auth'];
  apiBaseUrl: string;
  preparation: CartCheckoutPreparation;
  email: unknown;
  attemptId: string;
}): Promise<CartHostedCheckout> {
  const { auth, apiBaseUrl, preparation, attemptId } = input;
  const email = z.email().max(320).parse(input.email);
  if (Date.parse(preparation.expiresAt) <= Date.now())
    throw new Error('The checkout quote expired. Review a fresh quote before paying.');

  const session = await auth.getSession();
  if (session === null) throw new RareAuthError('authentication_required');
  const { accessToken } = session.expiresAt <= Date.now() + 30_000 ? await auth.refresh() : session;
  const url = new URL('v1/cart/checkout/coinflow', `${apiBaseUrl.replace(/\/$/u, '')}/`);
  url.searchParams.set('chainId', preparation.chainId.toString());
  url.searchParams.set('cartAddress', preparation.cartAddress);
  const reference = preparation.intent.delivery === undefined
    ? { preparationReference: preparation.preparationReference }
    : { quoteId: preparation.quote?.id ?? preparation.preparationReference };
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': attemptId,
    },
    body: JSON.stringify({ ...reference, email }),
  });
  const result: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = cartErrorSchema.safeParse(result);
    const details = error.success ? error.data.error : undefined;
    throw new RareApiError(
      typeof details === 'string' ? details : details?.message ?? 'Card checkout request failed.',
      response.status,
      url.pathname,
      typeof details === 'object' ? details.code : undefined,
    );
  }
  return hostedCheckoutSchema.parse(result).data;
}
