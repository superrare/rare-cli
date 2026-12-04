import { randomBytes, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CartCheckoutPreparation, PrintOption } from '@rareprotocol/rare-sdk';
import { resolveCurrency } from '@rareprotocol/rare-sdk/contracts';
import { erc20Abi, parseUnits, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { waitForSubmittedPrintOrder } from './helpers/cart-order-history.js';
import { cleanupLiveFixture, createCartLiveFixture, jsonCommand } from './helpers/live-harness.js';
import { downloadTestImage } from './helpers/test-image.js';

const sizes = ['GLOBAL-FAP-8X12', 'GLOBAL-FAP-12X18'];
const providerOrderSchema = z.object({
  data: z.object({
    items: z.array(z.object({
      sku: z.string().optional(),
      catalogueVariantId: z.string().optional(),
      quantity: z.number(),
    })),
  }),
});

describe('Grouped Cart print fulfillment', () => {
  it('quotes two print sizes together and submits both to one Prodigi sandbox order', async () => {
    const credential = process.env.PRODIGI_SANDBOX_API_KEY;
    const sandboxKey = credential?.startsWith('test_') ? `sandbox_${credential}` : credential;
    if (!sandboxKey?.startsWith('sandbox_')) throw new Error('PRODIGI_SANDBOX_API_KEY is required.');
    const fixture = await createCartLiveFixture({ buyer: true,
      buyerWalletFilter: async (wallet, { chain, publicClient }) => {
        if (chain !== 'sepolia') throw new Error('Grouped print fulfillment requires Sepolia.');
        return (await publicClient.readContract({
          address: resolveCurrency('usdc', 'sepolia'), abi: erc20Abi, functionName: 'balanceOf', args: [wallet.address],
        })) >= parseUnits('3', 6);
      },
    });
    let dropIds: readonly string[] = [];
    try {
      if (fixture.chain !== 'sepolia' || !fixture.buyerHome || !fixture.buyerAddress)
        throw new Error('Grouped print fulfillment requires Sepolia and a registered buyer.');
      const { buyerHome, buyerAddress } = fixture;
      const image = join(fixture.tempDir, 'grouped-print.jpg');
      await writeFile(image, await downloadTestImage());
      const master = await jsonCommand<{ key: string }>(fixture.sellerHome,
        ['uploads', 'upload', image, '--access', 'private', '--content-type', 'image/jpeg']);
      const preview = await jsonCommand<{ url: string }>(fixture.sellerHome,
        ['uploads', 'upload', image, '--access', 'public', '--content-type', 'image/jpeg']);
      let listings: readonly Hex[] = [];
      const input = join(fixture.tempDir, 'input.json');
      for (const specificationId of sizes) {
        const name = `Grouped print ${specificationId} ${randomUUID()}`;
        await writeFile(input, JSON.stringify({ idempotencyKey: randomUUID(), chainId: String(fixture.chainId), name,
          print: { name, description: 'Grouped fulfillment test', tags: ['test'], specificationId,
            productionUploadKey: master.key, images: [preview.url] } }));
        const drop = await jsonCommand<{ id: string }>(fixture.sellerHome, ['prints', 'drops', 'create', '--input', input]);
        dropIds = [...dropIds, drop.id];
        const option = await jsonCommand<PrintOption>(fixture.sellerHome,
          ['prints', 'drops', 'configure', '--id', drop.id, '--price-usd-cents', '100']);
        await writeFile(input, JSON.stringify({ optionId: option.id, seller: fixture.sellerAddress,
          listingSalt: `0x${randomBytes(32).toString('hex')}`, deadline: String(Math.floor(Date.now() / 1000) + 3600),
          availableQuantity: '1', maxQuantityPerCheckout: '1' }));
        const published = await jsonCommand<{ signedArtifact: { entries: { listingDigest: Hex }[] } }>(
          fixture.sellerHome, ['prints', 'listing', 'publish', '--input', input, '--chain', 'sepolia', '--yes']);
        const listingDigest = published.signedArtifact.entries[0]?.listingDigest;
        if (!listingDigest) throw new Error('Print listing was not published.');
        listings = [...listings, listingDigest];
      }
      const shipping = join(fixture.tempDir, 'shipping.json');
      await writeFile(shipping, JSON.stringify({ name: 'Sandbox Cart Test', email: 'print-e2e@example.test',
        phoneNumber: '+12025550123', addressLine1: '123 Test Street', townOrCity: 'New York',
        stateOrCounty: 'NY', postalOrZipCode: '10001', countryCode: 'US' }));
      const checkout = (digests: readonly Hex[]): string[] => [
        'cart', 'checkout', '--chain', 'sepolia', '--payment-currency', 'usdc', '--shipping-input', shipping,
        ...digests.flatMap(digest => ['--listing', digest]),
      ];
      const quote = async (digests: readonly Hex[]): Promise<CartCheckoutPreparation> =>
        (await jsonCommand<{ preparation: CartCheckoutPreparation }>(buyerHome, [...checkout(digests), '--preview'])).preparation;
      const separate = await Promise.all(listings.map(digest => quote([digest])));
      const combined = await quote(listings);
      const shippingCost = (value: CartCheckoutPreparation): bigint => BigInt(value.breakdown?.shipping ?? '-1');
      expect(separate.every(value => shippingCost(value) > 0n)).toBe(true);
      expect(shippingCost(combined)).toBeGreaterThan(0n);
      expect(shippingCost(combined)).toBeLessThan(separate.reduce((sum, value) => sum + shippingCost(value), 0n));
      expect(BigInt(combined.paymentAmount)).toBeLessThanOrEqual(parseUnits('10', 6));
      const balance = await fixture.publicClient.readContract({
        address: fixture.usdcAddress, abi: erc20Abi, functionName: 'balanceOf', args: [buyerAddress],
      });
      expect(balance).toBeGreaterThanOrEqual(BigInt(combined.paymentAmount));

      const purchase = await jsonCommand<{ txHash: Hex; orderId: Hex }>(buyerHome, [...checkout(listings), '--yes'], 300_000);
      expect((await fixture.publicClient.getTransactionReceipt({ hash: purchase.txHash })).status).toBe('success');
      const order = await waitForSubmittedPrintOrder(buyerHome, purchase.orderId, 2, 1);
      expect(order.items?.map(item => item.listingDigest).toSorted()).toEqual(listings.toSorted());
      const providerOrderId = order.fulfillments[0]?.providerOrderId;
      if (!providerOrderId) throw new Error('Grouped checkout has no Prodigi order.');
      const providerResponse = await fetch(`https://api.prodigi.com/v5/orders/${encodeURIComponent(providerOrderId)}`, {
        headers: { 'X-API-Key': sandboxKey },
        signal: AbortSignal.timeout(15_000),
      });
      if (!providerResponse.ok) throw new Error(`Prodigi order lookup returned HTTP ${providerResponse.status}.`);
      const providerPayload: unknown = await providerResponse.json();
      const providerOrder = providerOrderSchema.parse(providerPayload);
      expect(providerOrder.data.items.map(item => ({
        sku: item.catalogueVariantId ?? item.sku, quantity: item.quantity,
      })).toSorted((first, second) => (first.sku ?? '').localeCompare(second.sku ?? '')))
        .toEqual(sizes.toSorted().map(sku => ({ sku, quantity: 1 })));
      console.info('Grouped sandbox print fulfillment verified', { orderId: purchase.orderId, providerOrderId });
    } finally {
      try {
        await Promise.all(dropIds.map(id => jsonCommand(fixture.sellerHome, ['prints', 'drops', 'archive', '--id', id])));
      } finally {
        await cleanupLiveFixture(fixture);
      }
    }
  }, 600_000);
});
