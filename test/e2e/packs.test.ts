import { describe, expect, it } from 'vitest';
import { parseJsonStdout, runCli, withTempHome } from '../helpers/cli.js';

const target = ['--contract', '0x1111111111111111111111111111111111111111'];
const plan = ['--json', 'packs', 'plan', '--tier-counts', '1,1,1,2', '--floor-price-wei', '100000000000000000'];

describe('Sepolia Packs CLI', () => {
  it('plans a partial sale and a sellout without RPC or a wallet', async () => {
    await withTempHome(async home => {
      const preview = parseJsonStdout(await runCli([...plan, '--reserved', '101'], { home }));
      expect(preview).toMatchObject({
        maxSupply: 200, sold: 100, refunded: 1, grossWei: '10000000000000000000',
        tiers: [
          { editions: [160], allocated: [80] }, { editions: [30], allocated: [15] },
          { editions: [8], allocated: [4] }, { editions: [1, 1], allocated: [1, 0] },
        ],
      });
      const price = '300000000000000000';
      const sellout = parseJsonStdout(await runCli([...plan, '--clearing-price-wei', price], { home }));
      expect(sellout).toMatchObject({ sold: 200, clearingPriceWei: price, grossWei: '60000000000000000000' });
    });
  });

  it('rejects invalid inputs, other chains and unconfirmed writes before contacting a wallet', async () => {
    await withTempHome(async home => {
      const args = ['--json', 'packs'];
      for (const [command, message] of [
        [[...plan, '--reserved', '201'], 'reserved'],
        [[...args, 'price', ...target, '--drop-id', '1', '--chain-id', '1'], 'only available on Sepolia'],
        [[...args, 'approve', ...target, '--collection', target[1]!], 'requires --yes'],
        [[...args, 'reserve', ...target, '--drop-id', '1', '--quantity', '0', '--max-price-wei', '100', '--yes'], '--quantity'],
        [[...args, 'create', ...target, '--collection', target[1]!, '--starts-at', '0', '--floor-price-wei', '100',
          '--common', '1,', '--uncommon', '2', '--rare', '3', '--super-rare', '4', '--yes'], 'token ID'],
        [['--json', 'repacks', 'buy', ...target, '--pool-id', '1', '--price-wei', '100'], 'requires --yes'],
        [['--json', 'repacks', 'list', ...target, '--drop-id', '1', '--token-id', '0', '--collateral-wei', '0',
          '--global', '--chain', 'mainnet', '--yes'], 'only available on Sepolia'],
        [[...args, 'withdraw', ...target, '--yes'], 'Configure a Sepolia wallet'],
      ] as const) {
        const result = await runCli([...command], { home, env: { RARE_SKIP_CONFIRMATION: '0' } });
        expect(result.code).toBe(1);
        expect(result.stdout + result.stderr).toContain(message);
      }
    });
  });
});
