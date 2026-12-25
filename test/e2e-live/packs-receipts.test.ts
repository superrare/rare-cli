import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getPacksAddress, packsAbi } from '@rareprotocol/rare-sdk/contracts';
import { createPublicClient, getContract, http } from 'viem';
import { sepolia } from 'viem/chains';
import { it, expect } from 'vitest';
import { withTempHome, runCli, parseJsonStdout } from '../helpers/cli.js';

// Read-only regression against the recorded deployment. No wallet required.
it.skipIf(!process.env.PACKS_RPC_URL)('reopens the paid Sepolia cohort and checks historical locks', async () => {
  const rpcUrl = process.env.PACKS_RPC_URL;
  const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl) });
  expect(await client.getChainId()).toBe(sepolia.id);
  const address = getPacksAddress('sepolia');
  const vault = getContract({ address, abi: packsAbi, client });
  const primary = { blockNumber: 12412832n };
  const drop = await vault.read.getDrop([1n], primary);
  expect(drop.remaining).toBe(100n);
  expect(await vault.read.pendingPrimary([1n], primary)).toBe(1n);
  expect((await vault.read.getOpening([100n], primary)).status).toBe(1);
  expect(await vault.read.locked(primary)).toBe(drop.clearingPrice * 80n);
  const paid = { blockNumber: 12412849n };
  const [local, global] = await Promise.all([101n, 102n].map(id => vault.read.getOpening([id], paid)));
  if (!local || !global) throw new Error('Missing Sepolia fixture.');
  expect([local.status, global.status, local.route, global.route]).toEqual([1, 1, 1n, 2n]);
  expect(local.collector).not.toBe(global.collector);
  expect(await vault.read.locked(paid)).toBe(local.locked + global.locked);
  expect(await vault.read.repackCount(paid)).toBe(2n);
  expect(await vault.read.available([1n], paid)).toBe(98n);
  expect(await vault.read.available([0n], paid)).toBe(98n);
  expect(await vault.read.pendingRepack(paid)).toBe(102n);
  expect(await vault.read.nextPending([102n], paid)).toBe(101n);
  expect(await vault.read.repackCount({ blockNumber: 12412854n })).toBe(0n);
  await withTempHome(async home => {
    await mkdir(join(home, '.rare'), { recursive: true });
    await writeFile(join(home, '.rare', 'config.json'), JSON.stringify({
      defaultChain: 'sepolia', chains: { sepolia: { rpcUrl } },
    }), { mode: 0o600 });
    for (const [id, status] of [['101', 4], ['102', 3]] as const) {
      const result = await runCli(['--json', 'packs', 'opening', '--opening-id', id, '--wait'], { home });
      expect(parseJsonStdout(result)).toMatchObject({ openingId: id, status, dropId: '1', tokenId: '1' });
    }
  });
}, 120000);
