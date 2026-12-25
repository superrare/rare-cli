export type ConfirmationOptions = {
  yes?: boolean;
  quoteOnly?: boolean;
  preview?: boolean;
};

export type ConfirmationDecision = 'skip' | 'prompt' | 'reject-json' | 'reject-non-interactive';

const confirmationRequiredCommands = new Set([
  'rare packs-v2 approve',
  'rare packs-v2 create',
  'rare packs-v2 buy',
  'rare packs-v2 settle',
  'rare packs-v2 claim',
  'rare packs-v2 open',
  'rare packs-v2 reveal',
  'rare packs-v2 keep',
  'rare packs-v2 sell-back',
  'rare packs-v2 expire',
  'rare packs-v2 activate',
  'rare packs-v2 withdraw',
  'rare packs approve',
  'rare packs create',
  'rare packs reserve',
  'rare packs settle',
  'rare packs claim',
  'rare packs open',
  'rare packs reveal',
  'rare packs expire',
  'rare packs keep',
  'rare packs sell-back',
  'rare packs reclaim-unsold',
  'rare packs release-returned',
  'rare packs set-repacker',
  'rare packs withdraw',
  'rare repacks list',
  'rare repacks delist',
  'rare repacks buy',
  'rare repacks reveal',
  'rare repacks keep',
  'rare repacks sell-back',
  'rare repacks expire',
  'rare repacks withdraw',
  'rare swap swap',
  'rare swap tokens',
  'rare cart listing create',
  'rare cart listing set-bundle',
  'rare cart listing cancel',
  'rare cart listing cancel-root',
  'rare cart listing invalidate-nonce',
  'rare cart checkout',
  'rare cart swap',
  'rare prints listing publish',
]);

export function getConfirmationDecision(params: {
  commandPath: readonly string[];
  options: ConfirmationOptions;
  stdinIsTty: boolean;
  skipConfirmation: boolean;
  jsonMode: boolean;
}): ConfirmationDecision {
  if (params.options.yes === true || params.options.quoteOnly === true || params.options.preview === true) {
    return 'skip';
  }
  if (!requiresExplicitConfirmation(params.commandPath)) {
    return 'skip';
  }
  if (params.skipConfirmation) {
    return 'skip';
  }
  if (params.jsonMode) {
    return 'reject-json';
  }
  if (!params.stdinIsTty) {
    return 'reject-non-interactive';
  }

  return 'prompt';
}

export function requiresExplicitConfirmation(commandPath: readonly string[]): boolean {
  return confirmationRequiredCommands.has(commandPath.join(' '));
}
