import { describe, it } from 'vitest';
import { purchasePrintJourney } from './helpers/print-purchase.js';

describe('Cart payment through Prodigi sandbox fulfillment', () => {
  it.each(['print-only', 'mixed'] as const)('purchases %s through Cart and verifies fees and Prodigi acceptance', async journey => {
    await purchasePrintJourney(journey);
  }, 600_000);

  it('unlocks a primary-sale print after canceling a scheduled ERC-721 auction', async () => {
    await purchasePrintJourney('claim');
  }, 900_000);

  it.each(['eth', 'usdc'] as const)('pays in %s for an ETH print listing with USDC fees and markup', async currency => {
    await purchasePrintJourney('print-only', currency);
  }, 600_000);

  it('mints a Can Opener edition and sends the generic print to Prodigi from one Cart payment', async () => {
    await purchasePrintJourney('can-opener');
  }, 600_000);

  it.each(['mixed', 'edition-transfer'] as const)('requires both NFT and print for %s', async journey => {
    await purchasePrintJourney(journey, undefined, 'BOTH_REQUIRED');
  }, 600_000);

  it('sells an ERC-1155 mint and print together under one signed Cart root', async () => {
    await purchasePrintJourney('single-root');
  }, 600_000);

  it('lets collectors mint an ERC-1155 alone or add a print to the same checkout', async () => {
    await purchasePrintJourney('can-opener', undefined, 'PRINT_REQUIRES_NFT');
  }, 600_000);

  it('ships a print to a collector who already holds the ERC-1155', async () => {
    await purchasePrintJourney('edition-holder');
  }, 600_000);
});
