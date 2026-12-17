import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { Command, Option } from 'commander';
import { formatUnits } from 'viem';
import { createRareClient, type DomainRegistrationQuote } from '@rareprotocol/rare-sdk';
import { DEFAULT_RARE_API_BASE_URL } from '@rareprotocol/rare-sdk/data-access';
import { getConfiguredAccountAddress, getPublicClient, tryGetWalletClient } from '../client.js';
import { getActiveChain } from '../config.js';
import { isJsonMode, log, output } from '../output.js';
import { runWithPaymentApprovalConsent } from './approval-consent.js';
import { domainSettlement, parseCartAddress, parseCartAmount, unwrapCartCliResult } from './cart-core.js';
import { addChainOptions, type ChainOptions } from './options.js';
import { parseCommerceUuid } from './print-input-core.js';

type DomainOptions = ChainOptions & {
  apiUrl?: string;
  terms: string;
  recipient?: string;
  renew?: boolean;
};

type RegistrationOptions = DomainOptions & {
  idempotencyKey?: string;
  expectedPayment?: string;
  yes?: boolean;
};

export function cartDomainsCommand(): Command {
  return new Command('domains')
    .description('Quote, register and renew SuperRare domains through Cart')
    .addCommand(domainQuoteCommand())
    .addCommand(domainPurchaseCommand('register'))
    .addCommand(domainPurchaseCommand('renew'));
}

function domainCommand(name: string): Command {
  return addChainOptions(new Command(name))
    .addOption(new Option('--api-url <url>', 'Rare API base URL').default(DEFAULT_RARE_API_BASE_URL).env('RARE_API_URL'))
    .argument('<label>', 'domain label without the suffix')
    .addOption(new Option('--terms <count>', 'number of prepaid lease terms').choices(['1', '2', '3']).default('1'))
    .option('--recipient <address>', 'domain holder (defaults to the configured wallet)');
}

function domainQuoteCommand(): Command {
  return domainCommand('quote')
    .description('Get a Cart domain quote')
    .option('--renew', 'quote a renewal for the current holder')
    .action(async (label: string, options: DomainOptions): Promise<void> => {
      const chain = getActiveChain(options.chain, options.chainId);
      const recipient = unwrapCartCliResult(parseCartAddress(options.recipient, '--recipient')) ??
        getConfiguredAccountAddress(chain);
      if (recipient === undefined) {
        throw new Error('rare cart domains quote requires --recipient or a configured wallet.');
      }
      const rare = createRareClient({ publicClient: getPublicClient(chain), apiBaseUrl: options.apiUrl });
      const quote = await rare.cart.domains.quote({ label, terms: Number(options.terms), recipient, operation: options.renew ? 'renew' : 'register' });
      output(quote, () => { printDomainQuote(quote); });
    });
}

function domainPurchaseCommand(operation: 'register' | 'renew'): Command {
  const commandName = `rare cart domains ${operation}`;
  const verb = operation === 'renew' ? 'Renew' : 'Register';
  return domainCommand(operation)
    .description(`${verb} a SuperRare domain with your wallet`)
    .option('--expected-payment <amount>', 'require this exact USDC quote before submitting')
    .option('--idempotency-key <uuid>', 'reuse a previous checkout attempt UUID v4')
    .option('--yes', 'accept the quote and approve USDC if needed')
    .action(async (label: string, options: RegistrationOptions): Promise<void> => {
      if (options.yes !== true && (isJsonMode() || !process.stdin.isTTY)) {
        throw new Error(`${commandName} requires --yes in JSON or non-interactive mode.`);
      }
      const configuredRecipient = unwrapCartCliResult(parseCartAddress(options.recipient, '--recipient'));
      const expectedPayment = options.expectedPayment === undefined
        ? undefined
        : unwrapCartCliResult(parseCartAmount(options.expectedPayment, 6, '--expected-payment'));
      const idempotencyKey = options.idempotencyKey === undefined ? randomUUID() : parseCommerceUuid(options.idempotencyKey);
      const chain = getActiveChain(options.chain, options.chainId);
      const wallet = tryGetWalletClient(chain);
      if (wallet === null) {
        throw new Error(`Configure a wallet for "${chain}" before domain checkout.`);
      }
      const rare = createRareClient({
        publicClient: getPublicClient(chain),
        walletClient: wallet.client,
        account: wallet.account.address,
        apiBaseUrl: options.apiUrl,
      });
      const quote = await rare.cart.domains.quote({
        label,
        terms: Number(options.terms),
        operation,
        recipient: configuredRecipient ?? wallet.account.address,
      });
      if (expectedPayment !== undefined && BigInt(quote.paymentAmount) !== expectedPayment) {
        throw new Error(`The quote is ${formatUnits(BigInt(quote.paymentAmount), 6)} USDC. Review the price and try again.`);
      }
      if (options.yes !== true) {
        printDomainQuote(quote);
        await confirmDomainQuote(verb);
      }
      log(`${verb} attempt: ${idempotencyKey}`);
      const purchase = async (autoApprove: boolean): ReturnType<typeof rare.cart.domains.register> =>
        rare.cart.domains[operation]({
          quote, idempotencyKey, autoApprove,
          onSubmitted: (hash) => { log(`Submitted transaction: ${hash}`); },
        });
      const result = await runWithPaymentApprovalConsent({
        commandName,
        approvalMessage: `USDC approval is required to ${operation} this domain.`,
        runWithoutApproval: async () => purchase(options.yes === true),
        runWithApproval: async () => purchase(true),
      });
      if (result === undefined) return;
      const settlement = domainSettlement(result);
      output({
        requestedOperation: settlement.requestedOperation,
        operation: settlement.operation,
        label: result.label,
        registry: result.registry,
        tokenId: result.tokenId,
        terms: result.terms,
        recipient: result.recipient,
        txHash: result.receipt.transactionHash,
        blockNumber: result.receipt.blockNumber.toString(),
        approvalTxHash: result.approvalTxHash ?? null,
        orderId: result.orderId,
        expiresAt: result.expiresAt,
        idempotencyKey,
      }, () => {
        console.log(`${settlement.title} ${result.label} for ${result.recipient}`);
        console.log(`  Expires: ${result.expiresAt}`);
        console.log(`  Token ID: ${result.tokenId}`);
        if (result.approvalTxHash !== undefined) console.log(`  USDC approval: ${result.approvalTxHash}`);
        console.log(`  Transaction: ${result.receipt.transactionHash}`);
        console.log(`  Order: ${result.orderId}`);
      });
    });
}

function printDomainQuote(quote: DomainRegistrationQuote): void {
  console.log(`${quote.operation === 'renew' ? 'Domain renewal' : 'Domain registration'}: ${quote.label}`);
  console.log(`  Chain: ${quote.chainId}`);
  console.log(`  Recipient: ${quote.recipient}`);
  console.log(`  Terms: ${quote.terms}`);
  console.log(`  Price: ${formatUnits(BigInt(quote.paymentAmount), 6)} USDC`);
  console.log(`  Currency contract: ${quote.paymentCurrency}`);
  console.log(`  Registry: ${quote.registry}`);
  console.log(`  Token ID: ${quote.tokenId}`);
}

async function confirmDomainQuote(verb: string): Promise<void> {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await readline.question(`${verb} with this quote? [y/N] `)).trim().toLowerCase();
    if (answer !== 'y' && answer !== 'yes') throw new Error('Aborted.');
  } finally {
    readline.close();
  }
}
