import { randomBytes } from 'node:crypto';
import type { DomainRegistrationQuote } from '@rareprotocol/rare-sdk';
import { describe, expect, it } from 'vitest';
import { parseJsonStdout, runCli, withTempHome } from '../helpers/cli.js';
import { loadDotEnv } from './env.mjs';

loadDotEnv();

const recipient = '0x000000000000000000000000000000000000dEaD';
const signedInt64Maximum = 9_223_372_036_854_775_807n;

async function quote(label: string): ReturnType<typeof runCli> {
  const apiUrl = process.env.RARE_API_BASE_URL;
  if (!apiUrl) throw new Error('Set RARE_API_BASE_URL to the feature API.');
  return withTempHome(async (home) => runCli([
    '--json', 'cart', 'domains', 'quote', label,
    '--chain', 'sepolia', '--terms', '3', '--recipient', recipient, '--api-url', apiUrl,
  ], { home, timeoutMs: 45_000 }));
}

describe.runIf(process.env.RARE_DOMAIN_SMOKE === '1')('live Cart domain quotes', () => {
  it('quotes a long unregistered label with a full-width decimal token ID', async () => {
    const label = `domain-cart-e2e-${randomBytes(5).toString('hex')}`;
    const result = parseJsonStdout<DomainRegistrationQuote>(await quote(label));
    expect(result).toMatchObject({ chainId: '11155111', label, recipient, terms: 3 });
    expect(BigInt(result.tokenId)).toBeGreaterThan(signedInt64Maximum);
    expect(BigInt(result.paymentAmount)).toBeGreaterThan(0n);
  });

  it.each(['google', 'gallery-f-v-c-k-club'])('rejects the blocked label %s', async (label) => {
    const result = await quote(label);
    expect(result.code).not.toBe(0);
    expect(result.stderr + result.stdout).toContain('This name is unavailable for registration');
  });

  it('quotes an ordinary place name that contains an ambiguous word fragment', async () => {
    const label = `scunthorpe-${randomBytes(5).toString('hex')}`;
    expect(parseJsonStdout<DomainRegistrationQuote>(await quote(label)).label).toBe(label);
  });
});
