import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { packsAbi } from '@rareprotocol/rare-sdk/contracts';
import type { Address, Hex, PublicClient } from 'viem';
import { expect } from 'vitest';
import { z } from 'zod';
import { E2E_BATCH_BASE_URI } from './live-cli-fixture.js';
import { parseJsonStdout, runCli } from '../../helpers/cli.js';

export async function configure(home: string, privateKey: Hex, rpcUrl: string): Promise<void> {
  await mkdir(join(home, '.rare'), { mode: 0o700 });
  await writeFile(join(home, '.rare', 'config.json'), JSON.stringify({
    defaultChain: 'sepolia', chains: { sepolia: { privateKey, rpcUrl } },
  }), { mode: 0o600 });
}

export const journal = z.object({
  identity: z.string(),
  pending: z.string().optional(),
  completed: z.record(z.string(), z.string()),
});

export type Tx = { txHash: Hex; blockNumber: string };
export type Runner = {
  contract: Address;
  done: (step: string) => boolean;
  read: <T>(action: string, ...args: string[]) => Promise<T>;
  snapshot: <T>(step: string, read: () => Promise<T>) => Promise<T>;
  send: <T extends Tx>(step: string, home: string, action: string, ...args: string[]) => Promise<T>;
};

// Only public CLI output and public balances enter the journal. Uncertain writes
// require receipt reconciliation before restart, even if no hash was printed.
export async function resume(path: string, contract: Address, identity: string, buyer: string): Promise<Runner> {
  let state: z.infer<typeof journal> = existsSync(path)
    ? journal.parse(JSON.parse(await readFile(path, 'utf8')) as unknown)
    : { identity, completed: {} };
  if (state.identity !== identity) throw new Error('Journal deployment or wallet mismatch');
  if (state.pending) throw new Error(`Check Sepolia receipts for ${state.pending} before reconciling ${path}`);

  async function save(next: z.infer<typeof journal>): Promise<void> {
    await writeFile(`${path}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
    state = next;
  }
  async function action<T>(home: string, name: string, ...args: string[]): Promise<T> {
    const target = name === 'plan' ? [] : ['--contract', contract, '--chain', 'sepolia'];
    return parseJsonStdout<T>(await runCli(['--json', 'packs', name, ...target, ...args], {
      home, timeoutMs: 300_000, env: { PACKS_ARTIST_KEY: undefined, PACKS_COLLECTOR_KEY: undefined },
    }));
  }
  async function snapshot<T>(step: string, read: () => Promise<T>): Promise<T> {
    const previous = state.completed[step];
    if (previous !== undefined) return parseJsonStdout<T>({ code: 0, command: step, stdout: previous, stderr: '' });
    const value = await read();
    await save({ identity, completed: { ...state.completed, [step]: JSON.stringify(value) } });
    return value;
  }
  async function send<T extends Tx>(step: string, home: string, name: string, ...args: string[]): Promise<T> {
    return snapshot(step, async () => {
      console.error(`[packs] sending ${step}`);
      await save({ ...state, pending: step });
      const tx = await action<T>(home, name, ...args, '--yes');
      if (!tx.txHash && name !== 'approve') throw new Error(`Missing receipt for ${step}`);
      console.error(`[packs] ${step} ${tx.txHash ?? 'allowance already sufficient'}`);
      return tx;
    });
  }
  return {
    contract,
    read: <T>(name: string, ...args: string[]): Promise<T> => action<T>(buyer, name, ...args),
    done: (step: string): boolean => state.completed[step] !== undefined, snapshot, send,
  };
}

type Launched = Tx & { collection: Address; dropId: string; startsAt: string };
type Claimed = Tx & { refund: string; quantity: string; openingId: string };

export async function launch(
  runner: Runner, seller: string, artist: Address, label: string, floor: bigint, hundreds: number,
): Promise<Launched> {
  const { send, snapshot, read } = runner;
  const path = join(seller, `${label}.json`);
  const uri = (id: number): string => `${E2E_BATCH_BASE_URI}/${id}.json`;
  await writeFile(path, JSON.stringify([[uri(1)], [uri(2)], [uri(3)], Array.from({ length: hundreds }, (_, i) => uri(4 + i))]));
  const name = `Packs ${label}`;
  const symbol = `PACK${label}`;
  const { collection } = await send<Tx & { collection: Address }>(
    `create-${label}`, seller, 'create-collection', '--name', name, '--symbol', symbol, '--uris', path,
  );
  const inspect = (): Promise<unknown> => read('collection', '--collection', collection);
  const ready = await snapshot(`ready-${label}`, inspect);
  expect(ready).toMatchObject({ state: 0, owner: artist, maxSupply: String(hundreds * 100), name, symbol });
  const sale = await send<Tx & { dropId: string; startsAt: string }>(
    `launch-${label}`, seller, 'launch', '--collection', collection, '--floor-price-rare', String(floor),
  );
  expect(await snapshot(`locked-${label}`, inspect)).toMatchObject({ state: 1 });
  expect(await read('status', '--drop-id', sale.dropId)).toMatchObject({ collection, artist });
  return { ...sale, collection };
}

type Settlement = Tx & { sold: string; collection: Address; clearingPrice: string; gross: string; reserve: string };

// Start at the paid order block so a settlement mined before a restart is recovered too.
export function awaitSettlement(
  runner: Runner, rpc: PublicClient, step: string, dropId: string, purchase: Tx,
): Promise<Settlement> {
  return runner.snapshot(step, async () => {
    const deadline = Date.now() + 120_000;
    let fromBlock = BigInt(purchase.blockNumber);
    do {
      const head = await rpc.getBlockNumber();
      while (fromBlock < head) {
        const toBlock = fromBlock + 9n < head ? fromBlock + 9n : head - 1n;
        const [event] = await rpc.getContractEvents({
          address: runner.contract, abi: packsAbi, eventName: 'Settled', args: { dropId: BigInt(dropId) },
          fromBlock, toBlock, strict: true,
        });
        if (event) {
          const { collection, clearingPrice, sold, gross, reserve } = event.args;
          const receipt = await rpc.getTransactionReceipt({ hash: event.transactionHash });
          expect(receipt.status).toBe('success');
          expect(receipt.blockHash).toBe(event.blockHash);
          return {
            txHash: event.transactionHash, blockNumber: String(event.blockNumber), collection, sold: String(sold),
            clearingPrice: String(clearingPrice), gross: String(gross), reserve: String(reserve),
          };
        }
        fromBlock = toBlock + 1n;
      }
      await delay(3000);
    } while (Date.now() < deadline);
    throw new Error(`No confirmed automatic settlement for auction ${dropId}. Resume the journal after Pipelines recovers.`);
  });
}

export function rangeIds(first: bigint, count: number): string {
  return Array.from({ length: count }, (_, index) => String(first + BigInt(index))).join(',');
}

export async function claimHundred(
  runner: Runner, buyer: string, reservation: string, refund: bigint,
): Promise<Claimed> {
  const args = ['--reservation-id', reservation];
  const claim = await runner.send<Claimed>(`claim-${reservation}`, buyer, 'claim', ...args);
  expect(claim).toMatchObject({ quantity: '100', refund: String(refund) });
  expect(await runner.read('recover-claim', ...args, '--tx-hash', claim.txHash)).toEqual(claim);
  expect(BigInt(claim.openingId)).toBeGreaterThan(0n);
  expect(await runner.read('reservation', ...args)).toMatchObject({ claimed: true, requested: '100' });
  return claim;
}

export async function returnHundred(runner: Runner, buyer: string, claim: Claimed, dropId: string): Promise<bigint> {
  // A claim creates one contiguous range. Wait for both batches before submitting decisions.
  const first = BigInt(claim.openingId);
  const last = String(first + 99n);
  const result = await runner.snapshot(`revealed-${last}`, () =>
    runner.read<{ offer: string }>('opening', '--opening-id', last, '--wait'),
  );
  expect(await runner.read('status', '--drop-id', dropId)).toMatchObject({ pendingPrimary: '0', remaining: '0' });
  const batch = (id: bigint): Promise<Tx & { sold: { offer: string }[] }> => runner.send(
    `sell-${id}`, buyer, 'decide', '--sell', rangeIds(id, 50),
  );
  const sales = [...(await batch(first)).sold, ...(await batch(first + 50n)).sold];
  expect(sales).toHaveLength(100);
  expect(sales[99]?.offer).toBe(result.offer);
  return sales.reduce((total, next) => total + BigInt(next.offer), 0n);
}
