import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cartFulfillmentKinds } from '@rareprotocol/rare-sdk';
import { getCartAddress } from '@rareprotocol/rare-sdk/contracts';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createWalletClient, erc1155Abi, getAddress, http, parseAbi, parseEventLogs,
  zeroAddress, zeroHash, type Address, type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { z } from 'zod';
import { createCreatorVariantSkus } from './helpers/cart-creator-variants.js';
import {
  cleanupLiveFixture, createCartLiveFixture, E2E_TOKEN_URI, expectTx, jsonCommand,
  liveRpcUrl, LiveFixtureRef, missingEnv, requireBuyerFixture, step, type BuyerLiveFixture,
  type TxResult,
} from './helpers/live-harness.js';

// Manifold's published ERC-1155 Edition V8 extension on Sepolia.
const editionExtension = getAddress('0x88438f4d4B8516E758a319ad16924DA60e1E56CC');
const editionSupply = 5n;
const editionInstanceId = 1n;
const creatorAbi = parseAbi([
  'constructor(string name, string symbol)',
  'function registerExtension(address extension, string baseURI)',
]);
const editionAbi = parseAbi([
  'struct ClaimParameters { uint32 totalMax; uint32 walletMax; uint48 startDate; uint48 endDate; uint8 storageProtocol; bytes32 merkleRoot; string location; uint256 cost; address paymentReceiver; address erc20; address signingAddress; }',
  'function initializeClaim(address creatorContractAddress, uint256 instanceId, ClaimParameters claimParameters)',
  'function airdrop(address creatorContractAddress, uint256 instanceId, address[] recipients, uint256[] amounts)',
]);
const creatorArtifact = z.object({
  contractName: z.literal('ERC1155Creator'),
  bytecode: z.templateLiteral(['0x', z.string()]).refine(value => /^0x(?:[0-9a-fA-F]{2})+$/u.test(value)),
});
const artifactPath = process.env.MANIFOLD_ERC1155_CREATOR_ARTIFACT;
const existingFixtureAddress = process.env.MANIFOLD_ERC1155_FIXTURE_ADDRESS;
const missing = [
  ...missingEnv,
  ...(process.env.RARE_API_BASE_URL ? [] : ['RARE_API_BASE_URL']),
  ...(artifactPath || existingFixtureAddress ? [] : ['MANIFOLD_ERC1155_CREATOR_ARTIFACT']),
];
const describeLive = missing.length === 0 ? describe : describe.skip;
const liveRef = new LiveFixtureRef<BuyerLiveFixture>(missing.join(', '));

describeLive('live Manifold ERC-1155 Cart listing', () => {
  afterAll(async () => cleanupLiveFixture(liveRef.optionalValue));

  it('lists a preminted edition, rejects two copies in one checkout, and transfers one per purchase', async () => {
    const live = requireBuyerFixture(await createCartLiveFixture({ buyer: true }));
    liveRef.set(live);
    if (live.chain !== 'sepolia') throw new Error('Manifold Cart E2E requires Sepolia.');
    const { contract, tokenId } = await getManifoldEdition(live);
    console.info(`[live e2e] Manifold Creator ${contract}, token ${tokenId}`);

    const balance = (address: Address): Promise<bigint> => live.publicClient.readContract({
      address: contract, abi: erc1155Abi, functionName: 'balanceOf', args: [address, tokenId],
    });
    await expect(balance(live.sellerAddress)).resolves.toBe(editionSupply);
    await expect(balance(live.buyerAddress)).resolves.toBe(0n);

    const [sku] = await step('register the Manifold edition SKU', () =>
      createCreatorVariantSkus(live, [{ contract, tokenId: tokenId.toString(), fulfillmentKind: cartFulfillmentKinds.erc1155Transfer }]));
    if (!sku) throw new Error('Cart did not return a SKU for the Manifold edition.');
    const input = join(live.tempDir, 'manifold-cart-listing.json');
    await writeFile(input, JSON.stringify({
      deadline: String(Math.floor(Date.now() / 1_000) + 3_600),
      listings: [{
        sku, fulfillmentKind: 'ERC1155_TRANSFER', settlementCurrency: 'eth', unitPrice: '0.000001',
        quantity: editionSupply.toString(), maxQuantityPerCheckout: '1',
      }],
    }));
    const listing = await step('publish the full edition with a one-copy cap', () =>
      jsonCommand<{ listingDigests: Hex[]; approvalTxHashes: Hex[] }>(live.sellerHome, [
        'cart', 'listing', 'create', '--input', input, '--chain', 'sepolia',
      ]));
    expect(listing.listingDigests).toHaveLength(1);
    expect(listing.approvalTxHashes).toHaveLength(1);
    const [listingDigest] = listing.listingDigests;
    const cart = getCartAddress('sepolia');
    await expect(live.publicClient.readContract({
      address: contract, abi: erc1155Abi, functionName: 'isApprovedForAll', args: [live.sellerAddress, cart],
    })).resolves.toBe(true);

    const checkout = (quantity: number, preview = false): Promise<TxResult> => jsonCommand<TxResult>(live.buyerHome, [
      'cart', 'checkout', '--listing', `${listingDigest}=${quantity}`, '--payment-currency', 'eth',
      '--chain', 'sepolia', ...(preview ? ['--preview'] : []),
    ]);
    await expect(checkout(2, true)).rejects.toThrow('Listing quantity exceeds the per-checkout limit of 1');
    for (const purchased of [1n, 2n]) {
      expectTx(await step(`buy one Manifold copy (purchase ${purchased})`, () => checkout(1)));
      await expect(balance(live.sellerAddress)).resolves.toBe(editionSupply - purchased);
      await expect(balance(live.buyerAddress)).resolves.toBe(purchased);
    }
    console.info(`[live e2e] Cart listing ${listingDigest}`);
  }, 900_000);
});

async function getManifoldEdition(live: BuyerLiveFixture): Promise<{ contract: Address; tokenId: bigint }> {
  if (existingFixtureAddress) return { contract: getAddress(existingFixtureAddress), tokenId: 1n };
  if (!artifactPath) throw new Error('Set MANIFOLD_ERC1155_CREATOR_ARTIFACT to the official ERC1155Creator.json.');
  const artifactJson: unknown = JSON.parse(await readFile(artifactPath, 'utf8'));
  const artifact = creatorArtifact.parse(artifactJson);
  return step('deploy Manifold Creator and mint the edition to the seller', () => mintManifoldEdition(live, artifact.bytecode));
}

async function mintManifoldEdition(live: BuyerLiveFixture, bytecode: Hex): Promise<{ contract: Address; tokenId: bigint }> {
  expect(await live.publicClient.getBytecode({ address: editionExtension })).toMatch(/^0x[0-9a-f]+$/iu);
  const account = privateKeyToAccount(live.sellerWallet.privateKey);
  const wallet = createWalletClient({ account, chain: sepolia, transport: http(liveRpcUrl()) });
  const deployment = await wallet.deployContract({
    abi: creatorAbi, bytecode, args: ['Rare Cart Manifold E2E', 'RCME'],
  });
  const deployed = await live.publicClient.waitForTransactionReceipt({ hash: deployment });
  expect(deployed.status).toBe('success');
  if (!deployed.contractAddress) throw new Error('Manifold Creator deployment did not return an address.');
  const contract = deployed.contractAddress;
  const register = await live.publicClient.simulateContract({
    account, address: contract, abi: creatorAbi, functionName: 'registerExtension', args: [editionExtension, ''],
  });
  const registration = await wallet.writeContract({ ...register.request, chain: sepolia });
  expect((await live.publicClient.waitForTransactionReceipt({ hash: registration })).status).toBe('success');

  const initialize = await live.publicClient.simulateContract({
    account, address: editionExtension, abi: editionAbi, functionName: 'initializeClaim',
    args: [contract, editionInstanceId, {
      totalMax: Number(editionSupply), walletMax: 0, startDate: 0, endDate: 0,
      storageProtocol: 1, merkleRoot: zeroHash, location: E2E_TOKEN_URI, cost: 0n,
      paymentReceiver: live.sellerAddress, erc20: zeroAddress, signingAddress: zeroAddress,
    }],
  });
  const initialization = await wallet.writeContract({ ...initialize.request, chain: sepolia });
  expect((await live.publicClient.waitForTransactionReceipt({ hash: initialization })).status).toBe('success');

  const mint = await live.publicClient.simulateContract({
    account, address: editionExtension, abi: editionAbi, functionName: 'airdrop',
    args: [contract, editionInstanceId, [live.sellerAddress], [editionSupply]],
  });
  const mintHash = await wallet.writeContract({ ...mint.request, chain: sepolia });
  const receipt = await live.publicClient.waitForTransactionReceipt({ hash: mintHash });
  expect(receipt.status).toBe('success');
  const events = parseEventLogs({
    abi: erc1155Abi, eventName: ['TransferSingle', 'TransferBatch'],
    logs: receipt.logs.filter(log => getAddress(log.address) === getAddress(contract)),
  }).filter(event => event.args.from === zeroAddress && event.args.to === live.sellerAddress);
  expect(events).toHaveLength(1);
  const [event] = events;
  const tokenId = event?.eventName === 'TransferSingle' ? event.args.id : event?.args.ids[0];
  if (tokenId === undefined) throw new Error('Manifold airdrop did not emit the minted token ID.');
  return { contract, tokenId };
}
