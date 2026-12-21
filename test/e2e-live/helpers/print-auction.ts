import type { RareClient } from '@rareprotocol/rare-sdk';
import { getContractAddresses } from '@rareprotocol/rare-sdk/contracts';
import { erc721Abi, getAddress, type Address, type Hex } from 'viem';
import { expect } from 'vitest';
import { liveAuctionDurationSeconds } from './live-cli-fixture.js';
import { expectTx, jsonCommand, type LiveFixture, type TxResult } from './live-harness.js';

export async function verifyPrintAuctionReturn(fixture: LiveFixture, rare: RareClient, input: {
  contract: Address; tokenId: string; sourceUniversalTokenId: string;
  dropId: string; listingDigest: Hex; ruleId: string;
}): Promise<void> {
  const { contract, tokenId, sourceUniversalTokenId, dropId, listingDigest, ruleId } = input;
  const escrow = getContractAddresses(fixture.chain).auction;
  const check = async (phase: 'before' | 'escrow' | 'returned'): Promise<void> => {
    const owner = await fixture.publicClient.readContract({
      address: contract, abi: erc721Abi, functionName: 'ownerOf', args: [BigInt(tokenId)],
    });
    expect(owner).toBe(getAddress(phase === 'escrow' ? escrow : fixture.sellerAddress));

    // The hint stays true throughout. Wait for the index to observe each change first.
    await expect.poll(async () => {
      const nft = await rare.nft.get({ contract, tokenId });
      return nft.market.auctions.map(auction => auction.contractAddress.toLowerCase());
    }, { timeout: 180_000, interval: 2_000, message: `Indexed auction (${phase})` })
      .toEqual(phase === 'escrow' ? [escrow.toLowerCase()] : []);

    await expect.poll(async () => {
      const drop = await rare.prints.drops.get(dropId);
      return drop.options.find(option => option.listingDigest === listingDigest);
    }, { timeout: 180_000, interval: 2_000, message: `Primary-sale print (${phase})` }).toMatchObject({
      eligibilityRuleId: ruleId,
      eligibility: { kind: 'PRIMARY_SALE', sourceUniversalTokenId, canUnlockByCollecting: true },
    });
  };

  await check('before');
  const token = ['--contract', contract, '--token-id', tokenId, '--chain', fixture.chain];
  const startTime = Math.floor(Date.now() / 1000) + 3600;
  const created = await jsonCommand<TxResult>(fixture.sellerHome, [
    'auction', 'create', ...token, '--type', 'scheduled', '--price', '0',
    '--start-time', String(startTime), '--end-time', String(startTime + liveAuctionDurationSeconds()),
  ], 240_000);
  try {
    expectTx(created);
    await check('escrow');
  } finally {
    expectTx(await jsonCommand<TxResult>(fixture.sellerHome, ['auction', 'cancel', ...token], 240_000));
  }
  await check('returned');
}
