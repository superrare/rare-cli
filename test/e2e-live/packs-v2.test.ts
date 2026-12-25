import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { PackV2Quote } from '@rareprotocol/rare-sdk/client';
import { createPublicClient, erc20Abi, erc1155Abi, http, parseAbi, zeroAddress, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { expect, it } from 'vitest';
import { parseAddress, parsePrivateKey, requireInput } from '../../src/input-core.js';
import { withTempHome } from '../helpers/cli.js';
import { E2E_BATCH_BASE_URI } from './helpers/live-cli-fixture.js';
import { configure, resume, type Tx } from './helpers/packs-v2.js';

type Created = Tx & { dropId: string; startsAt: string };
type Purchase = Tx & { id: string; due: string; change: string };
type Settlement = Tx & { collection: Address; clearingPrice: string; gross: string };
type Claimed = Tx & { refund: string; quantity: string };
type Opened = Tx & { openingId: string; drawBlock: string };
type Reveal = { dropId: string; tokenId: string; tier: string; offer: string; openingId: string };
type Inventory = {
  works: { dropId: string; tokenId: string; primary: string; staged: string; stock: string; originalOffer: string }[];
  quote: { price: string; maximum: string; count: string; reason: string };
};
type Ledger = {
  duration: string; treasury: Address; rare: Address; usdc: Address; freeCash: string; totalCredits: string;
  escrow: string; refunds: string; pendingArtist: string; locked: string; pendingRepack: string;
};
const floor = 10n ** 15n;
const edition = parseAbi([
  'function disabled() view returns (bool)',
  'function tokenCreator(uint256) view returns (address)',
  'function royaltyInfo(uint256,uint256) view returns (address,uint256)',
]);
const env = (key: string): string => requireInput(process.env[`PACKS_V2_${key}`], `PACKS_V2_${key}`);
const sum = (values: readonly string[]): bigint => values.reduce((a, b) => a + BigInt(b), 0n);

// Dedicated Sepolia deployment. Two wallets with no pre-existing vault claims.
// This opt-in suite spends real testnet assets, including two payable swaps.
it.skipIf(!process.env.PACKS_V2_JOURNAL && process.env.npm_lifecycle_event !== 'test:packs-v2:e2e')(
  'settles two collections, recirculates returns, pays both wallets and reconciles RARE',
  async () => withTempHome(async seller => withTempHome(async buyer => {
    const contract = parseAddress(env('ADDRESS'), 'deployment');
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
    const { read, send, snapshot, done } = await resume(env('JOURNAL'), contract, [contract, artist, collector].join('/'), buyer);
    const start = await snapshot('ledger-before', () => read<Ledger>('ledger'));
    expect([artist, collector]).not.toContain(start.treasury);
    expect(start).toMatchObject({ totalCredits: '0', locked: '0', escrow: '0', refunds: '0', pendingArtist: '0' });
    const balance = (account: Address, address = start.rare): Promise<bigint> =>
      rpc.readContract({ address, abi: erc20Abi, functionName: 'balanceOf', args: [account] });
    const initial = await snapshot('wallets-before', async () => ({
      artist: String(await balance(artist)), collector: String(await balance(collector)),
      usdc: String(await balance(collector, start.usdc)),
    }));
    expect(BigInt(initial.collector)).toBeGreaterThanOrEqual(1000n * floor);
    expect(BigInt(initial.usdc)).toBeGreaterThanOrEqual(100000n);

    async function create(label: string, price: bigint, hundreds: number): Promise<Created> {
      const path = join(seller, `${label}.json`);
      const uri = (id: number): string => `${E2E_BATCH_BASE_URI}/${id}.json`;
      await writeFile(path, JSON.stringify([[uri(1)], [uri(2)], [uri(3)], Array.from({ length: hundreds }, (_, i) => uri(4 + i))]));
      return send(`create-${label}`, seller, 'create', '--name', `Packs V2 ${label}`, '--symbol', `PACK${label}`,
        '--uris', path, '--floor-price-rare', String(price));
    }
    async function buy(step: string, route: 'reserve' | 'collection' | 'global', input: 'ETH' | 'USDC' | 'RARE',
      ...args: string[]): Promise<Purchase> {
      if (done(step)) return send(step, buyer, 'buy');
      const amount = input === 'ETH' ? '20000000000000' : input === 'USDC' ? '100000' : undefined;
      const quote = await read<PackV2Quote>('quote', ...api, '--payer', collector, '--route', route, '--input', input,
        ...(amount ? ['--amount-in', amount] : []), ...args);
      expect(quote.order.amountIn).toBe(amount ?? quote.order.maxRare);
      expect(BigInt(quote.order.minOut)).toBeGreaterThanOrEqual(BigInt(quote.order.maxRare));
      expect(quote.odds.length).toBeGreaterThan(0);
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
    const a = await create('A', floor, 2);
    const dropA = ['--drop-id', a.dropId];
    const partial = await buy('partial', 'reserve', 'ETH', ...dropA, '--quantity', '101', '--max-rare', String(deposit));
    const b = await create('B', 2n * floor, 1);
    const dropB = ['--drop-id', b.dropId];
    const full = await buy('full', 'reserve', 'RARE', ...dropB, '--quantity', '100', '--max-rare', String(1000n * floor));
    const second = await send<Settlement>('settle-B', seller, 'settle', ...dropB);
    expect(BigInt(second.clearingPrice)).toBeGreaterThan(floor);
    const claimB = await send<Claimed>('claim-B', buyer, 'claim', '--reservation-id', full.id);
    expect(claimB).toMatchObject({ quantity: '100', refund: String(BigInt(full.due) - BigInt(second.gross)) });

    async function waitForDraw(block: string): Promise<void> {
      while ((await rpc.getBlockNumber()) <= BigInt(block)) await delay(4000);
    }
    async function primary(choice: 'keep' | 'sell-back'): Promise<Reveal> {
      const draw = await send<Opened>(`open-${choice}`, buyer, 'open', ...dropB);
      await waitForDraw(draw.drawBlock);
      const args = ['--opening-id', draw.openingId];
      const tx = await send<Tx & Reveal>(`reveal-${choice}`, buyer, 'reveal', ...args, '--relay', ...api);
      expect(tx.offer).toBe(String(BigInt(second.clearingPrice) * [55n, 100n, 275n, 1000n][Number(tx.tier)]! / 100n));
      await send(choice, buyer, choice, ...args);
      return tx;
    }
    const kept = await primary('keep');
    const sold = await primary('sell-back');
    while ((await rpc.getBlock()).timestamp < BigInt(a.startsAt) + BigInt(start.duration)) await delay(5000);
    const first = await send<Settlement>('settle-A', seller, 'settle', ...dropA);
    expect(first).toMatchObject({ sold: '100', clearingPrice: String(floor) });
    expect(first.collection).not.toBe(second.collection);
    const claimA = await send<Claimed>('claim-A', buyer, 'claim', '--reservation-id', partial.id);
    expect(claimA).toMatchObject({ quantity: '100', refund: String(deposit - 100n * floor) });

    for (const suffix of ['one', 'two']) {
      const batch = ['--quantity', '50'];
      const draw = await send<Opened>(`open-${suffix}`, buyer, 'open', ...dropA, ...batch);
      await waitForDraw(draw.drawBlock);
      const args = ['--opening-id', draw.openingId, ...batch];
      const result = await send<Tx & { events: Reveal[] }>(`reveal-${suffix}`, buyer, 'reveal', ...args);
      expect(result.events).toHaveLength(50);
      const sales = await send<Tx & { events: { offer: string }[] }>(`return-${suffix}`, buyer, 'sell-back', ...args);
      expect(sales.events.map(e => e.offer)).toEqual(result.events.map(e => e.offer));
    }
    const stock = (...args: string[]): Promise<Inventory> => read<Inventory>('inventory', ...args);
    const before = await snapshot('A-stock', () => stock(...dropA));
    expect(before.quote).toMatchObject({ price: String(floor), count: '100', reason: '0', tiers: ['80', '15', '4', '1'] });
    const pool = await snapshot('global-stock', () => stock());
    expect(pool.quote.count).toBe('101');
    expect(await read('unopened', ...dropB, '--account', collector)).toEqual({ unopened: '98' });
    expect(await read('unopened', ...dropA, '--account', collector)).toEqual({ unopened: '0' });

    async function repack(route: 'collection' | 'global', inventory: Inventory): Promise<{ tx: Purchase; draw: Reveal }> {
      const single = route === 'collection';
      const tx = await buy(route, route, single ? 'USDC' : 'ETH', ...(single ? dropA : []));
      expect(tx.due).toBe(inventory.quote.price);
      const args = ['--opening-id', tx.id];
      const opening = await snapshot(`pending-${route}`, () => read<{ drawBlock: string; locked: string }>('opening', ...args));
      expect(opening.locked).toBe(inventory.quote.maximum);
      await waitForDraw(opening.drawBlock);
      const draw = await send<Tx & Reveal>(`reveal-${route}`, buyer, 'reveal', ...args, '--relay', ...api);
      const work = inventory.works.find(w => w.dropId === draw.dropId && w.tokenId === draw.tokenId);
      expect(work).toBeDefined();
      expect(draw.offer).toBe(BigInt(work!.originalOffer) > BigInt(opening.locked) ? opening.locked : work!.originalOffer);
      await send(`choose-${route}`, buyer, single ? 'sell-back' : 'keep', ...args);
      return { tx, draw };
    }
    const collection = await repack('collection', before);
    expect(collection.draw.dropId).toBe(a.dropId);
    const global = await repack('global', await snapshot('repriced', () => stock()));
    const final = await stock();
    expect(final.quote.count).toBe('100');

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
        expect(work.staged).toBe('0');
      }
    }

    const gross = [first.gross, second.gross, collection.tx.due, global.tx.due].map(BigInt);
    const artistDue = gross.reduce((a, p) => a + p / 10n, 0n);
    const fees = gross.reduce((a, p) => a + p / 20n, 0n);
    const buybacks = 80n * floor + sum([sold.offer, collection.draw.offer]);
    const collectorDue = sum([claimA.refund, claimB.refund]) + buybacks;
    const outstanding = 80n * BigInt(second.clearingPrice) - sum([kept.offer, sold.offer]);
    const free = gross.reduce((total, p) => total + p, BigInt(start.freeCash)) - artistDue - fees - buybacks - outstanding;
    for (const [home, account, expected] of [[seller, artist, artistDue], [buyer, collector, collectorDue]] as const) {
      expect(await send(`withdraw-${account}`, home, 'withdraw')).toMatchObject({ amount: String(expected) });
      expect(await read('credits', '--account', account)).toEqual({ creditsRare: '0' });
    }
    expect(await balance(artist)).toBe(BigInt(initial.artist) + artistDue);
    const change = sum([partial.change, full.change, collection.tx.change, global.tx.change]);
    expect(await balance(collector)).toBe(BigInt(initial.collector) - BigInt(full.due) + change + collectorDue);
    expect(await balance(collector, start.usdc)).toBe(BigInt(initial.usdc) - 100000n);
    expect(await read('credits', '--account', start.treasury)).toEqual({ creditsRare: String(fees) });
    const end = await read<Ledger>('ledger');
    expect(end).toMatchObject({
      totalCredits: String(fees), pendingRepack: '0', pendingArtist: '0', refunds: '0', escrow: '0',
      locked: String(outstanding), freeCash: String(free),
    });
    expect(await balance(contract)).toBe(sum([end.freeCash, end.locked, end.totalCredits]));
    console.error('[packs-v2] reconciled', { first: first.collection, second: second.collection, artistDue, collectorDue, fees, change, end });
  })), 5_400_000,
);
