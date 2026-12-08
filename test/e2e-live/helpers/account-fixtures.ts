import { privateKeyToAccount } from 'viem/accounts';
import { loadDotEnv } from '../env.mjs';
import { accountFixtureAddresses } from './devmainnet-fixtures.js';
import { configuredLiveWalletKeys } from './live-wallet-pool.js';

export type AccountFixtureRole = keyof typeof accountFixtureAddresses;

export function accountFixturePrivateKey(role: AccountFixtureRole): `0x${string}` {
  loadDotEnv();
  const keys = [...configuredLiveWalletKeys('seller'), ...configuredLiveWalletKeys('buyer')];
  const address = accountFixtureAddresses[role];
  const key = keys.find(candidate => privateKeyToAccount(candidate).address.toLowerCase() === address);
  if (key === undefined) {
    throw new Error(`Missing the ${role} account fixture (${address}) in E2E_SELLER_PRIVATE_KEYS or E2E_BUYER_PRIVATE_KEYS.`);
  }
  return key;
}
