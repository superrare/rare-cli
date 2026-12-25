import { createRareClient, type RareClient } from '@rareprotocol/rare-sdk/client';
import { Command } from 'commander';
import type { Address } from 'viem';
import { getPublicClient, tryGetWalletClient } from '../client.js';
import { getActiveChain } from '../config.js';
import { parseAddress, toNonNegativeInteger, toPositiveInteger } from '../input-core.js';
import { outputJson } from '../output.js';
import type { ChainOptions } from './options.js';

type Target = ChainOptions & { contract: Address };
type Drop = Target & { dropId: bigint };
type Opening = Target & { openingId: bigint };
type Reservation = Target & { reservationId: bigint };
type Inventory = Target & { collection: Address };
type Plan = { tierCounts: string; floorPriceWei: string; reserved?: string; clearingPriceWei?: string; apiBaseUrl?: string };

export function sepoliaClient(opts: Target & { apiBaseUrl?: string }, write = false): RareClient {
  const chain = getActiveChain(opts.chain, opts.chainId);
  if (chain !== 'sepolia') throw new Error('Packs are only available on Sepolia.');
  const walletClient = write ? tryGetWalletClient(chain)?.client : undefined;
  if (write && !walletClient) throw new Error('Configure a Sepolia wallet before submitting a Packs transaction.');
  return createRareClient({ publicClient: getPublicClient(chain), walletClient, apiBaseUrl: opts.apiBaseUrl });
}

function packs(opts: Target, write = false): RareClient['packs'] {
  return sepoliaClient(opts, write).packs;
}

function repacks(opts: Target, write = false): RareClient['repacks'] {
  return sepoliaClient(opts, write).repacks;
}

export function transaction({ receipt, ...result }: { receipt?: { blockNumber: bigint }; txHash?: string }): void {
  outputJson({ ...result, blockNumber: receipt?.blockNumber });
}

function tokenIds(value: string): bigint[] {
  return value.split(',').map(id => toNonNegativeInteger(id, 'token ID'));
}

export function commands(cmd: Command): {
  read: (name: string, description: string) => Command;
  write: (name: string, description: string) => Command;
  drop: (command: Command) => Command;
  opening: (command: Command) => Command;
  reservation: (command: Command) => Command;
} {
  function read(name: string, description: string): Command {
    return cmd.command(name).description(description)
      .requiredOption('--contract <address>', `${cmd.name()} deployment`, value => parseAddress(value, '--contract'))
      .option('--chain <chain>', 'sepolia')
      .option('--chain-id <id>', '11155111');
  }
  function write(name: string, description: string): Command {
    return read(name, description).option('--yes', 'confirm this on-chain action');
  }
  function drop(command: Command): Command {
    return command.requiredOption('--drop-id <id>', 'drop ID', value => toPositiveInteger(value, '--drop-id'));
  }
  function opening(command: Command): Command {
    return command.requiredOption('--opening-id <id>', 'opening ID', value => toPositiveInteger(value, '--opening-id'));
  }
  function reservation(command: Command): Command {
    return command.requiredOption('--reservation-id <id>', 'reservation ID', value => toPositiveInteger(value, '--reservation-id'));
  }

  return { read, write, drop, opening, reservation };
}

export function packsCommand(): Command {
  const cmd = new Command('packs').description('Plan, auction and open artist packs on Sepolia');
  cmd.command('plan')
    .description('Preview edition counts and settlement without a wallet')
    .requiredOption('--tier-counts <counts>', 'artwork counts in Common,Uncommon,Rare,Super Rare order')
    .requiredOption('--floor-price-wei <wei>', 'floor price per pack in wei')
    .option('--reserved <count>', 'number reserved (default full supply)')
    .option('--clearing-price-wei <wei>', 'sellout clearing price (default floor)')
    .option('--api-base-url <url>', 'query a Rare API deployment instead of planning locally')
    .action(async (opts: Plan) => {
      const input = {
        tierCounts: opts.tierCounts.split(',').map(count => Number(toPositiveInteger(count, 'tier count'))),
        floorPriceWei: opts.floorPriceWei,
        clearingPriceWei: opts.clearingPriceWei,
        reserved: opts.reserved === undefined ? undefined : Number(toNonNegativeInteger(opts.reserved, '--reserved')),
      };
      const planner = createRareClient({ apiBaseUrl: opts.apiBaseUrl }).packs;
      outputJson(opts.apiBaseUrl === undefined ? planner.plan(input) : await planner.planViaApi(input));
    });

  const { read, write, drop, opening, reservation } = commands(cmd);
  write('approve', 'Grant or revoke operator access to ALL tokens in the collection')
    .requiredOption('--collection <address>', 'artist ERC-1155 collection', value => parseAddress(value, '--collection'))
    .option('--revoke', 'remove the operator approval')
    .action(async (opts: Inventory & { revoke?: boolean }) => {
      transaction(await packs(opts, true).approve({
        contract: opts.contract, collection: opts.collection, approved: !opts.revoke,
      }));
    });
  write('create', 'Escrow pre-minted editions and schedule the auction')
    .requiredOption('--collection <address>', 'artist ERC-1155 collection', value => parseAddress(value, '--collection'))
    .requiredOption('--common <ids>', 'comma-separated Common token IDs', tokenIds)
    .requiredOption('--uncommon <ids>', 'comma-separated Uncommon token IDs', tokenIds)
    .requiredOption('--rare <ids>', 'comma-separated Rare token IDs', tokenIds)
    .requiredOption('--super-rare <ids>', 'comma-separated Super Rare token IDs', tokenIds)
    .requiredOption('--floor-price-wei <wei>', 'floor per pack in wei', value => toPositiveInteger(value, '--floor-price-wei'))
    .requiredOption('--starts-at <seconds>', 'Unix seconds or 0 for now', value => toNonNegativeInteger(value, '--starts-at'))
    .action(async (opts: Inventory & {
      common: bigint[]; uncommon: bigint[]; rare: bigint[]; superRare: bigint[]; floorPriceWei: bigint; startsAt: bigint;
    }) => {
      transaction(await packs(opts, true).createDrop({
        contract: opts.contract, collection: opts.collection,
        ids: [opts.common, opts.uncommon, opts.rare, opts.superRare],
        floorPrice: opts.floorPriceWei, startsAt: opts.startsAt,
      }));
    });
  drop(write('reserve', 'Deposit quantity times the price cap in ETH'))
    .requiredOption('--quantity <count>', 'packs to reserve', value => toPositiveInteger(value, '--quantity'))
    .requiredOption('--max-price-wei <wei>', 'maximum wei per pack', value => toPositiveInteger(value, '--max-price-wei'))
    .action(async (opts: Drop & { quantity: bigint; maxPriceWei: bigint }) => {
      transaction(await packs(opts, true).reserve({
        contract: opts.contract, dropId: opts.dropId, quantity: opts.quantity, maxPrice: opts.maxPriceWei,
      }));
    });
  drop(write('settle', 'Finalize the clearing price and inventory after close or sellout'))
    .action(async (opts: Drop) => { transaction(await packs(opts, true).settle(opts)); });
  reservation(write('claim', 'Claim unopened packs and credit any refund'))
    .action(async (opts: Reservation) => { transaction(await packs(opts, true).claim(opts)); });
  drop(write('open', 'Request a draw for one unopened pack'))
    .action(async (opts: Drop) => { transaction(await packs(opts, true).openPack(opts)); });
  opening(write('reveal', 'Reveal an opening after the target block'))
    .action(async (opts: Opening) => { transaction(await packs(opts, true).reveal(opts)); });
  opening(write('expire', 'Credit the artist after the buyback window closes'))
    .action(async (opts: Opening) => { transaction(await packs(opts, true).expire(opts)); });
  opening(write('keep', 'Take the revealed edition and decline the offer'))
    .action(async (opts: Opening) => { transaction(await packs(opts, true).keep(opts)); });
  opening(write('sell-back', 'Accept the offer before expiry and credit the proceeds'))
    .action(async (opts: Opening) => { transaction(await packs(opts, true).sellBack(opts)); });
  drop(write('reclaim-unsold', 'Return unallocated editions to the artist'))
    .action(async (opts: Drop) => { transaction(await packs(opts, true).reclaimUnsold(opts)); });
  drop(write('release-returned', 'Transfer sold-back editions from the vault as the artist'))
    .requiredOption('--token-id <id>', 'returned token ID', value => toNonNegativeInteger(value, '--token-id'))
    .requiredOption('--quantity <count>', 'editions to transfer', value => toPositiveInteger(value, '--quantity'))
    .requiredOption('--recipient <address>', 'recipient address', value => parseAddress(value, '--recipient'))
    .action(async (opts: Drop & { tokenId: bigint; quantity: bigint; recipient: Address }) => {
      transaction(await packs(opts, true).releaseReturned(opts));
    });
  write('set-repacker', 'Allow or revoke access to sold-back editions across your drops')
    .requiredOption('--repacker <address>', 'RePacks contract', value => parseAddress(value, '--repacker'))
    .option('--revoke', 'remove access')
    .action(async (opts: Target & { repacker: Address; revoke?: boolean }) => {
      transaction(await packs(opts, true).setRepacker({
        contract: opts.contract, repacker: opts.repacker, approved: !opts.revoke,
      }));
    });
  read('repacker', 'Check RePacks access for an artist')
    .requiredOption('--artist <address>', 'artist address', value => parseAddress(value, '--artist'))
    .requiredOption('--repacker <address>', 'RePacks contract', value => parseAddress(value, '--repacker'))
    .action(async (opts: Target & { artist: Address; repacker: Address }) => {
      outputJson({ approved: await packs(opts).repackers(opts) });
    });
  write('withdraw', 'Withdraw all ETH credited to the connected account')
    .action(async (opts: Target) => { transaction(await packs(opts, true).withdraw(opts)); });

  drop(read('status', 'Inspect a drop and its settlement'))
    .action(async (opts: Drop) => { outputJson(await packs(opts).getDrop(opts)); });
  drop(read('price', 'Read the current per-pack price'))
    .action(async (opts: Drop) => { outputJson({ priceWei: await packs(opts).currentPrice(opts) }); });
  reservation(read('reservation', 'Inspect a reservation'))
    .action(async (opts: Reservation) => { outputJson(await packs(opts).getReservation(opts)); });
  opening(read('opening', 'Inspect a draw and its offer'))
    .action(async (opts: Opening) => { outputJson(await packs(opts).getOpening(opts)); });
  drop(read('unopened', 'Count unopened packs for an account'))
    .requiredOption('--account <address>', 'collector', value => parseAddress(value, '--account'))
    .action(async (opts: Drop & { account: Address }) => { outputJson({ unopened: await packs(opts).unopened(opts) }); });
  read('credits', 'Read withdrawable ETH for an account')
    .requiredOption('--account <address>', 'credit holder', value => parseAddress(value, '--account'))
    .action(async (opts: Target & { account: Address }) => { outputJson({ creditsWei: await packs(opts).credits(opts) }); });
  drop(read('inventory', 'Inspect remaining inventory, the next opening and the buyback reserve'))
    .option('--token-id <id>', 'include copies remaining for a token', value => toNonNegativeInteger(value, '--token-id'))
    .action(async (opts: Drop & { tokenId?: bigint }) => {
      const client = packs(opts);
      const [remaining, head, reserveWei, copies, tier] = await Promise.all([
        client.remaining(opts), client.head(opts), client.reserveBalance(opts),
        opts.tokenId === undefined ? undefined : client.copies({ ...opts, tokenId: opts.tokenId }),
        opts.tokenId === undefined ? undefined : client.tokenTier({ ...opts, tokenId: opts.tokenId }),
      ]);
      outputJson({ remaining, head, reserveWei, copies, tier });
    });
  opening(read('expired', 'Check whether an expired offer has been released to the artist'))
    .action(async (opts: Opening) => { outputJson({ expired: await packs(opts).expired(opts) }); });
  drop(read('returned', 'Count sold-back editions still in the vault'))
    .requiredOption('--token-id <id>', 'returned token ID', value => toNonNegativeInteger(value, '--token-id'))
    .action(async (opts: Drop & { tokenId: bigint }) => { outputJson({ returned: await packs(opts).returned(opts) }); });
  drop(read('tier-ids', 'List token IDs in artist order'))
    .requiredOption('--tier <index>', '0 Common, 1 Uncommon, 2 Rare, 3 Super Rare', value => toNonNegativeInteger(value, '--tier'))
    .action(async (opts: Drop & { tier: bigint }) => { outputJson({ ids: await packs(opts).tierIds(opts) }); });
  read('approval', 'Check whether Packs is an approved operator')
    .requiredOption('--collection <address>', 'artist ERC-1155 collection', value => parseAddress(value, '--collection'))
    .requiredOption('--account <address>', 'artist', value => parseAddress(value, '--account'))
    .action(async (opts: Inventory & { account: Address }) => { outputJson({ approved: await packs(opts).isApproved(opts) }); });
  read('durations', 'Read auction and buyback durations in seconds')
    .action(async (opts: Target) => {
      const client = packs(opts);
      const [auctionSeconds, offerSeconds] = await Promise.all([client.duration(opts), client.offerDuration(opts)]);
      outputJson({ auctionSeconds, offerSeconds });
    });
  return cmd;
}

type Listing = Target & { listingId: bigint };
type Pool = Target & { poolId: bigint };
type Edition = Drop & { tokenId: bigint };

export function repacksCommand(): Command {
  const cmd = new Command('repacks').description('List and draw sold-back editions on Sepolia');
  const { read, write, drop, opening } = commands(cmd);
  function listing(command: Command): Command {
    return command.requiredOption('--listing-id <id>', 'listing ID', value => toPositiveInteger(value, '--listing-id'));
  }
  function pool(command: Command): Command {
    return command.requiredOption('--pool-id <id>', 'pool ID', value => toNonNegativeInteger(value, '--pool-id'));
  }
  function edition(command: Command): Command {
    return drop(command).requiredOption('--token-id <id>', 'returned edition ID', value => toNonNegativeInteger(value, '--token-id'));
  }

  read('source', 'Identify the Packs deployment behind this pool')
    .action(async (opts: Target) => { outputJson({ packs: await repacks(opts).packs(opts) }); });
  edition(read('collateral', 'Quote collateral for one edition'))
    .action(async (opts: Edition) => { outputJson({ collateralWei: await repacks(opts).collateral(opts) }); });
  drop(read('pool', 'Resolve a drop or global pool'))
    .option('--global', 'use the shared pool')
    .action(async (opts: Drop & { global?: boolean }) => {
      outputJson({ poolId: await repacks(opts).poolId({ ...opts, global: opts.global === true }) });
    });
  pool(read('stock', 'Inspect the current price, pending draw and tier counts'))
    .option('--slot <index>', 'also look up a listing by zero-based slot', value => toNonNegativeInteger(value, '--slot'))
    .action(async (opts: Pool & { slot?: bigint }) => {
      const client = repacks(opts);
      const [priceWei, pending, stock, listingId] = await Promise.all([
        client.price(opts), client.pending(opts), client.stock(opts),
        opts.slot === undefined ? undefined : client.listingAt({ ...opts, slot: opts.slot }),
      ]);
      outputJson({ priceWei, pending, stock, listingId });
    });
  listing(read('listing', 'Inspect a listed edition'))
    .action(async (opts: Listing) => { outputJson(await repacks(opts).getListing(opts)); });
  opening(read('opening', 'Inspect a repack opening and offer'))
    .action(async (opts: Opening) => { outputJson(await repacks(opts).getOpening(opts)); });
  read('credits', 'Read withdrawable ETH for an account')
    .requiredOption('--account <address>', 'credit holder', value => parseAddress(value, '--account'))
    .action(async (opts: Target & { account: Address }) => { outputJson({ creditsWei: await repacks(opts).credits(opts) }); });

  edition(write('list', 'Supply one sold-back edition and deposit exact collateral'))
    .option('--global', 'list in the shared pool')
    .requiredOption('--collateral-wei <wei>', 'exact collateral in wei', value => toNonNegativeInteger(value, '--collateral-wei'))
    .action(async (opts: Edition & { global?: boolean; collateralWei: bigint }) => {
      transaction(await repacks(opts, true).list({
        contract: opts.contract, dropId: opts.dropId, tokenId: opts.tokenId,
        global: opts.global === true, collateral: opts.collateralWei,
      }));
    });
  listing(write('delist', 'Remove an available edition and recover collateral as credit'))
    .action(async (opts: Listing) => { transaction(await repacks(opts, true).delist(opts)); });
  pool(write('buy', 'Deposit the pool price and request a draw'))
    .requiredOption('--price-wei <wei>', 'exact purchase price in wei', value => toPositiveInteger(value, '--price-wei'))
    .option('--collector <address>', 'give the draw and its offer to this account', value => parseAddress(value, '--collector'))
    .action(async (opts: Pool & { priceWei: bigint; collector?: Address }) => {
      const params = { contract: opts.contract, poolId: opts.poolId, price: opts.priceWei };
      const client = repacks(opts, true);
      transaction(opts.collector === undefined ? await client.buy(params) : await client.buyFor({ ...params, collector: opts.collector }));
    });
  opening(write('reveal', 'Reveal a repack after the draw block'))
    .action(async (opts: Opening) => { transaction(await repacks(opts, true).reveal(opts)); });
  opening(write('keep', 'Take the revealed edition'))
    .action(async (opts: Opening) => { transaction(await repacks(opts, true).keep(opts)); });
  opening(write('sell-back', 'Accept the offer and return the edition'))
    .action(async (opts: Opening) => { transaction(await repacks(opts, true).sellBack(opts)); });
  opening(write('expire', 'Credit the artist after the offer expires'))
    .action(async (opts: Opening) => { transaction(await repacks(opts, true).expire(opts)); });
  write('withdraw', 'Withdraw all ETH credited to the connected account')
    .action(async (opts: Target) => { transaction(await repacks(opts, true).withdraw(opts)); });
  return cmd;
}
