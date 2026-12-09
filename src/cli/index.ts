#!/usr/bin/env node
/**
 * `ospex-mm` — reference market maker CLI for Ospex.
 *
 * Command surface (DESIGN §3): `doctor`, `quote`, `candidates`, `run`,
 * `cancel-stale`, `status`, `summary`. Wired so far: `doctor` + `quote --dry-run`
 * + `candidates` (strictly read-only),
 * `run --dry-run` (the shadow loop — posts nothing) + `run --live` (executes the
 * reconcile's submits / off-chain cancels on chain — the two-key model from
 * DESIGN §8 gates it — plus fill detection, the position-status poll, boot-time
 * auto-approve with a wallet-bounded target, the daily POL gas-budget verdict,
 * auto-settle / auto-claim, and the on-chain kill path on shutdown when
 * `killCancelOnChain: true`), `cancel-stale [--authoritative]` (the one-shot
 * operator cleanup — off-chain by default, on-chain with the flag (per-commitment, or one raiseMinNonce per speculation under `orders.onchainCancelStrategy: bulk-nonce`)),
 * `status` (read-only state snapshot + optional live `positions.status(maker)`
 * totals), and `summary` (the NDJSON-log aggregator). The full command surface
 * is now wired; the remaining Phase-3 work is the live-mode `summary` metrics
 * + P&L. The `raiseMinNonce` bulk-invalidate path has shipped (DESIGN §7) —
 * opt-in via `orders.onchainCancelStrategy: bulk-nonce`.
 *
 * CLI conventions (mirroring the SDK's AGENT_CONTRACT):
 *   - `--json` prints a `{ schemaVersion: N, … }` envelope on stdout (N is 1 for
 *     most commands; `candidates` is at 2); everything
 *     else goes to stderr. (`run` has no `--json` — it's a loop, not a query; its
 *     structured output is the NDJSON event log under `telemetry.logDir`.)
 *   - exit `0` on success, `1` on any failure (config load, operational error, a
 *     "no" answer from `doctor`'s dry-run-shadow readiness or `quote`'s `canQuote`,
 *     an unavailable `run` mode).
 *
 * `v3` groups the v3 maker's commands, `v3 run`, `v3 status`, `v3 summary --month` and `v3 cancel-held`, in
 * `./v3/`; v2's commands keep the top level beside them.
 *
 * The per-command logic lives in `./doctor.ts` / `./quote.ts` / `./candidates.ts`
 * / `./run.ts` / `./summary.ts` as functions returning typed reports (or, for
 * `run`, just running the loop); this module is the thin commander wrapper —
 * parse args, load config, build the adapter, call the function, render, exit.
 */

import { Command } from 'commander';

import { loadConfig, type Config, type Sport } from '../config/index.js';
import { createOspexAdapter, type Hex } from '../ospex/index.js';
import { CancelStaleRefused, cancelStaleExitCode, renderCancelStaleReportJson, renderCancelStaleReportText, runCancelStale } from './cancel-stale.js';
import { candidatesExitCode, renderCandidatesReportJson, renderCandidatesReportText, resolveHours, resolveSports, runCandidates } from './candidates.js';
import { doctorExitCode, renderDoctorReportJson, renderDoctorReportText, runDoctor } from './doctor.js';
import { quoteExitCode, renderQuoteReportJson, renderQuoteReportText, runQuote } from './quote.js';
import { RunRefused, runRun } from './run.js';
import { renderStatusReportJson, renderStatusReportText, runStatus, statusExitCode } from './status.js';
import { renderSummaryReportJson, renderSummaryReportText, runSummary, summaryExitCode, type RunSummary } from './summary.js';
import { v3Commands } from './v3/index.js';

const DEFAULT_CONFIG_PATH = './ospex-mm.yaml';

// ── small helpers ────────────────────────────────────────────────────────────

const stdout = { write: (s: string): void => void process.stdout.write(s) };

/** Print to stderr and exit 1. Used for config-load failures and operational errors. */
function fail(message: string): never {
  process.stderr.write(`ospex-mm: ${message}\n`);
  process.exit(1);
}

function loadConfigOrExit(path: string): Config {
  try {
    return loadConfig(path);
  } catch (e) {
    return fail(`failed to load config from ${path}: ${(e as Error).message}`);
  }
}

function parseAddressOrExit(raw: string | undefined): Hex | undefined {
  if (raw === undefined) return undefined;
  const hex = raw.toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{40}$/.test(hex)) return fail(`--address must be a 0x-prefixed 40-hex-char wallet address, got "${raw}"`);
  return `0x${hex}` as Hex;
}

// ── program ──────────────────────────────────────────────────────────────────

const program = new Command();
program
  .name('ospex-mm')
  .description('Reference market maker for the Ospex protocol — clone, configure, run.')
  .showHelpAfterError();

program
  .command('doctor')
  .description('Readiness check: config, keystore, API, RPC, balances, allowances, state — plus a "Ready to" matrix.')
  .option('-c, --config <path>', 'path to the config YAML', DEFAULT_CONFIG_PATH)
  .option('-a, --address <addr>', 'wallet address to check (defaults to the keystore; passing it avoids a passphrase prompt and keeps the call read-only)')
  .option('--json', 'emit a JSON envelope { schemaVersion: 1, doctor: … } on stdout')
  .action(async (opts: { config: string; address?: string; json?: boolean }) => {
    const config = loadConfigOrExit(opts.config);
    const address = parseAddressOrExit(opts.address);
    const adapter = createOspexAdapter(config);
    const report = await runDoctor({
      config,
      configPath: opts.config,
      adapter,
      ...(address !== undefined ? { address } : {}),
    }).catch((e: unknown): never => fail(`doctor failed: ${(e as Error).message}`));
    if (opts.json === true) renderDoctorReportJson(report, stdout);
    else renderDoctorReportText(report, stdout);
    process.exit(doctorExitCode(report));
  });

program
  .command('quote')
  .description('Compute a two-sided MONEYLINE quote for a contest (moneyline only — for spread/total previews use `run --dry-run`). Dry-run only — never posts.')
  .argument('<contestId>', 'the contest to price')
  .option('-c, --config <path>', 'path to the config YAML', DEFAULT_CONFIG_PATH)
  .option('--dry-run', 'required — `quote` is a preview in v0 (posting quotes is `run --live`, Phase 3)')
  .option('--json', 'emit a JSON envelope { schemaVersion: 1, quote: … } on stdout')
  .action(async (contestId: string, opts: { config: string; dryRun?: boolean; json?: boolean }) => {
    if (opts.dryRun !== true) {
      fail('`quote` is dry-run-only in v0 — pass --dry-run. (Posting quotes is `ospex-mm run --live`.)');
    }
    const config = loadConfigOrExit(opts.config);
    const adapter = createOspexAdapter(config);
    const report = await runQuote({ contestId, config, adapter }).catch((e: unknown): never =>
      fail(`quote failed for contest ${contestId}: ${(e as Error).message}`),
    );
    if (opts.json === true) renderQuoteReportJson(report, stdout);
    else renderQuoteReportText(report, stdout);
    process.exit(quoteExitCode(report));
  });

program
  .command('candidates')
  .description('Read-only operator preflight: the (contest, market) pairs the MM could quote right now (verified contest + open speculation for each configured market + reference odds) plus upcoming games that can be turned into quotable contests. Market-aware — classifies each market in marketSelection.markets (default moneyline). Signer-free — no keystore, no passphrase prompt, no writes. An empty listing is a valid answer (exit 0).')
  .option('-c, --config <path>', 'path to the config YAML', DEFAULT_CONFIG_PATH)
  .option('--sport <sport>', 'restrict to one sport (default: config marketSelection.sports)')
  .option('--hours <n>', 'look-ahead window in hours, integer 1-720 (default: config marketSelection.maxStartsWithinHours). The games leg uses the full window; the contests leg is capped at 168h — the contests API max')
  .option('--allowlist-only', 'restrict the listing to marketSelection.contestAllowList — mirrors what `run` would actually quote (drops off-allow-list contests and setup rows); requires a non-empty allow-list')
  .option('--json', 'emit a JSON envelope { schemaVersion: 2, candidates: … } on stdout')
  .action(async (opts: { config: string; sport?: string; hours?: string; allowlistOnly?: boolean; json?: boolean }) => {
    const config = loadConfigOrExit(opts.config);
    let sports: Sport[];
    let hours: number;
    try {
      sports = resolveSports(opts.sport, config);
      hours = resolveHours(opts.hours, config);
    } catch (e) {
      return fail((e as Error).message);
    }
    const adapter = createOspexAdapter(config);
    const report = await runCandidates({ config, adapter, sports, hours, allowlistOnly: opts.allowlistOnly === true }).catch((e: unknown): never =>
      fail(`candidates failed: ${(e as Error).message}`),
    );
    if (opts.json === true) renderCandidatesReportJson(report, stdout);
    else renderCandidatesReportText(report, stdout);
    process.exit(candidatesExitCode(report));
  });

program
  .command('run')
  .description('Run the market-maker loop. --dry-run is the shadow loop (discovers, prices, reconciles, logs would-be quotes; posts nothing). --live posts real commitments (and also requires mode.dryRun: false in the config — the two-key model, DESIGN §8); the keystore passphrase comes from OSPEX_KEYSTORE_PASSPHRASE, else a TTY prompt.')
  .option('-c, --config <path>', 'path to the config YAML', DEFAULT_CONFIG_PATH)
  .option('--dry-run', 'run the shadow loop — everything except the writes (DESIGN §8)')
  .option('--live', 'post real commitments — also requires mode.dryRun: false in the config (the two-key model); reads the keystore passphrase from OSPEX_KEYSTORE_PASSPHRASE, else prompts on a TTY')
  .option('-a, --address <addr>', 'maker wallet address (dry-run only; in live mode the address is the signer\'s — passing it with --live is refused)')
  .option('-k, --keystore <path>', 'path to a v3 keystore — overrides config wallet.keystorePath / OSPEX_KEYSTORE_PATH')
  .option('--ignore-missing-state', 'proceed even if the persisted state is missing/corrupt — attests no prior run left a still-matchable commitment (DESIGN §12)')
  .option('--yes', 'confirm dangerous defaults — currently: approvals.mode=unlimited under --live with autoApprove=true (sets the PositionModule USDC allowance to MaxUint256). No effect otherwise')
  .action(async (opts: { config: string; dryRun?: boolean; live?: boolean; address?: string; keystore?: string; ignoreMissingState?: boolean; yes?: boolean }) => {
    const wantDry = opts.dryRun === true;
    const wantLive = opts.live === true;
    if (wantDry && wantLive) fail('pass exactly one of --dry-run / --live, not both');
    if (!wantDry && !wantLive) fail('pass --dry-run (the shadow loop) or --live (post real commitments — also requires mode.dryRun: false in the config)');
    let config = loadConfigOrExit(opts.config);
    if (opts.keystore !== undefined) config = { ...config, wallet: { ...config.wallet, keystorePath: opts.keystore } };
    const address = parseAddressOrExit(opts.address);
    await runRun({
      config,
      configPath: opts.config,
      mode: wantLive ? 'live' : 'dry-run',
      ...(address !== undefined ? { address } : {}),
      ignoreMissingState: opts.ignoreMissingState === true,
      confirmUnlimited: opts.yes === true,
    }).catch((e: unknown): never => {
      if (e instanceof RunRefused) return fail(e.message);
      return fail(`run failed: ${(e as Error).message}`);
    });
    // `runRun` returns only on a graceful shutdown (kill-switch file / SIGTERM / SIGINT).
    process.exit(0);
  });

program
  .command('summary')
  .description('Aggregate the NDJSON event logs under telemetry.logDir into the run metrics (quote competitiveness, quote age, latent-exposure peak, candidate/error counts, …).')
  .option('-c, --config <path>', 'path to the config YAML', DEFAULT_CONFIG_PATH)
  .option('--since <ts>', 'only aggregate events at/after this ISO-8601 timestamp (e.g. 2026-05-12T14:00:00Z)')
  .option('--json', 'emit a JSON envelope { schemaVersion: 1, summary: … } on stdout')
  .action((opts: { config: string; since?: string; json?: boolean }) => {
    const config = loadConfigOrExit(opts.config);
    let summary: RunSummary;
    try {
      summary = runSummary({ config, ...(opts.since !== undefined ? { sinceIso: opts.since } : {}) });
    } catch (e) {
      return fail(`summary failed: ${(e as Error).message}`);
    }
    if (opts.json === true) renderSummaryReportJson(summary, stdout);
    else renderSummaryReportText(summary, config.telemetry.logDir, stdout);
    process.exit(summaryExitCode(summary));
  });

program
  .command('cancel-stale')
  .description('One-shot operator command: pull every still-matchable tracked commitment whose age exceeds orders.staleAfterSeconds (records already past expiry + orders.expiryReleaseGraceSeconds are skipped — dead on chain, so there is nothing matchable to invalidate; the runner ages them out to expired). The off-chain (gasless) DELETE applies to visibleOpen records only — a partiallyFilled remainder canNOT be off-chain-cancelled (the API returns 409 once a commitment has matched), so it is skipped off-chain (counted in offchainSkippedPartial) and only --authoritative kills its remaining capacity on chain. --authoritative authoritatively invalidates every non-terminal record (visibleOpen + softCancelled + partiallyFilled) on chain — one cancelCommitment per record by default, or one raiseMinNonce per (contest, scorer, line) speculation under orders.onchainCancelStrategy:bulk-nonce (which falls back to per-record for a speculation whose floor would catch a keeper, or a record with no locally-known nonce); costs POL gas, drawn from the emergency reserve via mayUseReserve:true. STOP `run --live` FIRST — the JSON state file is not multi-process safe (DESIGN §12); cancel-stale shares run\'s single-process state.dir lock, so it will refuse while a run loop is live. Requires mode.dryRun:false in the config (the two-key principle from `run --live`); reads the keystore passphrase from OSPEX_KEYSTORE_PASSPHRASE, else prompts on a TTY. Exits non-zero if any record failed to cancel (errored > 0), a gas-budget denial blocked the on-chain leg (gasDenied > 0), or a legacy book-hidden record had no recoverable signed payload so the authoritative cancel was blocked (blockedMissingPayload > 0).')
  .option('-c, --config <path>', 'path to the config YAML', DEFAULT_CONFIG_PATH)
  .option('--authoritative', 'also authoritatively invalidate on chain — one cancelCommitment per record (default), or one raiseMinNonce per speculation under orders.onchainCancelStrategy:bulk-nonce — gas-gated with mayUseReserve:true (operator-explicit, like the shutdown kill path). Without this, only the gasless off-chain DELETE runs and the signed payload stays matchable on chain until natural expiry.')
  .option('-k, --keystore <path>', 'path to a v3 keystore — overrides config wallet.keystorePath / OSPEX_KEYSTORE_PATH')
  .option('--ignore-missing-state', 'proceed even if the persisted state is missing while prior telemetry exists — attests no prior run left a still-matchable commitment (same semantics as `run --live`, DESIGN §12)')
  .option('--json', 'emit a JSON envelope { schemaVersion: 1, cancelStale: … } on stdout')
  .action(async (opts: { config: string; authoritative?: boolean; keystore?: string; ignoreMissingState?: boolean; json?: boolean }) => {
    let config = loadConfigOrExit(opts.config);
    if (opts.keystore !== undefined) config = { ...config, wallet: { ...config.wallet, keystorePath: opts.keystore } };
    const report = await runCancelStale({
      config,
      configPath: opts.config,
      authoritative: opts.authoritative === true,
      ignoreMissingState: opts.ignoreMissingState === true,
    }).catch((e: unknown): never => {
      if (e instanceof CancelStaleRefused) return fail(e.message);
      return fail(`cancel-stale failed: ${(e as Error).message}`);
    });
    if (opts.json === true) renderCancelStaleReportJson(report, stdout);
    else renderCancelStaleReportText(report, stdout);
    process.exit(cancelStaleExitCode(report));
  });

program
  .command('status')
  .description('Read-only snapshot of the persisted state: commitments by lifecycle, positions by status (with USDC sums), a per-market breakdown of both (moneyline / spread / total), today + lifetime gas / fees, the PnL snapshot, and the last run id — plus, when a maker address can be resolved without decrypting the keystore (--address, or a v3 keystore with a plaintext `address` field), the SDK\'s `positions.status(maker)` totals from the API. No keystore unlock; no writes; always exits 0.')
  .option('-c, --config <path>', 'path to the config YAML', DEFAULT_CONFIG_PATH)
  .option('-a, --address <addr>', 'maker wallet address (read-only override — keeps the call signer-free; lets the live position read run without an ethers-style keystore)')
  .option('--json', 'emit a JSON envelope { schemaVersion: 1, status: … } on stdout')
  .action(async (opts: { config: string; address?: string; json?: boolean }) => {
    const config = loadConfigOrExit(opts.config);
    const address = parseAddressOrExit(opts.address);
    const adapter = createOspexAdapter(config);
    const report = await runStatus({
      config,
      configPath: opts.config,
      adapter,
      ...(address !== undefined ? { address } : {}),
    }).catch((e: unknown): never => fail(`status failed: ${(e as Error).message}`));
    if (opts.json === true) renderStatusReportJson(report, stdout);
    else renderStatusReportText(report, stdout);
    process.exit(statusExitCode(report));
  });

program.addCommand(v3Commands());

program.parseAsync(process.argv).catch((e: unknown) => {
  process.stderr.write(`ospex-mm: ${(e as Error).message}\n`);
  process.exit(1);
});
