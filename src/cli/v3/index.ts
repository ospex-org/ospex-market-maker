import { Command, InvalidArgumentError } from 'commander';

import { loadSettings } from '../../settings/index.js';
import { readV3Status, renderV3StatusJson, renderV3StatusText, v3StatusExitCode } from './status.js';
import { monthOf, readV3Summary, renderV3SummaryJson, renderV3SummaryText, v3SummaryExitCode } from './summary.js';

/** The process's exits: done, and refused or failed. */
const EXIT_OK = 0;
const EXIT_FAILED = 1;

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function fail(command: string, e: unknown): never {
  process.stderr.write(`ospex-mm v3 ${command}: ${messageOf(e)}\n`);
  process.exit(EXIT_FAILED);
}

function wholePasses(raw: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new InvalidArgumentError('a whole number of passes, 1 or more');
  return n;
}

const stdout = { write: (s: string): boolean => process.stdout.write(s) };

/**
 * The v3 commands, under `v3` while v2's `run`, `status` and `summary` keep the top level: `run`, `status`,
 * `summary --month`, `cancel-held` and `resend-held`. Each reads the v3 settings file named by `--config`. The live
 * wiring of `run`, `cancel-held` and `resend-held`, a keystore or a network, is loaded inside their actions: a command
 * refused at its arguments, a hash given to `cancel-held` or `resend-held` among them, loads none of it. Neither
 * `cancel-held` nor `resend-held` takes an argument, and `resend-held` opens no keystore.
 */
export function v3Commands(): Command {
  const v3 = new Command('v3').description('The v3 maker: its loop, its state, its month, and the hand step that ends a hold.');

  v3.command('run')
    .description('Runs the maker: locks, records, the start stops, then one pass at a time until SIGINT or SIGTERM, then stops every live quote. Sends no transaction. The passphrase comes from OSPEX_KEYSTORE_PASSPHRASE, else a prompt on the terminal.')
    .requiredOption('-c, --config <path>', 'the v3 settings file')
    .option('--max-passes <n>', 'stop cleanly after this many ordinary passes', wholePasses)
    .action(async (opts: { config: string; maxPasses?: number }) => {
      const { runV3 } = await import('./run.js');
      await runV3({ settingsPath: opts.config, maxPasses: opts.maxPasses ?? null, out: stdout }).catch((e: unknown) => fail('run', e));
      process.exit(EXIT_OK);
    });

  v3.command('status')
    .description('Reads the state folder: its records, the hold and its operation, the reservations, the fills and the cursor. No keystore, no network, no writes.')
    .requiredOption('-c, --config <path>', 'the v3 settings file')
    .option('--json', 'a JSON envelope on stdout')
    .action((opts: { config: string; json?: boolean }) => {
      let stateDir: string;
      try {
        stateDir = loadSettings(opts.config).stateDir;
      } catch (e) {
        return fail('status', e);
      }
      const status = readV3Status(stateDir);
      if (opts.json === true) renderV3StatusJson(status, stdout);
      else renderV3StatusText(status, stdout);
      process.exit(v3StatusExitCode(status));
    });

  v3.command('summary')
    .description("The month's table from the event files in the state folder, read in either form: each kind's count, one row a fill, and every line it could not place.")
    .requiredOption('-c, --config <path>', 'the v3 settings file')
    .option('--month [YYYY-MM]', 'the UTC month; this one when no month is given')
    .option('--json', 'a JSON envelope on stdout')
    .action((opts: { config: string; month?: string | boolean; json?: boolean }) => {
      try {
        const stateDir = loadSettings(opts.config).stateDir;
        const month = typeof opts.month === 'string' ? opts.month : monthOf(new Date());
        const summary = readV3Summary(stateDir, month);
        if (opts.json === true) renderV3SummaryJson(summary, stdout);
        else renderV3SummaryText(summary, stdout);
        process.exit(v3SummaryExitCode(summary));
      } catch (e) {
        fail('summary', e);
      }
    });

  v3.command('cancel-held')
    .description("The hand step that ends a hold after lost records: cancelAll of the account, to the matching contract, bound to the active hold, its hash recorded before it is sent. Refused with no hold, and while the hold's operation is not resolved final. The passphrase comes from OSPEX_KEYSTORE_PASSPHRASE, else a prompt on the terminal.")
    .requiredOption('-c, --config <path>', 'the v3 settings file')
    .allowExcessArguments(false)
    .action(async (opts: { config: string }) => {
      const { cancelHeldLive, handExitCode, handLine } = await import('./cancel-held.js');
      const answer = await cancelHeldLive(opts.config).catch((e: unknown) => fail('cancel-held', e));
      stdout.write(`${handLine(answer)}\n`);
      process.exit(handExitCode(answer));
    });

  v3.command('resend-held')
    .description("Send the held operation's kept transaction again.")
    .requiredOption('-c, --config <path>', 'the v3 settings file')
    .allowExcessArguments(false)
    .action(async (opts: { config: string }) => {
      const { replayExitCode, replayLine, resendHeldLive } = await import('./resend-held.js');
      const answer = await resendHeldLive(opts.config).catch((e: unknown) => fail('resend-held', e));
      stdout.write(`${replayLine(answer)}\n`);
      process.exit(replayExitCode(answer));
    });

  return v3;
}
