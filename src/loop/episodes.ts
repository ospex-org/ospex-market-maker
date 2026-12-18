import { spawnSync } from 'node:child_process';

import type { Address } from 'viem';

import { HAND_STEP } from '../hold/release.js';
import type { MoneyAnswer } from '../policy/money.js';
import { printLifecycle, type EventWriter } from '../records/index.js';
import { formatUSDC } from '../taker/config.js';
import { DAY_MS, REQUEST_TIMEOUT_MS } from './limits.js';

/** What can stop working: the chain, the feed or the courier. */
export type Quiet = 'chain' | 'feed' | 'courier';

/**
 * What can hold a signature for an episode: the balance, the allowance, a floor, the courier's budget, the version not
 * final, the relay not registered, or a number older than the staleness ceiling.
 */
export type Hold = 'balance' | 'allowance' | 'floor' | 'budget' | 'version' | 'registration' | 'stale';

/** The holds that are reported, each as its line with its numbers: the balance and the allowance. */
type MoneyHold = 'balance' | 'allowance';

/** What a balance hold's report is made from: the money check's answer over all the pass wants out, and the account. */
export type BalanceHeld = Extract<MoneyAnswer, { kind: 'heldByBalance' }> & { account: Address };

/** What an allowance hold's report is made from: the money check's answer over all the pass wants out. */
export type AllowanceHeld = Extract<MoneyAnswer, { kind: 'heldByAllowance' }>;

/** A held balance's line: what the wallet has, what all it wants out could take, the reserve, what to send where. */
function balanceHeldLine(m: BalanceHeld): string {
  const short = m.need + m.reserve - m.balance;
  return `balance: holding back quotes. The wallet has ${formatUSDC(m.balance)} USDC. Everything it wants out could take ${formatUSDC(m.need)}, and ${formatUSDC(m.reserve)} is kept in reserve. Send ${formatUSDC(short)} USDC or more to ${m.account}. The held quotes go out by themselves.`;
}

/** A held allowance's line: what all it wants out could draw, what the approval has left, and what to raise it to. */
function allowanceHeldLine(m: AllowanceHeld): string {
  return `allowance: holding back quotes. Everything it wants out could draw ${formatUSDC(m.counted)} USDC and the approval has ${formatUSDC(m.allowance)} left. Raise the approval to ${formatUSDC(m.counted)} USDC or more with the by-hand tool's approve command. The held quotes go out by themselves.`;
}

/** A released hold's line, with the balance or the approval that the pass read. */
function releasedLine(read: { balance: bigint } | { allowance: bigint }): string {
  return 'balance' in read ? `balance: no longer holding back quotes. The wallet has ${formatUSDC(read.balance)} USDC.` : `allowance: no longer holding back quotes. The approval has ${formatUSDC(read.allowance)} USDC left.`;
}

/** The kind a report is sent under: the report command's first argument after its own. */
export type ReportKind = 'not working' | 'working' | 'held' | 'released' | 'resumed' | 'start refused' | 'cap held' | 'cap released' | 'approval low';

/**
 * Runs the report command once, with no shell: its program and arguments, then the kind and one line. Records its exit
 * status, or why it did not run, and never tries it again.
 */
export function runReport(command: readonly string[] | null, kind: ReportKind, line: string, writer: EventWriter): void {
  const [program, ...args] = command ?? [];
  if (program === undefined) return;
  const ran = spawnSync(program, [...args, kind, line.replace(/[\r\n]+/g, ' ')], { shell: false, stdio: 'ignore', timeout: REQUEST_TIMEOUT_MS });
  const error = ran.error === undefined ? null : 'code' in ran.error ? ran.error.code : ran.error.name;
  writer.write('reported', { report: kind, status: ran.status, signal: ran.signal, error: typeof error === 'string' ? error : null });
}

/**
 * Episodes: something not working, or a hold. Each is written and reported once when it begins, again once a day while
 * it lasts, and once when it ends. A pass that finds nothing new writes nothing.
 */
export class Episodes {
  readonly #open = new Map<string, number>();
  readonly #writer: EventWriter;
  readonly #command: readonly string[] | null;
  readonly #wallMs: () => number;
  readonly #out: { write(text: string): unknown };

  constructor(writer: EventWriter, command: readonly string[] | null, wallMs: () => number, out: { write(text: string): unknown }) {
    this.#writer = writer;
    this.#command = command;
    this.#wallMs = wallMs;
    this.#out = out;
  }

  /** Whether an episode is open. */
  isOpen(key: string): boolean {
    return this.#open.has(key);
  }

  /** A quiet chain, feed or courier: written and reported when it begins and once a day while it lasts. */
  notWorking(what: Quiet, detail: string): void {
    if (!this.#due(`quiet:${what}`)) return;
    this.#writer.write('notWorking', { what, state: 'not working', detail });
    printLifecycle('not working', `${what}: ${detail}`, this.#out);
    runReport(this.#command, 'not working', `${what}: ${detail}`, this.#writer);
  }

  /** The chain, feed or courier working again: written and reported once, only after an episode. */
  working(what: Quiet): void {
    if (!this.#open.delete(`quiet:${what}`)) return;
    this.#writer.write('notWorking', { what, state: 'working' });
    runReport(this.#command, 'working', what, this.#writer);
  }

  /**
   * A hold on one key: written when it begins, and once a day while it lasts. The balance and the allowance are also
   * reported then, each as its line, with the numbers of the pass that finds it due; every other hold is not reported.
   */
  held(hold: 'balance', key: string, detail: Record<string, unknown>, money: BalanceHeld): void;
  held(hold: 'allowance', key: string, detail: Record<string, unknown>, money: AllowanceHeld): void;
  held(hold: Exclude<Hold, MoneyHold>, key: string, detail: Record<string, unknown>): void;
  held(hold: Hold, key: string, detail: Record<string, unknown>, money?: BalanceHeld | AllowanceHeld): void {
    if (!this.#due(`hold:${hold}:${key}`)) return;
    this.#writer.write('held', { hold, key, state: 'held', ...detail });
    if (money !== undefined) runReport(this.#command, 'held', money.kind === 'heldByBalance' ? balanceHeldLine(money) : allowanceHeldLine(money), this.#writer);
  }

  /**
   * A hold's end: written once, only after an episode. The balance's and the allowance's are also reported, each as its
   * line, with the balance or the approval that the same pass read; every other is not reported.
   */
  released(hold: 'balance', key: string, read: { balance: bigint }): void;
  released(hold: 'allowance', key: string, read: { allowance: bigint }): void;
  released(hold: Exclude<Hold, MoneyHold>, key: string): void;
  released(hold: Hold, key: string, read?: { balance: bigint } | { allowance: bigint }): void {
    if (!this.#open.delete(`hold:${hold}:${key}`)) return;
    this.#writer.write('held', { hold, key, state: 'released' });
    if (read !== undefined) runReport(this.#command, 'released', releasedLine(read), this.#writer);
  }

  /**
   * The hold after lost records: written, printed and reported when it begins, naming its id and the one hand step that
   * ends it, and again once a day while it lasts, with what was last read of its operation.
   */
  recordsHeld(holdId: string, lastRead: string): void {
    if (!this.#due(`hold:records:${holdId}`)) return;
    const line = `hold ${holdId}; ended only by ${HAND_STEP}; last read: ${lastRead}`;
    this.#writer.write('held', { hold: 'records', key: holdId, state: 'held', lastRead });
    printLifecycle('held: records lost', line, this.#out);
    runReport(this.#command, 'held', `records lost: ${line}`, this.#writer);
  }

  /** The end of the hold after lost records: written, printed and reported as resumed, once. */
  recordsReleased(holdId: string, line: string): void {
    this.#open.delete(`hold:records:${holdId}`);
    this.#writer.write('held', { hold: 'records', key: holdId, state: 'released' });
    printLifecycle('resumed', line, this.#out);
    runReport(this.#command, 'resumed', line, this.#writer);
  }

  /** The open hold keys of one kind. */
  openHolds(hold: Hold): string[] {
    const prefix = `hold:${hold}:`;
    return [...this.#open.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  }

  /** Whether an episode is to be written now: it is new, or a day has passed since it was last written. */
  #due(key: string): boolean {
    const now = this.#wallMs();
    const last = this.#open.get(key);
    if (last !== undefined && now - last < DAY_MS) return false;
    this.#open.set(key, now);
    return true;
  }
}
