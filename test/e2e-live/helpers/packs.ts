import { setTimeout as delay } from 'node:timers/promises';
import type { Address, PublicClient } from 'viem';
import { expect } from 'vitest';
import { parseJsonStdout, runCli } from '../../helpers/cli.js';
import type { TxResult } from '../live-helpers.js';

export type Journal = {
  send: <T extends TxResult>(step: string, home: string, args: string[]) => Promise<T>;
  done: (step: string) => boolean;
};

type Draw = TxResult & { openingId: string; drawBlock: string };
type Reveal = TxResult & { offer: string; expiresAt: string };
type Write = <T extends TxResult>(step: string, home: string, action: string, ...args: string[]) => Promise<T>;

export async function reveal<T extends Reveal>(
  rpc: PublicClient, write: Write, buyer: string, step: string, draw: Draw,
): Promise<T> {
  let key = step;
  let target = draw.drawBlock;
  for (;;) {
    while (await rpc.getBlockNumber() <= BigInt(target)) await delay(4000);
    const result = await write<T | Draw>(key, buyer, 'reveal', '--opening-id', draw.openingId);
    if (!('drawBlock' in result)) return result;
    // A stale block hash can reschedule the draw instead of revealing it.
    target = result.drawBlock;
    key = `rescheduled-${draw.openingId}-${target}`;
  }
}

type RepackContext = Journal & {
  rpc: PublicClient;
  repacker: Address;
  artist: Address;
  collector: Address;
  seller: string;
  buyer: string;
  drop: string[];
  tokenId: string;
  floor: bigint;
  expire: boolean;
  read: <T>(action: string, ...args: string[]) => Promise<T>;
  write: Write;
};

export async function exerciseRePacks({
  rpc, repacker, artist, collector, seller, buyer, drop, tokenId, floor, expire, send, done, read, write,
}: RepackContext): Promise<void> {
  const edition = [...drop, '--token-id', tokenId];
  const operator = ['--repacker', repacker];
  const target = ['--contract', repacker, '--chain', 'sepolia'];
  async function inspect<T>(action: string, ...args: string[]): Promise<T> {
    return parseJsonStdout<T>(await runCli(['--json', 'repacks', action, ...target, ...args], { home: seller }));
  }
  function submit<T extends TxResult>(step: string, home: string, action: string, ...args: string[]): Promise<T> {
    return send<T>(`repacks-${step}`, home, ['repacks', action, '--contract', repacker, ...args, '--yes']);
  }
  const { collateralWei } = await inspect<{ collateralWei: string }>('collateral', ...edition);
  const { poolId: local } = await inspect<{ poolId: string }>('pool', ...drop);
  const { poolId: global } = await inspect<{ poolId: string }>('pool', ...drop, '--global');
  expect(global).not.toBe(local);
  const listing = [...edition, '--collateral-wei', collateralWei];
  await write('authorize', seller, 'set-repacker', ...operator);
  if (!done('deauthorize')) {
    expect(await read('repacker', ...operator, '--artist', artist)).toEqual({ approved: true });
  }
  type Listed = TxResult & { listingId: string; poolId: string };
  const initial = await submit<Listed>('list', seller, 'list', ...listing);
  expect(initial.poolId).toBe(local);
  await submit('delist', seller, 'delist', '--listing-id', initial.listingId);
  expect(await inspect('listing', '--listing-id', initial.listingId)).toMatchObject({ active: false });

  // Only buy a shared draw if this test supplies the entire pool.
  const globalStock = await inspect<{ stock: string[] }>('stock', '--pool-id', global);
  const shared = done('repacks-list-global') ||
    (!done('repacks-list-local') && globalStock.stock.every(n => n === '0'));
  for (const choice of ['sell-back', 'keep'] as const) {
    const useGlobal = choice === 'sell-back' && shared;
    const step = choice === 'keep' ? 'list-keep' : useGlobal ? 'list-global' : 'list-local';
    const listed = await submit<Listed>(step, seller, 'list', ...listing, ...(useGlobal ? ['--global'] : []));
    expect(listed.poolId).toBe(useGlobal ? global : local);
    const pool = ['--pool-id', listed.poolId];
    if (!done(`repacks-buy-${choice}`)) {
      const stock = await inspect<{ stock: string[]; priceWei: string; pending: string }>('stock', ...pool, '--slot', '0');
      expect(stock.stock.reduce((sum, count) => sum + BigInt(count), 0n)).toBe(1n);
      expect(stock).toMatchObject({ priceWei: String(floor), pending: '0', listingId: listed.listingId });
    }
    const draw = await submit<Draw>(`buy-${choice}`, choice === 'keep' ? seller : buyer,
      'buy', ...pool, '--price-wei', String(floor), ...(choice === 'keep' ? ['--collector', collector] : []));
    const opening = ['--opening-id', draw.openingId];
    const revealed = await reveal<Reveal & { listingId: string }>(rpc, submit, buyer, `reveal-${choice}`, draw);
    expect(revealed.listingId).toBe(listed.listingId);
    if (expire && choice === 'keep') {
      while ((await rpc.getBlock()).timestamp < BigInt(revealed.expiresAt)) await delay(6000);
      await submit('expire', seller, 'expire', ...opening);
      expect(await inspect('opening', ...opening)).toMatchObject({ expired: true });
    }
    await submit(choice, buyer, choice, ...opening);
    expect(await inspect('opening', ...opening)).toMatchObject({ status: choice === 'keep' ? 3 : 4 });
    if (choice === 'sell-back' && !done('repacks-list-keep')) {
      expect(await read('returned', ...edition)).toEqual({ returned: '1' });
    }
  }
  await write('deauthorize', seller, 'set-repacker', ...operator, '--revoke');
  expect(await read('repacker', ...operator, '--artist', artist)).toEqual({ approved: false });
  expect(await read('returned', ...edition)).toEqual({ returned: '0' });
  for (const [account, home] of [[collector, buyer], [artist, seller]] as const) {
    const result = await submit<TxResult & { amount: string }>(`withdraw-${account}`, home, 'withdraw');
    expect(BigInt(result.amount)).toBeGreaterThan(0n);
    expect(await inspect('credits', '--account', account)).toEqual({ creditsWei: '0' });
  }
}
