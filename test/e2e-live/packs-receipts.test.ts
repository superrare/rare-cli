import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getPacksAddress, packsAbi } from '@rareprotocol/rare-sdk/contracts';
import { createPublicClient, erc20Abi, erc1155Abi, getContract, http, isHash, parseAbi, parseEventLogs, type Log } from 'viem';
import { sepolia } from 'viem/chains';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { requireInput } from '../../src/input-core.js';
import { withTempHome, runCli, parseJsonStdout } from '../helpers/cli.js';
import { journal } from './helpers/packs.js';

// The journal identifies transactions. Assertions use canonical receipts and historical contract reads.
it.skipIf(!process.env.PACKS_CONTINUOUS_JOURNAL || !process.env.PACKS_RPC_URL)(
  'audits the completed collection, paid draws, custody and liabilities without a signer',
  async () => {
    const rpcUrl = requireInput(process.env.PACKS_RPC_URL, 'PACKS_RPC_URL');
    const path = requireInput(process.env.PACKS_CONTINUOUS_JOURNAL, 'PACKS_CONTINUOUS_JOURNAL');
    const run = journal.parse(JSON.parse(await readFile(path, 'utf8')) as unknown);
    const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl) });
    expect(await client.getChainId()).toBe(sepolia.id);
    const address = getPacksAddress('sepolia');
    const vault = getContract({ address, abi: packsAbi, client });
    expect(run.identity.split('/')[0]).toBe(address);
    expect(run.pending).toBeUndefined();

    async function receipt(name: string): Promise<{ blockNumber: bigint; logs: Log[] }> {
      const step = requireInput(run.completed[name], name);
      const tx = z.object({ txHash: z.string() }).parse(JSON.parse(step) as unknown);
      if (!isHash(tx.txHash)) throw new Error(`Invalid transaction hash for ${name}`);
      const result = await client.getTransactionReceipt({ hash: tx.txHash });
      expect(result.status).toBe('success');
      return { blockNumber: result.blockNumber, logs: result.logs.filter(log => log.address.toLowerCase() === address.toLowerCase()) };
    }

    const created = await receipt('create-B');
    const { collection, artist, maxSupply } = parseEventLogs({
      abi: packsAbi, logs: created.logs, eventName: 'CollectionCreated',
    })[0]!.args;
    expect(maxSupply).toBe(200n);
    const abi = parseAbi(['function owner() view returns (address)', 'function state() view returns (uint8)']);
    const edition = getContract({ address: collection, abi, client });
    expect(await edition.read.owner()).toBe(artist);
    expect(await edition.read.state({ blockNumber: created.blockNumber })).toBe(0);
    const launched = await receipt('launch-B');
    const { dropId } = parseEventLogs({ abi: packsAbi, logs: launched.logs, eventName: 'DropCreated' })[0]!.args;
    expect(await edition.read.state({ blockNumber: launched.blockNumber })).toBe(1);
    const settled = { blockNumber: (await receipt('settle')).blockNumber };
    expect(await edition.read.state(settled)).toBe(2);
    const sale = await vault.read.getDrop([dropId], settled);
    expect(sale).toMatchObject({ collection, artist, reserved: 101n, sold: 100n, remaining: 100n });
    const { id, payer, due } = parseEventLogs({
      abi: packsAbi, logs: (await receipt('reserve')).logs, eventName: 'Purchased',
    })[0]!.args;
    expect(payer).not.toBe(artist);
    const mixed = await receipt('mixed');
    expect(parseEventLogs({ abi: packsAbi, logs: mixed.logs, eventName: 'Kept' })).toHaveLength(1);
    expect(parseEventLogs({ abi: packsAbi, logs: mixed.logs, eventName: 'SoldBack' })).toHaveLength(1);
    const claim = await receipt(`claim-${id}`);
    const queued = { blockNumber: claim.blockNumber };
    const events = parseEventLogs({ abi: packsAbi, logs: claim.logs, eventName: 'Committed' });
    expect(events).toHaveLength(100);
    const first = events[0]!.args.openingId;
    expect(events.map(e => e.args.openingId)).toEqual(Array.from({ length: 100 }, (_, i) => first + BigInt(i)));
    expect(parseEventLogs({ abi: packsAbi, logs: claim.logs, eventName: 'Claimed' }).map(e => e.args)).toEqual([
      { reservationId: id, recipient: artist, quantity: 100n, refund: due - 100n * sale.clearingPrice },
    ]);
    expect(await vault.read.getReservation([id], queued)).toMatchObject({ claimed: true, requested: 100n });
    expect(await vault.read.pendingPrimary([dropId], queued)).toBe(100n);
    expect(await vault.read.locked(queued)).toBe(80n * sale.clearingPrice);

    for (const event of [events[0]!, events[99]!]) {
      expect(await vault.read.getOpening([event.args.openingId], queued)).toMatchObject({
        status: 1, commitment: event.args.digest, price: sale.clearingPrice, locked: 0n, collector: artist, dropId,
      });
    }

    const end = { blockNumber: (await receipt(`withdraw-${artist}`)).blockNumber };
    for (const name of ['refunds', 'escrow', 'pendingArtist', 'repackCount', 'locked'] as const) {
      expect(await vault.read[name](end)).toBe(0n);
    }
    expect(await vault.read.pendingPrimary([dropId], end)).toBe(0n);
    expect(await vault.read.available([dropId], end)).toBe(100n);
    expect(await vault.read.credits([payer], end)).toBe(0n);
    expect(await vault.read.credits([artist], end)).toBe(0n);
    const cash = await client.readContract({ address: await vault.read.rare(end), abi: erc20Abi,
      functionName: 'balanceOf', args: [address], ...end });
    expect(cash).toBe(await vault.read.freeCash(end) + await vault.read.totalCredits(end));
    const inventory = await vault.read.works([dropId], end);
    expect(inventory.filter(work => work.editions > 0n).map(work => work.stock)).toEqual([80n, 15n, 4n, 1n]);
    for (const work of inventory) {
      const held = await client.readContract({ address: collection, abi: erc1155Abi,
        functionName: 'balanceOf', args: [address, work.tokenId], ...end });
      expect(held).toBe(work.stock);
      expect(held).toBe(work.editions);
    }

    await withTempHome(async home => {
      await mkdir(join(home, '.rare'), { recursive: true });
      await writeFile(join(home, '.rare', 'config.json'), JSON.stringify({
        defaultChain: 'sepolia', chains: { sepolia: { rpcUrl } },
      }), { mode: 0o600 });
      for (const [name, route, status] of [['collection', 1n, 3], ['global', 2n, 4]] as const) {
        const paid = await receipt(name);
        const { args } = parseEventLogs({ abi: packsAbi, logs: paid.logs, eventName: 'Purchased' })[0]!;
        if (name === 'collection') {
          const before = await vault.read.credits([payer], { blockNumber: paid.blockNumber - 1n });
          const after = await vault.read.credits([payer], { blockNumber: paid.blockNumber });
          expect(before - after).toBe(10n ** 12n);
        }
        const opening = await vault.read.getOpening([args.id], { blockNumber: paid.blockNumber });
        expect(opening).toMatchObject({ status: 1, route, collector: payer });
        expect(opening.locked).toBeGreaterThan(0n);
        const result = await runCli(['--json', 'packs', 'opening', '--opening-id', String(args.id), '--wait'], { home });
        expect(parseJsonStdout(result)).toMatchObject({ openingId: String(args.id), status });
      }
    });
  }, 120000,
);
