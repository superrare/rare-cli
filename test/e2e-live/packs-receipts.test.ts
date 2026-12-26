import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getPacksAddress, packsAbi } from '@rareprotocol/rare-sdk/contracts';
import { createPublicClient, erc20Abi, erc1155Abi, getContract, http } from 'viem';
import { sepolia } from 'viem/chains';
import { it, expect } from 'vitest';
import { withTempHome, runCli, parseJsonStdout } from '../helpers/cli.js';

// Read-only regression against the recorded deployment. No wallet required.
it.skipIf(!process.env.PACKS_RPC_URL)('reopens the continuous Sepolia orders and checks historical locks', async () => {
  const rpcUrl = process.env.PACKS_RPC_URL;
  const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl) });
  expect(await client.getChainId()).toBe(sepolia.id);
  const address = getPacksAddress('sepolia');
  const vault = getContract({ address, abi: packsAbi, client });
  const primary = { blockNumber: 12413540n };
  const drop = await vault.read.getDrop([1n], primary);
  expect(drop.remaining).toBe(100n);
  expect(await vault.read.pendingPrimary([1n], primary)).toBe(100n);
  expect((await vault.read.getOpening([100n], primary)).status).toBe(1);
  expect(await vault.read.locked(primary)).toBe(drop.clearingPrice * 80n);
  const paid = { blockNumber: 12413560n };
  const [local, global] = await Promise.all([101n, 102n].map(id => vault.read.getOpening([id], paid)));
  if (!local || !global) throw new Error('Missing Sepolia fixture.');
  expect([local.status, global.status, local.route, global.route]).toEqual([1, 1, 1n, 2n]);
  expect(local.collector).not.toBe(global.collector);
  expect(await vault.read.locked(paid)).toBe(local.locked + global.locked);
  expect(await vault.read.repackCount(paid)).toBe(2n);
  expect(await vault.read.available([1n], paid)).toBe(98n);
  expect(await vault.read.available([0n], paid)).toBe(98n);
  expect(await vault.read.pendingLocal([1n], paid)).toBe(1n);
  const delayed = { blockNumber: 12413601n };
  const partial = { blockNumber: 12413603n };
  expect(await vault.read.repackCount(delayed)).toBe(3n);
  expect(await vault.read.repackCount(partial)).toBe(3n);
  expect((await vault.read.getOpening([101n], partial)).status).toBe(2);
  for (const id of [102n, 103n, 104n]) expect((await vault.read.getOpening([id], partial)).status).toBe(1);
  const settled = { blockNumber: 12413606n };
  expect(await vault.read.repackCount(settled)).toBe(0n);
  expect(await vault.read.locked(settled)).toBe(0n);
  expect(await vault.read.available([0n], settled)).toBe(99n);
  const end = { blockNumber: 12413690n };
  const second = await vault.read.getDrop([2n], end);
  expect(second.artist).toBe(drop.artist);
  expect(second.collection).not.toBe(drop.collection);
  expect(second.clearingPrice).not.toBe(drop.clearingPrice);
  expect(second).toMatchObject({ reserved: 101n, sold: 100n, remaining: 99n });
  expect(await vault.read.unopened([2n, local.collector], end)).toBe(99n);
  expect(await vault.read.credits([local.collector], end)).toBe(0n);
  expect(await vault.read.credits([second.artist], end)).toBe(0n);
  for (const name of ['refunds', 'escrow', 'pendingArtist', 'repackCount'] as const) {
    expect(await vault.read[name](end)).toBe(0n);
  }
  const locked = await vault.read.locked(end);
  const payout = (await vault.read.getOpening([107n], end)).offer;
  expect(locked).toBe(80n * second.clearingPrice - payout);
  const cash = await client.readContract({ address: await vault.read.rare(end), abi: erc20Abi,
    functionName: 'balanceOf', args: [address], ...end });
  expect(cash).toBe(locked + await vault.read.freeCash(end) + await vault.read.totalCredits(end));
  for (const [id, collection] of [[1n, drop.collection], [2n, second.collection]] as const) {
    for (const work of await vault.read.works([id], end)) {
      const held = await client.readContract({ address: collection, abi: erc1155Abi,
        functionName: 'balanceOf', args: [address, work.tokenId], ...end });
      expect(held).toBe(work.primary + work.stock);
    }
  }
  await withTempHome(async home => {
    await mkdir(join(home, '.rare'), { recursive: true });
    await writeFile(join(home, '.rare', 'config.json'), JSON.stringify({
      defaultChain: 'sepolia', chains: { sepolia: { rpcUrl } },
    }), { mode: 0o600 });
    for (const [id, status] of [['101', 4], ['102', 3]] as const) {
      const result = await runCli(['--json', 'packs', 'opening', '--opening-id', id, '--wait'], { home });
      expect(parseJsonStdout(result)).toMatchObject({ openingId: id, status, dropId: '1' });
    }
  });
}, 120000);
