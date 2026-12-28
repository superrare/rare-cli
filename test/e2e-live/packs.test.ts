import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { PackQuote } from '@rareprotocol/rare-sdk/client';
import { createPublicClient, erc20Abi, erc1155Abi, http, parseAbi, zeroAddress, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { expect, it } from 'vitest';
import { parseAddress, parsePrivateKey, requireInput } from '../../src/input-core.js';
import { withTempHome } from '../helpers/cli.js';
import { awaitSettlement, rangeIds, claimHundred, configure, launch, resume, returnHundred, type Tx } from './helpers/packs.js';

type Purchase = Tx & { id: string; due: string; change: string };
type Reveal = { dropId: string; tokenId: string; tier: string; offer: string; openingId: string };
type Inventory = {
  works: { dropId: string; tokenId: string; primary: string; stock: string; originalOffer: string }[];
  available: string;
};
type Ledger = {
  duration: string; treasury: Address; rare: Address; usdc: Address; freeCash: string; totalCredits: string;
  escrow: string; refunds: string; pendingArtist: string; locked: string; repackCount: string;
};
const floor = 10n ** 15n;
const edition = parseAbi([
  'function disabled() view returns (bool)',
  'function tokenCreator(uint256) view returns (address)',
  'function royaltyInfo(uint256,uint256) view returns (address,uint256)',
]);
const env = (key: string): string => requireInput(process.env[`PACKS_${key}`], `PACKS_${key}`);
const sum = (values: readonly string[]): bigint => values.reduce((a, b) => a + BigInt(b), 0n);

// Dedicated Sepolia deployment. Two wallets with no pre-existing vault claims.
// This opt-in suite spends real testnet assets, including two payable swaps.
it.skipIf(!process.env.PACKS_JOURNAL && process.env.npm_lifecycle_event !== 'test:packs:e2e')(
  'settles two collections, recirculates returns, pays both wallets and reconciles RARE',
  async () => withTempHome(async seller => withTempHome(async buyer => {
    const contract = parseAddress(env('TEST_VAULT'), 'deployment');
    const artistKey = parsePrivateKey(env('ARTIST_KEY'), 'artist');
    const buyerKey = parsePrivateKey(env('COLLECTOR_KEY'), 'collector');
    const artist = privateKeyToAccount(artistKey).address;
    const collector = privateKeyToAccount(buyerKey).address;
    const rpcUrl = env('RPC_URL');
    const api = ['--api-base-url', env('API_URL')];
    const rpc = createPublicClient({ chain: sepolia, transport: http(rpcUrl), cacheTime: 0 });
    expect(await rpc.getChainId()).toBe(sepolia.id);
    expect(artist).not.toBe(collector);
    await configure(seller, artistKey, rpcUrl);
    await configure(buyer, buyerKey, rpcUrl);
    const runner = await resume(env('JOURNAL'), contract, [contract, artist, collector].join('/'), buyer);
    const { read, send, snapshot, done } = runner;
    const start = await snapshot('ledger-before', () => read<Ledger>('ledger'));
    expect([artist, collector]).not.toContain(start.treasury);
    expect(start).toMatchObject({ totalCredits: '0', locked: '0', escrow: '0', refunds: '0', pendingArtist: '0' });
    const balance = (account: Address, address = start.rare): Promise<bigint> =>
      rpc.readContract({ address, abi: erc20Abi, functionName: 'balanceOf', args: [account] });
    const initial = await snapshot('wallets-before', async () => ({
      artist: String(await balance(artist)), collector: String(await balance(collector)),
      usdc: String(await balance(collector, start.usdc)),
    }));
    expect(BigInt(initial.collector)).toBeGreaterThanOrEqual(1005n * floor);
    expect(BigInt(initial.usdc)).toBeGreaterThanOrEqual(100000n);

    async function buy(step: string, route: 'reserve' | 'collection' | 'global', input: 'ETH' | 'USDC' | 'RARE',
      ...args: string[]): Promise<Purchase> {
      if (done(step)) return send(step, buyer, 'buy');
      const amount = input === 'ETH' ? '20000000000000' : input === 'USDC' ? '100000' : undefined;
      const quote = await read<PackQuote>('quote', ...api, '--payer', collector, '--route', route, '--input', input,
        ...(amount ? ['--amount-in', amount] : []), ...args);
      expect(quote.order.amountIn).toBe(amount ?? quote.order.maxRare);
      expect(BigInt(quote.order.minOut)).toBeGreaterThanOrEqual(BigInt(quote.order.maxRare));
      expect(quote.odds.length).toBeGreaterThan(0);
      await snapshot(`accepted-${step}`, async () => quote.order);
      const file = join(buyer, `${step}.json`);
      await writeFile(file, JSON.stringify(quote));
      if (input !== 'ETH') await send(`approve-${step}`, buyer, 'approve', '--quote', file);
      const tx = await send<Purchase>(step, buyer, 'buy', '--quote', file, ...(input === 'USDC' ? ['--relay', ...api] : []));
      expect(tx.due).toBe(quote.order.maxRare);
      if (input === 'RARE') expect(tx.change).toBe('0');
      else expect(BigInt(tx.change)).toBeGreaterThan(0n);
      return tx;
    }

    const deposit = floor * 505n;
    const plan = await read('plan', ...api, '--tier-counts', '1,1,1,2', '--reserved', '101',
      '--floor-price-rare', String(floor), '--deposited-rare', String(deposit));
    expect(plan).toMatchObject({ sold: 100, refunded: 1, refundRare: String(deposit - 100n * floor) });
    const failed = await launch(runner, seller, artist, 'A', floor, 2);
    const old = ['--drop-id', failed.dropId];
    const gift = await buy('gift', 'reserve', 'RARE', ...old, '--recipient', artist, '--max-rare', String(5n * floor));
    while ((await rpc.getBlock()).timestamp < BigInt(failed.startsAt) + BigInt(start.duration)) await delay(5000);
    expect(await awaitSettlement(runner, rpc, 'settle-failed', failed.dropId, gift)).toMatchObject({
      sold: '0', gross: '0', reserve: '0', collection: failed.collection,
    });
    expect(await snapshot('ready-again', () => read('collection', '--collection', failed.collection))).toMatchObject({ state: 0 });
    const relaunched = await send<Tx & { dropId: string; startsAt: string }>(
      'relaunch', seller, 'launch', '--collection', failed.collection, '--floor-price-rare', String(floor),
    );
    const a = { ...relaunched, collection: failed.collection };
    expect(a.dropId).not.toBe(failed.dropId);
    const dropA = ['--drop-id', a.dropId];
    // The recipient can claim the old refund independently of the payer after relaunch.
    const refund = await send('refund-gift', seller, 'claim', '--reservation-id', gift.id);
    expect(refund).toMatchObject({ openingId: '0', quantity: '0', refund: gift.due });
    expect(await read('reservation', '--reservation-id', gift.id)).toMatchObject({
      claimed: true, requested: '0', payer: collector, recipient: artist,
    });
    const partial = await buy('partial', 'reserve', 'ETH', ...dropA, '--quantity', '101', '--max-rare', String(deposit));
    const b = await launch(runner, seller, artist, 'B', 2n * floor, 1);
    const dropB = ['--drop-id', b.dropId];
    const full = await buy('full', 'reserve', 'RARE', ...dropB, '--quantity', '100', '--max-rare', String(1000n * floor));
    const second = await awaitSettlement(runner, rpc, 'settle-B', b.dropId, full);
    expect(BigInt(second.clearingPrice)).toBeGreaterThan(floor);
    expect(second.collection).toBe(b.collection);
    const claimB = await claimHundred(runner, buyer, full.id, BigInt(full.due) - BigInt(second.gross));

    async function primary(choice: 'keep' | 'sell-back'): Promise<Reveal> {
      const id = BigInt(claimB.openingId) + (choice === 'keep' ? 0n : 1n);
      const args = ['--opening-id', String(id)];
      const tx = await snapshot(`reveal-${choice}`, () => read<Reveal>('opening', ...args, '--wait'));
      expect(tx.offer).toBe(String(BigInt(second.clearingPrice) * [55n, 100n, 275n, 1000n][Number(tx.tier)]! / 100n));
      await send(choice, buyer, 'decide', choice === 'keep' ? '--keep' : '--sell', String(id));
      return tx;
    }
    const kept = await primary('keep');
    await primary('sell-back');
    while ((await rpc.getBlock()).timestamp < BigInt(a.startsAt) + BigInt(start.duration)) await delay(5000);
    const first = await awaitSettlement(runner, rpc, 'settle-A', a.dropId, partial);
    expect(first).toMatchObject({ sold: '100', clearingPrice: String(floor) });
    expect(first.collection).not.toBe(second.collection);
    expect(first.collection).toBe(a.collection);
    const claimA = await claimHundred(runner, buyer, partial.id, deposit - 100n * floor);
    expect(await returnHundred(runner, buyer, claimA, a.dropId)).toBe(80n * floor);
    await snapshot('last-B', () =>
      read('opening', '--opening-id', String(BigInt(claimB.openingId) + 99n), '--wait'),
    );
    expect(await read('status', ...dropB)).toMatchObject({ pendingPrimary: '0', remaining: '0' });
    const stock = (...args: string[]): Promise<Inventory> => read<Inventory>('inventory', ...args);
    const before = await snapshot('A-stock', () => stock(...dropA));
    expect(before.available).toBe('100');
    expect(before.works.filter(w => w.stock !== '0').map(w => w.stock)).toEqual(['80', '15', '4', '1']);
    const pool = await snapshot('global-stock', () => stock());
    expect(pool.available).toBe('101');

    async function repack(route: 'collection' | 'global', inventory: Inventory): Promise<{ tx: Purchase; draw: Reveal }> {
      const single = route === 'collection';
      const tx = await buy(route, route, single ? 'USDC' : 'ETH', ...(single ? dropA : []));
      const accepted = await snapshot<PackQuote['order']>(`accepted-${route}`, async () => { throw new Error('Missing order'); });
      expect(tx.due).toBe(accepted.maxRare);
      const args = ['--opening-id', tx.id];
      const draw = await snapshot(`reveal-${route}`, () => read<Reveal>('opening', ...args, '--wait'));
      const work = inventory.works.find(w => w.dropId === draw.dropId && w.tokenId === draw.tokenId);
      expect(work).toBeDefined();
      expect(draw.offer).toBe(BigInt(work!.originalOffer) > BigInt(accepted.maximum) ? accepted.maximum : work!.originalOffer);
      await send(`choose-${route}`, buyer, 'decide', single ? '--sell' : '--keep', tx.id);
      return { tx, draw };
    }
    const collection = await repack('collection', before);
    expect(collection.draw.dropId).toBe(a.dropId);
    const global = await repack('global', await snapshot('repriced', () => stock()));
    // Close the other 98 confirmed offers, leaving no primary liabilities at the end.
    const unsold = BigInt(claimB.openingId) + 2n;
    for (const [offset, count] of [[0n, '50'], [50n, '48']] as const) {
      await send(`sell-B-${offset}`, buyer, 'decide', '--sell', rangeIds(unsold + offset, Number(count)));
    }
    const final = await stock();
    expect(final.available).toBe('198');

    for (const [drop, sale] of [[a, first], [b, second]] as const) {
      const address = sale.collection;
      expect(address).not.toBe(zeroAddress);
      expect(await rpc.readContract({ address, abi: edition, functionName: 'disabled' })).toBe(true);
      const inventory = await stock('--drop-id', drop.dropId);
      const common = BigInt(inventory.works[0]!.tokenId);
      expect(common).toBe(BigInt(before.works[0]!.tokenId));
      expect(await rpc.readContract({ address, abi: edition, functionName: 'tokenCreator', args: [common] })).toBe(artist);
      expect(await rpc.readContract({ address, abi: edition, functionName: 'royaltyInfo', args: [common, 100n] })).toEqual([artist, 10n]);
      for (const work of inventory.works) {
        const id = BigInt(work.tokenId);
        const copies = (account: Address): Promise<bigint> => rpc.readContract({
          address, abi: erc1155Abi, functionName: 'balanceOf', args: [account, id],
        });
        const received = [kept, global.draw].filter(e => e.dropId === drop.dropId && e.tokenId === work.tokenId).length;
        expect(await copies(collector)).toBe(BigInt(received));
        expect(await copies(contract)).toBe(sum([work.primary, work.stock]));
      }
    }

    const gross = [first.gross, second.gross, collection.tx.due, global.tx.due].map(BigInt);
    const artistDue = gross.reduce((a, p) => a + p / 10n, 0n);
    const fees = gross.reduce((a, p) => a + p / 20n, 0n);
    const buybacks = 80n * (floor + BigInt(second.clearingPrice)) - BigInt(kept.offer) + BigInt(collection.draw.offer);
    const collectorDue = sum([claimA.refund, claimB.refund]) + buybacks;
    const free = gross.reduce((total, p) => total + p, BigInt(start.freeCash)) - artistDue - fees - buybacks;
    for (const [home, account, expected] of [[seller, artist, artistDue + BigInt(gift.due)], [buyer, collector, collectorDue]] as const) {
      expect(await send(`withdraw-${account}`, home, 'withdraw')).toMatchObject({ amount: String(expected) });
      expect(await read('credits', '--account', account)).toEqual({ creditsRare: '0' });
    }
    expect(await balance(artist)).toBe(BigInt(initial.artist) + artistDue + BigInt(gift.due));
    const change = sum([partial.change, full.change, collection.tx.change, global.tx.change]);
    expect(await balance(collector)).toBe(BigInt(initial.collector) - sum([gift.due, full.due]) + change + collectorDue);
    expect(await balance(collector, start.usdc)).toBe(BigInt(initial.usdc) - 100000n);
    expect(await read('credits', '--account', start.treasury)).toEqual({ creditsRare: String(fees) });
    const end = await read<Ledger>('ledger');
    expect(end).toMatchObject({
      totalCredits: String(fees), repackCount: '0', pendingArtist: '0', refunds: '0', escrow: '0',
      locked: '0', freeCash: String(free),
    });
    expect(await balance(contract)).toBe(sum([end.freeCash, end.locked, end.totalCredits]));
    console.error('[packs] reconciled', { first: first.collection, second: second.collection, artistDue, collectorDue, fees, change, end });
  })), 5_400_000,
);
