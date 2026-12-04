# Contributing

PRs and issue reports welcome. This is a v0 scaffold under active development against [`docs/DESIGN.md`](docs/DESIGN.md) — that doc is the spec; align with it.

## Dev workflow

```bash
yarn install
yarn build          # tsc -> dist/
yarn typecheck      # tsc --noEmit
yarn test           # vitest
yarn lint           # eslint src
```

- **Branches and PRs only — never commit to `main`.** Create the branch before writing code.
- TypeScript is strict (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, no unused locals/params). New optional config fields need `| undefined` in their type. Avoid `any` — use `unknown`, specific interfaces, or generics.
- `yarn typecheck` must pass before you push.

## The `@ospex/sdk` dependency

The market maker is built on [`@ospex/sdk`](https://github.com/ospex-org/ospex-sdk), pinned in `package.json` to an exact GitHub Release tarball URL — `@ospex/sdk` is distributed via GitHub Releases rather than npm (see the SDK's distribution model). `yarn install --frozen-lockfile` resolves it deterministically; no extra setup. Bumping the SDK is `yarn add https://github.com/ospex-org/ospex-sdk/releases/download/v<ver>/ospex-sdk-<ver>.tgz` after reading the release notes — pre-1.0 minors are not guaranteed to be additive ([`AGENT_CONTRACT.md`](https://github.com/ospex-org/ospex-sdk/blob/main/docs/AGENT_CONTRACT.md) §12). Never use a caret range — a money-moving bot must not float SDK behaviour.

## Hard rules (from `docs/DESIGN.md`)

- **The v2 code never calls the Ospex contracts directly.** It goes through `@ospex/sdk`, and only `src/ospex/` imports it. **In the v3 code, only `src/chain/` calls the contracts, only `src/courier/` talks to the courier, and only `src/signer/` signs.**
- **No upstream odds-provider names in committed files** — docs, README, code comments, CLI output, telemetry payloads, configs, examples. The SDK's provider-specific wire-field names are confined to `src/ospex/` and mapped to neutral terms (`referenceGameId` / `upstreamGameId`) everywhere else. See `docs/DESIGN.md §16`.
- **The house taker belongs here only as a separate program.** `ospex-taker` has independent configuration, wallet, state, lock and stop control; it reads the chain and quote store, never maker state, and excludes house quotes. No general flow / observer / scorecard harness belongs here. See `docs/DESIGN.md §16` and [`docs/HOUSE_TAKER.md`](docs/HOUSE_TAKER.md).
- **Live write paths stay gated behind the two-key live model.** `submit` / cancel / approve ARE implemented, but every write is reachable only when BOTH `mode.dryRun: false` in the config AND the `--live` flag are set — either alone runs the shadow (dry-run) loop. Don't add a new write path that can fire without that two-key gate or that bypasses the `dryRun` default. See `docs/DESIGN.md §8` (two-key model) / §14.
- **Safety defaults stay safe.** Don't loosen `mode.dryRun: true`, the two-key live model, the conservative caps, or the short-expiry default in the example config without a very good reason.

## Tests

New behaviour gets tests (`vitest`, under `tests/` or co-located `*.test.ts`). The pricing math, the risk engine's latent-exposure accounting, the aggregate-allowance target, and config-schema validation are the load-bearing units — keep their coverage tight. (`yarn test` runs `vitest run` — no `--passWithNoTests`; the suite must not be able to silently regress to zero tests.)
