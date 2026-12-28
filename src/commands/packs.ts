import { readFile } from 'node:fs/promises';
import { createRareClient, type RareClient } from '@rareprotocol/rare-sdk/client';
import { Command, Option } from 'commander';
import { formatUnits, type Address } from 'viem';
import { z } from 'zod';
import { parseAddress, toNonNegativeInteger, toPositiveInteger } from '../input-core.js';
import { outputJson } from '../output.js';
import type { ChainOptions } from './options.js';
import { getPacksAddress } from '@rareprotocol/rare-sdk/contracts';
import { getPublicClient, tryGetWalletClient } from '../client.js';
import { getActiveChain } from '../config.js';

type Target = ChainOptions & { contract: Address; apiBaseUrl?: string };
type Drop = Target & { dropId: bigint };
type Opening = Target & { openingId: bigint };
type Checkout = Target & { quote: string; relay?: boolean };
type Preview = Target & {
  payer: Address; recipient?: Address; route: 'reserve' | 'collection' | 'global';
  dropId?: bigint; quantity: bigint; input: 'ETH' | 'USDC' | 'RARE';
  credit?: string; amountIn?: string; maxRare?: string; slippageBps?: string;
};

function sepoliaClient(opts: Target, write = false): RareClient {
  const chain = getActiveChain(opts.chain, opts.chainId);
  if (chain !== 'sepolia') throw new Error('Packs are only available on Sepolia.');
  const walletClient = write ? tryGetWalletClient(chain)?.client : undefined;
  if (write && !walletClient) throw new Error('Configure a Sepolia wallet before submitting a Packs transaction.');
  return createRareClient({ publicClient: getPublicClient(chain), walletClient, apiBaseUrl: opts.apiBaseUrl });
}

function transaction({ receipt, ...result }: { receipt?: { blockNumber: bigint }; txHash?: string }): void {
  outputJson({ ...result, blockNumber: receipt?.blockNumber });
}

function commands(cmd: Command): {
  read: (name: string, description: string) => Command;
  write: (name: string, description: string) => Command;
  drop: (command: Command) => Command;
  opening: (command: Command) => Command;
  reservation: (command: Command) => Command;
} {
  function read(name: string, description: string): Command {
    return cmd.command(name).description(description)
      .option('--contract <address>', `${cmd.name()} deployment`, value => parseAddress(value, '--contract'), getPacksAddress('sepolia'))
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

function vault(opts: Target, write = false): RareClient['packs'] {
  return sepoliaClient(opts, write).packs;
}

function api(cmd: Command): Command {
  return cmd.option('--api-base-url <url>', 'Rare API base URL');
}

function ids(value: string): bigint[] {
  return value.split(',').map(id => toPositiveInteger(id, 'opening ID'));
}

function checkout(cmd: Command): Command {
  return cmd.requiredOption('--quote <path>', 'reviewed JSON from packs quote');
}

async function jsonFile(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}

const artwork = z.array(z.array(z.string().min(1)).nonempty()).length(4);
const routes = { reserve: 0, collection: 1, global: 2 } as const;

export function packsCommand(): Command {
  const cmd = new Command('packs').description('$RARE-backed Packs and RePacks on Sepolia (amounts in token base units)');
  const { read, write, drop, opening, reservation } = commands(cmd);
  api(cmd.command('plan').description('Preview settlement, offer locks and $RARE refunds'))
    .requiredOption('--tier-counts <counts>', 'number of works by tier, e.g. 1,1,1,2')
    .requiredOption('--floor-price-rare <amount>', 'floor price per unit in $RARE base units')
    .option('--reserved <count>', 'units reserved (default full supply)')
    .option('--clearing-price-rare <amount>', 'sellout price per unit')
    .option('--deposited-rare <amount>', 'total $RARE deposited')
    .action(async (opts: {
      tierCounts: string; floorPriceRare: string; reserved?: string;
      clearingPriceRare?: string; depositedRare?: string; apiBaseUrl?: string;
    }) => {
      const input = {
        tierCounts: opts.tierCounts.split(',').map(count => Number(toPositiveInteger(count, 'tier count'))),
        floorPriceRare: opts.floorPriceRare,
        reserved: opts.reserved === undefined ? undefined : Number(toNonNegativeInteger(opts.reserved, '--reserved')),
        clearingPriceRare: opts.clearingPriceRare, depositedRare: opts.depositedRare,
      };
      const client = createRareClient({ apiBaseUrl: opts.apiBaseUrl }).packs;
      outputJson(opts.apiBaseUrl === undefined ? client.plan(input) : await client.planViaApi(input));
    });
  write('create-collection', 'Register immutable artwork in an empty ERC-1155 (100 units per Super Rare)')
    .requiredOption('--name <name>', 'collection name')
    .requiredOption('--symbol <symbol>', 'collection symbol')
    .requiredOption('--uris <path>', 'JSON file of four URI arrays in Common, Uncommon, Rare, Super Rare order')
    .action(async (opts: Target & { name: string; symbol: string; uris: string }) => {
      const uris = artwork.parse(await jsonFile(opts.uris));
      transaction(await vault(opts, true).createCollection({
        contract: opts.contract, name: opts.name, symbol: opts.symbol, uris,
      }));
    });
  read('collection', 'Inspect artwork ownership, maximum supply and state (0 Ready, 1 Locked, 2 Sealed)')
    .requiredOption('--collection <address>', 'ERC-1155 address', value => parseAddress(value, '--collection'))
    .action(async (opts: Target & { collection: Address }) => {
      outputJson(await vault(opts).getCollection(opts));
    });
  write('launch', 'Start a Dutch auction for a ready collection as its artist')
    .requiredOption('--collection <address>', 'ERC-1155 address', value => parseAddress(value, '--collection'))
    .requiredOption('--floor-price-rare <amount>', '$RARE base units per pack', value => toPositiveInteger(value, '--floor-price-rare'))
    .option('--starts-at <seconds>', 'Unix seconds or 0 for now', value => toNonNegativeInteger(value, '--starts-at'), 0n)
    .action(async (opts: Target & { collection: Address; floorPriceRare: bigint; startsAt: bigint }) => {
      transaction(await vault(opts, true).createDrop({
        contract: opts.contract, collection: opts.collection, floorPrice: opts.floorPriceRare, startsAt: opts.startsAt,
      }));
    });

  api(read('quote', 'Preview payment, $RARE credit, change, expiry, terms, odds and offers before committing'))
    .requiredOption('--payer <address>', 'payer', value => parseAddress(value, '--payer'))
    .option('--recipient <address>', 'receives artwork, refunds and change (defaults to payer)', value => parseAddress(value, '--recipient'))
    .addOption(new Option('--route <route>', 'purchase route').choices(Object.keys(routes)).makeOptionMandatory())
    .option('--drop-id <id>', 'required for reserve and collection', value => toPositiveInteger(value, '--drop-id'))
    .option('--quantity <count>', 'reservation units', value => toPositiveInteger(value, '--quantity'), 1n)
    .addOption(new Option('--input <token>', 'payment currency').choices(['RARE', 'ETH', 'USDC']).default('RARE'))
    .option('--credit <amount>', 'apply your own $RARE credits in base units')
    .option('--amount-in <amount>', 'exact input in wei or USDC base units')
    .option('--max-rare <amount>', 'total reservation deposit in $RARE base units')
    .option('--slippage-bps <bps>', 'swap tolerance in basis points')
    .action(async (opts: Preview) => {
      if (opts.route === 'global' && opts.dropId !== undefined) throw new Error('Omit --drop-id for global repacks.');
      if (opts.route !== 'global' && opts.dropId === undefined) throw new Error('This route requires --drop-id.');
      const quote = await vault(opts).quote({
        contract: opts.contract, payer: opts.payer, recipient: opts.recipient, route: routes[opts.route],
        dropId: String(opts.dropId ?? 0n), quantity: String(opts.quantity), input: opts.input,
        credit: opts.credit, amountIn: opts.amountIn, maxRare: opts.maxRare,
        slippageBps: opts.slippageBps === undefined ? undefined : Number(toNonNegativeInteger(opts.slippageBps, '--slippage-bps')),
      });
      const rare = (amount: string): string => `${formatUnits(BigInt(amount), 18)} $RARE`;
      outputJson({
        review: {
          route: opts.route,
          inputCost: `${formatUnits(BigInt(quote.order.amountIn), opts.input === 'USDC' ? 6 : 18)} ${opts.input === 'RARE' ? '$RARE' : opts.input}`,
          recipient: quote.order.recipient, quantity: quote.order.quantity, creditApplied: rare(quote.order.credit),
          total: rare(quote.order.maxRare), unitPrice: rare(quote.unitPriceRare),
          minimumReceived: rare(quote.order.minOut), expectedChange: rare(quote.change),
          priceImpact: `${formatUnits(BigInt(quote.priceImpactBps), 2)}%`,
          expiresAt: new Date(Number(quote.order.deadline) * 1000).toISOString(),
          offers: quote.odds.map(row => ({
            dropId: row.dropId, tier: ['Common', 'Uncommon', 'Rare', 'Super Rare'][row.tier],
            odds: `${row.copies}/${row.total}`, offer: rare(row.offer), capped: row.original !== row.offer,
          })),
        },
        ...quote,
      });
    });
  checkout(write('approve', 'Approve the quoted ERC-20 input if needed (no purchase)'))
    .action(async (opts: Checkout) => {
      const { order } = vault(opts).parseQuote({ contract: opts.contract, quote: await jsonFile(opts.quote) });
      transaction(await vault(opts, true).approve({ contract: opts.contract, order }));
    });
  api(checkout(write('buy', 'Commit a reviewed quote, attaching ETH for native purchases')))
    .option('--relay', 'sign an ERC-20 order and submit via the API')
    .action(async (opts: Checkout) => {
      const { order } = vault(opts).parseQuote({ contract: opts.contract, quote: await jsonFile(opts.quote) });
      const client = vault(opts, true);
      const request = { contract: opts.contract, order };
      transaction(opts.relay ? await client.relay(request) : await client.buy(request));
    });
  drop(write('settle', 'Mint filled hundreds or unlock an unfunded collection'))
    .action(async (opts: Drop) => { transaction(await vault(opts, true).settle(opts)); });
  reservation(write('claim', 'Claim packs, request filled draws and credit the recipient’s $RARE refund'))
    .action(async (opts: Target & { reservationId: bigint }) => { transaction(await vault(opts, true).claim(opts)); });
  reservation(read('recover-claim', 'Recover a claim’s opening range and refund from its receipt'))
    .requiredOption('--tx-hash <hash>', 'original claim transaction')
    .action(async (opts: Target & { reservationId: bigint; txHash: `0x${string}` }) => {
      transaction(await vault(opts).recoverClaim(opts));
    });
  write('decide', 'Keep or sell up to 50 distinct openings in one transaction')
    .option('--keep <ids>', 'comma-separated opening IDs, including expired keeps', ids, [])
    .option('--sell <ids>', 'comma-separated opening IDs with live offers', ids, [])
    .action(async (opts: Target & { keep: bigint[]; sell: bigint[] }) => {
      transaction(await vault(opts, true).decide({ contract: opts.contract, keepIds: opts.keep, sellIds: opts.sell }));
    });
  opening(write('expire', 'Release an expired offer, preserving the collector’s keep'))
    .action(async (opts: Opening) => { transaction(await vault(opts, true).expire(opts)); });
  write('withdraw', 'Withdraw all $RARE credits for the connected wallet')
    .action(async (opts: Target) => { transaction(await vault(opts, true).withdraw(opts)); });
  drop(read('status', 'Inspect a drop and its collection'))
    .action(async (opts: Drop) => {
      const client = vault(opts);
      const [info, currentPrice, pendingPrimary] = await Promise.all([
        client.getDrop(opts), client.currentPrice(opts), client.pendingPrimary(opts),
      ]);
      outputJson({ ...info, currentPrice, pendingPrimary });
    });
  reservation(read('reservation', 'Inspect a reservation'))
    .action(async (opts: Target & { reservationId: bigint }) => { outputJson(await vault(opts).getReservation(opts)); });
  opening(read('opening', 'Inspect a draw, its deadline and $RARE offer'))
    .option('--wait', 'wait for automatic allocation without submitting a transaction')
    .action(async (opts: Opening & { wait?: boolean }) => {
      const client = vault(opts);
      const result = opts.wait ? await client.waitForReveal(opts) : await client.getOpening(opts);
      if (result.tokenId === 0n) {
        outputJson({ ...result, openingId: opts.openingId });
        return;
      }
      const works = await client.works({ contract: opts.contract, dropId: result.dropId });
      const work = works.find(item => item.tokenId === result.tokenId);
      if (!work) throw new Error('Unknown artwork in the settled opening.');
      outputJson({ ...result, openingId: opts.openingId, tier: work.tier });
    });
  read('credits', 'Read withdrawable $RARE')
    .requiredOption('--account <address>', 'credit holder', value => parseAddress(value, '--account'))
    .action(async (opts: Target & { account: Address }) => { outputJson({ creditsRare: await vault(opts).credits(opts) }); });
  api(opening(read('progress', 'Read confirmation progress without exposing a pending assignment')))
    .option('--payment <hash>', 'original buy or claim transaction hash')
    .action(async (opts: Opening & { payment?: `0x${string}` }) => {
      outputJson(await vault(opts).progress({ contract: opts.contract, openingId: String(opts.openingId), payment: opts.payment }));
    });
  api(read('market', 'Preview price, odds, offers and wallet remainder without a quote'))
    .option('--drop-id <id>', 'omit for the global market', value => toPositiveInteger(value, '--drop-id'), 0n)
    .option('--auction', 'preview a primary reservation')
    .option('--quantity <count>', 'reservation units', value => toPositiveInteger(value, '--quantity'), 1n)
    .addOption(new Option('--input <token>', 'payment currency').choices(['RARE', 'ETH', 'USDC']).default('RARE'))
    .option('--credit <amount>', 'apply your own $RARE credits in base units')
    .option('--payer <address>', 'required to preview credit', value => parseAddress(value, '--payer'))
    .action(async (opts: Drop & { auction?: boolean; quantity: bigint; input: Preview['input']; credit?: string; payer?: Address }) => {
      outputJson(await vault(opts).market({
        contract: opts.contract, dropId: String(opts.dropId), auction: opts.auction, quantity: String(opts.quantity),
        input: opts.input, credit: opts.credit, payer: opts.payer,
      }));
    });
  read('inventory', 'Audit physical on-chain custody. Use market for live odds')
    .option('--drop-id <id>', 'omit for global stock', value => toPositiveInteger(value, '--drop-id'), 0n)
    .action(async (opts: Drop) => {
      const client = vault(opts);
      const drops = opts.dropId !== 0n ? [opts.dropId] : Array.from({ length: Number(await client.dropCount(opts)) }, (_, i) => BigInt(i + 1));
      const rows = await Promise.all(drops.map(async dropId => client.works({ ...opts, dropId })));
      const pending = await client.repackCount(opts);
      outputJson({ works: rows.flat(), pending, available: pending === 0n ? await client.available(opts) : undefined });
    });
  read('ledger', 'Read $RARE liabilities, free reserve, addresses and timing')
    .action(async (opts: Target) => {
      const client = vault(opts);
      const [rare, usdc, treasury, adapter, duration, offerDuration, cashFloor, freeCash, escrow, refunds,
        locked, totalCredits, pendingArtist, operator, repackCount, openingCount] = await Promise.all([
        client.rare(opts), client.usdc(opts), client.treasury(opts), client.adapter(opts),
        client.duration(opts), client.offerDuration(opts), client.cashFloor(opts), client.freeCash(opts),
        client.escrow(opts), client.refunds(opts), client.locked(opts), client.totalCredits(opts),
        client.pendingArtist(opts), client.operator(opts), client.repackCount(opts), client.openingCount(opts),
      ]);
      outputJson({ rare, usdc, treasury, adapter, duration, offerDuration, cashFloor, freeCash, escrow, refunds,
        locked, totalCredits, pendingArtist, operator, repackCount, openingCount });
    });
  return cmd;
}
