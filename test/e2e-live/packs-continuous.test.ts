import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { PackQuote } from '@rareprotocol/rare-sdk/client';
import { createPublicClient, erc20Abi, http, zeroAddress, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { expect, it } from 'vitest';
import { parsePrivateKey, requireInput } from '../../src/input-core.js';
import { withTempHome } from '../helpers/cli.js';
import { awaitSettlement, claimHundred, configure, launch, resume, returnHundred, type Tx } from './helpers/packs.js';
import { getPacksAddress } from '@rareprotocol/rare-sdk/contracts';

type Paid = Tx & { id: string; due: string; change: string };
type State = {
  rare: Address;
  usdc: Address;
  duration: string;
  freeCash: string;
  escrow: string;
  refunds: string;
  totalCredits: string;
  locked: string;
  pendingArtist: string;
};
const env = (key: string): string => requireInput(process.env[`PACKS_${key}`], key);

// Explicit opt-in, dedicated test wallets. Uses a running pilot with live repack stock.
it.skipIf(!process.env.PACKS_CONTINUOUS_JOURNAL)(
  'runs a partial auction and paid draws against the existing Sepolia pool',
  async () =>
    withTempHome(async (seller) =>
      withTempHome(async (buyer) => {
        const contract = getPacksAddress('sepolia');
        const key = parsePrivateKey(env('COLLECTOR_KEY'), 'collector');
        const artistKey = parsePrivateKey(env('ARTIST_KEY'), 'artist');
        const payer = privateKeyToAccount(key).address;
        const artist = privateKeyToAccount(artistKey).address;
        const rpc = createPublicClient({ chain: sepolia, transport: http(env('RPC_URL')), cacheTime: 0 });
        expect(await rpc.getChainId()).toBe(11155111);
        await configure(seller, artistKey, env('RPC_URL'));
        await configure(buyer, key, env('RPC_URL'));
        const runner = await resume(
          env('CONTINUOUS_JOURNAL'),
          contract,
          [contract, artist, payer].join('/'),
          buyer,
        );
        const { send, read, snapshot, done } = runner;
        const start = await snapshot('before', () => read<State>('ledger'));
        const floor = 10n ** 14n;
        const credit = 10n ** 12n;
        const balance = (address: Address, account: Address, blockNumber?: bigint): Promise<bigint> =>
          rpc.readContract({ address, abi: erc20Abi, functionName: 'balanceOf', args: [account], blockNumber });
        expect(payer).not.toBe(artist);
        if (!done('reserve')) {
          expect(await balance(start.usdc, payer)).toBeGreaterThanOrEqual(100000n);
          expect(await rpc.getBalance({ address: payer })).toBeGreaterThan(10n ** 14n);
          expect(await rpc.getBalance({ address: artist })).toBeGreaterThan(0n);
        }
        if (!done('collection')) {
          const initial = await read<{ creditsRare: string }>('credits', '--account', payer);
          expect(BigInt(initial.creditsRare)).toBeGreaterThanOrEqual(credit);
        }
        const drop = await launch(runner, seller, artist, 'B', floor, 2);
        const local = ['--drop-id', drop.dropId];
        async function buy(
          route: 'reserve' | 'collection' | 'global',
          input: 'USDC' | 'ETH' | 'RARE',
          ...args: string[]
        ): Promise<Paid> {
          if (done(route)) return send(route, buyer, 'buy');
          const q = await read<PackQuote>(
            'quote',
            '--api-base-url',
            env('API_URL'),
            '--route',
            route,
            '--input',
            input,
            '--payer',
            payer,
            ...args,
          );
          if (input === 'USDC') expect(BigInt(q.order.amountIn)).toBeLessThanOrEqual(100000n);
          if (input === 'ETH') expect(BigInt(q.order.amountIn)).toBeLessThanOrEqual(100000000000000n);
          if (input === 'RARE') {
            expect(BigInt(q.order.amountIn)).toBeLessThanOrEqual(10n ** 16n);
            expect(q.order.credit).toBe(String(credit));
            expect(BigInt(q.order.amountIn) + credit).toBe(BigInt(q.order.maxRare));
            expect(await balance(start.rare, payer)).toBeGreaterThanOrEqual(BigInt(q.order.amountIn));
          }
          expect(q.order.recipient.toLowerCase()).toBe((route === 'reserve' ? artist : payer).toLowerCase());
          const file = join(buyer, `${route}.json`);
          await writeFile(file, JSON.stringify(q));
          if (input !== 'ETH') await send(`approve-${route}`, buyer, 'approve', '--quote', file);
          const tx = await send<Paid>(route, buyer, 'buy', '--quote', file);
          expect(tx.due).toBe(q.order.maxRare);
          return tx;
        }
        const paid = await buy(
          'reserve',
          'USDC',
          ...local,
          '--recipient', artist,
          '--quantity',
          '101',
          '--max-rare',
          String(505n * floor),
          '--amount-in',
          '100000',
        );
        expect(BigInt(paid.change)).toBeGreaterThan(0n);
        const paidAt = BigInt(paid.blockNumber);
        expect(await balance(start.rare, artist, paidAt) - await balance(start.rare, artist, paidAt - 1n)).toBe(BigInt(paid.change));
        expect(await balance(start.rare, payer, paidAt)).toBe(await balance(start.rare, payer, paidAt - 1n));
        const endpoint = ['--api-base-url', env('API_URL')];
        const market = await snapshot('market', () => read<{ odds: unknown[] }>('market', ...endpoint,
          '--drop-id', '1', '--payer', payer, '--credit', String(credit)));
        expect(market.odds.length).toBeGreaterThan(0);
        const one = await buy('collection', 'RARE', '--drop-id', '1', '--credit', String(credit));
        const two = await buy('global', 'ETH');
        async function reveal(id: string, payment: string): Promise<string> {
          const args = ['--opening-id', id];
          const result = await snapshot(`opening-${id}`, () =>
            read<{ status: number; offer: string }>('opening', ...args, '--wait'),
          );
          expect(result.status).toBe(2);
          expect(BigInt(result.offer)).toBeGreaterThan(0n);
          for (let attempt = 0; attempt < 60; attempt++) {
            const progress = await read<{ state: string; offer?: string }>('progress', ...args, ...endpoint, '--payment', payment);
            if (progress.state === 'confirmed') {
              expect(progress.offer).toBe(result.offer);
              break;
            }
            expect(progress).toEqual({ openingId: id, state: expect.stringMatching(/^(confirming|allocating|settling)$/) });
            expect(attempt).toBeLessThan(59);
            await delay(2000);
          }
          return result.offer;
        }
        await reveal(one.id, one.txHash);
        const sold = await reveal(two.id, two.txHash);
        const mixed = await send('mixed', buyer, 'decide', '--keep', one.id, '--sell', two.id);
        expect(mixed).toMatchObject({ kept: [{ openingId: one.id }], sold: [{ openingId: two.id, offer: sold }] });
        while ((await rpc.getBlock()).timestamp < BigInt(drop.startsAt) + BigInt(start.duration)) await delay(3000);
        const settlement = await awaitSettlement(runner, rpc, 'settle', drop.dropId, paid);
        expect(settlement.collection).not.toBe(zeroAddress);
        expect(settlement).toMatchObject({ sold: '100', clearingPrice: String(floor) });
        expect(settlement.collection).toBe(drop.collection);
        expect(await read('collection', '--collection', drop.collection)).toMatchObject({ state: 2 });
        const claim = await claimHundred(runner, seller, paid.id, 405n * floor);
        expect(await returnHundred(runner, seller, claim, drop.dropId)).toBe(80n * floor);
        const primary = ['--opening-id', claim.openingId];
        expect(await read('progress', ...primary, ...endpoint, '--payment', claim.txHash)).toMatchObject({
          state: 'confirmed', dropId: drop.dropId, collector: artist,
        });
        for (const [home, account] of [
          [buyer, payer],
          [seller, artist],
        ] as const) {
          const credits = await snapshot(`credits-${account}`, () =>
            read<{ creditsRare: string }>('credits', '--account', account),
          );
          const tx = await send(`withdraw-${account}`, home, 'withdraw');
          expect(tx).toMatchObject({ amount: credits.creditsRare });
          expect(await read('credits', '--account', account)).toEqual({ creditsRare: '0' });
        }
        const end = await read<State>('ledger');
        expect(end).toMatchObject({ pendingArtist: '0', refunds: '0', escrow: '0', locked: start.locked });
        const cash = await rpc.readContract({
          address: start.rare,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [contract],
        });
        expect(cash).toBe(BigInt(end.freeCash) + BigInt(end.locked) + BigInt(end.totalCredits));
      }),
    ),
  1800000,
);
