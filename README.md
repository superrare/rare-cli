# RARE Protocol CLI

Command-line tool for the [RARE Protocol](https://studio.superrare.com) on Ethereum. Deploy NFT contracts, mint tokens, run auctions, create offers and listings, and search the network — all from your terminal.

## Install

Requires Node.js 22+.

```bash
npm install -g @rareprotocol/rare-cli
```

This makes the `rare` command available globally.

Verify installation:

```bash
rare --help
```

See [CHANGELOG.md](./CHANGELOG.md) for release notes and migration guidance.
For generated CLI reference maps, see [rare-cli-commands.md](./rare-cli-commands.md) and [rare-cli-mcp-tools.md](./rare-cli-mcp-tools.md). The SDK and its API reference are maintained in the [rare-sdk repository](https://github.com/superrare/rare-sdk#readme).

## Getting Started

All examples below assume you installed the CLI globally and are running `rare` directly.

### 1. Configure a wallet

Import an existing private key:

```bash
rare configure --chain sepolia --private-key 0xYourPrivateKeyHere
```

> **Security note:** Your private key is stored in plaintext at `~/.rare/config.json`. Keep this file secure and never commit it to version control.

Or store the private key in 1Password and configure rare with a secret reference:

```bash
rare configure --chain sepolia --private-key-ref op://Private/rare-sepolia/private-key
```

The CLI runs `op read` once during configuration to derive and store the public wallet address. Later, it resolves the 1Password secret only when viem signs a message or transaction. The plaintext private key is never written to `~/.rare/config.json`.

Or generate a new wallet:

```bash
rare wallet generate --save
```

If you skip this step, the CLI auto-generates a wallet on first use.

Check your address anytime:

```bash
rare wallet address
```

### 2. Set an RPC endpoint (recommended)

Public RPC endpoints are rate-limited and unreliable. Use your own:

```bash
rare configure --chain sepolia --rpc-url https://your-rpc-endpoint.com
```

You can set both at once:

```bash
rare configure --chain sepolia --private-key 0x... --rpc-url https://your-rpc-endpoint.com
# or, without storing the key in plaintext:
rare configure --chain sepolia --private-key-ref op://Private/rare-sepolia/private-key --rpc-url https://your-rpc-endpoint.com
```

### 3. View your config

```bash
rare configure --show
```

Private keys are masked in the output. Configured account addresses are shown.

### 4. Configure Uniswap fallback routes (optional)

`rare swap buy-token` and `rare swap sell-token` can fall back to the hosted Uniswap API when `--route auto` cannot build a local route, or when you force `--route uniswap`. Those routes require a Uniswap API key in rare's per-chain wallet config:

```bash
rare configure --chain sepolia --uniswap-api-key your-uniswap-api-key
```

You can store the API key in 1Password instead:

```bash
rare configure --chain sepolia --uniswap-api-key-ref op://Private/uniswap/api-key
```

The CLI verifies the 1Password reference during configuration, then resolves it only if a hosted Uniswap route is actually needed. Normal user workflows do not read Uniswap keys from `.env` files.

## Usage

Most chain-aware commands accept `--chain` or `--chain-id` to select a network. Defaults to the configured default chain, or `sepolia` when no default is configured.

Supported chains: `mainnet`, `sepolia`, `base`, `base-sepolia`

Feature deployment varies by chain. Batch listing, batch offer, batch auction, RareMinter release, Liquid Edition, and swap flows are currently available on `mainnet` and `sepolia`.

### Sepolia Packs V2

Use `packs-v2` for new RARE-backed auctions and repacks. Keep the original `packs` and `repacks` commands and deployment addresses for V1 claims. These deployments have separate balances and approvals. Use dedicated Sepolia wallets, verify the V2 vault address in `$VAULT` and configure the default chain as Sepolia. Set `$API` to the Rare API base URL serving `/v1/packs/v2`. An existing `RARE_API_BASE_URL` environment variable takes precedence.

The [Sepolia V2 pilot](https://sepolia.etherscan.io/address/0x60ed115f23d9a09ade210c40f2db1e27aa60a40f) uses a single vault. Check timing, addresses and balances before use.

```sh
export VAULT=0x60ed115f23d9a09ade210c40f2db1e27aa60a40f
rare packs-v2 ledger --chain sepolia --contract "$VAULT"
```

All quantities and settlement amounts are integers. RARE uses 18 decimals, USDC uses 6, and ETH inputs use wei. USD values can change independently of reserve coverage. Direct RARE purchases skip routing. ETH and USDC swap into RARE during purchase. The payer receives excess RARE immediately and can claim any auction refund in RARE, including when a drop is fully refunded. There is no reverse swap.

#### Artist

Each unique Super Rare adds 100 units of maximum supply. Place four arrays of distinct metadata URIs in `works.json`, ordered Common, Uncommon, Rare and Super Rare. For a 200-unit auction use a shape like `[["ipfs://…/1"],["ipfs://…/2"],["ipfs://…/3"],["ipfs://…/4","ipfs://…/5"]]` with real artwork URIs. Each funded auction issues its own sealed ERC-1155 at settlement. Only complete hundreds are minted. No clone is issued below 100 reservations.

```sh
rare packs-v2 plan --tier-counts 1,1,1,2 --floor-price-rare 1000000000000000 \
  --reserved 101 --deposited-rare 505000000000000000
rare packs-v2 create --contract "$VAULT" --name "Editions" --symbol ED \
  --uris works.json --floor-price-rare 1000000000000000 --yes
rare packs-v2 status --contract "$VAULT" --drop-id "$DROP"
```

`plan` works offline. Add `--api-base-url "$API"` to cross-check the API calculation. In this example the 101 deposits total 0.505 RARE. At expiry 100 fill at 0.001 RARE. Refunds total 0.405 RARE and the primary offers lock 0.08 RARE.

#### Collector

Save the quote in a trusted file, review it, then use that same file for approval and purchase. `--max-rare` sets the **total reservation deposit**, divisible by quantity. The order binds the payer, recipient, currency, exact input, minimum output, deposit or price, route, terms, nonce, vault, chain and deadline. The `review` section shows the human-readable amounts. Verify `order.amountIn`, `order.maxRare`, `order.minOut`, `change`, `priceImpactBps`, `order.deadline` (Unix seconds), `refundTerms`, `odds` and `windowSeconds`. Primary offers are estimates until clearing. Repacks lock their maximum offer when paid.

```sh
rare --json packs-v2 quote --contract "$VAULT" --api-base-url "$API" --payer "$PAYER" \
  --route reserve --drop-id "$DROP" --quantity 101 --input RARE \
  --max-rare 505000000000000000 > order.json
cat order.json
rare packs-v2 approve --contract "$VAULT" --quote order.json --yes
rare packs-v2 buy --contract "$VAULT" --quote order.json --yes
```

For USDC or ETH, switch `--input` and optionally set an exact `--amount-in`. Otherwise the API estimates an input. For ETH, skip approval and submit the payable `buy` directly. For ERC-20 payments, `buy --relay --api-base-url "$API"` signs an order for the API to submit. Approval alone authorizes no draw. A stale quote requires a new review. If a submission times out, check the receipt and payer nonce before retrying.

After sellout or expiry, anyone can settle. The payer claims using the purchase result’s `id`. The recipient opens the filled units. Wait until the current block exceeds `drawBlock` before revealing.

```sh
rare packs-v2 settle --contract "$VAULT" --drop-id "$DROP" --yes
rare packs-v2 claim --contract "$VAULT" --reservation-id "$RESERVATION" --yes
rare packs-v2 open --contract "$VAULT" --drop-id "$DROP" --yes
rare packs-v2 reveal --contract "$VAULT" --opening-id "$OPENING" --relay --api-base-url "$API" --yes
rare packs-v2 opening --contract "$VAULT" --opening-id "$OPENING"
rare packs-v2 keep --contract "$VAULT" --opening-id "$OPENING" --yes
```

Use `sell-back` instead of `keep` before expiry to credit the displayed RARE offer. After expiry anyone can release the lock with `expire`, and the collector can still keep the artwork. Omit `--relay` for permissionless direct reveal if the API stops. Never buy again to retry a reveal. Future block hashes and the delayed fallback can be biased. This pilot is for testnet only. Primary `open`, direct `reveal` and `sell-back` support `--quantity` up to 50 using consecutive opening IDs.

#### RePacks and balances

Use the same quote, approve and buy steps with `--route collection --drop-id "$DROP"` or `--route global`. Omit the reservation deposit and quantity. The purchase result’s `id` is already an opening ID. Continue with reveal and one decision. The routes share returned copies. Inventory reason codes are 0 available, 1 empty, 2 pending draw, 3 insufficient coverage and 4 no offer above price. After a pending draw resolves, anyone can run `activate --drop-id "$DROP" --token-id "$TOKEN"` on staged returns.

```sh
rare packs-v2 inventory --contract "$VAULT" --drop-id "$DROP"
rare packs-v2 inventory --contract "$VAULT"
rare packs-v2 ledger --contract "$VAULT"
rare packs-v2 credits --contract "$VAULT" --account "$PAYER"
rare packs-v2 withdraw --contract "$VAULT" --yes
```

Artists receive 10% and the platform receives 5% on primary and repack sales. Each wallet withdraws its own RARE credits. `ledger` reports reserve cash separately from escrow, refunds, offer locks, pending artist payments and credits.

#### Live Sepolia test

Run `npm run test:packs-v2:e2e` on a dedicated fresh deployment. Set `PACKS_V2_ADDRESS`, `PACKS_V2_API_URL`, `PACKS_V2_RPC_URL`, a new local `PACKS_V2_JOURNAL` path outside version control and two distinct 0x-prefixed test keys in `PACKS_V2_ARTIST_KEY` and `PACKS_V2_COLLECTOR_KEY`. Use a separate treasury and API relayer. Fund both wallets for gas, plus 1 RARE, 0.1 USDC and 0.00004 ETH for collector payments. This test uses the deployed Sepolia swap route. It expects sufficient liquidity for excess RARE output.

The test creates two collections, reserves 101 of 200 and 100 of 100, claims refunds, keeps and sells editions, returns all 100 copies from the first drop, buys both repack routes and reconciles token balances, shares, locks and withdrawals. Rerun with the same journal and wallets to reuse confirmed steps. If a write is marked pending, reconcile its receipt and CLI output before editing the journal. Never clear an uncertain payment just to retry.

### Legacy Sepolia Packs and RePacks (V1)

This prototype uses native Sepolia ETH and future block hashes for test draws. Use dedicated test wallets. Set the CLI default chain to Sepolia or pass `--chain sepolia` on each on-chain command. Supply the intended deployment with `--contract`. The examples use `$PACKS` for the auction and `$REPACKS` for the resale pool. Check both addresses before granting access. Non-interactive writes require `--yes`. In JSON output, on-chain quantities and IDs are decimal strings.

The [Sepolia deployment manifest](https://github.com/superrare/pack-protocol/blob/main/deployments/sepolia.json) records the addresses and deployment transactions. This instance uses a three-minute auction and fifteen-minute offers.

```sh
export PACKS=0x0f3dd1c2ebb9285912d9386dc91366c4c4225e08
export REPACKS=0x159d1ba20e286d567311143635da14db6e66f63d
```

**Artist inventory.** Preview the editions to mint, in Common, Uncommon, Rare and Super Rare order. The example plans 200 packs, sells 100 at the floor and refunds one reservation unit. Omit `--reserved` to model a sellout or add `--clearing-price-wei` for a higher sellout price. Planning runs locally unless you pass `--api-base-url` to check the same plan against a Rare API deployment.

```bash
rare packs plan --tier-counts 1,1,1,2 --floor-price-wei 10000000000 --reserved 101
```

Use `rare collection deploy erc1155` and `rare collection erc1155 create-token` to create the five token types with the exact maximum supplies returned in `tiers[].editions` (160, 30, 8, 1, 1). Mint all copies to the artist with `rare collection erc1155 mint-batch`. Substitute the actual collection address and token IDs below. Approval covers **all tokens in that collection**. Revoke it once the inventory is in escrow.

```bash
rare packs approve --contract "$PACKS" --collection "$COLLECTION" --yes
rare packs create --contract "$PACKS" --collection "$COLLECTION" \
  --common 1 --uncommon 2 --rare 3 --super-rare 4,5 \
  --floor-price-wei 10000000000 --starts-at 0 --yes
rare packs approve --contract "$PACKS" --collection "$COLLECTION" --revoke --yes
```

**Collector.** Use the returned `dropId` as `$DROP`. The deposit is the quantity times your maximum price per pack. Anyone can settle after sellout or the deadline. Claim with the paying wallet and the returned `reservationId`. Open one pack at a time and wait until the chain passes `drawBlock` before revealing the returned `openingId`.

```bash
rare packs price --contract "$PACKS" --drop-id "$DROP"
rare packs reserve --contract "$PACKS" --drop-id "$DROP" --quantity 101 --max-price-wei 50000000000 --yes
rare packs settle --contract "$PACKS" --drop-id "$DROP" --yes
rare packs claim --contract "$PACKS" --reservation-id "$RESERVATION" --yes
rare packs open --contract "$PACKS" --drop-id "$DROP" --yes
rare packs reveal --contract "$PACKS" --opening-id "$OPENING" --yes
rare packs keep --contract "$PACKS" --opening-id "$OPENING" --yes
```

Use `sell-back` in place of `keep` to accept the offer before expiry. If a stale draw returns a new `drawBlock`, wait and reveal the same opening again. `packs inventory` shows the first pending opening. Anyone can use `expire` after an offer lapses to credit the artist. The collector can still keep the edition. Artists can use `reclaim-unsold` after a partial sale. Both wallets use `packs withdraw` to pull their full credits.

**RePacks.** The artist can transfer sold-back copies with `packs release-returned`, or grant a repacker access to returned editions across their drops. Quote the exact collateral before listing. Use `--global` on both `list` and `pool` for the shared pool.

```bash
rare packs set-repacker --contract "$PACKS" --repacker "$REPACKS" --yes
rare repacks collateral --contract "$REPACKS" --drop-id "$DROP" --token-id "$TOKEN"
rare repacks list --contract "$REPACKS" --drop-id "$DROP" --token-id "$TOKEN" --collateral-wei "$COLLATERAL" --yes
rare repacks pool --contract "$REPACKS" --drop-id "$DROP"
rare repacks stock --contract "$REPACKS" --pool-id "$POOL"
rare repacks buy --contract "$REPACKS" --pool-id "$POOL" --price-wei "$PRICE" --yes
```

Pass `--collector` to `repacks buy` to give the draw and its offer to someone else. Collectors use `repacks reveal`, then `repacks keep` or `repacks sell-back` with the new opening ID. Use `repacks withdraw` for separate pool credits. Artists can `repacks delist` available inventory and use `packs set-repacker --revoke` to stop new allocations.

**Live test.** Run `npm run test:packs:e2e` with `TEST_RPC_URL`, one dedicated funded key each in `E2E_SELLER_PRIVATE_KEYS` and `E2E_BUYER_PRIVATE_KEYS`, `E2E_PACKS_CONTRACT` and a fresh local path in `E2E_PACKS_STATE`. This deploys a collection, mints and escrows inventory, deposits 5,050,000,000,000 wei, trades editions and withdraws all wallet credits. Allow for gas. Set `E2E_REPACKS_CONTRACT` to deposit collateral three times, buy once as the collector and once as the artist on the collector’s behalf. Set `E2E_PACKS_EXPIRE=1` to wait through the offer window and exercise expiry for each enabled contract.

For an end-to-end planner check, set `E2E_PACKS_API_URL` to an API base URL serving `POST /v1/packs/plan`. The SDK compares the response to its local calculation before the first transaction.

With the test wallet variables and `TEST_RPC_URL` available in your environment, run either scenario from this checkout. Use a separate state file for each. The second scenario expects wallets with zero existing credits. Leave `E2E_REPACKS_CONTRACT` and `E2E_PACKS_EXPIRE` unset for that scenario.

```sh
# Partial sale and two resales
E2E_PACKS_CONTRACT="$PACKS" E2E_REPACKS_CONTRACT="$REPACKS" \
  E2E_PACKS_STATE="$HOME/rare-test-partial.json" npm run test:packs:e2e

# No sale, full refund, reclaim, relaunch and sellout
E2E_PACKS_CONTRACT="$PACKS" E2E_PACKS_BOUNDARIES=1 \
  E2E_PACKS_STATE="$HOME/rare-test-boundaries.json" npm run test:packs:e2e
```

The boundary run deposits 99 × 50,000,000,000 wei, withdraws the refund, then deposits the same per-pack cap for 200 units split across two reservations. Both must clear at the last price. It leaves the 200 entitlements unopened.

Rerun with the same wallets, addresses and state file to reuse completed transactions. You can add RePacks to a completed primary run. An interrupted write leaves a `pending` marker. Check the account and receipt on Sepolia before reconciling the output in `completed` or clearing a marker for a transaction that was never submitted. Keep the state file outside the checkout.

### Account authentication and profile

Account login is independent of the configured wallet used for transactions. Login never generates a wallet or changes transaction keys. Account and authentication requests share one Rare API base, defaulting to `https://api.superrare.com`; authentication uses its `/auth/v2` route.

```bash
rare auth login
rare auth login --wallet --chain sepolia
rare auth status --verify --json
rare profile get --json
rare profile update --bio 'hackin' --full-name 'My name' --json
rare profile update --website https://example.com --twitter https://x.com/myname
rare profile update --clear-avatar --clear-masthead
rare profile avatar upload --file ./avatar.png
rare user get --username myname
rare profile update --file ./profile-patch.json --json
rare auth logout
```

Device approval grants full account access. `--no-browser` prints instructions without opening a browser. For automation, start a request and pass its local request ID to a later poll or wait; JSON output never contains access/refresh tokens or the device secret:

```bash
rare auth login --no-wait --json
rare auth login --poll <request-id> --json
rare auth login --resume <request-id> --json
```

Each process returns one JSON value. Polling cadence survives process restarts. `auth status` reports local metadata unless `--verify` is used; verification may refresh credentials. `profile update` accepts individual flags for username, email, full name, bio, avatar URL, website, Twitter/X, Discord, Instagram, YouTube, and masthead artwork. Omitted fields are preserved; empty strings clear optional profile fields. Use `--clear-avatar` and `--clear-masthead` to remove those fields. You can also supply a structured JSON patch with `--stdin` or `--file`, but cannot combine input sources. `profile avatar upload --file` uploads and saves an image through the SDK. Your own email is private and does not appear in public profile lookup results.

The default credential backend is the OS keychain (macOS Keychain or Linux Secret Service). Unavailable/locked stores fail without silently falling back. Headless POSIX hosts may explicitly select `--storage file` or `RARE_AUTH_STORAGE=file`: this stores plaintext credentials under `~/.rare/auth` with private permissions and atomic replacement. Windows auth storage currently fails closed because lock-directory ACL validation is not implemented. Existing transaction commands remain available.

Use `--api-url` or `RARE_API_URL` to select another Rare API deployment; the flag takes precedence. For the development environment:

```bash
export RARE_API_URL=https://rare-api-devmainnet-784573620320.us-east1.run.app
rare auth login
```

The CLI derives the authentication URL from the normalized API base and does not accept a separate auth-service URL. Credentials and pending requests remain bound to the API base, derived auth URL and client. Sessions from a previous direct-auth configuration are not migrated silently; sign in again through the selected API. HTTP is restricted to loopback development; credential-bearing redirects are refused. No credentials are accepted as CLI flags.

Use `--auth-directory /absolute/private/path` or `RARE_AUTH_DIRECTORY` to isolate auth records and locks without changing your home or wallet configuration. The directory must be owned by the current user with private permissions; symlink paths are rejected. With the keychain backend, secrets remain in the OS store, namespaced by this directory, and the directory holds locks. Processes sharing a session must use the same directory.

Refresh/login/logout use a cross-process lock. A crashed process can leave an empty `.lock` directory: the error identifies its path. Stop all CLI auth processes before removing that exact empty directory with `rmdir`; locks are never stolen merely because they are old. Do not remove a live process's lock. A lost refresh response may require login again rather than risking reuse of a spent token.

Logout revokes the server session before removing local tokens; revocation failures retain credentials for retry. `auth logout --local-only` removes local tokens without claiming server revocation. Neither operation deletes wallet config. Logout invalidates previously started device logins; start a new request afterward.

### MCP Server

`rare mcp serve` starts a stdio [Model Context Protocol](https://modelcontextprotocol.io/) server for MCP clients such as Claude Desktop, Codex, Cursor, Windsurf, or the MCP Inspector. By default it registers read-only tools around the public Rare SDK surface:

```bash
rare mcp serve
```

Write-capable tools are available only when explicitly enabled:

```bash
rare mcp serve --allow-writes
```

Because MCP stdio reserves stdout for protocol messages, the command waits quietly when run directly in a terminal. For manual inspection and sample tool calls, use the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector rare mcp serve
npx @modelcontextprotocol/inspector rare mcp serve --allow-writes
```

When testing a local build instead of a globally installed `rare`, point Inspector at the built entrypoint:

```bash
npx @modelcontextprotocol/inspector node dist/index.js mcp serve
```

See [rare-cli-mcp-tools.md](./rare-cli-mcp-tools.md) for the complete tool inventory, naming conventions, and structured error codes.

### Deploy an NFT Collection

```bash
rare collection deploy erc721 "My Collection" "MC"
rare collection deploy erc721 "My Collection" "MC" --max-tokens 1000
```

### Deploy a Lazy ERC-721 Collection

For RareMinter release flows, deploy a Lazy ERC-721 collection. Buyers mint sequential token IDs through release sale settings.

```bash
rare collection deploy lazy-erc721 "My Release" "MR" --max-tokens 1000
rare collection deploy lazy-erc721 "Guarded Release" "GR" --max-tokens 1000 --contract-type lazy-royalty-guard
```

### Deploy a Lazy Batch Mint Collection

For lazy minting flows, use the lazy batch mint factory instead. Tokens in a lazy collection aren't pre-minted — they're prepared and claimed/redeemed by buyers later.

```bash
# Uncapped lazy collection (typical — leaves room for incremental lazy mints)
rare collection deploy lazy-batch-mint "My Lazy Collection" "MLC"

# Capped lazy collection (immutable supply ceiling)
rare collection deploy lazy-batch-mint "My Lazy Collection" "MLC" --max-tokens 100
```

**Lazy vs standard batch mint**:

- `rare collection deploy erc721` deploys a SovereignBatchMint contract — tokens are minted directly via `rare collection mint` in the same tx as their creation. Use this for traditional editions where the artist mints up front.
- `rare collection deploy lazy-erc721` deploys a LazySovereignNFT contract — designed for RareMinter direct sale releases where buyers mint sequential token IDs.
- `rare collection deploy lazy-batch-mint` deploys a LazySovereignBatchMint contract — designed to feed the lazy mint preparation/redemption pipeline. Use this when buyers (not the artist) trigger the on-chain mint at purchase time.

The Lazy Sovereign and Lazy Batch Mint factories are currently deployed on **mainnet** and **sepolia** only.

Batch mint an owned Sovereign collection by passing the metadata base URI. Token metadata resolves as `baseUri/tokenId.json` on supported contracts.

```bash
rare collection mint-batch --contract 0x... --base-uri ipfs://... --amount 100
```

Prepare a Lazy Sovereign collection for collector minting. Pass `--minter` when a separate release or minting contract should be approved to mint from the prepared batch.

```bash
rare collection prepare-lazy-mint --contract 0x... --base-uri ipfs://... --amount 100
rare collection prepare-lazy-mint --contract 0x... --base-uri ipfs://... --amount 100 --minter 0x...
```

Build token-list Merkle artifacts for offline proof checks, reusable root inputs, or workflows that want to inspect the root before creating a batch marketplace config. You do not need to run this before `rare listing batch create`, `rare offer batch create`, or `rare auction batch create`; those commands can build/register from CSV or JSON input directly. CSV files should include contract and token ID columns such as `contract_address,token_id`; JSON files can be an array of `{ "contractAddress": "0x...", "tokenId": "1" }` objects or a generated artifact. Pass `--chain-id` or include a `chain_id` column when the artifact should carry chain context.

```bash
rare utils tree build --input batch-tokens.csv --chain-id 11155111 --output batch-token-artifact.json
rare utils tree proof --input batch-token-artifact.json --contract 0x... --token-id 1 --output proof.json
rare utils tree verify --input batch-token-artifact.json --contract 0x... --token-id 1 --proof proof.json
```

Batch token artifacts use `type: "rare-batch-token-list"` and include `root`, `count`, optional `chainId`, canonical sorted `tokens`, and per-token `entries` with leaves and proofs. Proof artifacts use `type: "rare-batch-token-proof"` and include `root`, `contractAddress`, `tokenId`, optional `chainId`, `leaf`, `proof`, and `valid`.

Inspect creator and royalty data on Sovereign-style collections:

```bash
rare collection creator --contract 0x... --token-id 1
rare collection royalty status --contract 0x... --token-id 1
```

Owner wallets can update royalty receivers on Sovereign and Lazy Sovereign collections:

```bash
rare collection royalty set-default-receiver --contract 0x... --receiver 0x...
rare collection royalty set-token-receiver --contract 0x... --token-id 1 --receiver 0x...
```

The legacy protocol `RoyaltyRegistry` is also available under `collection royalty registry`. By default, the CLI reads the registry address from the configured Rare marketplace contract; pass `--registry 0x...` to target a specific registry.

```bash
rare collection royalty registry status --contract 0x... --token-id 1
rare collection royalty registry set-receiver-override --receiver 0x...
rare collection royalty registry set-contract-receiver --contract 0x... --receiver 0x...
rare collection royalty registry set-token-receiver --contract 0x... --token-id 1 --receiver 0x...
rare collection royalty registry set-contract-percentage --contract 0x... --percentage 10
```

Lazy Sovereign collections support mutable prepared metadata until the owner locks it:

```bash
rare collection metadata status --contract 0x...
rare collection metadata update-base-uri --contract 0x... --base-uri ipfs://...
rare collection metadata update-token-uri --contract 0x... --token-id 1 --token-uri ipfs://.../1.json
rare collection metadata lock-base-uri --contract 0x...
```

### Import an Existing Collection

Import an existing ERC-721 contract into the RARE Protocol registry:

```bash
rare import erc721 --contract 0x...
```

You can also specify a chain explicitly:

```bash
rare import erc721 --contract 0x... --chain sepolia
```

### Mint an NFT

Upload local media to IPFS and mint in one step:

```bash
rare collection mint \
  --contract 0x... \
  --name "My NFT" \
  --description "A description" \
  --image ./art.png
```

Or mint with a pre-built metadata URI:

```bash
rare collection mint --contract 0x... --token-uri ipfs://Qm...
```

Additional options:

```bash
rare collection mint \
  --contract 0x... \
  --name "My NFT" \
  --description "A cool piece" \
  --image ./art.png \
  --video ./animation.mp4 \
  --tag art --tag digital \
  --attribute "Base=Starfish" \
  --to 0x...recipient \
  --royalty-receiver 0x...
```

### Direct Sale Releases

After creating and preparing a lazy collection, configure its RareMinter direct sale:

```bash
rare listing release configure \
  --contract 0x... \
  --price 0.1 \
  --max-mints 5

# Optional payout splits. If omitted, 100% goes to the configured wallet.
rare listing release configure \
  --contract 0x... \
  --price 100 \
  --currency rare \
  --start-time 2026-06-01T16:00:00Z \
  --max-mints 5 \
  --split 0x...artist=80 \
  --split 0x...collaborator=20

# Check release status (read-only)
rare listing release status --contract 0x...

# Include account-specific mint and transaction usage
rare listing release status --contract 0x... --account 0x...

# Mint from the configured direct sale release
rare listing release mint \
  --contract 0x... \
  --quantity 1

# Mint during an active allowlist window with a proof file
rare listing release allowlist proof \
  --input ./allowlist-artifact.json \
  --account 0x... \
  --output ./proof.json

rare listing release mint \
  --contract 0x... \
  --quantity 2 \
  --proof ./proof.json
```

Release configuration uses `RareMinter.prepareMintDirectSale`. It does not mint or modify protocol-admin settings.
`--max-mints 0` disables the per-transaction mint cap. Nonzero values must be between 1 and 100.
Release minting uses `RareMinter.mintDirectSale`; the contract mints to the connected wallet.

#### Release allowlists and limits

Allowlists are two-step. First, build a reusable proof artifact from creator-provided wallet input. CSV files can put wallet addresses in the first column or use an `address`/`wallet` header. JSON files can be an array of address strings, an array of objects with `address` or `wallet`, or an object with `wallets`/`addresses`.

```bash
rare listing release allowlist build \
  --input ./allowlist.csv \
  --output ./allowlist-artifact.json
```

The artifact contains the locally reproducible Merkle root plus one proof per wallet. In the normal flow, `allowlist set --input` submits the artifact wallet list to the Rare API and configures the API-returned canonical root on-chain with the allowlist end time:

```bash
rare listing release allowlist set \
  --contract 0x... \
  --input ./allowlist-artifact.json \
  --end-time 2026-06-01T16:00:00Z

# Or bypass artifact registration and set a known root directly
rare listing release allowlist set \
  --contract 0x... \
  --root 0x... \
  --end-time 1767283200

# Read a reusable proof for an account
rare listing release allowlist proof \
  --input ./allowlist-artifact.json \
  --account 0x...
```

Rare listing release minting checks the configured on-chain root while the allowlist window is active. The proof artifact is the portable file that maps each wallet to the proof needed by a mint client or service. Keep the artifact alongside release operations; the chain stores only the root and end timestamp. Use `--root` only when you already have a root that should be configured directly instead of registering an artifact through the Rare API.

Creator-facing RareMinter limits are configured separately and verified after each write:

```bash
# Per-wallet token count across the release; 0 disables it.
rare listing release limits set-mint --contract 0x... --limit 2

# Per-wallet mint transaction count; 0 disables it.
rare listing release limits set-tx --contract 0x... --limit 1

# Verify release config, allowlist, and limits.
rare listing release status --contract 0x... --account 0x...
```

### Auctions

```bash
# Create an auction (auto-approves the NFT transfer)
rare auction create \
  --contract 0x... \
  --token-id 1 \
  --price 0.1 \
  --end-time 1778586400

# Create a scheduled auction with explicit seller splits
rare auction create \
  --contract 0x... \
  --token-id 1 \
  --type scheduled \
  --start-time 1778500000 \
  --price 0.1 \
  --end-time 1778586400 \
  --split 0x...artist=70 \
  --split 0x...collaborator=30

# Place a bid
rare auction bid --contract 0x... --token-id 1 --price 0.5

# Settle after the auction ends
rare auction settle --contract 0x... --token-id 1

# Cancel (only if no bids placed)
rare auction cancel --contract 0x... --token-id 1

# Check auction status (read-only)
rare auction status --contract 0x... --token-id 1
```

Reserve auctions start when the first valid bid meets the reserve. Scheduled auctions escrow the token when configured and become bid-ready at `--start-time`; their starting price can be zero. `--split <ADDR=RATIO>` is repeatable for up to 5 recipients, and ratios must sum to exactly 100.

### Offers

```bash
# Create an offer on a token
rare offer create --contract 0x... --token-id 1 --price 0.5

# Create an offer with ERC20 currency
rare offer create --contract 0x... --token-id 1 --price 100 --currency usdc

# Accept an offer on a token you own
rare offer accept --contract 0x... --token-id 1 --price 0.5

# Accept with payout splits (must sum to 100; caller is NOT auto-included)
rare offer accept --contract 0x... --token-id 1 --price 0.5 \
  --split 0xCollab=30 --split 0xMyWallet=70

# Cancel your offer
rare offer cancel --contract 0x... --token-id 1

# Check offer status (read-only)
rare offer status --contract 0x... --token-id 1
```

`--price` on `accept` is a slippage assertion: the on-chain offer must still match the value you pass, otherwise the tx reverts. Re-run `offer status` if you suspect drift.

`--split <ADDR=RATIO>` is repeatable for up to 5 recipients. Ratios must sum to exactly 100. If you omit `--split`, the SDK defaults to `[caller, 100]` (100% to your wallet). If you pass any `--split`, you must specify the complete list — the caller is **not** auto-appended.

NFT approval (`setApprovalForAll`) is checked by `offer accept`, `auction create`, and `listing create`. If approval is already in place, the command continues without a prompt; if approval is required, pass `--yes` or confirm the interactive `[y/N]` prompt.

### Listings

```bash
# List a token for sale at a fixed price
rare listing create --contract 0x... --token-id 1 --price 1.0

# List with ERC20 currency or a targeted buyer
rare listing create --contract 0x... --token-id 1 --price 100 --currency rare --target 0x...buyer

# List with payout splits (must sum to 100; caller is NOT auto-included)
rare listing create --contract 0x... --token-id 1 --price 1.0 \
  --split 0xCollab=30 --split 0xMyWallet=70

# Buy a listed token
rare listing buy --contract 0x... --token-id 1 --price 1.0

# Cancel a listing
rare listing cancel --contract 0x... --token-id 1

# Check listing status (read-only) — includes seller, amount, currency, target,
# split recipients, and whether the connected wallet can buy
rare listing status --contract 0x... --token-id 1
```

`--split <ADDR=RATIO>` is repeatable. Ratios must sum to exactly 100. If you omit `--split`, the SDK defaults to `[caller, 100]` (100% to your wallet). If you pass any `--split`, you must specify the complete list — the caller is **not** auto-appended.

### Cart

See [Manage purchase eligibility](docs/eligibility.md) for creator rules, SKU claims, and Listing requirements.

Cart Listing creation and checkout use the same saved account session as
`rare auth login`. Pass `--api-url`, `--storage`, and `--auth-directory` to use
the same account storage, or set `RARE_API_URL`, `RARE_AUTH_STORAGE`, and
`RARE_AUTH_DIRECTORY`. Public checkout previews do not require login. Wallet
configuration remains separate and controls Listing and transaction signatures.

Cart commands publish API-backed listing roots and purchase listings, token swaps, or both in one checkout. Create listings from a JSON intent file such as:

```json
{
  "deadline": "2026-12-31T23:59:59Z",
  "listings": [
    {
      "sku": "0x...bytes32",
      "settlementCurrency": "usdc",
      "unitPrice": "25",
      "quantity": "2",
      "maxQuantityPerCheckout": "1",
      "paymentRecipient": "0x...seller"
    }
  ]
}
```

Set `quantity` to the total stock for a listing. Set the optional
`maxQuantityPerCheckout` to `"1"` to limit each checkout to one copy of that
listing. `quantity` defaults to `"1"`, and `paymentRecipient` defaults to the seller. Amounts and quantities are strings so they remain exact. Named currencies (`eth`, `usdc`, and `rare`) and ERC-20 addresses are supported. Each listing can include `splits: [{"recipient": "0x...", "basisPoints": 7000}, {"recipient": "0x...", "basisPoints": 3000}]`. Omit splits or use `[]` for a single recipient. Nonempty schedules allow at most 16 unique nonzero recipients, must total 10,000 basis points, and must start with `paymentRecipient`. The seller signs each listing's schedule. Secondary shares round down per merchandise line; the first recipient receives the remainder. Fees and currency-swap outputs do not inherit these splits.

Set a checkout rule for published listings from the same seller and Cart deployment.
Sign in as the seller first.

```bash
# Buy one of A and two of B together.
rare cart listing bundle "$A" "$B=2" --chain sepolia

# Each A requires at least one B and two C. Buyers can still buy B or C separately.
rare cart listing require "$A" --with "$B" "$C=2" --chain sepolia
```

Each command saves a permanent rule for the specified listing digests. Include
the required listings and quantities when quoting or checking out.

The existing NFT-and-print command also works for two published listings from
the same seller and Cart deployment.

```bash
rare cart listing set-bundle --chain sepolia \
  --nft-listing-digest 0x...nftDigest --print-listing-digest 0x...printDigest \
  --mode BOTH_REQUIRED --yes
```

`BOTH_REQUIRED` requires matching NFT and print quantities in one checkout.
`PRINT_REQUIRES_NFT` allows the NFT to sell on its own and caps prints at the
quantity of NFTs in that checkout. To change an existing link, cancel the old
listings and publish replacements. Orders already signed can still settle until
they expire, unless the listing or its root is canceled.

```bash
# Inspect the root, listing digests, and required NFT approvals without writing
rare cart listing create --input ./cart-listings.json --preview --output ./prepared-cart.json

# Sign and publish the root; approve NFT contracts when needed
rare cart listing create --input ./cart-listings.json --output ./signed-cart.json --yes

# Preview a multi-listing checkout; quantity defaults to one
rare cart checkout \
  --listing 0x...listingDigestA \
  --listing 0x...listingDigestB=2 \
  --payment-currency usdc \
  --preview

# Execute the verified checkout and approve ERC-20 spending when needed
rare cart checkout \
  --listing 0x...listingDigestA \
  --payment-currency usdc \
  --recipient 0x...recipient \
  --yes

# Spend an exact ETH budget for RARE, or request an exact RARE output
rare cart swap --payment-currency eth --output-currency rare --input-amount 0.01 --preview
rare cart swap --payment-currency eth --output-currency rare --output-amount 100 --yes

# Preview typed items from a JSON document
rare cart checkout --input ./checkout.json --payment-currency usdc --preview

# Cancel one listing, cancel a whole root, or invalidate the current seller nonce
rare cart listing cancel --listing-digest 0x... --yes
rare cart listing cancel-root --root-digest 0x... --yes
rare cart listing invalidate-nonce --yes
```

The checkout input contains an `items` array. Each item has one of these forms:

```json
{
	"items": [
		{ "kind": "listing", "listingDigest": "0x...bytes32", "quantity": "1" },
		{ "kind": "swap", "mode": "exact-output", "outputCurrency": "rare", "outputAmount": "100" }
	]
}
```

For an exact-input swap, use `"mode": "exact-input"` and `"inputAmount": "10"` instead of `outputAmount`.
Input amounts use the payment currency's units. Output amounts use the output currency's units.
Every amount is a human-readable decimal string, not an integer in base units.
Each item can specify a `recipient`; otherwise `--recipient` or the configured account receives the item.
Use either `--input` or the listing and swap shortcuts, not both.

Both quote directions commit to fixed payment and output amounts when signed. Execution price movement changes the platform spread, not the promised output. A route that cannot deliver the signed output fails.
Standalone swaps use this routing spread, not the default 3% listing checkout fee.
The API currently supports ETH, USDC, and RARE as checkout currencies. An ERC-20 address does not bypass that policy.
CLI amount strings use human-readable units; SDK checkout amounts use `bigint` base units.

`--preview` returns the Rare API quote and SDK preparation without signing, approving, publishing, or submitting a transaction. Before purchase, the SDK verifies the API bundle against the requested items, payment currency, recipients, chain, and connected payer. Routing, proofs, authorization, order construction, and platform signing remain internal to the Rare API and SDK.

#### Test a Manifold edition on Sepolia

The live tests deploy Manifold ERC-1155 Creator contracts and mint editions
through Manifold's Sepolia Edition extension. The NFT-only test verifies the
one-copy limit and repeat purchases. The `BOTH_REQUIRED` test checks that
neither a Manifold NFT nor a print can be quoted alone, then buys both in one
Cart transaction and verifies Prodigi sandbox fulfillment.
Use the live seller and buyer test wallets, a Sepolia `TEST_RPC_URL`, and a
`RARE_API_BASE_URL` configured for sandbox fulfillment.

```bash
fixture_dir=$(mktemp -d)
npm pack @manifoldxyz/creator-core-solidity@3.0.0 --pack-destination "$fixture_dir"
tar -xzf "$fixture_dir/manifoldxyz-creator-core-solidity-3.0.0.tgz" \
  -C "$fixture_dir" package/build/contracts/ERC1155Creator.json
MANIFOLD_ERC1155_CREATOR_ARTIFACT="$fixture_dir/package/build/contracts/ERC1155Creator.json" \
  npm run test:manifold:e2e
```

If Rare API needs the collection indexed, import the printed contract address
through the storefront with the seller account. Set
`MANIFOLD_ERC1155_FIXTURE_ADDRESS` to reuse that contract in the NFT-only test
with token ID 1 and the original seller wallet. The fixture must still have all five copies.

### Print drafts

Upload the production file with `rare uploads upload master.png --access private`
and display photos with `--access public`. Create a draft with
`rare prints drops create --input print.json`:

```json
{
  "chainId": "11155111",
  "name": "Print edition",
  "print": {
    "name": "Print edition",
    "description": "An archival print",
    "tags": [],
    "productionUploadKey": "<private upload key>",
    "images": ["<public upload URL>"],
    "specificationId": "GLOBAL-FAP-8X12"
  }
}
```

The CLI generates missing draft keys and listing salts for creator requests.
It saves the resolved requests in `.rare-print-requests` beside the input file
before sending them. The SDK retries an uncertain request once. If the result
is still unconfirmed, keep that directory and rerun with the same input file.
To start a separate operation with identical terms, use a new input filename
and omit the generated values.

Validate an owned private master and create a provider preview before publication:

```bash
rare prints files validate --production-upload-key <key> --specification-id GLOBAL-FAP-8X12
rare prints mockups create --production-upload-key <key> --specification-id GLOBAL-FAP-8X12
rare prints mockups get --id <preview-id>
```

These commands use the signed-in account and never accept arbitrary asset URLs or
provider IDs. Preview creation returns a job; repeat `get` until it completes or
fails. Completed jobs include an image URL and pixel dimensions. Validation can
return warnings even when the provider accepts the file. Use `--json` for structured
output. `npm run test:print-files:e2e` exercises private upload, validation, preview
creation and polling against a deployed API; it requires a real completed image.

Get supported print products with `rare prints products list`. Read provider recommended
artwork dimensions with `rare prints products get --id GLOBAL-FAP-8X12`. Both
commands support `--json` and work without signing in. Products support automatic
orientation. `fileRequirements` reports accepted file types and maximum bytes.
Recommended pixel dimensions are guidance, not upload minimums.
Use the selected product ID in the existing `specificationId` draft field. Set optional
`print.sourceUniversalTokenId` to attribute a creator-owned NFT. The production
file and specification are required for every print draft. NFT attribution does
not transfer the NFT or configure an eligibility rule or receipt.

Replace a production master on a configured or published print by uploading the
replacement privately, then running `rare prints drops update --id <drop-id>
--input replacement.json` with `{ "productionUploadKey": "<new private upload key>" }`.
New orders use the replacement. Existing authorized and paid orders keep their
saved production snapshots. Specification edits still require an unconfigured
draft or a replacement print draft.

Run `npm run test:print-products:e2e` with `RARE_API_BASE_URL` for a public catalog
check against a deployment containing the product endpoints. This check requires
no wallet and creates no drafts or orders.

### Print listing eligibility and quantity

`rare prints listing prepare --input listing.json` and `rare prints listing publish --input listing.json --yes` accept these optional fields in the listing JSON:

- `eligibilityRuleId`: an enabled rule owned by the creator that authorizes the print option's SKU. Publication applies the requirement before the listing becomes available.
- `maxQuantityPerCheckout`: a decimal string from `"1"` to `"1000"`, defaulting to `"1"`. This limits copies in one checkout, independently of `availableQuantity`, which sets total edition supply.

Use generic Cart checkout for prints. For two copies, pass `--listing 0x...listingDigest=2` together with `--saved-address-id` or `--shipping-input`. The API checks the creator's quantity limit and eligibility claims before authorizing payment. `--preview` quotes production and shipping for the selected quantity without paying or submitting a print order. These are buyer-funded charges added on top of the artwork price. Listing preparation does not call Prodigi or subtract production from seller proceeds.

`--authorize-only --yes` also requests the signed checkout authorization without approving tokens or submitting payment. This reserves any required claims until the order expires. Do not combine it with `--preview`.

### Sandbox print fulfillment E2E

`npm run test:prints:e2e` runs print authoring, quotes, and paid Cart checkout against the sandbox deployment. After settlement, the test uses the signed-in buyer's `rare cart orders get` command to check the provider order ID, reconciled production progress, and parcel tracking links. Dispatch does not imply delivery. Successful runs print transaction, Cart order, and provider order IDs.

Set `RARE_API_BASE_URL` and `RARE_ACCOUNT_TEST_API_URL` to the deployed feature API. Rare API and Pipelines must use the same Prodigi v5 sandbox configuration. The Cart contract must be registered and indexing active. The test uses registered Sepolia seller and buyer accounts, and the buyer needs Sepolia ETH and USDC.

The suite covers a print-only checkout and two product journeys. Each product journey deploys and mints its own ERC-721, creates its NFT SKU, uploads a private print master and public photo, configures the print SKU, groups both variants into one published Product, and publishes separate Listings. The mixed journey buys both Listings in one Cart. The primary-sale journey first denies print checkout, purchases the NFT, waits for claim issuance, redeems the print and verifies consumption and denial of reuse while print inventory remains. Both verify NFT ownership, item-level fees, settlement events, seller proceeds and the resulting Prodigi order.

This test makes a Sepolia payment and leaves a visible sandbox order. Missing prerequisites fail the suite. To run only the full fulfillment case after building, use `npx vitest run test/e2e-live/print-fulfillment.test.ts`.

### Batch Listings

Batch listing roots are built from token sets. For create flows, you can pass a CSV file, a JSON token list, a token tree artifact from `rare utils tree build`, or the older root artifact shape that already includes listing config. Running `rare utils tree build` first is optional; use it when you want a reusable artifact or want to inspect/share the root before registering it.
Token sets and allowlists must each contain at least two entries because the batch listing contract rejects empty Merkle proofs. If no split is provided, registration defaults to 100% to the connected seller wallet.

```bash
# Register the batch listing directly from CSV
rare listing batch create \
  --input ./tokens.csv \
  --currency eth \
  --price 0.012 \
  --yes

# Build a proof artifact for one token in the root
rare utils merkle proof \
  --input ./root.json \
  --contract 0x... \
  --token-id 1 \
  --output ./proof.json

# If the root has an allowlist, include the buyer when generating the proof
rare utils merkle proof \
  --input ./root.json \
  --contract 0x... \
  --token-id 1 \
  --buyer 0x... \
  --output ./proof.json

# Or register from a reusable token tree artifact
rare listing batch create \
  --input ./token-tree.json \
  --currency usdc \
  --price 25 \
  --yes

# Buy one token using a proof artifact
rare listing batch buy \
  --proof ./proof.json \
  --creator 0x...seller \
  --currency usdc \
  --price 25

# Inspect the listing config
rare listing batch status --root ./root.json --creator 0x...seller

# Narrow status to a specific token with its proof
rare listing batch status \
  --root ./root.json \
  --creator 0x...seller \
  --contract 0x... \
  --token-id 1 \
  --proof ./proof.json

# Attach an allowlist config to an existing root
rare listing batch set-allowlist \
  --input ./root.json

# Or pass explicit override values
rare listing batch set-allowlist \
  --root 0x... \
  --allowlist-root 0x... \
  --end-time 1735689600

# Cancel the listing root
rare listing batch cancel --input ./root.json
```

Named currencies are parsed with chain-aware decimals. Arbitrary ERC20 addresses are supported and their `decimals()` values are resolved from chain RPC when sending buys.

### Batch Offers and Batch Auctions

Batch offers and batch auctions use token Merkle roots. You can pass CSV, JSON token lists, or token tree artifacts with `--input`, or a known bytes32 root with `--root`. `rare utils tree build` is optional here too; it is useful when you want a saved artifact or root ahead of the write command.

```bash
# Create a batch offer directly from CSV
rare offer batch create \
  --input tokens.csv \
  --price 1 \
  --currency eth \
  --end-time 1778586400 \
  --yes

# Accept a batch offer for one token
rare offer batch accept \
  --creator 0x...buyer \
  --contract 0x... \
  --token-id 1 \
  --root 0x... \
  --yes

# Create a batch reserve auction directly from CSV
rare auction batch create \
  --input tokens.csv \
  --price 0.1 \
  --end-time 1778586400 \
  --yes

# Bid on, inspect, settle, or cancel batch auctions
rare auction batch bid --creator 0x...seller --contract 0x... --token-id 1 --price 0.2
rare auction batch status --creator 0x...seller --contract 0x... --token-id 1
rare auction batch settle --contract 0x... --token-id 1
rare auction batch cancel --root 0x...
```

Batch marketplace commands can resolve proofs through the Rare API when enough token, root, and creator context is provided. Pass local proof artifacts when you need a portable offline override.

### Currencies

All marketplace commands (`auction`, `offer`, `listing`) accept `--currency` to specify a payment token. Named currencies (`eth`, `usdc`, `rare`) are resolved per-chain automatically. You can also pass any ERC20 address directly.

SDK marketplace methods use the same currency contract: pass `eth`, `rare`, `usdc`, or an ERC20 address to `currency`, and use `rare.currency.list()`, `rare.currency.resolve(input)`, or `rare.currency.resolveDecimals(input)` to inspect the chain-aware mapping.

ERC20 allowances are auto-approved when needed for bids, offers, listing purchases, and batch-listing purchases.

```bash
# List supported currencies and their addresses
rare currencies
rare currencies --chain mainnet
```

### Liquid Editions

Liquid Edition deployments support generated presets, custom curve files, metadata upload, preview-only output, and explicit transaction confirmation.

```bash
# Preview a generated curve before deploying
rare liquid-edition deploy multicurve "My Liquid Edition" "MLE" \
  --curve-preset medium-demand \
  --description "A liquid edition" \
  --image ./art.png \
  --preview

# Submit the deployment
rare liquid-edition deploy multicurve "My Liquid Edition" "MLE" \
  --curve-preset medium-demand \
  --description "A liquid edition" \
  --image ./art.png \
  --initial-rare-liquidity 1000 \
  --yes

# Inspect and maintain a Liquid Edition
rare liquid-edition status --contract 0x...
rare liquid-edition token-uri --contract 0x...
rare liquid-edition set-render-contract --contract 0x... --render-contract 0x...
```

Use `--preview` to stop before deployment. Otherwise, the CLI resolves the curve config and asks for confirmation unless you pass `--yes`; in `--json` or non-interactive mode, pass `--yes` to submit a transaction.

### Swaps

Swap commands quote before submitting. Use `--quote-only` to stop after the quote or `--yes` to submit without the interactive confirmation.

```bash
# Buy an arbitrary token with ETH
rare swap buy-token --token 0x... --amount-in 0.1 --quote-only
rare swap buy-token --token 0x... --amount-in 0.1 --slippage-bps 50 --yes

# Sell a token for ETH
rare swap sell-token --token 0x... --amount-in 10 --quote-only

# Buy RARE with ETH through the canonical route
rare swap buy-rare --amount-in 0.1 --quote-only

# Execute a prebuilt raw liquid-router swap
rare swap tokens \
  --token-in 0x... \
  --amount-in 10 \
  --token-out 0x... \
  --min-amount-out 9.5 \
  --commands 0x... \
  --inputs-file ./router-inputs.json \
  --yes
```

`buy-token` and `sell-token` accept `--route auto`, `--route local`, `--route uniswap`, or `--route raw`. Raw route execution requires `--commands`, `--inputs-file`, and `--min-amount-out`.

With `--route auto`, the CLI tries the local liquid-router path first. If no canonical local route is available, it uses the hosted Uniswap API and requires `uniswapApiKey` or `uniswapApiKeyRef` in the selected chain config.

### Search

```bash
# Search all NFTs
rare search nfts --query "portrait"

# Search your own NFTs
rare search nfts --mine

# Search NFTs by owner
rare search nfts --owner 0x...

# Find NFTs with running auctions
rare search nfts --auction-state RUNNING

# Find NFTs with listings or offers
rare search nfts --has-listing
rare search nfts --has-offer

# Search NFT events by token
rare search events --chain-id 1 --contract 0x... --token-id 1 --event-type CREATE_NFT

# Search collection events by collection ID or by chain + contract
rare search events --collection-id 1-0x...
rare search events --chain-id 1 --contract 0x...

# Search collections
rare search collections

# Fetch a specific NFT or user
rare nft get --contract 0x... --token-id 1
rare user get 0x...
```

All search commands support `--per-page <n>` and `--page <n>` for pagination.

### Query On-Chain Status

```bash
# Contract info
rare status --contract 0x...

# Include token details
rare status --contract 0x... --token-id 1
```

## TypeScript SDK

The TypeScript SDK is maintained and documented in the [rare-sdk repository](https://github.com/superrare/rare-sdk#readme). Install and import `@rareprotocol/rare-sdk` for new integrations.

The `@rareprotocol/rare-cli/client`, `@rareprotocol/rare-cli/contracts`, and `@rareprotocol/rare-cli/utils` subpaths are deprecated compatibility shims. Existing applications may keep using them while migrating, but this repository no longer generates or owns SDK API reference documentation.

<details>
<summary>Legacy compatibility examples</summary>

Use the client export when integrating RARE flows directly in your app code.

```bash
npm install @rareprotocol/rare-cli viem
```

### Create a client

`createRareClient` supports public API reads and account features without a
blockchain client. For example, device login uses the same client as profiles
and messaging:

```ts
import { createRareClient } from '@rareprotocol/rare-cli/client';

const rare = createRareClient();
const authorization = await rare.auth.startDeviceAuthorization();
console.log(authorization.verificationUriComplete ?? authorization.verificationUri);
console.log(authorization.userCode);
// Approve in the browser before continuing.
await rare.auth.waitForDeviceAuthorization(authorization);
const profile = await rare.profile.get();
const inbox = await rare.messaging.inbox();
```

Configure `publicClient` to add chain-bound methods, and `walletClient` for
blockchain transactions. The existing chain configuration remains supported:

```ts
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { createRareClient } from '@rareprotocol/rare-cli/client';

const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);
const publicClient = createPublicClient({
  chain: sepolia,
  transport: http(process.env.RPC_URL),
});

const walletClient = createWalletClient({
  account,
  chain: sepolia,
  transport: http(process.env.RPC_URL),
});

const rare = createRareClient({ publicClient, walletClient });
```

Public package subpaths are intentionally scoped:

```ts
import { createRareClient } from '@rareprotocol/rare-cli/client';
import { contractAddresses, supportedChains } from '@rareprotocol/rare-cli/contracts';
import { buildBatchTokenTree, getBatchTokenProof } from '@rareprotocol/rare-cli/utils';
```

Use `@rareprotocol/rare-cli/client` for app-level SDK workflows, `@rareprotocol/rare-cli/contracts` for lower-level viem contract metadata and ABIs, and `@rareprotocol/rare-cli/utils` for standalone pure artifact/proof helpers.

### Search

When configured with `publicClient`, `RareClient` binds blockchain and NFT search
methods to that chain. Create another configured client to use another network.
Without `publicClient`, public search methods accept explicit chain filters and
NFT lookups require `chain` or `chainId`. Account sessions are independent of
the blockchain client configuration.

```ts
const nfts = await rare.search.nfts({ query: 'portrait', perPage: 10 });
const collections = await rare.search.collections({ ownerAddress: account.address });
const events = await rare.search.events({
  contract: '0x...',
  tokenId: '1',
  eventType: ['CREATE_NFT', 'SETTLE_AUCTION'],
});
const nft = await rare.nft.get({
  contract: '0x...',
  tokenId: '1',
});
```

### Upload media and mint

`media.upload` accepts a `Uint8Array` (Node `Buffer` works directly).

```ts
import { readFile } from 'node:fs/promises';

const imageBytes = await readFile('./art.png');
const image = await rare.media.upload(imageBytes, 'art.png');

const tokenUri = await rare.media.pinMetadata({
  name: 'My NFT',
  description: 'Minted with the SDK client',
  image,
  tags: ['art'],
});

const minted = await rare.collection.mint({
  contract: '0xYourContractAddress',
  tokenUri,
  to: '0xRecipientAddress',
});

console.log(minted.tokenId);
```

### Deploy an ERC-721 collection

```ts
const created = await rare.collection.deploy.erc721({
  name: 'My Collection',
  symbol: 'MC',
  maxTokens: 1000,
});

console.log(created.contract);
```

### Deploy a Lazy ERC-721 collection

```ts
const release = await rare.collection.deploy.lazyErc721({
  name: 'My Release',
  symbol: 'MR',
  maxTokens: 1000,
  contractType: 'lazy',
});

console.log(release.contract);
console.log(release.nextStep);
```

### Deploy a Lazy Batch Mint collection

```ts
const lazyBatch = await rare.collection.deploy.lazyBatchMint({
  name: 'My Lazy Collection',
  symbol: 'MLC',
  maxTokens: 1000,
});

console.log(lazyBatch.contract);
```

### Batch mint a Sovereign collection

```ts
const batch = await rare.collection.mintBatch({
  contract: '0xYourContractAddress',
  baseUri: 'ipfs://your-metadata-directory',
  amount: 100,
});

console.log(batch.fromTokenId, batch.toTokenId);
```

### Prepare a Lazy Sovereign mint

```ts
const prepared = await rare.collection.prepareLazyMint({
  contract: '0xYourContractAddress',
  baseUri: 'ipfs://your-metadata-directory',
  amount: 100,
  minter: '0xOptionalMinterAddress',
});

console.log(prepared.tokenCount);
```

### Build utility token Merkle trees

```ts
const tree = rare.utils.tree.build({
  content: 'contract_address,token_id,chain_id\n0x1111111111111111111111111111111111111111,1,11155111\n',
  format: 'csv',
});

const tokenProof = rare.utils.tree.proof({
  artifact: tree,
  contractAddress: '0x1111111111111111111111111111111111111111',
  tokenId: 1,
});

const proofValid = rare.utils.tree.verify({
  root: tree.root,
  contractAddress: tokenProof.contractAddress,
  tokenId: tokenProof.tokenId,
  proof: tokenProof.proof,
});

console.log(tree.root, tokenProof.proof, proofValid);
```

### Liquid Edition and swap SDK methods

```ts
const liquidStatus = await rare.liquidEdition.status({
  contract: '0xLiquidEditionContract',
});

const buyQuote = await rare.swap.quoteBuyToken({
  token: '0xTokenAddress',
  amountIn: '0.1',
  route: 'auto',
});

console.log(liquidStatus.currentPrice.rarePerToken, buyQuote.minAmountOut);
```

### Inspect and maintain collection owner settings

```ts
const creator = await rare.collection.getTokenCreator({
  contract: '0xYourContractAddress',
  tokenId: 1,
});

const royalty = await rare.collection.royalty.status({
  contract: '0xYourContractAddress',
  tokenId: 1,
});

await rare.collection.setDefaultRoyaltyReceiver({
  contract: '0xYourContractAddress',
  receiver: '0xNewRoyaltyReceiver',
});

await rare.collection.updateBaseUri({
  contract: '0xLazySovereignContractAddress',
  baseUri: 'ipfs://updated-metadata-directory',
});

console.log(creator.creator, royalty.receiver);
```

### Import an ERC-721 collection

`import.erc721` derives `chainId` from the client. If `owner` is omitted, it defaults to the configured account.

```ts
await rare.import.erc721({
  contract: '0xYourContractAddress',
});
```

</details>

## Configuration

Config is stored at `~/.rare/config.json`. Each chain has its own key source, RPC URL, and optional Uniswap API key source. A wallet key source can be a plaintext `privateKey` or a 1Password `privateKeyRef` plus a derived public address. A Uniswap API key source can be a plaintext `uniswapApiKey` or a 1Password `uniswapApiKeyRef`. `rare configure --show` prints the account address for configured key sources and masks plaintext secrets.

```bash
# Set private key and RPC for a chain
rare configure --chain sepolia --private-key 0x... --rpc-url https://...

# Set a 1Password-backed private key reference and RPC for a chain
rare configure --chain sepolia --private-key-ref op://Private/rare-sepolia/private-key --rpc-url https://...

# Set a Uniswap API key for hosted swap fallback routes
rare configure --chain sepolia --uniswap-api-key your-uniswap-api-key

# Or keep the Uniswap API key in 1Password
rare configure --chain sepolia --uniswap-api-key-ref op://Private/uniswap/api-key

# Configure multiple chains
rare configure --chain base --rpc-url https://your-base-rpc.com
rare configure --chain base-sepolia --private-key 0x... --rpc-url https://your-base-sepolia-rpc.com

# Change default network
rare configure --default-chain mainnet

# View current config, including derived account addresses
rare configure --show

# Delete local config (prompts for confirmation)
rare configure delete

# Delete local config without prompting
rare configure delete --yes
```

Merkle root and proof flows use `https://api.superrare.com` by default. Set `RARE_API_BASE_URL` to point the SDK and CLI at another rare-api deployment.

```bash
RARE_API_BASE_URL=https://rare-api.example.com rare listing batch buy --contract 0x... --token-id 1 --creator 0x... --currency eth --price 1
```

## Best Practices

- **Use sepolia for testing.** Default to sepolia and only switch to mainnet when you're ready.
- **Set a reliable RPC endpoint.** Public endpoints throttle and drop requests. Services like Alchemy or Infura provide free tiers.
- **Prefer 1Password for private keys.** Install the 1Password CLI, run `op signin`, and configure keys with `--private-key-ref` to avoid storing plaintext keys in rare config.
- **Prefer 1Password for Uniswap API keys.** Configure hosted swap fallback routes with `--uniswap-api-key-ref` when you do not want API keys stored in plaintext config.
- **Don't share your private key.** If you use `--private-key` or generated saved wallets, keep `~/.rare/config.json` secure and never commit it to version control.
- **Check status before transacting.** Use `rare status` and `rare auction status` to inspect on-chain state before sending transactions.
- **Back up your wallet.** If you lose your private key, you lose access to your assets. Store a copy somewhere safe.

### 1Password Test Setup

The default test suite does not require access to a real 1Password vault. To run the optional live 1Password integration, sign in with `op signin` and provide a private-key secret reference:

```bash
RARE_CLI_TEST_OP_PRIVATE_KEY_REF=op://Private/rare-sepolia/private-key \
  npx vitest run test/integration/one-password.test.ts --config vitest.config.ts
```

## Contract Addresses

These are the addresses embedded in the SDK under `@rareprotocol/rare-cli/contracts`.

Core collection and marketplace contracts:

| Network | Factory | Sovereign Factory | Lazy Sovereign Factory | Lazy Batch Mint Factory | Auction | RareMinter |
|---|---|---|---|---|---|---|
| Sepolia | `0x3c7526a0975156299ceef369b8ff3c01cc670523` | `0x46B2850ba7787734F648A6848b5eDE0815C1F8Bf` | `0xc5B8Ad9003673a23d005A6448C74d8955a1a38fA` | `0xE5efBA88D556aDA98124654fE505465b8d494858` | `0xC8Edc7049b233641ad3723D6C60019D1c8771612` | `0xd28Dc0B89104d7BBd902F338a0193fF063617ccE` |
| Mainnet | `0xAe8E375a268Ed6442bEaC66C6254d6De5AeD4aB1` | `0xe980ec62378529d95ba446433f4deb6324129c59` | `0xba798BD606d86D207ca2751510173532899117a1` | `0x40F9E4b420D5A8fF5aED32B5F72A37013c0739B6` | `0x6D7c44773C52D396F43c2D511B81aa168E9a7a42` | `0x5fa112EFeD8297bec0010b312208d223E0cE891E` |
| Base Sepolia | `0x2b181ae0f1aea6fed75591b04991b1a3f9868d51` | — | — | — | `0x1f0c946f0ee87acb268d50ede6c9b4d010af65d2` | — |
| Base | `0xf776204233bfb52ba0ddff24810cbdbf3dbf94dd` | — | — | — | `0x51c36ffb05e17ed80ee5c02fa83d7677c5613de2` | — |

Batch, approval, Liquid Edition, and swap infrastructure:

| Network | Batch Listing | BatchOfferCreator | BatchAuctionHouse | Marketplace Settings | ERC20 Approval Manager | ERC721 Approval Manager | Liquid Factory | Swap Router | V4 Quoter |
|---|---|---|---|---|---|---|---|---|---|
| Sepolia | `0xF2bE72d4343beD375Cb6d0E799a3c003163860e0` | `0x371cca54ef859bb0c7b910581a528ee47773fd56` | `0x293AE7701A7830B1d38A7608EdF86A106d9E2645` | `0x972dEe8fa339ad2D9c6cbDA31b67f98Fac242d13` | `0x4619eB29e84392CE91C27FC936A5c94d1D14b93f` | `0x5fa0a461d3a2Ea3bFDf03e8BD37CAbB4ae84205E` | `0xb1777091C953fa2aC1fD67f2b3e2f61343F5Ce5e` | `0x429c3Ee66E7f6CDA12C5BadE4104aF3277aA2305` | `0x61B3f2011A92d183C7dbaDBdA940a7555Ccf9227` |
| Mainnet | `0x6a190885A806D39A0A8C348bfA1ac762D72E608d` | `0xe15cf80b25272ade261532efdb7912f9104851d4` | `0x71742c7196f1c334C4c038ce6dcDcEE98097F9Da` | `0x61DBF87164d33FD3695256DC8Ba74D3B1d304170` | `0xa837a7eAff154Ab837617Cf7250648D3Ec0A4436` | `0x4bb0Deea6d1A30C601338aAB776d394C2AE5c0F8` | `0x25f993C222fE5e891128a782A5168f1C78629540` | `0xEBd58EdA8408d9EA409f2c2bE8898BD9738f3583` | `0x52F0E24D1c21C8A0cB1e5a5dD6198556BD9E1203` |
| Base Sepolia | — | — | — | — | — | — | — | — | — |
| Base | — | — | — | — | — | — | — | — | — |

## Underlying Solidity Contracts

If you want to inspect the on-chain contracts used by this CLI:

- Token contract used when minting NFTs: [`SovereignBatchMint.sol`](https://github.com/superrare/core/blob/main/src/v2/token/ERC721/sovereign/SovereignBatchMint.sol)
- Factory used for collection deployments: [`SovereignBatchMintFactory.sol`](https://github.com/superrare/core/blob/main/src/v2/token/ERC721/sovereign/SovereignBatchMintFactory.sol)
- Token contract used for RareMinter releases: [`LazySovereignNFT.sol`](https://github.com/superrare/core/blob/main/src/token/ERC721/sovereign/lazy/LazySovereignNFT.sol)
- Factory used for Lazy ERC-721 release collection deployments: [`LazySovereignNFTFactory.sol`](https://github.com/superrare/core/blob/main/src/token/ERC721/sovereign/lazy/LazySovereignNFTFactory.sol)
- Token contract used for lazy batch mint drops: [`LazySovereignBatchMint.sol`](https://github.com/superrare/core/blob/main/src/v2/token/ERC721/sovereign/LazySovereignBatchMint.sol)
- Factory used for lazy batch mint collection deployments: [`LazySovereignBatchMintFactory.sol`](https://github.com/superrare/core/blob/main/src/v2/token/ERC721/sovereign/LazySovereignBatchMintFactory.sol)
- Auction/market contract used for auction operations: [`SuperRareBazaar.sol`](https://github.com/superrare/core/blob/main/src/bazaar/SuperRareBazaar.sol)

## Development (Optional)

Most users should use the globally installed package and run `rare ...` commands directly.
The steps below are only for contributors working on this repository.

The SDK dependency is pinned to an immutable GitHub commit until its account API is released on npm. Installation requires Git and HTTPS access to that repository; npm runs the SDK's prepare build.

```bash
git clone https://github.com/superrare/rare-cli.git
cd rare-cli
npm install
npm run build
```

For development with auto-rebuild:

```bash
npm run dev
```

To test local source changes without publishing a package:

```bash
node dist/index.js --help
# or
npm link
rare --help
```

Requires Node.js 22+. Built with [Commander](https://github.com/tj/commander.js) and [Viem](https://viem.sh).

The account command contract tests run the built CLI against a controlled HTTP fixture; credential storage tests use private temporary directories and multiple Node processes. Run them after building:

```bash
npx vitest run test/contract/auth-cli.test.ts test/integration/auth-storage.test.ts
```

Native keychain tests are opt-in because they access the real OS credential store and may trigger its access controls. With an unlocked macOS Keychain or Linux Secret Service, the following creates and removes a uniquely scoped disposable item:

```bash
RARE_TEST_KEYCHAIN=1 npx vitest run test/integration/auth-keychain.test.ts
```

The auth/profile E2E suite runs the built CLI against deployed non-production Rare API, Auth, and Connect services. It signs in with a dedicated test wallet, approves a device request through Connect's deployed API, reads and updates the account profile, and revokes both sessions. It writes a stable profile marker on the test account. Run it manually, separate from `npm test`:

```bash
export RARE_ACCOUNT_TEST_API_URL=https://your-feature-rare-api.example
export RARE_ACCOUNT_TEST_CONNECT_URL=https://your-feature-connect.example
export RARE_ACCOUNT_TEST_PRIVATE_KEY=... # dedicated, unfunded wallet with an existing SuperRare account
npm run test:auth:e2e
```

The suite also denies a device request and verifies that the CLI cannot sign in or read a profile afterward. It checks that Connect rejects missing or invalid CSRF tokens and a foreign Origin before completing a legitimate approval. Approval uses real HTTP and wallet signatures, not the Reown browser UI.

This command fails if required services or configuration are missing. The default `npm test` remains local. Native keychain testing remains separate.

## License

[MIT](LICENSE)

Login authenticates the wallet without creating a SuperRare account. Profile commands require an existing account and return `account_required` when signup is needed. The live account suite also checks a fresh wallet that has no account.

Public user queries accept an address or one explicit selector:

```bash
rare user get --username artist
rare user get --user-id 123
rare user followers --username artist --page 1 --per-page 20
rare user following --address 0x...
rare user follow --username artist
rare user unfollow --user-id 123
```

Reads are public. Follow/unfollow use the existing signed-in account. Run
`npm run test:follows:e2e` manually after deploying the GQL userId filter and
Rare API follow routes. Set `RARE_ACCOUNT_TEST_API_URL` and the two dedicated
wallet keys documented for account E2E. Use disposable accounts with no existing
follow relationship; the test removes its relationship and logs out afterward.

### Artwork favorites

```bash
rare favorites list --page 1 --per-page 20
rare favorites add 1-0xb932a70a57673d89f4acffbe830e8ed7f75fb9e0-12345
rare favorites status 1-0xb932a70a57673d89f4acffbe830e8ed7f75fb9e0-12345
rare favorites remove 1-0xb932a70a57673d89f4acffbe830e8ed7f75fb9e0-12345
rare nft favorite-count --contract 0xb932a70a57673d89f4acffbe830e8ed7f75fb9e0 --token-id 12345 --chain mainnet
```

The count is public. Every `favorites` command uses your saved account session and an existing SuperRare account.
Lists include artwork identifiers, favorite timestamps, names, and page metadata. There is no command that lists another account's favorites or people who favorited an artwork.

Run `npm run test:favorites:e2e` manually against deployed test services. Set `RARE_ACCOUNT_TEST_API_URL`,
`RARE_ACCOUNT_TEST_PRIVATE_KEY`, and `RARE_ACCOUNT_TEST_ARTWORK_ID`. Use an existing disposable account and a dedicated mainnet artwork it does not already favorite.
The suite runs the built CLI, checks public access before login, and exercises persisted authenticated add, status, list, and removal with cleanup. It runs outside CI and fails on missing fixtures.

### Creator posts

Public posts and comments can be read without signing in:

```bash
rare posts list --username creator --page 1 --per-page 20
rare posts list --address 0x... # Or --user-id 123.
rare posts get 123
rare posts comments 123 --page 1 --per-page 20
```

After `rare auth login`, create posts and comments without constructing JSON:

```bash
rare posts create --title 'Studio update' --body '**New work**'
rare posts create --title 'Studio update' --body-file ./post.md --image-url https://...
rare posts comment 123 --body-file ./comment.md
rare posts favorites add 123
rare posts favorites status 123
rare posts favorites list --page 1 --per-page 20
rare posts favorites remove 123
rare posts delete-comment 123 456
rare posts delete 123
```

`--image-url` accepts shared uploader URLs and can be repeated up to five times.
Favorite lists belong to the signed-in account. Deletion is limited to your own content.

Run `npm run test:posts:e2e` manually after deploying the creator-post routes. Set
`RARE_ACCOUNT_TEST_API_URL` to a non-production HTTPS API origin and
`RARE_ACCOUNT_TEST_PRIVATE_KEY` / `RARE_ACCOUNT_TEST_SECOND_PRIVATE_KEY` to two distinct,
unfunded test wallets with existing SuperRare accounts. The suite uses the built CLI and
deployed services, removes its posts and comments, and revokes its sessions. It is not a CI job.

### Drop announcements and calendar

```bash
rare drops list --from "$FROM" --to "$TO" --username artist
rare drops get 42
rare drops create --starts-at "$STARTS_AT" --headline 'New work' --description 'A new release' --image-url "$IMAGE_URL"
rare drops update 42 --headline 'Updated title'
rare drops delete 42
```

Reads are public. Calendar windows are at most 30 days. Use `--address`, `--username` or `--user-id` to filter a creator. Create and update require an existing account and preserve the website's artist rule: approved SuperRare artists on mainnet, with the existing Sepolia/Base Sepolia exception. Deletion requires ownership. Images must be PNG, JPEG, GIF or WebP URLs returned by the shared uploader. Omitted update fields remain unchanged.

Run `npm run test:drops:e2e` manually after deploying the new routes. Configure `RARE_ACCOUNT_TEST_API_URL` and two distinct existing test accounts through `RARE_ACCOUNT_TEST_PRIVATE_KEY` and `RARE_ACCOUNT_TEST_SECOND_PRIVATE_KEY`. The suite signs in on Sepolia, seeds an image through the live SDK uploader and exercises announcement operations through the built CLI. It deletes its announcements afterward, fails on missing prerequisites, and does not run in CI.

### Durable messaging

```bash
rare messaging inbox
rare messaging people alice
rare messaging direct 123 --body 'Hello'
rare messaging group --title 'Collectors' --invite 123 --invite 456
rare messaging send CONVERSATION_ID --body-file message.md --reply-to MESSAGE_ID --mention 123
rare messaging history CONVERSATION_ID
rare messaging edit CONVERSATION_ID MESSAGE_ID --body 'Updated message'
rare messaging watch CONVERSATION_ID
rare messaging preferences CONVERSATION_ID --notification muted
rare messaging public resolve auction AUCTION_ID
rare messaging public resolve liquid-edition --chain-id 1 --contract-address 0x...
rare messaging public resolve drop-announcement DROP_ID
rare messaging public history ROOM_ID
rare messaging public watch ROOM_ID
rare messaging public send ROOM_ID --body 'Hello'
```

Private commands use the account saved by `rare auth login`. Public room resolution and history do not need login; the first successful send joins the room. System messages are written by trusted backend producers. `public watch` streams newly added entries; reload `public history` to see edits and deletions.

Edits do not require a version number. Use `--expected-version <number>` when editing from a previously read message to reject stale edits. Without it, the latest successful edit wins.

Text accepts `--body` or `--body-file`. Repeat `--mention`, `--attachment` or `--invite` for each account or attachment. Direct, group and send commands generate client UUIDs. For retries, supply the original `--client-message-id` or group `--client-operation-id` with the same payload. Run `rare messaging --help` for read markers, invitations, moderation, previews and image commands.

Run `npm run test:messaging:e2e` manually against a non-production deployment. Set
`RARE_ACCOUNT_TEST_API_URL` and three distinct existing test-account keys:
`RARE_ACCOUNT_TEST_PRIVATE_KEY`, `RARE_ACCOUNT_TEST_SECOND_PRIVATE_KEY`, and
`RARE_ACCOUNT_TEST_THIRD_PRIVATE_KEY`. Keep the first/second pair reserved for
repeatedly declined direct requests; do not accept the request or follow the first
account from the second. The first/third pair is used for an accepted conversation.
Public tests also require `RARE_MESSAGING_TEST_AUCTION_ID`,
`RARE_MESSAGING_TEST_DROP_ID`, `RARE_MESSAGING_TEST_EDITION_ADDRESS`, and
`RARE_MESSAGING_TEST_EDITION_CHAIN_ID`.

The command runs messaging, authorization, and public notification delivery
tests sequentially. It covers thread and member reads, image downloads, access
revocation, app-inbox delivery, and notification preferences. It also checks that
ordinary callers cannot write trusted system messages. Public messages and
transient direct replies are deleted. Request seed messages and closed group
history remain for repeatable runs.


Random NFT sampling uses the existing search command:

```bash
rare search nfts --chain mainnet --sort-by random --per-page 1
rare --json search nfts --chain mainnet --query art --sort-by random --per-page 3
```

The existing chain and market filters still apply. Each request uses native
Typesense random ordering. Random pages are not a stable traversal; choose a
nonrandom sort to page through a complete result set.

Run the built-command live check with
`RARE_ACCOUNT_TEST_API_URL=https://your-feature-api npm run test:nfts:e2e`.


Shared application files use one upload command:

```sh
rare uploads upload ./image.png --access private --content-type image/png
rare messaging attach-image CONVERSATION_ID UPLOAD_ID --width 100 --height 100
```

The first command returns a private `uploadId`; the second associates it with a
conversation and returns an attachment ID for `messaging send --attachment`.
Attach within 24 hours of upload completion. Subsequent reads use messaging
permissions. The SDK browser client persists managed login across reloads; the CLI
continues using its protected persistent credential store.

Live image fixtures use [Picsum](https://picsum.photos/) photographs downloaded during setup and uploaded through the ordinary SDK or CLI paths. The shared `downloadTestImage` helper accepts a seed and dimensions; omitting the seed selects a new photograph. Each download includes a unique JPEG comment so content-addressed cleanup cannot delete another run’s upload. Selected live tests fail if Picsum is unavailable. Local validation and corrupt-file fixtures stay offline.
