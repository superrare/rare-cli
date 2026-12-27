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
import { E2E_BATCH_BASE_URI } from './helpers/live-cli-fixture.js';
import { configure, resume, type Tx } from './helpers/packs.js';
import { getPacksAddress } from '@rareprotocol/rare-sdk/contracts';

type Paid = Tx & { id: string; due: string; change: string };
type Sale = Tx & { dropId: string; startsAt: string };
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
        const { send, read, snapshot, done } = await resume(
          env('CONTINUOUS_JOURNAL'),
          contract,
          [contract, artist, payer].join('/'),
          buyer,
        );
        const start = await snapshot('before', () => read<State>('ledger'));
        const floor = 10n ** 14n;
        const path = join(seller, 'drop.json');
        const uri = (i: number): string => `${E2E_BATCH_BASE_URI}/${i}.json`;
        await writeFile(path, JSON.stringify([[uri(1)], [uri(2)], [uri(3)], [uri(4), uri(5)]]));
        const drop = await send<Sale>(
          'create',
          seller,
          'create',
          '--name',
          'Continuous Pilot B',
          '--symbol',
          'PACKB',
          '--uris',
          path,
          '--floor-price-rare',
          String(floor),
        );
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
          if (input === 'RARE') expect(BigInt(q.order.amountIn)).toBeLessThanOrEqual(10n ** 16n);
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
          '--quantity',
          '101',
          '--max-rare',
          String(505n * floor),
          '--amount-in',
          '100000',
        );
        expect(BigInt(paid.change)).toBeGreaterThan(0n);
        const endpoint = ['--api-base-url', env('API_URL')];
        const market = await read<{ odds: unknown[] }>('market', ...endpoint);
        expect(market.odds.length).toBeGreaterThan(0);
        const one = await buy('collection', 'RARE', '--drop-id', '1');
        const two = await buy('global', 'ETH');
        async function choose(id: string, payment: string, action: 'keep' | 'sell-back'): Promise<void> {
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
          await send(`choice-${id}`, buyer, action, ...args);
        }
        await choose(one.id, one.txHash, 'keep');
        await choose(two.id, two.txHash, 'sell-back');
        while ((await rpc.getBlock()).timestamp < BigInt(drop.startsAt) + BigInt(start.duration)) await delay(3000);
        const settlement = await send<Tx & { collection: Address }>('settle', seller, 'settle', ...local);
        expect(settlement.collection).not.toBe(zeroAddress);
        expect(settlement).toMatchObject({ sold: '100', clearingPrice: String(floor) });
        const claim = await send('claim', buyer, 'claim', '--reservation-id', paid.id);
        expect(claim).toMatchObject({ quantity: '100', refund: String(405n * floor) });
        const primary = await send<Tx & { openingId: string }>('open', buyer, 'open', ...local);
        await choose(primary.openingId, primary.txHash, 'sell-back');
        for (const [home, account] of [
          [buyer, payer],
          [seller, artist],
        ] as const) {
          const credits = await snapshot(`credits-${account}`, () =>
            read<{ creditsRare: string }>('credits', '--account', account),
          );
          const tx = await send(`withdraw-${account}`, home, 'withdraw');
          expect(tx).toMatchObject({ amount: credits.creditsRare });
        }
        const end = await read<State>('ledger');
        expect(end).toMatchObject({ pendingArtist: '0', refunds: '0', escrow: '0' });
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
