import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cartFulfillmentKinds, type CartCheckoutPreparation, type PrintOption } from '@rareprotocol/rare-sdk';
import { cartAbi, getCartAddress } from '@rareprotocol/rare-sdk/contracts';
import { describe, expect, it } from 'vitest';
import {
  createWalletClient, erc1155Abi, getAddress, http, parseAbi, parseEther, parseEventLogs,
  zeroAddress, zeroHash, type Address, type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { z } from 'zod';
import { createCreatorVariantSkus } from './helpers/cart-creator-variants.js';
import { waitForSubmittedPrintOrder } from './helpers/cart-order-history.js';
import { downloadTestImage } from './helpers/test-image.js';
import {
  cleanupLiveFixture, createCartLiveFixture, E2E_TOKEN_URI, expectTx, jsonCommand,
  liveRpcUrl, missingEnv, requireBuyerFixture, step, type BuyerLiveFixture,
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
const describeLive = missing.length === 0 ? describe.sequential : describe.skip;
const checkout = ['cart', 'checkout', '--payment-currency', 'eth', '--chain', 'sepolia'];

describeLive('live Manifold ERC-1155 Cart listing', () => {
  it('enforces one copy per checkout for an NFT-only sale', async () => {
    await withManifoldListing(existingFixtureAddress, async ({ live, nftListing, balance }) => {
      await expect(jsonCommand(live.buyerHome, [...checkout, '--listing', `${nftListing}=2`, '--preview']))
        .rejects.toThrow('Listing quantity exceeds the per-checkout limit of 1');
      for (const purchased of [1n, 2n]) {
        const purchase = await step(`buy one Manifold copy (purchase ${purchased})`, () =>
          jsonCommand<TxResult>(live.buyerHome, [...checkout, '--listing', nftListing]));
        expectTx(purchase);
        console.info('[live e2e] NFT-only payment', { transactionHash: purchase.txHash });
        await expect(balance(live.sellerAddress)).resolves.toBe(editionSupply - purchased);
        await expect(balance(live.buyerAddress)).resolves.toBe(purchased);
      }
    });
  }, 900_000);

  it.skipIf(!artifactPath).each([
    { name: 'open', bothRequired: false },
    { name: 'BOTH_REQUIRED', bothRequired: true },
  ])('settles a $name Manifold NFT and print checkout', async ({ bothRequired }) => {
    await withManifoldListing(undefined, async ({ live, nftListing, balance }) => {
      const print = await step('publish a sandbox print listing', () => publishSandboxPrint(live));
      try {
        if (bothRequired) {
          await jsonCommand(live.sellerHome, [
            'cart', 'listing', 'set-bundle', '--chain', 'sepolia',
            '--nft-listing-digest', nftListing, '--print-listing-digest', print.listingDigest,
            '--mode', 'BOTH_REQUIRED',
          ]);
          await expect(jsonCommand(live.buyerHome, [...checkout, '--listing', nftListing, '--preview']))
            .rejects.toThrow(/requires a print from the bundle/u);
          await expect(jsonCommand(live.buyerHome, [
            ...checkout, '--listing', print.listingDigest, '--shipping-input', print.shippingPath, '--preview',
          ])).rejects.toThrow(/requires an NFT from the bundle/u);
        }
        const bundleCheckout = [...checkout, '--listing', nftListing, '--listing', print.listingDigest, '--shipping-input', print.shippingPath];
        const preview = await jsonCommand<{ preparation: CartCheckoutPreparation }>(live.buyerHome, [...bundleCheckout, '--preview']);
        expect(BigInt(preview.preparation.paymentAmount)).toBeLessThanOrEqual(parseEther('0.015'));

        const bundle = await step('buy the Manifold NFT and print together', () =>
          jsonCommand<TxResult & { txHash: Hex; orderId: Hex }>(live.buyerHome, bundleCheckout));
        expectTx(bundle);
        console.info('[live e2e] Mixed Cart order', { transactionHash: bundle.txHash, orderId: bundle.orderId });
        const settlement = await live.publicClient.getTransactionReceipt({ hash: bundle.txHash });
        expect(settlement.status).toBe('success');
        const lines = parseEventLogs({ abi: cartAbi, eventName: 'OrderLineSettled',
          logs: settlement.logs.filter(log => getAddress(log.address) === getAddress(getCartAddress('sepolia'))),
        }).map(({ args }) => args);
        expect(lines).toEqual(expect.arrayContaining([
          expect.objectContaining({ orderId: bundle.orderId, listingDigest: nftListing,
            fulfillmentKind: cartFulfillmentKinds.erc1155Transfer, quantity: 1n }),
          expect.objectContaining({ orderId: bundle.orderId, listingDigest: print.listingDigest,
            fulfillmentKind: cartFulfillmentKinds.offChain, quantity: 1n }),
        ]));
        await expect(balance(live.sellerAddress)).resolves.toBe(editionSupply - 1n);
        await expect(balance(live.buyerAddress)).resolves.toBe(1n);

        const order = await waitForSubmittedPrintOrder(live.buyerHome, bundle.orderId, 1);
        expect(order.items).toHaveLength(2);
        expect(order.items).toContainEqual(expect.objectContaining({
          listingDigest: print.listingDigest, printDropId: print.dropId, quantity: '1',
        }));
      } finally {
        await jsonCommand(live.sellerHome, ['prints', 'drops', 'archive', '--id', print.dropId]);
      }
    });
  }, 900_000);
});

async function withManifoldListing(
  fixtureAddress: string | undefined,
  run: (fixture: {
    live: BuyerLiveFixture;
    nftListing: Hex;
    balance: (address: Address) => Promise<bigint>;
  }) => Promise<void>,
): Promise<void> {
  const fixture = await createCartLiveFixture({ buyer: true });
  try {
    const live = requireBuyerFixture(fixture);
    if (live.chain !== 'sepolia') throw new Error('Manifold Cart E2E requires Sepolia.');
    const { contract, tokenId } = await getManifoldEdition(live, fixtureAddress);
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
    const cart = getCartAddress('sepolia');
    const isApproved = (): Promise<boolean> => live.publicClient.readContract({
      address: contract, abi: erc1155Abi, functionName: 'isApprovedForAll', args: [live.sellerAddress, cart],
    });
    const alreadyApproved = await isApproved();
    const listing = await step('publish the full edition with a one-copy cap', () =>
      jsonCommand<{ listingDigests: Hex[]; approvalTxHashes: Hex[] }>(live.sellerHome, [
        'cart', 'listing', 'create', '--input', input, '--chain', 'sepolia',
      ]));
    expect(listing.listingDigests).toHaveLength(1);
    expect(listing.approvalTxHashes).toHaveLength(alreadyApproved ? 0 : 1);
    await expect(isApproved()).resolves.toBe(true);

    const [nftListing] = listing.listingDigests;
    if (!nftListing) throw new Error('Cart did not return the NFT listing digest.');
    console.info(`[live e2e] Cart NFT listing ${nftListing}`);
    await run({ live, nftListing, balance });
  } finally {
    await cleanupLiveFixture(fixture);
  }
}

async function publishSandboxPrint(live: BuyerLiveFixture): Promise<{ dropId: string; listingDigest: Hex; shippingPath: string }> {
  const products = await jsonCommand<{ id: string }[]>(live.sellerHome, ['prints', 'products', 'list']);
  const product = products.find(item => item.id === 'GLOBAL-FAP-8X8');
  if (!product) throw new Error('No supported 8 × 8 print specification.');

  const image = join(live.tempDir, 'manifold-print.jpg');
  await writeFile(image, await downloadTestImage());
  const master = await jsonCommand<{ key: string }>(live.sellerHome, ['uploads', 'upload', image, '--access', 'private', '--content-type', 'image/jpeg']);
  const photo = await jsonCommand<{ url: string }>(live.sellerHome, ['uploads', 'upload', image, '--access', 'public', '--content-type', 'image/jpeg']);
  const draftInput = join(live.tempDir, 'manifold-print.json');
  const name = `Manifold Cart sandbox print ${randomUUID()}`;
  await writeFile(draftInput, JSON.stringify({ idempotencyKey: randomUUID(), chainId: '11155111', name,
    print: { name, description: 'Sandbox fulfillment test', tags: ['test'],
      productionUploadKey: master.key, images: [photo.url], specificationId: product.id },
  }));
  const drop = await jsonCommand<{ id: string }>(live.sellerHome, ['prints', 'drops', 'create', '--input', draftInput]);
  try {
    const option = await jsonCommand<PrintOption>(live.sellerHome, ['prints', 'drops', 'configure', '--id', drop.id,
      '--price', '0.00005', '--currency', 'eth']);
    const terms = join(live.tempDir, 'manifold-print-terms.json');
    await writeFile(terms, JSON.stringify({ optionId: option.id, seller: live.sellerAddress,
      listingSalt: `0x${randomBytes(32).toString('hex')}`, deadline: String(Math.floor(Date.now() / 1_000) + 3_600),
      availableQuantity: '1', maxQuantityPerCheckout: '1',
    }));
    const published = await jsonCommand<{ signedArtifact: { entries: { listingDigest: Hex }[] } }>(live.sellerHome,
      ['prints', 'listing', 'publish', '--input', terms, '--chain', 'sepolia', '--yes']);
    const [entry] = published.signedArtifact.entries;
    if (!entry) throw new Error('Print publication returned no listing.');
    const shippingPath = join(live.tempDir, 'manifold-print-shipping.json');
    await writeFile(shippingPath, JSON.stringify({ name: 'Sandbox Cart Test', email: 'print-e2e@example.test',
      phoneNumber: '+12025550123', addressLine1: '123 Test Street', townOrCity: 'New York',
      stateOrCounty: 'NY', postalOrZipCode: '10001', countryCode: 'US',
    }));
    return { dropId: drop.id, listingDigest: entry.listingDigest, shippingPath };
  } catch (error) {
    await jsonCommand(live.sellerHome, ['prints', 'drops', 'archive', '--id', drop.id]);
    throw error;
  }
}

async function getManifoldEdition(live: BuyerLiveFixture, fixtureAddress?: string): Promise<{ contract: Address; tokenId: bigint }> {
  if (fixtureAddress) return { contract: getAddress(fixtureAddress), tokenId: 1n };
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
