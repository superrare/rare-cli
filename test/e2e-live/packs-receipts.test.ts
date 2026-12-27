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
  const primary = { blockNumber: 12424492n };
  const drop = await vault.read.getDrop([1n], primary);
  expect(drop.remaining).toBe(100n);
  expect(await vault.read.pendingPrimary([1n], primary)).toBe(100n);
  expect((await vault.read.getOpening([100n], primary)).status).toBe(1);
  expect(await vault.read.locked(primary)).toBe(drop.clearingPrice * 80n);
  const queued = { blockNumber: 12424498n };
  const second = await vault.read.getDrop([2n], queued);
  expect(second.artist).toBe(drop.artist);
  expect(second.collection).not.toBe(drop.collection);
  expect(second.clearingPrice).not.toBe(drop.clearingPrice);
  for (const id of [1n, 2n]) {
    expect(await vault.read.pendingPrimary([id], queued)).toBe(100n);
  }
  expect(await vault.read.locked(queued)).toBe((second.clearingPrice + drop.clearingPrice) * 80n);
  const returned = { blockNumber: 12424512n };
  expect(await vault.read.available([0n], returned)).toBe(200n);
  expect(await vault.read.locked(returned)).toBe(0n);
  for (const [id, blockNumber, route] of [
    [201n, 12424516n, 1n], [202n, 12424520n, 1n], [203n, 12424524n, 2n],
  ] as const) {
    const paid = { blockNumber };
    const opening = await vault.read.getOpening([id], paid);
    expect(opening).toMatchObject({ status: 1, route });
    expect(opening.locked).toBeGreaterThan(0n);
    expect(await vault.read.repackCount(paid)).toBe(1n);
    expect(await vault.read.available([0n], paid)).toBe(400n - id);
    expect((await vault.read.getOpening([id], { blockNumber: blockNumber + 2n })).status).toBe(2);
  }
  const end = { blockNumber: 12424528n };
  for (const [id, cursor] of [[0n, 3n], [1n, 3n], [2n, 1n]] as const) {
    expect(await vault.read.capacityCursor([id], end)).toBe(cursor);
    expect(await vault.read.available([id], end)).toBe(id ? 100n : 200n);
  }
  for (const name of ['refunds', 'escrow', 'pendingArtist', 'repackCount', 'locked'] as const) {
    expect(await vault.read[name](end)).toBe(0n);
  }
  const cash = await client.readContract({ address: await vault.read.rare(end), abi: erc20Abi,
    functionName: 'balanceOf', args: [address], ...end });
  expect(cash).toBe(await vault.read.freeCash(end) + await vault.read.totalCredits(end));
  for (const [id, collection] of [[1n, drop.collection], [2n, second.collection]] as const) {
    for (const work of await vault.read.works([id], end)) {
      const held = await client.readContract({ address: collection, abi: erc1155Abi,
        functionName: 'balanceOf', args: [address, work.tokenId], ...end });
      expect(held).toBe(work.primary + work.stock);
    }
  }
  // A separate CLI run paid USDC for 101 reservations and exercised a
  // collection keep, a global ETH return and a primary return.
  const overlapping = { blockNumber: 12424572n };
  expect(await vault.read.repackCount(overlapping)).toBe(2n);
  expect(await vault.read.available([0n], overlapping)).toBe(198n);
  expect(await vault.read.pendingLocal([1n], overlapping)).toBe(1n);
  for (const id of [204n, 205n]) {
    expect((await vault.read.getOpening([id], overlapping)).status).toBe(1);
  }
  const final = { blockNumber: 12424591n };
  const third = await vault.read.getDrop([3n], final);
  expect(third).toMatchObject({ artist: drop.artist, reserved: 101n, sold: 100n, remaining: 99n });
  const kept = await vault.read.getOpening([204n], final);
  const mixed = await vault.read.getOpening([205n], final);
  const opened = await vault.read.getOpening([206n], final);
  expect(kept).toMatchObject({ status: 3, route: 1n, dropId: 1n });
  expect(mixed).toMatchObject({ status: 4, route: 2n });
  expect(opened).toMatchObject({ status: 4, route: 0n, dropId: 3n });
  expect(await vault.read.unopened([3n, opened.collector], final)).toBe(99n);
  expect(await vault.read.available([0n], final)).toBe(200n);
  expect(await vault.read.locked(final)).toBe(80n * third.clearingPrice - opened.offer);
  expect(await vault.read.credits([opened.collector], final)).toBe(0n);
  expect(await vault.read.credits([third.artist], final)).toBe(0n);
  const treasury = await vault.read.treasury(final);
  expect(await vault.read.credits([treasury], final)).toBe(await vault.read.totalCredits(final));
  await withTempHome(async home => {
    await mkdir(join(home, '.rare'), { recursive: true });
    await writeFile(join(home, '.rare', 'config.json'), JSON.stringify({
      defaultChain: 'sepolia', chains: { sepolia: { rpcUrl } },
    }), { mode: 0o600 });
    for (const id of ['201', '202', '203']) {
      const result = await runCli(['--json', 'packs', 'opening', '--opening-id', id, '--wait'], { home });
      expect(parseJsonStdout(result)).toMatchObject({ openingId: id, status: 4 });
    }
  });
}, 120000);
