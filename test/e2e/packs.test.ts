import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zeroAddress, keccak256, stringToHex } from 'viem';
import { describe, expect, it } from 'vitest';
import { parseJsonStdout, runCli, withTempHome } from '../helpers/cli.js';

const contract = '0x1111111111111111111111111111111111111111';
const payer = '0x2222222222222222222222222222222222222222';
const cli = ['--json', 'packs'];
const target = ['--chain', 'sepolia', '--contract', contract];

describe('Sepolia Packs CLI', () => {
  it('plans a full refund and a 647-unit partial fill at native precision offline', async () => {
    await withTempHome(async home => {
      const unit = 10n ** 18n;
      const plan = [...cli, 'plan', '--tier-counts', '1,1,1,7', '--floor-price-rare', String(100n * unit)];
      const quote = async (count: bigint): Promise<unknown> => parseJsonStdout(await runCli([
        ...plan, '--reserved', String(count), '--deposited-rare', String(count * 200n * unit),
      ], { home }));
      expect(await quote(99n)).toMatchObject({
        sold: 0, refunded: 99, refundRare: String(19800n * unit), freeRare: '0', lockedRare: '0',
      });
      expect(await quote(647n)).toMatchObject({
        maxSupply: 700, sold: 600, refunded: 47, refundRare: String(69400n * unit),
        lockedRare: String(48000n * unit), freeRare: String(3000n * unit), feeRare: String(3000n * unit),
        artistRare: String(6000n * unit), grossRare: String(60000n * unit),
        tiers: [{ allocated: [480] }, { allocated: [90] }, { allocated: [24] }, { allocated: [1, 1, 1, 1, 1, 1, 0] }],
      });
    });
  });

  it('gates writes, refuses wrong chains and rejects malformed routing before network access', async () => {
    await withTempHome(async home => {
      for (const [args, expected] of [
        [['quote', '--chain', 'sepolia', '--payer', payer, '--route', 'reserve'], 'requires --drop-id'],
        [['ledger', '--chain-id', '1'], 'only available on Sepolia'],
        [['buy', ...target, '--quote', 'missing.json'], 'requires --yes'],
        [['buy', ...target, '--quote', 'missing.json', '--relay'], 'unknown option'],
        [['approve', ...target, '--quote', 'missing.json'], 'requires --yes'],
        [['decide', ...target, '--keep', '1', '--sell', '2,3'], 'requires --yes'],
        [['quote', ...target, '--payer', payer, '--route', 'reserve'], 'requires --drop-id'],
        [['quote', ...target, '--payer', payer, '--route', 'global', '--drop-id', '1'], 'Omit --drop-id'],
        [['quote', ...target, '--payer', payer, '--route', 'collection', '--drop-id', '1', '--quantity', '2'], 'quantity'],
        [['create-collection', ...target, '--name', 'Test', '--symbol', 'T', '--uris', 'missing.json'], 'requires --yes'],
        [['market', ...target, '--quantity', '2'], 'quantity'],
        [['market', ...target, '--credit', '1'], 'requires a payer'],
        [['launch', ...target, '--collection', payer, '--floor-price-rare', '100'], 'requires --yes'],
        [['claim', ...target, '--reservation-id', '1'], 'requires --yes'],
        [['claim', ...target, '--reservation-id', '1', '--yes'], 'Configure a Sepolia wallet'],
      ] as const) {
        const result = await runCli([...cli, ...args], { home, env: { RARE_SKIP_CONFIRMATION: '0' } });
        expect(result.code).toBe(1);
        expect(result.stdout + result.stderr).toContain(expected);
      }
    });
  });

  it('refuses stale or substituted quote files before loading a signer', async () => {
    await withTempHome(async home => {
      const path = join(home, 'quote.json');
      const order = {
        payer, recipient: payer, credit: '0', route: '1', dropId: '1', quantity: '1', input: zeroAddress,
        amountIn: '100', minOut: '100', maxRare: '100', nonce: '0', maximum: '335', quoteSignature: `0x${  '11'.repeat(81)}`, terms: `0x${'1'.repeat(64)}`,
      };
      const quote = {
        chainId: 11155111, contract, blockNumber: '500', expectedOut: '110', unitPriceRare: '100', change: '10',
        priceImpactBps: 0, windowSeconds: 900, refundTerms: 'RARE only',
        odds: ['80', '15', '4', '1'].map((copies, tier) => ({
          dropId: '1', tier, copies, total: '100',
          original: ['55', '100', '275', '1000'][tier], offer: ['55', '100', '275', '335'][tier],
        })),
      };
      const terms = keccak256(stringToHex(JSON.stringify([900, quote.odds.map(r => [r.dropId, r.tier, r.copies, r.total, r.original, r.offer])])));
      for (const [address, deadline, expected] of [
        [contract, '1', 'expired'],
        [payer, String(Math.floor(Date.now() / 1000) + 180), 'contract'],
        [contract, String(Math.floor(Date.now() / 1000) + 180), 'Configure a Sepolia wallet'],
      ] as const) {
        await writeFile(path, JSON.stringify({ ...quote, contract: address, order: { ...order, terms, deadline } }));
        const result = await runCli([...cli, 'buy', ...target, '--quote', path, '--yes'], { home });
        expect(result.code).toBe(1);
        expect(result.stdout + result.stderr).toContain(expected);
      }
    });
  });
});
