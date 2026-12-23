import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { rareErc1155Abi } from '@rareprotocol/rare-sdk/contracts';
import { type Address, isAddressEqual } from 'viem';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { parseAddress, requireInput } from '../../src/input-core.js';
import { parseJsonStdout, runCli, withTempHome } from '../helpers/cli.js';
import { exerciseRePacks, reveal, type Journal } from './helpers/packs.js';
import { E2E_BATCH_BASE_URI } from './helpers/live-cli-fixture.js';
import { reserveLiveWalletPair, releaseLiveWallets } from './helpers/live-wallet-pool.js';
import { createLivePublicClient, detectLiveChain, expectTx, liveRpcUrl, type TxResult } from './live-helpers.js';

const statePath = process.env.E2E_PACKS_STATE;
const deployment = process.env.E2E_PACKS_CONTRACT;
const repacksDeployment = process.env.E2E_REPACKS_CONTRACT;
const apiUrl = process.env.E2E_PACKS_API_URL;
const boundaries = process.env.E2E_PACKS_BOUNDARIES === '1';
const expire = process.env.E2E_PACKS_EXPIRE === '1';
const floor = 10_000_000_000n;
const cap = 5n * floor;
const journal = z.object({
  identity: z.string(),
  pending: z.string().optional(),
  repacker: z.string().optional(),
  completed: z.record(z.string(), z.string()),
});

// Store successful CLI output only. Never repeat a write whose outcome is unknown.
async function resume(path: string, identity: string, repacker?: Address): Promise<Journal> {
  let state: z.infer<typeof journal> = existsSync(path)
    ? journal.parse(JSON.parse(await readFile(path, 'utf8')) as unknown)
    : { identity, completed: {} };
  if (state.identity !== identity) throw new Error('Packs state belongs to a different deployment or wallet pair.');
  if (state.repacker && state.repacker !== repacker) throw new Error('Resume with the same E2E_REPACKS_CONTRACT.');
  if (state.completed['open-expire'] && !expire) throw new Error('Resume with E2E_PACKS_EXPIRE=1.');
  if (state.pending) throw new Error(`Check Sepolia receipts before reconciling pending step "${state.pending}" in ${path}.`);

  async function save(next: z.infer<typeof journal>): Promise<void> {
    await writeFile(`${path}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
    state = next;
  }
  async function send<T extends TxResult>(step: string, home: string, args: string[]): Promise<T> {
    const previous = state.completed[step];
    if (previous !== undefined) return parseJsonStdout<T>({ code: 0, command: step, stdout: previous, stderr: '' });
    console.error(`[packs] sending ${step}`);
    await save({ ...state, repacker, pending: step });
    const result = await runCli(['--json', ...args, '--chain', 'sepolia'], { home, timeoutMs: 240_000 });
    const tx = parseJsonStdout<T>(result);
    expectTx(tx);
    await save({ identity, repacker, completed: { ...state.completed, [step]: result.stdout } });
    console.error(`[packs] ${step} ${tx.txHash}`);
    return tx;
  }
  return { send, done: (step: string): boolean => state.completed[step] !== undefined };
}

async function configure(home: string, privateKey: string): Promise<void> {
  // Keep credentials out of process arguments and the resumable test journal.
  await mkdir(join(home, '.rare'), { mode: 0o700 });
  await writeFile(join(home, '.rare', 'config.json'), JSON.stringify({
    defaultChain: 'sepolia', chains: { sepolia: { privateKey, rpcUrl: liveRpcUrl() } },
  }), { mode: 0o600 });
}

it.skipIf(!deployment && !statePath && process.env.npm_lifecycle_event !== 'test:packs:e2e')('runs the Sepolia artist and collector lifecycle through the built CLI', async () => {
  const contract = parseAddress(requireInput(deployment, 'E2E_PACKS_CONTRACT'), 'E2E_PACKS_CONTRACT');
  const repacker = repacksDeployment ? parseAddress(repacksDeployment, 'E2E_REPACKS_CONTRACT') : undefined;
  const path = requireInput(statePath, 'E2E_PACKS_STATE');
  if (boundaries && (expire || repacker)) throw new Error('Run boundary auctions separately from repacks and expiry.');
  expect(await detectLiveChain()).toBe('sepolia');
  const rpc = createLivePublicClient('sepolia');
  expect(await rpc.getCode({ address: contract })).toMatch(/^0x[0-9a-f]+$/i);
  if (repacker) expect(await rpc.getCode({ address: repacker })).toMatch(/^0x[0-9a-f]+$/i);
  const { sellerWallet, buyerWallet } = await reserveLiveWalletPair('sepolia');
  try {
    const artist = sellerWallet.address;
    const collector = buyerWallet.address;
    expect(isAddressEqual(artist, collector)).toBe(false);
    const identity = [contract, artist, collector].join('/') + (boundaries ? '/boundaries' : '');
    const { send, done } = await resume(path, identity, repacker);
    await withTempHome(async seller => withTempHome(async buyer => {
      await configure(seller, sellerWallet.privateKey);
      await configure(buyer, buyerWallet.privateKey);
      const target = ['--contract', contract];
      async function read<T>(action: string, ...args: string[]): Promise<T> {
        return parseJsonStdout<T>(await runCli(['--json', 'packs', action, ...target, ...args], { home: buyer }));
      }
      function write<T extends TxResult>(step: string, home: string, action: string, ...args: string[]): Promise<T> {
        return send<T>(step, home, ['packs', action, ...target, ...args, '--yes']);
      }

      if (repacker) {
        const source = parseJsonStdout<{ packs: Address }>(await runCli(
          ['--json', 'repacks', 'source', '--contract', repacker], { home: seller }));
        expect(isAddressEqual(source.packs, contract)).toBe(true);
      }
      const { auctionSeconds, offerSeconds } = await read<{ auctionSeconds: string; offerSeconds: string }>('durations');
      expect(BigInt(auctionSeconds)).toBeGreaterThan(0n);
      expect(BigInt(offerSeconds)).toBeGreaterThan(0n);
      const plan = parseJsonStdout<{ tiers: { editions: number[]; allocated: number[]; buybackWei: string }[] }>(
        await runCli(['--json', 'packs', 'plan', '--tier-counts', '1,1,1,2', '--floor-price-wei', String(floor),
          '--reserved', '101', ...(apiUrl ? ['--api-base-url', apiUrl] : [])], { home: seller }),
      );
      const supplies = plan.tiers.flatMap(tier => tier.editions);
      expect(supplies).toEqual([160, 30, 8, 1, 1]);
      const { contract: collection } = await send<TxResult & { contract: Address }>('deploy', seller, [
        'collection', 'deploy', 'erc1155', 'Packs Artist Editions', 'PACKS', '--base-uri', E2E_BATCH_BASE_URI,
      ]);
      let items: { tokenId: string; quantity: string }[] = [];
      for (const [index, supply] of supplies.entries()) {
        const token = await send<TxResult & { tokenId: string }>(`token-${index}`, seller, [
          'collection', 'erc1155', 'create-token', '--contract', collection, '--max-supply', String(supply),
          '--token-uri', `${E2E_BATCH_BASE_URI}/${index + 1}.json`,
        ]);
        items = [...items, { tokenId: token.tokenId, quantity: String(supply) }];
      }
      const file = join(seller, 'editions.json');
      await writeFile(file, JSON.stringify(items));
      await send('mint', seller, ['collection', 'erc1155', 'mint-batch', '--contract', collection, '--input', file]);
      for (const { tokenId, quantity } of items) {
        const info = parseJsonStdout(await runCli(['--json', 'collection', 'erc1155', 'status',
          '--contract', collection, '--token-id', tokenId, '--account', artist], { home: seller }));
        expect(info).toMatchObject({ token: { maxSupply: quantity, totalMinted: quantity,
          ...(!done('create') && { accountBalance: quantity }) } });
      }
      const approval = ['--collection', collection];
      await write('approve', seller, 'approve', ...approval);
      if (!done('revoke')) expect(await read('approval', ...approval, '--account', artist)).toEqual({ approved: true });
      const ids = items.map(item => item.tokenId);
      type Created = TxResult & { dropId: string; startsAt: string };
      const createArgs = [
        ...approval, '--common', ids[0]!, '--uncommon', ids[1]!, '--rare', ids[2]!, '--super-rare', ids.slice(3).join(','),
        '--floor-price-wei', String(floor), '--starts-at', '0',
      ];
      const created = await write<Created>('create', seller, 'create', ...createArgs);
      const drop = ['--drop-id', created.dropId];
      if (boundaries) {
        type Reserved = TxResult & { reservationId: string; unitPrice: string };
        const order = (key: string, id: string, qty: string): Promise<Reserved> =>
          write(key, buyer, 'reserve', '--drop-id', id, '--quantity', qty, '--max-price-wei', String(cap));
        const below = await order('below', created.dropId, '99');
        await write('revoke', seller, 'approve', ...approval, '--revoke');
        const deadline = BigInt(created.startsAt) + BigInt(auctionSeconds);
        while ((await rpc.getBlock()).timestamp < deadline) await delay(6000);
        await write('settle-zero', buyer, 'settle', ...drop);
        expect(await read('status', ...drop)).toMatchObject({ sold: '0', clearingPrice: '0', settled: true });
        expect(await write('refund', buyer, 'claim', '--reservation-id', below.reservationId))
          .toMatchObject({ refund: String(99n * cap), quantity: '0' });
        expect(await read('unopened', ...drop, '--account', collector)).toEqual({ unopened: '0' });
        expect(await write('withdraw-refund', buyer, 'withdraw')).toMatchObject({ amount: String(99n * cap) });
        await write('reclaim-all', seller, 'reclaim-unsold', ...drop);
        expect(await read('status', ...drop)).toMatchObject({ reclaimed: true });

        // Escrow the very same IDs again. Two separate deposits must clear at the second price.
        await write('reapprove', seller, 'approve', ...approval);
        const full = await write<Created>('relaunch', seller, 'create', ...createArgs);
        expect(full.dropId).not.toBe(created.dropId);
        const first = await order('first', full.dropId, '1');
        const last = await order('last', full.dropId, '199');
        const price = BigInt(last.unitPrice);
        expect(price).toBeLessThanOrEqual(BigInt(first.unitPrice));
        expect(price).toBeGreaterThanOrEqual(floor);
        await write('revoke-again', seller, 'approve', ...approval, '--revoke');
        expect(await read('approval', ...approval, '--account', artist)).toEqual({ approved: false });
        const next = ['--drop-id', full.dropId];
        await write('settle-full', seller, 'settle', ...next);
        expect(await read('status', ...next)).toMatchObject({
          reserved: '200', sold: '200', clearingPrice: String(price), settled: true,
        });
        for (const [r, qty] of [[last, 199n], [first, 1n]] as const) {
          expect(await write(`claim-${  qty}`, buyer, 'claim', '--reservation-id', r.reservationId))
            .toMatchObject({ quantity: String(qty), refund: String(qty * (cap - price)) });
        }
        expect(await read('unopened', ...next, '--account', collector)).toEqual({ unopened: '200' });
        expect(await read('inventory', ...next)).toMatchObject({ remaining: '200', reserveWei: String(price * 170n) });
        if (price < cap) {
          expect(await write('withdraw-excess', buyer, 'withdraw')).toMatchObject({ amount: String(200n * (cap - price)) });
        }
        expect(await write('withdraw-sale', seller, 'withdraw')).toMatchObject({ amount: String(price * 20n) });
        return;
      }
      const { reservationId } = await write<TxResult & { reservationId: string }>('reserve', buyer, 'reserve',
        ...drop, '--quantity', '101', '--max-price-wei', String(cap));
      const reservation = ['--reservation-id', reservationId];
      expect(await read('reservation', ...reservation)).toMatchObject({ quantity: '101', deposit: String(101n * cap) });
      await write('revoke', seller, 'approve', ...approval, '--revoke');
      expect(await read('approval', ...approval, '--account', artist)).toEqual({ approved: false });
      expect(await read('tier-ids', ...drop, '--tier', '3')).toEqual({ ids: ids.slice(3) });
      const deadline = BigInt(created.startsAt) + BigInt(auctionSeconds);
      while ((await rpc.getBlock()).timestamp < deadline) await delay(6000);
      expect(await read('price', ...drop)).toEqual({ priceWei: String(floor) });
      await write('settle', seller, 'settle', ...drop);
      expect(await read('status', ...drop)).toMatchObject({
        reserved: '101', maxSupply: '200', settled: true, clearingPrice: String(floor), sold: '100',
      });
      const claim = await write<TxResult & { refund: string; quantity: string }>('claim', buyer, 'claim', ...reservation);
      expect(claim).toMatchObject({ refund: String(101n * cap - 100n * floor), quantity: '100' });
      expect(await read('reservation', ...reservation)).toMatchObject({ claimed: true });
      await write('reclaim', seller, 'reclaim-unsold', ...drop);
      expect(await read('status', ...drop)).toMatchObject({ reclaimed: true });

      type Revealed = TxResult & { tokenId: string; tier: string; offer: string; expiresAt: string };
      async function draw(choice: 'keep' | 'sell-back' | 'repack' | 'expire'): Promise<Revealed> {
        const drawResult = await write<TxResult & { openingId: string; drawBlock: string }>(
          `open-${choice}`, buyer, 'open', ...drop);
        const opening = ['--opening-id', drawResult.openingId];
        const revealed = await reveal<Revealed>(rpc, write, buyer, `reveal-${choice}`, drawResult);
        expect(revealed.offer).toBe(plan.tiers[Number(revealed.tier)]!.buybackWei);
        expect(ids).toContain(revealed.tokenId);
        if (choice === 'expire') {
          while ((await rpc.getBlock()).timestamp < BigInt(revealed.expiresAt)) await delay(6000);
          await write('expire-offer', seller, 'expire', ...opening);
          expect(await read('expired', ...opening)).toEqual({ expired: true });
        }
        const decision = choice === 'repack' || choice === 'sell-back' ? 'sell-back' : 'keep';
        await write(choice, buyer, decision, ...opening);
        expect(await read('opening', ...opening)).toMatchObject({
          tokenId: revealed.tokenId, status: decision === 'keep' ? 3 : 4,
        });
        return revealed;
      }
      const kept = await draw('keep');
      const sold = await draw('sell-back');
      const returned = [...drop, '--token-id', sold.tokenId];
      if (!done('release')) expect(await read('returned', ...returned)).toEqual({ returned: '1' });
      await write('release', seller, 'release-returned', ...returned, '--quantity', '1', '--recipient', artist);
      const repacked = repacker ? await draw('repack') : undefined;
      if (repacker && repacked) {
        await exerciseRePacks({
          rpc, repacker, artist, collector, seller, buyer, drop, tokenId: repacked.tokenId, floor, expire,
          send, done, read, write,
        });
      }
      const expired = expire ? await draw('expire') : undefined;
      const drawn = [kept, sold, repacked, expired].filter(item => item !== undefined);
      const remaining = String(100 - drawn.length);
      expect(await read('unopened', ...drop, '--account', collector)).toEqual({ unopened: remaining });
      expect(await read('inventory', ...drop)).toMatchObject({
        remaining, head: '0', reserveWei: String(85n * floor - drawn.reduce((sum, item) => sum + BigInt(item.offer), 0n)),
      });
      expect(await read('returned', ...returned)).toEqual({ returned: '0' });
      const allocated = plan.tiers.flatMap(tier => tier.allocated);
      for (const [index, id] of ids.entries()) {
        const balance = (account: Address): Promise<bigint> => rpc.readContract({
          abi: rareErc1155Abi, address: collection, functionName: 'balanceOf', args: [account, BigInt(id)],
        });
        const collected = [kept, repacked, expired].filter(item => item?.tokenId === id).length;
        expect(await balance(collector)).toBe(BigInt(collected));
        expect(await balance(artist)).toBe(BigInt(supplies[index]! - allocated[index]!) + BigInt(id === sold.tokenId));
      }
      for (const [account, home, minimum] of [
        [collector, buyer, BigInt(claim.refund) + BigInt(sold.offer)],
        [artist, seller, 10n * floor],
      ] as const) {
        const key = `withdraw-${account}`;
        const tx = await write<TxResult & { amount: string }>(key, home, 'withdraw');
        expect(BigInt(tx.amount)).toBeGreaterThanOrEqual(minimum);
        // A run can be extended with RePacks or expiry after the primary withdrawals.
        const credits = await read<{ creditsWei: string }>('credits', '--account', account);
        if (credits.creditsWei !== '0' && (repacked || expired)) {
          await write(`${key}-extra-${drawn.length}`, home, 'withdraw');
          expect(await read('credits', '--account', account)).toEqual({ creditsWei: '0' });
        } else {
          expect(credits.creditsWei).toBe('0');
        }
      }
    }));
  } finally {
    await releaseLiveWallets([sellerWallet, buyerWallet]);
  }
}, 5_400_000);
