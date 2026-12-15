import { randomBytes } from 'node:crypto';
import { createRareClient, type DomainRegistrationQuote, type DomainRegistrationResult } from '@rareprotocol/rare-sdk';
import { erc721Abi, formatUnits, isAddressEqual, parseEventLogs, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { cleanupLiveFixture, createLiveFixture, jsonCommand, requireBuyerFixture } from './helpers/live-harness.js';

const maximumPayment = 750_000n;

describe.runIf(process.env.RARE_DOMAIN_REGISTER === '1')('live Cart domain registration', () => {
  it('registers and renews one NFT for a separate recipient without a Rare API session', async () => {
    if (!process.env.RARE_API_BASE_URL) throw new Error('Set RARE_API_BASE_URL to the feature API.');
    const label = `d${randomBytes(5).toString('hex').slice(0, 9)}`;
    const fixture = requireBuyerFixture(await createLiveFixture({ buyer: true }));
    try {
      if (fixture.chain !== 'sepolia') throw new Error('Domain registration E2E requires Sepolia.');
      const selection = [label, '--chain', 'sepolia', '--terms', '3', '--recipient', fixture.sellerAddress];
      const quote = await jsonCommand<DomainRegistrationQuote>(
        fixture.buyerHome, ['cart', 'domains', 'quote', ...selection],
      );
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
      console.info(`Registered ${label} in transaction ${result.txHash}, Cart order ${result.orderId}`);

      const rare = createRareClient({ publicClient: fixture.publicClient, apiBaseUrl: process.env.RARE_API_BASE_URL });
      const renewal = [label, '--chain', 'sepolia', '--terms', '1', '--recipient', fixture.sellerAddress];
      await expect(rare.cart.domains.quote({
        label, terms: 1, operation: 'renew', recipient: fixture.buyerAddress,
      })).rejects.toThrow('Only the current holder');
      const next = await jsonCommand<DomainRegistrationQuote>(
        fixture.buyerHome, ['cart', 'domains', 'quote', '--renew', ...renewal],
      );
      expect(next).toMatchObject({
        operation: 'renew', tokenId: quote.tokenId, paymentAmount: (payment / 3n).toString(),
        expiry: String(Date.parse(result.expiresAt) / 1000),
      });
      const renewed = await jsonCommand<Pick<DomainRegistrationResult, 'txHash' | 'orderId' | 'tokenId' | 'expiresAt'>>(
        fixture.buyerHome, ['cart', 'domains', 'renew', ...renewal, '--expected-payment', formatUnits(payment / 3n, 6), '--yes'],
        300_000,
      );
      console.info(`Renewed ${label} in transaction ${renewed.txHash}, Cart order ${renewed.orderId}`);
      expect(renewed.tokenId).toBe(result.tokenId);
      expect(Date.parse(renewed.expiresAt) - Date.parse(result.expiresAt)).toBe(86_400_000);
      const renewalReceipt = await fixture.publicClient.getTransactionReceipt({ hash: renewed.txHash });
      expect(parseEventLogs({
        abi: erc721Abi, eventName: 'Transfer',
        logs: renewalReceipt.logs.filter(log => isAddressEqual(log.address, quote.registry)),
      })).toHaveLength(0);

      await Promise.all([result, renewed].map(async ({ orderId }, index) => {
        const readReceipt = (): ReturnType<typeof rare.cart.checkout.receipt> => rare.cart.checkout.receipt(orderId);
        await expect.poll(async () => (await readReceipt()).status, { timeout: 360_000, interval: 5_000 }).toBe('indexed');
        const receipt = await readReceipt();
        expect(receipt.issues).toEqual([]);
        expect(receipt.paymentAmount).toBe(index === 0 ? quote.paymentAmount : next.paymentAmount);
        expect(receipt.payer?.toLowerCase()).toBe(fixture.buyerAddress.toLowerCase());
        expect(receipt.actions).toHaveLength(1);
        expect(receipt.actions[0]).toMatchObject({
          fulfillmentKind: 5,
          target: quote.registry.toLowerCase(),
          recipient: quote.recipient.toLowerCase(),
          tokenId: quote.tokenId,
          quantity: index === 0 ? '3' : '1',
        });
      }));
    } finally {
      await cleanupLiveFixture(fixture);
    }
  }, 900_000);
});
