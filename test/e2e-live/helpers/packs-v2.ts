import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Address, Hex } from 'viem';
import { z } from 'zod';
import { parseJsonStdout, runCli } from '../../helpers/cli.js';

export async function configure(home: string, privateKey: Hex, rpcUrl: string): Promise<void> {
  await mkdir(join(home, '.rare'), { mode: 0o700 });
  await writeFile(join(home, '.rare', 'config.json'), JSON.stringify({
    defaultChain: 'sepolia', chains: { sepolia: { privateKey, rpcUrl } },
  }), { mode: 0o600 });
}

const journal = z.object({
  identity: z.string(),
  pending: z.string().optional(),
  completed: z.record(z.string(), z.string()),
});

export type Tx = { txHash: Hex; blockNumber: string };
export type Runner = {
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
    return parseJsonStdout<T>(await runCli(['--json', 'packs-v2', name, ...target, ...args], {
      home, timeoutMs: 300_000, env: { PACKS_V2_ARTIST_KEY: undefined, PACKS_V2_COLLECTOR_KEY: undefined },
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
      console.error(`[packs-v2] sending ${step}`);
      await save({ ...state, pending: step });
      const tx = await action<T>(home, name, ...args, '--yes');
      if (!tx.txHash && name !== 'approve') throw new Error(`Missing receipt for ${step}`);
      console.error(`[packs-v2] ${step} ${tx.txHash ?? 'allowance already sufficient'}`);
      return tx;
    });
  }
  return {
    read: <T>(name: string, ...args: string[]): Promise<T> => action<T>(buyer, name, ...args),
    done: (step: string): boolean => state.completed[step] !== undefined, snapshot, send,
  };
}
