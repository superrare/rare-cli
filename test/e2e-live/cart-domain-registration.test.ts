import { randomBytes } from 'node:crypto';
import { createRareClient, type DomainRegistrationQuote, type DomainRegistrationResult } from '@rareprotocol/rare-sdk';
import { erc721Abi, formatUnits, isAddressEqual, parseEventLogs, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { cleanupLiveFixture, createCartLiveFixture, jsonCommand, requireBuyerFixture } from './helpers/live-harness.js';

const maximumPayment = 75_000_000n;

describe.runIf(process.env.RARE_DOMAIN_REGISTER === '1')('live Cart domain registration', () => {
  it('settles three terms and mints one ERC-721 to the quoted recipient', async () => {
    const label = `domain-checkout-e2e-${randomBytes(8).toString('hex')}`;
    const fixture = requireBuyerFixture(await createCartLiveFixture({ buyer: true }));
    try {
      if (fixture.chain !== 'sepolia') throw new Error('Domain registration E2E requires Sepolia.');
      const selection = [label, '--chain', 'sepolia', '--terms', '3', '--recipient', fixture.sellerAddress];
      const quote = await jsonCommand<DomainRegistrationQuote>(
        fixture.buyerHome, ['cart', 'domains', 'quote', ...selection],
      );
      expect(BigInt(quote.tokenId)).toBeGreaterThan(9_223_372_036_854_775_807n);
      const payment = BigInt(quote.paymentAmount);
      expect(payment).toBeGreaterThan(0n);
      expect(payment).toBeLessThanOrEqual(maximumPayment);

      const result = await jsonCommand<
        Pick<DomainRegistrationResult, 'txHash' | 'orderId' | 'tokenId' | 'recipient' | 'expiresAt' | 'terms'>
      >(fixture.buyerHome, [
        'cart', 'domains', 'register', ...selection, '--expected-payment', formatUnits(payment, 6), '--yes',
      ], 300_000);
      expect(result).toMatchObject({ tokenId: quote.tokenId, recipient: quote.recipient, terms: 3 });
      expect(Date.parse(result.expiresAt)).toBeGreaterThan(Date.now());
      await expect(jsonCommand<DomainRegistrationQuote>(
        fixture.buyerHome, ['cart', 'domains', 'quote', ...selection],
      )).rejects.toThrow('This name is unavailable for registration');
      const transaction = await fixture.publicClient.getTransactionReceipt({ hash: result.txHash });
      expect(transaction.status).toBe('success');
      const mintEvents = parseEventLogs({
        abi: erc721Abi,
        logs: transaction.logs.filter(log => isAddressEqual(log.address, quote.registry)),
        eventName: 'Transfer',
      }).filter(event => isAddressEqual(event.args.from, zeroAddress));
      expect(mintEvents).toHaveLength(1);
      expect(mintEvents[0]?.args).toMatchObject({ tokenId: BigInt(quote.tokenId), to: quote.recipient });
      await expect(fixture.publicClient.readContract({
        address: quote.registry,
        abi: erc721Abi,
        functionName: 'ownerOf',
        args: [BigInt(quote.tokenId)],
        blockNumber: transaction.blockNumber,
      })).resolves.toBe(quote.recipient);

      const rare = createRareClient({ publicClient: fixture.publicClient, apiBaseUrl: process.env.RARE_API_BASE_URL });
      const readReceipt = (): ReturnType<typeof rare.cart.checkout.receipt> => rare.cart.checkout.receipt(result.orderId);
      await expect.poll(async () => (await readReceipt()).status, { timeout: 180_000, interval: 2_000 }).toBe('indexed');
      const receipt = await readReceipt();
      expect(receipt.issues).toEqual([]);
      expect(receipt.paymentAmount).toBe(quote.paymentAmount);
      expect(receipt.payer?.toLowerCase()).toBe(fixture.buyerAddress.toLowerCase());
      expect(receipt.actions).toHaveLength(1);
      expect(receipt.actions[0]).toMatchObject({
        fulfillmentKind: 5,
        target: quote.registry.toLowerCase(),
        recipient: quote.recipient.toLowerCase(),
        tokenId: quote.tokenId,
        quantity: '3',
      });
      console.info(`Registered ${label} in transaction ${result.txHash}, Cart order ${result.orderId}`);
    } finally {
      await cleanupLiveFixture(fixture);
    }
  }, 900_000);
});
