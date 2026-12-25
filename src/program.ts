import { uploadsCommand } from './commands/uploads.js';
import { notificationsCommand } from './commands/notifications.js';
import { messagingCommand } from './commands/messaging.js';
import { packsV2Command } from './commands/packs-v2.js';
import { packsCommand, repacksCommand } from './commands/packs.js';
import { dropsCommand } from './commands/drops.js';
import { postsCommand } from './commands/posts.js';
import { favoritesCommand } from './commands/favorites.js';
import { createInterface } from 'node:readline/promises';
import { Command } from 'commander';
import { configureCommand } from './commands/configure.js';
import { auctionCommand } from './commands/auction.js';
import { statusCommand } from './commands/status.js';
import { walletCommand } from './commands/wallet.js';
import { searchCommand } from './commands/search.js';
import { importCommand } from './commands/import.js';
import { offerCommand } from './commands/offer.js';
import { listingCommand } from './commands/listing.js';
import { nftCommand } from './commands/nft.js';
import { collectionCommand } from './commands/collection.js';
import { currenciesCommand } from './commands/currencies.js';
import { liquidEditionCommand } from './commands/liquid-edition.js';
import { bridgeCommand } from './commands/bridge.js';
import { swapCommand } from './commands/swap.js';
import { userCommand } from './commands/user.js';
import { utilsCommand } from './commands/utils.js';
import { ipfsCommand } from './commands/ipfs.js';
import { mcpCommand } from './commands/mcp.js';
import { authCommand } from './commands/auth.js';
import { profileCommand } from './commands/profile.js';
import { cartCommand } from './commands/cart.js';
import { printsCommand } from './commands/prints.js';
import { shippingCommand } from './commands/shipping.js';
import { getConfirmationDecision, type ConfirmationOptions } from './confirmation.js';
import pkg from '../package.json' with { type: 'json' };

export function createRareProgram(): Command {
  const program = new Command();

  program
    .name('rare')
    .description('CLI tool for interacting with the RARE protocol smart contracts')
    .version(pkg.version)
    .option('--json', 'output results as JSON');

  program.hook('preAction', async (_thisCommand, actionCommand) => {
    const decision = confirmationDecision(program, actionCommand);
    if (decision === 'reject-json') {
      throw new Error(`${commandPath(actionCommand).join(' ')} requires --yes when --json is enabled.`);
    }
    if (decision === 'reject-non-interactive') {
      throw new Error(`${commandPath(actionCommand).join(' ')} requires --yes in non-interactive mode.`);
    }
    if (decision === 'prompt') {
      if (await confirmProceed()) {
        return;
      }

      throw new Error('Aborted.');
    }
  });

  program.addCommand(configureCommand());
  program.addCommand(auctionCommand());
  program.addCommand(statusCommand());
  program.addCommand(walletCommand());
  program.addCommand(searchCommand());
  program.addCommand(importCommand());
  program.addCommand(offerCommand());
  program.addCommand(listingCommand());
  program.addCommand(nftCommand());
  program.addCommand(favoritesCommand());
  program.addCommand(postsCommand());
  program.addCommand(messagingCommand());
  program.addCommand(notificationsCommand());
  program.addCommand(dropsCommand());
  program.addCommand(packsCommand());
  program.addCommand(packsV2Command());
  program.addCommand(repacksCommand());
  program.addCommand(collectionCommand());
  program.addCommand(currenciesCommand());
  program.addCommand(liquidEditionCommand());
  program.addCommand(bridgeCommand());
  program.addCommand(swapCommand());
  program.addCommand(userCommand());
  program.addCommand(utilsCommand());
  program.addCommand(ipfsCommand());
  program.addCommand(mcpCommand());
  program.addCommand(authCommand());
  program.addCommand(profileCommand());
  program.addCommand(uploadsCommand());
  program.addCommand(cartCommand());
  program.addCommand(printsCommand());
  program.addCommand(shippingCommand());

  return program;
}

function confirmationDecision(program: Command, command: Command): ReturnType<typeof getConfirmationDecision> {
  return getConfirmationDecision({
    commandPath: commandPath(command),
    options: command.opts<ConfirmationOptions>(),
    stdinIsTty: process.stdin.isTTY,
    skipConfirmation: process.env.RARE_SKIP_CONFIRMATION === '1',
    jsonMode: program.opts<{ json?: boolean }>().json === true,
  });
}

export function commandPath(command: Command): string[] {
  return commandPathFrom(command).toReversed();
}

function commandPathFrom(command: Command | null): string[] {
  if (command === null) {
    return [];
  }

  const name = command.name();
  const current = name === '' ? [] : [name];
  return [...current, ...commandPathFrom(command.parent ?? null)];
}

async function confirmProceed(): Promise<boolean> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const normalized = (await rl.question('Proceed? [y/N] ')).trim().toLowerCase();
    return normalized === 'y' || normalized === 'yes';
  } finally {
    rl.close();
  }
}
