import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeFunctionData, decodeFunctionResult, encodeFunctionData, encodeFunctionResult, getAddress, isHex, keccak256, recoverTransactionAddress, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GAME_STATUS, GAMES_ABI } from '../../src/chain/abi.js';
import { OPEN_GAMES_PAGE } from '../../src/chain/cut.js';
import { CANCEL_ALL_ABI } from '../../src/hand/build.js';
import { OPERATIONS_FOLDER, readKeptTransaction, readOperation } from '../../src/hold/journal.js';
import { READ_BUDGET_MS } from '../../src/loop/limits.js';
import { utcDay } from '../../src/records/index.js';
import { saveState, type MakerState } from '../../src/state/v3/index.js';
import { buildTree, childEnvironment, childEvents, now, placeFor, removeBuilt, signedIn, startChild, startRelay, TREE, watchSigning, writeKeyFile, writeSettings, type Built, type Child, type Exchange, type Place, type Relay, type RelayRules, type Verdict } from './built.js';
import { receiptOnceMined, setOf, type RawReceipt } from './chain.js';
import { startRig, type Rig } from './courier.js';
import { startMakerRig, type EventLine, type MakerRig } from './maker.js';
import { callData, type RpcCall } from './proxy.js';

/** The longest one start of the whole command line under the TypeScript loader may take. */
const START_MS = 60_000;
/** A transaction hash made up for the line, naming no transaction. */
const TX = `0x${'b'.repeat(64)}`;
/** The command line's entry, as the user starts it. */
const CLI = join(process.cwd(), 'src', 'cli', 'index.ts');
/** The TypeScript loader the source line is started under, named by its file in the tree. */
const LOADER = pathToFileURL(join(TREE, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

/** A folder of its own for the settings path the line names; the line is refused before it is read. */
const FOLDER = mkdtempSync(join(tmpdir(), 'v3-cli-'));
afterAll(() => rmSync(FOLDER, { recursive: true, force: true }));

/** The source line's own home, temporary and working folders. */
const SOURCE_PLACE = placeFor('source');
afterAll(() => rmSync(SOURCE_PLACE.root, { recursive: true, force: true }));

/** The whole command line started with `v3 cancel-held` and the given words: its exit status and its error output. */
function cancelHeldLine(args: string[]): { status: number | null; stderr: string } {
  const r = spawnSync(process.execPath, ['--import', LOADER, CLI, 'v3', 'cancel-held', ...args], {
    encoding: 'utf8',
    timeout: START_MS,
    cwd: SOURCE_PLACE.work,
    env: childEnvironment(SOURCE_PLACE),
    windowsHide: true,
  });
  return { status: r.status, stderr: r.stderr };
}

describe('v3 cancel-held takes no hash, the whole command line started', () => {
  it('a typed hash as an argument: refused at the arguments, exit 1', () => {
    const r = cancelHeldLine(['-c', join(FOLDER, 'made-up.yaml'), TX]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('too many arguments');
  });

  it('a hash given as an option: refused at the arguments, exit 1', () => {
    const r = cancelHeldLine(['-c', join(FOLDER, 'made-up.yaml'), '--tx', TX]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown option '--tx'");
  });
});

/** The program built from this tree's source for the cases below, once for the file. */
let built: Built | null = null;
beforeAll(async () => {
  built = await buildTree();
});
afterAll(() => {
  if (built !== null) removeBuilt(built);
});

function program(): Built {
  if (built === null) throw new Error('the tree was not built');
  return built;
}

/** How often a case looks again at what a child or a relay has done. */
const LOOK_MS = 100;
/** How often the preparation reads the child's records, which grow to tens of thousands of lines. */
const RECORDS_LOOK_MS = 2_000;
/** The longest a child maker runs before its watchdog stops its whole process tree. */
const RUN_LIMIT_MS = 600_000;
/** The longest the child of the 70,000 rows runs. */
const WALK_LIMIT_MS = 1_200_000;
/** The longest one `v3 cancel-held` runs. */
const HAND_LIMIT_MS = 120_000;
/** How long a new tied game may take to be signed and posted by a child whose reads are whole. */
const SIGNED_WITHIN_MS = 90_000;
/** How long a case waits for a pass to begin, where it needs one. */
const PASS_WITHIN_MS = 120_000;
/** A held exchange is answered nine seconds after it came: under the request timeout, so no request of the child fails. */
const NINE_SECONDS_MS = 9_000;
/** The next pass begins within this long after the read budget. */
const AFTER_BUDGET_MS = 15_000;
/** The open list's rows the test makes, ahead of the contract's own. */
const MADE_ROWS = 70_000;
/** The rows added at each step of the preparation, so that one pass reads each step's new games inside its budget. */
const STEP_ROWS = 10_000;
/** The longest the preparation waits for one step's rows to be read whole. */
const STEP_WITHIN_MS = 240_000;
/** The longest the whole preparation takes, inside the hook's limit. */
const PREPARATION_MS = 480_000;
/** The first id of the rows the test makes: far above any id the rig's contract gives. */
const MADE_BASE = 1_000_000_000n;
/** The made rows' date, 1 January 2100: no start of theirs is near. */
const MADE_DATE = 4_102_444_800n;
/** The made rows' start, ten minutes before their date. */
const MADE_START = MADE_DATE - 600n;
/** The longest two runs of `cancel-held` wait for each other at the test's node before both go on. */
const BARRIER_MS = 30_000;
/** The records and requests a failure's message names, the last of each. */
const STORY_LINES = 12;
/** The characters of a child's error output a failure's message gives, its last. */
const STORY_OUTPUT = 2_000;
/** Blocks mined past a transaction's block before its block is made final. */
const PAST_FINAL = 3n;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether the test holds within `withinMs`, looked at every `everyMs`. */
async function until(test: () => boolean, withinMs: number, everyMs = LOOK_MS): Promise<boolean> {
  const end = now() + withinMs;
  for (;;) {
    if (test()) return true;
    if (now() >= end) return false;
    await sleep(everyMs);
  }
}

async function chainIdOf(rig: Rig): Promise<number> {
  const id = await rig.rpc('eth_chainId', []);
  if (typeof id !== 'string') throw new Error(`the rig's chain id: ${String(id)}`);
  return Number(BigInt(id));
}

/** A pass's read begins with the node's latest and finalized headers, asked together. */
function isPassStart(x: Exchange): boolean {
  const [latest, finalized] = x.calls;
  return x.calls.length === 2 && latest?.method === 'eth_getBlockByNumber' && latest.params[0] === 'latest' && finalized?.method === 'eth_getBlockByNumber' && finalized.params[0] === 'finalized';
}

/** When an exchange ended: answered, or closed by its client first; null while it is open. */
const endOf = (x: Exchange): number | null => x.answeredAt ?? x.closedAt;

/** The exchanges still open at a time, each named by its number and its calls. */
function openAt(xs: readonly Exchange[], at: number): string[] {
  return xs.filter((x) => (endOf(x) ?? Infinity) > at).map((x) => `${x.n}: ${x.calls.map((c) => c.method).join(', ')}`);
}

type OpenRow = { gameId: bigint; status: number; start: bigint; window: bigint; day7Clock: bigint; disputedAt: bigint; league: string; date: bigint };

/** Which exchanges are held nine seconds: none, each that reads the open list, or all but a lone block number's. */
type Slow = 'none' | 'list' | 'all';

/**
 * The games contract's open list as a child reads it through its relay: `made` rows of the test's own, unverified, then
 * the contract's rows at the block asked, those above `ceiling` left out. `short` rows are left off the list's last
 * page, its total kept, so the list read is not whole. A made row's identity and reporters are the test's too. Every
 * other call goes to the rig's node.
 */
class OpenList {
  made = 0;
  short = 0;
  ceiling: bigint | null = null;
  /** The highest id of the contract's rows read so far. */
  highest = 0n;
  /** The total the last page served gave. */
  total = 0n;
  readonly #node: string;
  readonly #games: Address;
  readonly #pages = new Map<string, Hex>();
  #generation = '';
  readonly #real = new Map<string, Promise<readonly OpenRow[]>>();
  #slow: Slow = 'none';
  /** When the slow rule was set, and when the last pass began, by the relay's clock. */
  #slowSince = 0;
  #passAt = 0;

  constructor(node: string, games: Address) {
    this.#node = node;
    this.#games = getAddress(games);
  }

  /** Which exchanges are held from the next pass's start on: a pass already reading is left whole. None lets them go at once. */
  slowFrom(slow: Slow): void {
    this.#slow = slow;
    this.#slowSince = now();
  }

  arrive(x: Exchange): Verdict {
    if (isPassStart(x)) this.#passAt = x.at;
    const slow = this.#passAt > this.#slowSince ? this.#slow : 'none';
    const held = slow === 'all' ? x.calls.some((c) => c.method !== 'eth_blockNumber') : slow === 'list' && x.calls.some((c) => this.offsetOf(c) !== null);
    return { kind: 'forward', holdMs: held ? NINE_SECONDS_MS : 0 };
  }

  async local(call: RpcCall): Promise<Hex | undefined> {
    const asked = this.#asked(call);
    if (asked === null) return undefined;
    if (asked.functionName === 'getOpenGames') return this.#page(asked.args[0], asked.args[1], call.params[1]);
    const index = this.#madeIndex(asked.args[0]);
    if (index === null) return undefined;
    if (asked.functionName === 'getGameIdentity') return encodeFunctionResult({ abi: GAMES_ABI, functionName: 'getGameIdentity', result: ['MADE', `Made home ${index}`, `Made away ${index}`, MADE_DATE, []] });
    if (asked.functionName === 'getGameReporters') return encodeFunctionResult({ abi: GAMES_ABI, functionName: 'getGameReporters', result: [[], []] });
    return undefined;
  }

  /** The offset of a call that reads a page of the open list; null for any other call. */
  offsetOf(call: RpcCall): bigint | null {
    const asked = this.#asked(call);
    return asked?.functionName === 'getOpenGames' ? asked.args[0] : null;
  }

  /** The index of a made row whose identity a call reads; null for any other call. */
  madeIdentityOf(call: RpcCall): bigint | null {
    const asked = this.#asked(call);
    return asked?.functionName === 'getGameIdentity' ? this.#madeIndex(asked.args[0]) : null;
  }

  #asked(call: RpcCall) {
    const data = callData(call);
    const tx = call.params[0];
    const to = typeof tx === 'object' && tx !== null && 'to' in tx && typeof tx.to === 'string' ? tx.to : null;
    if (data === null || !isHex(data) || to === null || getAddress(to) !== this.#games) return null;
    try {
      return decodeFunctionData({ abi: GAMES_ABI, data });
    } catch {
      return null;
    }
  }

  #madeIndex(gameId: bigint): bigint | null {
    const index = gameId - MADE_BASE;
    return index >= 0n && index < BigInt(this.made) ? index : null;
  }

  async #page(offset: bigint, count: bigint, block: unknown): Promise<Hex> {
    const ceiling = this.ceiling;
    const real = (await this.#realAt(block)).filter((r) => ceiling === null || r.gameId <= ceiling);
    const made = BigInt(this.made);
    const total = made + BigInt(real.length);
    this.total = total;
    const end = offset + count < total ? offset + count : total;
    const generation = `${made}/${total}`;
    if (generation !== this.#generation) {
      this.#pages.clear();
      this.#generation = generation;
    }
    const key = `${offset}/${end}`;
    const whole = end < total && end <= made;
    const kept = whole ? this.#pages.get(key) : undefined;
    if (kept !== undefined) return kept;
    const rows: OpenRow[] = [];
    for (let i = offset; i < end; i++) {
      const row = i < made ? madeRow(i) : real[Number(i - made)];
      if (row === undefined) throw new Error(`no row ${i} of ${total}`);
      rows.push(row);
    }
    if (end === total && this.short > 0) rows.splice(-this.short);
    const page = encodeFunctionResult({ abi: GAMES_ABI, functionName: 'getOpenGames', result: [rows, total] });
    if (whole) this.#pages.set(key, page);
    return page;
  }

  #realAt(block: unknown): Promise<readonly OpenRow[]> {
    const key = JSON.stringify(block);
    const known = this.#real.get(key);
    if (known !== undefined) return known;
    const read = this.#readReal(block, key);
    this.#real.set(key, read);
    return read;
  }

  async #readReal(block: unknown, key: string): Promise<readonly OpenRow[]> {
    const data = encodeFunctionData({ abi: GAMES_ABI, functionName: 'getOpenGames', args: [0n, OPEN_GAMES_PAGE] });
    const res = await fetch(this.#node, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: this.#games, data }, block] }),
      redirect: 'error',
    });
    const body: unknown = await res.json();
    const result = typeof body === 'object' && body !== null && 'result' in body && typeof body.result === 'string' && isHex(body.result) ? body.result : null;
    if (result === null) throw new Error(`the rig's open list at ${key}: ${JSON.stringify(body)}`);
    const [rows, total] = decodeFunctionResult({ abi: GAMES_ABI, functionName: 'getOpenGames', data: result });
    if (BigInt(rows.length) !== total) throw new Error(`the rig's open list has ${total} rows, more than one page`);
    for (const row of rows) if (row.gameId > this.highest) this.highest = row.gameId;
    return rows;
  }
}

function madeRow(index: bigint): OpenRow {
  return { gameId: MADE_BASE + index, status: GAME_STATUS.unverified, start: MADE_START, window: 0n, day7Clock: 0n, disputedAt: 0n, league: 'MADE', date: MADE_DATE };
}

/** The line `cancel-held` prints when it sent: the hold, the operation, the transaction and the node's answer. */
const SENT_LINE = /^cancel-held: hold ([0-9a-f]+), operation (\d+), (0x[0-9a-f]{64}) recorded, then sent; the node's answer: (\w+)/m;
/** The line `cancel-held` prints when it sent nothing: the reason. */
const REFUSED_LINE = /^cancel-held: nothing sent; (\w+): /m;

/** One run of the built `cancel-held`: its exit code and its output. */
interface HandRun {
  code: number | null;
  out: string;
  err: string;
}

function sentOf(run: HandRun): { n: number; tx: Hex; answer: string } | null {
  const m = SENT_LINE.exec(run.out);
  const tx = m?.[3];
  return m === null || tx === undefined || !isHex(tx) ? null : { n: Number(m[2]), tx, answer: m[4] ?? '' };
}

function refusalOf(run: HandRun): string | null {
  return REFUSED_LINE.exec(run.out)?.[1] ?? null;
}

/** One run of the built `cancel-held` on a settings file, in folders of its own, with its signing watch. A run its watchdog stopped fails the set-up. */
async function handRun(settings: string): Promise<WatchedRun> {
  const place = placeFor('hand');
  try {
    const child = startChild(program(), ['v3', 'cancel-held', '-c', settings], place, HAND_LIMIT_MS, watchSigning(program(), place));
    const end = await child.ended;
    if (end.stopped !== null) throw new Error(`cancel-held was stopped by the ${end.stopped}: ${child.stderr()}`);
    return { code: end.code, out: child.stdout(), err: child.stderr(), signed: signedIn(place) };
  } finally {
    rmSync(place.root, { recursive: true, force: true });
  }
}

/** A child `v3 run` on a maker rig of its own, through its own relay and open list, in its own folders. */
interface RunningMaker {
  mr: MakerRig;
  list: OpenList;
  relay: Relay;
  place: Place;
  settings: string;
  since: Date;
  child: Child;
}

async function startRunning(prefix: string, limitMs: number): Promise<RunningMaker> {
  const mr = await startMakerRig(prefix);
  const opened: { relay?: Relay; place?: Place } = {};
  try {
    const list = new OpenList(mr.rig.url, mr.rig.addresses.games);
    const relay = await startRelay(mr.rig.url, { arrive: (x) => list.arrive(x), local: async (c) => (await list.local(c)) ?? (await finalIsLatest(mr.rig, c)) });
    opened.relay = relay;
    const place = placeFor(prefix);
    opened.place = place;
    const keystorePath = await writeKeyFile(place.root, mr.rig.accounts.maker);
    const settings = writeSettings(place.root, {
      chainId: await chainIdOf(mr.rig),
      signpost: mr.rig.addresses.signpost,
      entry: Number(mr.rig.bettingEntryId),
      nodeUrl: relay.url,
      courierUrl: mr.courier.url,
      feedUrl: mr.feed.url,
      account: mr.account,
      keystorePath,
      stateDir: place.state,
    });
    const since = new Date();
    const child = startChild(program(), ['v3', 'run', '-c', settings], place, limitMs);
    return { mr, list, relay, place, settings, since, child };
  } catch (error) {
    await opened.relay?.close();
    if (opened.place !== undefined) rmSync(opened.place.root, { recursive: true, force: true });
    await mr.close();
    throw error;
  }
}

/**
 * A first start with no records holds. As a person does, the built `cancel-held` is run on the child's settings while
 * it runs, and once that block is mined the child's next pass ends the hold. Any step that does not happen fails the
 * set-up, naming what the child did.
 */
async function release(r: RunningMaker): Promise<void> {
  if (!(await until(() => records(r).some((e) => e.kind === 'held'), PASS_WITHIN_MS))) throw new Error(`the child's first start did not hold:\n${story(r)}`);
  const run = await handRun(r.settings);
  if (run.code !== 0 || sentOf(run)?.answer !== 'accepted') throw new Error(`cancel-held did not send: ${run.out}${run.err}`);
  await r.mr.rig.mine(1);
  if (!(await until(() => records(r).some((e) => e.kind === 'resumed'), PASS_WITHIN_MS))) throw new Error(`the child did not resume:\n${story(r)}`);
}

async function stopRunning(r: RunningMaker | undefined): Promise<void> {
  if (r === undefined) return;
  await r.child.stop();
  await r.relay.close();
  await r.mr.close();
  rmSync(r.place.root, { recursive: true, force: true });
}

function records(r: RunningMaker): EventLine[] {
  return childEvents(r.place.state, r.since);
}

function gameOf(value: unknown): string | null {
  return typeof value === 'object' && value !== null && 'gameId' in value ? String(value.gameId) : null;
}

function orderOf(body: unknown): unknown {
  return typeof body === 'object' && body !== null && 'order' in body ? body.order : null;
}

/** The quotes the child signed from a wall time on, for one game or for every game. */
function signed(r: RunningMaker, fromWall: number, gameId?: bigint): EventLine[] {
  return records(r).filter((e) => e.kind === 'quoteSigned' && Date.parse(e.at) >= fromWall && (gameId === undefined || gameOf(e.order) === gameId.toString()));
}

/** The answers' statuses to the orders the child posted to the courier from an index of its record on, for one game or for every game. */
function posted(r: RunningMaker, from: number, gameId?: bigint): number[] {
  return r.mr.courier.seen.flatMap((s, i) =>
    i >= from && s.method === 'POST' && s.path === '/v1/orders' && (gameId === undefined || gameOf(orderOf(r.mr.courier.bodies[i])) === gameId.toString()) ? [s.status] : [],
  );
}

const accepted = (statuses: readonly number[]): boolean => statuses.some((s) => s >= 200 && s < 300);

/** The details of the child's records that a part of it is not working, from a wall time on. */
function notWorking(r: RunningMaker, fromWall: number): string[] {
  return records(r).flatMap((e) => (e.kind === 'notWorking' && Date.parse(e.at) >= fromWall && typeof e.detail === 'string' ? [e.detail] : []));
}

/** What the child has done, for a failure's message: whether it runs, its last records, its relay's exchanges and faults, the courier's last requests, and the end of its error output. */
function story(r: RunningMaker): string {
  const lines = records(r);
  const last = lines.slice(-STORY_LINES).map((e) => `${e.kind}${typeof e.detail === 'string' ? ` (${e.detail})` : ''}`);
  const courier = r.mr.courier.seen.slice(-STORY_LINES).map((s) => `${s.method} ${s.path} ${s.status}`);
  return [
    `the child ${r.child.running() ? 'runs' : 'has ended'}; ${lines.length} records, the last: ${last.join('; ')}`,
    `its relay: ${r.relay.exchanges.length} exchanges; faults: ${r.relay.faults.join('; ') || 'none'}`,
    `the courier's last: ${courier.join(', ')}`,
    `its error output: ${r.child.stderr().slice(-STORY_OUTPUT)}`,
  ].join('\n');
}

/** The made rows the child has read whole:each has one refused record, written the first time its verdict is read. */
function madeRead(r: RunningMaker): number {
  return records(r).filter((e) => e.kind === 'gameRefused' && typeof e.gameId === 'string' && BigInt(e.gameId) >= MADE_BASE).length;
}

/** The first pass to begin after a time of the relay's clock, waited for until `withinMs` after that time; undefined if none began while the child ran. A child that ended with none begun fails the set-up: never the liveness a case asserts. */
async function passAfter(r: RunningMaker, after: number, withinMs: number): Promise<Exchange | undefined> {
  const find = (): Exchange | undefined => r.relay.exchanges.find((x) => x.at > after && isPassStart(x));
  await until(() => find() !== undefined || !r.child.running(), after + withinMs - now());
  return find() ?? (r.child.running() ? undefined : childGone(r));
}

/** The first pass to begin after a time, for a step of a case's set-up: none fails the set-up. */
async function nextPass(r: RunningMaker, after: number): Promise<Exchange> {
  const pass = await passAfter(r, after, PASS_WITHIN_MS);
  if (pass === undefined) throw new Error(`no pass began within ${PASS_WITHIN_MS} ms; the child ${r.child.running() ? 'runs' : `has ended: ${r.child.stderr()}`}`);
  return pass;
}

describe('the built v3 run: a read past its budget, or not whole, signs and posts nothing, and the next whole read does', () => {
  let r: RunningMaker | undefined;
  const running = (): RunningMaker => {
    if (r === undefined) throw new Error('the child maker did not start');
    return r;
  };
  beforeAll(async () => {
    r = await startRunning('clirun', RUN_LIMIT_MS);
    await release(r);
  });
  afterAll(async () => {
    await stopRunning(r);
  });

  it('control: its key file unlocked, a tied game is signed, posted and on the book, and the child runs on', async () => {
    const m = running();
    const a = await m.mr.tiedGame();
    expect(await until(() => accepted(posted(m, 0, a.gameId)), SIGNED_WITHIN_MS), story(m)).toBe(true);
    expect(signed(m, 0, a.gameId).length).toBeGreaterThan(0);
    const book = await m.mr.book(a.gameId);
    expect(book.length).toBeGreaterThan(0);
    expect(book.every((q) => getAddress(q.account) === m.mr.account)).toBe(true);
    expect(m.child.running()).toBe(true);
    expect(m.relay.faults).toEqual([]);
  });

  it('a list read short of its total: nothing signed or posted while it lasts; the first whole read signs and posts the new game', async () => {
    const m = running();
    m.list.short = 1;
    const first = await nextPass(m, now());
    const fromPost = m.mr.courier.seen.length;
    const b = await m.mr.tiedGame();
    await nextPass(m, (await nextPass(m, now())).at);
    expect(signed(m, first.wall)).toEqual([]);
    expect(posted(m, fromPost)).toEqual([]);
    expect(notWorking(m, first.wall).some((d) => d.includes('the open list read'))).toBe(true);
    m.list.short = 0;
    expect(await until(() => accepted(posted(m, fromPost, b.gameId)), SIGNED_WITHIN_MS), story(m)).toBe(true);
    expect(m.relay.faults).toEqual([]);
  });

  it('every request answered in nine seconds: the read ends at its budget, its requests close before the next pass begins, nothing is signed or posted, and the first whole read signs the new game', async () => {
    const m = running();
    m.list.ceiling = m.list.highest;
    const c = await m.mr.tiedGame();
    m.list.slowFrom('all');
    const first = await nextPass(m, now());
    m.list.ceiling = null;
    const fromPost = m.mr.courier.seen.length;
    const next = await passAfter(m, first.at, READ_BUDGET_MS + AFTER_BUDGET_MS);
    const gap = (next?.at ?? now()) - first.at;
    expect(next !== undefined && gap <= READ_BUDGET_MS + AFTER_BUDGET_MS, `${next === undefined ? 'no next pass' : 'the next pass'} ${Math.round(gap)} ms after the read began, past a budget of ${READ_BUDGET_MS} ms`).toBe(true);
    if (next === undefined) return;
    console.log(`# the next pass began ${Math.round(gap)} ms after the read began; requests the child closed unanswered: ${m.relay.exchanges.filter((x) => x.at >= first.at && x.at < next.at && x.answeredAt === null && x.closedAt !== null).length}`);
    expect(openAt(m.relay.exchanges.filter((x) => x.at >= first.at && x.at < next.at), next.at)).toEqual([]);
    expect(notWorking(m, first.wall).some((d) => d.includes(`passed its budget of ${READ_BUDGET_MS} ms`))).toBe(true);
    expect(signed(m, first.wall)).toEqual([]);
    expect(posted(m, fromPost)).toEqual([]);
    m.list.slowFrom('none');
    expect(await until(() => accepted(posted(m, fromPost, c.gameId)), SIGNED_WITHIN_MS), story(m)).toBe(true);
    expect(m.relay.faults).toEqual([]);
  });
});

/**
 * The preparation, outside the measurement: the made rows added a step at a time, and each step waited for until the
 * child has read it whole, inside the step's and the whole preparation's limits. It asserts nothing.
 */
async function prepare(r: RunningMaker): Promise<void> {
  const end = now() + PREPARATION_MS;
  for (let made = STEP_ROWS; made <= MADE_ROWS && now() < end; made += STEP_ROWS) {
    r.list.made = made;
    const from = now();
    await until(() => madeRead(r) >= made, Math.min(STEP_WITHIN_MS, end - now()), RECORDS_LOOK_MS);
    const fresh = BigInt(made - STEP_ROWS);
    const reads = r.relay.exchanges.filter((x) => x.at >= from && x.calls.some((c) => (r.list.madeIdentityOf(c) ?? -1n) >= fresh));
    const first = reads[0];
    const last = reads.at(-1);
    const span = first === undefined || last === undefined ? 0 : (endOf(last) ?? now()) - first.at;
    console.log(`# the preparation: ${made} rows made, ${madeRead(r)} read whole, in ${Math.round(now() - from)} ms; ${reads.length} reads of the new rows' identities over ${Math.round(span)} ms`);
  }
  r.list.made = MADE_ROWS;
}

describe('the built v3 run: an open list of 70,000 rows', () => {
  let r: RunningMaker | undefined;
  const running = (): RunningMaker => {
    if (r === undefined) throw new Error('the child maker did not start');
    return r;
  };
  beforeAll(async () => {
    r = await startRunning('cliwalk', WALK_LIMIT_MS);
    await release(r);
    await prepare(r);
  });
  afterAll(async () => {
    await stopRunning(r);
  });

  it('a steady pass: every row read whole, each page twice, inside the read budget, and a tied game after them signed and posted', async () => {
    const m = running();
    expect(madeRead(m)).toBe(MADE_ROWS);
    const g = await m.mr.tiedGame();
    expect(await until(() => accepted(posted(m, 0, g.gameId)), SIGNED_WITHIN_MS), story(m)).toBe(true);
    const quote = signed(m, 0, g.gameId)[0];
    if (quote === undefined) throw new Error('a post with no signed quote');
    const signedAt = Date.parse(quote.at);
    const start = m.relay.exchanges.filter((x) => isPassStart(x) && x.wall <= signedAt).at(-1);
    if (start === undefined) throw new Error('no pass began before the quote was signed');
    const read = m.relay.exchanges.filter((x) => x.at >= start.at && x.wall <= signedAt);
    const pages = new Map<bigint, number>();
    for (const x of read) for (const c of x.calls) {
      const offset = m.list.offsetOf(c);
      if (offset !== null) pages.set(offset, (pages.get(offset) ?? 0) + 1);
    }
    const total = m.list.total;
    expect(total).toBeGreaterThan(BigInt(MADE_ROWS));
    expect(pages.size).toBe(Number((total + OPEN_GAMES_PAGE - 1n) / OPEN_GAMES_PAGE));
    expect(Math.min(...pages.values())).toBeGreaterThanOrEqual(2);
    const ended = Math.max(...read.map((x) => endOf(x) ?? Infinity));
    console.log(`# the steady pass: ${total} rows, ${pages.size} pages, each read at least ${Math.min(...pages.values())} times, the read in ${Math.round(ended - start.at)} ms of a budget of ${READ_BUDGET_MS} ms`);
    expect(ended - start.at).toBeLessThan(READ_BUDGET_MS);
    expect(m.relay.faults).toEqual([]);
  });

  it('each request of the open list answered in nine seconds: the read ends at its budget and the next pass begins; nothing is signed or posted until the next whole read', async () => {
    const m = running();
    m.list.ceiling = m.list.highest;
    const g = await m.mr.tiedGame();
    m.list.slowFrom('list');
    const first = await nextPass(m, now());
    m.list.ceiling = null;
    const fromPost = m.mr.courier.seen.length;
    const next = await passAfter(m, first.at, READ_BUDGET_MS + AFTER_BUDGET_MS);
    const gap = (next?.at ?? now()) - first.at;
    expect(next !== undefined && gap <= READ_BUDGET_MS + AFTER_BUDGET_MS, `${next === undefined ? 'no next pass' : 'the next pass'} ${Math.round(gap)} ms after the read began, past a budget of ${READ_BUDGET_MS} ms`).toBe(true);
    if (next === undefined) return;
    console.log(`# the next pass began ${Math.round(gap)} ms after the read began; requests the child closed unanswered: ${m.relay.exchanges.filter((x) => x.at >= first.at && x.at < next.at && x.answeredAt === null && x.closedAt !== null).length}`);
    expect(openAt(m.relay.exchanges.filter((x) => x.at >= first.at && x.at < next.at), next.at)).toEqual([]);
    expect(notWorking(m, first.wall).some((d) => d.includes(`passed its budget of ${READ_BUDGET_MS} ms`))).toBe(true);
    expect(signed(m, first.wall)).toEqual([]);
    expect(posted(m, fromPost)).toEqual([]);
    m.list.slowFrom('none');
    expect(await until(() => accepted(posted(m, fromPost, g.gameId)), SIGNED_WITHIN_MS), story(m)).toBe(true);
    expect(m.relay.faults).toEqual([]);
  });
});

const HOLD_A = 'a1'.repeat(16);
const HOLD_B = 'b2'.repeat(16);
const HOLD_C = 'c3'.repeat(16);
const HOLD_D = 'd4'.repeat(16);
const HOLD_E = 'e5'.repeat(16);
const HOLD_F = 'f6'.repeat(16);
const HOLD_G = '07'.repeat(16);
const NEW_HOLD = '9a'.repeat(16);

const FORWARD: Verdict = { kind: 'forward' };
const isSend = (c: RpcCall): boolean => c.method === 'eth_sendRawTransaction';
const isFinalized = (c: RpcCall): boolean => c.method === 'eth_getBlockByNumber' && c.params[0] === 'finalized';
const isFacts = (c: RpcCall): boolean => c.method === 'eth_estimateGas';
/** A raw transaction in the fee-market envelope, the one the hand step signs. */
const isFeeMarket = (raw: Hex): raw is `0x02${string}` => raw.startsWith('0x02');

/** A child that ended before the pass a case waits for, stopped by its watchdog or of itself: the case's set-up fails, naming what it printed. */
function childGone(r: RunningMaker): never {
  throw new Error(`the child ended before a pass began: ${r.child.stderr().slice(-STORY_OUTPUT)}`);
}

/** One run of the built `cancel-held` and each transaction it signed, as its signing watch saw it. */
interface WatchedRun extends HandRun {
  signed: Hex[];
}

/**
 * The answer to `finalized` that the maker rig's own node gives while its finality lag is the default 0: the rig's
 * latest block. The test's relay goes straight to the rig's chain, past that node, and answers `finalized` itself.
 */
async function finalIsLatest(rig: Rig, c: RpcCall): Promise<unknown> {
  return isFinalized(c) ? rig.rpc('eth_getBlockByNumber', ['latest', false]) : undefined;
}

/** A hold's own folder: its state folder, holding the state written, and its settings. */
interface HoldCase {
  root: string;
  state: string;
  written: MakerState;
  settings: string;
}

describe('the built v3 cancel-held on the local chain: the record before the broadcast, and one writer of the operation', () => {
  let rig: Rig;
  let relay: Relay;
  let refuser: Relay;
  let root: string;
  let keystorePath: string;
  let chainId: number;
  let account: Address;
  let deployBlock: bigint;
  /** The header the test's node gives for `finalized`; null passes the question to the rig's node. */
  let final: unknown = null;
  const finalRule = async (c: RpcCall): Promise<unknown> => (isFinalized(c) && final !== null ? final : undefined);
  const rules = (arrive?: RelayRules['arrive']): RelayRules => (arrive === undefined ? { local: finalRule } : { local: finalRule, arrive });

  beforeAll(async () => {
    rig = await startRig();
    relay = await startRelay(rig.url, rules());
    refuser = await startRelay(rig.url, { arrive: () => ({ kind: 'drop' }) });
    root = mkdtempSync(join(tmpdir(), 'cli-hand-'));
    keystorePath = await writeKeyFile(root, rig.accounts.maker);
    chainId = await chainIdOf(rig);
    account = getAddress(rig.accounts.maker.address);
    deployBlock = (await setOf(rig)).deployBlock;
  });
  afterAll(async () => {
    await refuser?.close();
    await relay?.close();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    await rig?.close();
  });

  function heldState(holdId: string): MakerState {
    return { account, reservations: [], fills: [], cursor: { next: deployBlock, day: utcDay(new Date()) }, finalSeen: null, hold: { id: holdId, lastRead: null }, capTrip: null, settled: [] };
  }

  function holdCase(holdId: string): HoldCase {
    const folder = mkdtempSync(join(root, 'hold-'));
    const state = join(folder, 'state');
    mkdirSync(state);
    const written = heldState(holdId);
    saveState(state, written);
    const settings = writeSettings(folder, { chainId, signpost: rig.addresses.signpost, entry: Number(rig.bettingEntryId), nodeUrl: relay.url, courierUrl: refuser.url, feedUrl: refuser.url, account, keystorePath, stateDir: state });
    return { root: folder, state, written, settings };
  }

  /** The test's node gives `finalized` as the rig's header at this block, or at its latest. */
  async function finalAt(at: bigint | 'latest'): Promise<void> {
    final = null;
    final = await rig.rpc('eth_getBlockByNumber', [at === 'latest' ? at : `0x${at.toString(16)}`, false]);
  }

  /** Since an exchange of the test's node: the facts read for a transaction, the raw transactions sent to it, and those it passed to the rig's node. */
  function sendsSince(from: number): { facts: number; raws: Hex[]; forwarded: number } {
    const xs = relay.exchanges.slice(from);
    return {
      facts: xs.filter((x) => x.calls.some(isFacts)).length,
      raws: xs.flatMap((x) => x.calls.filter(isSend).flatMap((c) => (typeof c.params[0] === 'string' && isHex(c.params[0]) ? [c.params[0]] : []))),
      forwarded: xs.filter((x) => x.verdict === 'forward' && x.answeredAt !== null && x.calls.some(isSend)).length,
    };
  }

  /** A raw transaction in the hand step's envelope, and the account that signed it; the case fails without one. */
  async function signedBy(raw: Hex | undefined): Promise<{ raw: Hex; by: Address }> {
    if (raw === undefined || !isFeeMarket(raw)) throw new Error(`no fee-market raw transaction: ${raw === undefined ? 'none' : `one whose hash is ${keccak256(raw)}`}`);
    return { raw, by: getAddress(await recoverTransactionAddress({ serializedTransaction: raw })) };
  }

  /** The raw transaction is the recorded hash, signed by the account, and mined with success: its receipt. */
  async function minedAs(tx: Hex, raw: Hex | undefined): Promise<RawReceipt> {
    const signed = await signedBy(raw);
    expect(keccak256(signed.raw)).toBe(tx);
    expect(signed.by).toBe(account);
    const receipt = await receiptOnceMined(rig, tx);
    expect([receipt.transactionHash, receipt.status]).toEqual([tx, '0x1']);
    return receipt;
  }

  /** The test moves the account's version on the matching contract with its own `cancelAll`, mined. */
  async function moveVersion(): Promise<void> {
    const tx = await rig.write(rig.accounts.maker, rig.addresses.matching, CANCEL_ALL_ABI, 'cancelAll', [account]);
    expect((await receiptOnceMined(rig, tx)).status).toBe('0x1');
  }

  /** A hold whose first operation was sent, mined and then left behind by a later version: its next run is operation 2. */
  async function passedOver(holdId: string): Promise<HoldCase> {
    const c = holdCase(holdId);
    await finalAt('latest');
    const run = await handRun(c.settings);
    const first = sentOf(run);
    if (run.code !== 0 || first?.answer !== 'accepted') throw new Error(`the first operation of ${holdId} was not sent: ${run.out}${run.err}`);
    await receiptOnceMined(rig, first.tx);
    await moveVersion();
    await finalAt('latest');
    return c;
  }

  function journalDigests(state: string): Record<string, Hex> {
    const folder = join(state, OPERATIONS_FOLDER);
    return Object.fromEntries(readdirSync(folder).sort().map((name) => [name, keccak256(readFileSync(join(folder, name)))]));
  }

  it('control: its key file unlocked, cancelAll recorded, sent once and mined; released once its block is final, and then refused', async () => {
    const c = holdCase(HOLD_A);
    await finalAt('latest');
    const from = relay.exchanges.length;
    const run = await handRun(c.settings);
    const sent = sentOf(run);
    expect([run.code, sent?.n, sent?.answer]).toEqual([0, 1, 'accepted']);
    if (sent === null) return;
    expect(readOperation(c.state, HOLD_A)).toMatchObject({ kind: 'recorded', n: 1, txHash: sent.tx });
    const sends = sendsSince(from);
    expect([run.signed.length, sends.facts, sends.raws.length, sends.forwarded]).toEqual([1, 1, 1, 1]);
    expect(sends.raws.map((raw) => keccak256(raw))).toEqual(run.signed.map((raw) => keccak256(raw)));
    const receipt = await minedAs(sent.tx, run.signed[0]);
    const kept = readKeptTransaction(c.state, HOLD_A, 1);
    expect(kept.kind === 'kept' ? { kind: kept.kind, txHash: kept.txHash, bytesHash: keccak256(kept.raw) } : kept).toEqual({ kind: 'kept', txHash: receipt.transactionHash, bytesHash: receipt.transactionHash });
    await rig.mine(Number(PAST_FINAL));
    await finalAt(BigInt(receipt.blockNumber) + PAST_FINAL);
    const again = await handRun(c.settings);
    expect([again.code, refusalOf(again), again.signed.length]).toEqual([1, 'released', 0]);
    expect(sendsSince(from).raws).toHaveLength(1);
    expect([relay.faults, refuser.exchanges.length]).toEqual([[], 0]);
  });

  it('two runs at once, both having read the same journal before either claims: one records and sends operation 2, the other finds the claim taken', async () => {
    const c = await passedOver(HOLD_B);
    let arrived = 0;
    let journalThen: ReturnType<typeof readOperation> | null = null;
    let open: () => void = () => undefined;
    const both = new Promise<void>((resolve) => (open = resolve));
    relay.rules = rules(async (x) => {
      if (!x.calls.some(isFinalized)) return FORWARD;
      arrived += 1;
      if (arrived === 2) {
        journalThen = readOperation(c.state, HOLD_B);
        open();
      }
      await Promise.race([both, sleep(BARRIER_MS)]);
      return FORWARD;
    });
    const from = relay.exchanges.length;
    const runs = await Promise.all([handRun(c.settings), handRun(c.settings)]);
    relay.rules = rules();
    expect(arrived).toBeGreaterThanOrEqual(2);
    expect(journalThen).toMatchObject({ kind: 'recorded', n: 1 });
    expect(runs.map((run) => [sentOf(run)?.answer ?? refusalOf(run), run.code, run.signed.length]).sort()).toEqual([
      ['accepted', 0, 1],
      ['claimTaken', 1, 0],
    ]);
    const sent = runs.map(sentOf).find((s) => s !== null);
    expect(sent?.n).toBe(2);
    if (sent === undefined || sent === null) return;
    expect(readOperation(c.state, HOLD_B)).toMatchObject({ kind: 'recorded', n: 2, txHash: sent.tx });
    const sends = sendsSince(from);
    expect([sends.facts, sends.raws.length, sends.forwarded]).toEqual([1, 1, 1]);
    expect(sends.raws.map((raw) => keccak256(raw))).toEqual(runs.flatMap((run) => run.signed).map((raw) => keccak256(raw)));
    await minedAs(sent.tx, sends.raws[0]);
    expect([relay.faults, refuser.exchanges.length]).toEqual([[], 0]);
  });

  it('the hold replaced while the run reads it, before its claim: refused under the claim, nothing signed, nothing sent', async () => {
    const c = await passedOver(HOLD_C);
    let replaced = false;
    relay.rules = rules((x) => {
      if (!replaced && x.calls.some(isFinalized)) {
        replaced = true;
        saveState(c.state, heldState(NEW_HOLD));
      }
      return FORWARD;
    });
    const from = relay.exchanges.length;
    const run = await handRun(c.settings);
    relay.rules = rules();
    expect([run.code, refusalOf(run), run.signed.length]).toEqual([1, 'holdChanged', 0]);
    expect(readOperation(c.state, HOLD_C)).toMatchObject({ kind: 'claimed', n: 2 });
    const sends = sendsSince(from);
    expect([sends.facts, sends.raws.length, sends.forwarded]).toEqual([0, 0, 0]);
    expect([relay.faults, refuser.exchanges.length]).toEqual([[], 0]);
  });

  it("the maker's whole-state write with an earlier snapshot, between the record and the broadcast: the operation stays recorded, and the next run sends nothing", async () => {
    const c = holdCase(HOLD_D);
    await finalAt('latest');
    let atSend: ReturnType<typeof readOperation> | null = null;
    relay.rules = rules((x) => {
      if (atSend === null && x.calls.some(isSend)) {
        atSend = readOperation(c.state, HOLD_D);
        saveState(c.state, c.written);
      }
      return FORWARD;
    });
    const from = relay.exchanges.length;
    const run = await handRun(c.settings);
    relay.rules = rules();
    const sent = sentOf(run);
    expect([run.code, sent?.n, sent?.answer]).toEqual([0, 1, 'accepted']);
    if (sent === null) return;
    expect(atSend).toMatchObject({ kind: 'recorded', n: 1, txHash: sent.tx });
    expect(readOperation(c.state, HOLD_D)).toMatchObject({ kind: 'recorded', n: 1, txHash: sent.tx });
    const receipt = await minedAs(sent.tx, run.signed[0]);
    await finalAt(BigInt(receipt.blockNumber) - 1n);
    const again = await handRun(c.settings);
    expect([again.code, refusalOf(again), again.signed.length]).toEqual([1, 'operationOpen', 0]);
    const sends = sendsSince(from);
    expect([run.signed.length, sends.facts, sends.raws.length, sends.forwarded]).toEqual([1, 1, 1, 1]);
    expect(sends.raws.map((raw) => keccak256(raw))).toEqual(run.signed.map((raw) => keccak256(raw)));
    expect([relay.faults, refuser.exchanges.length]).toEqual([[], 0]);
  });

  for (const [answer, holdId, verdict] of [
    ['refused', HOLD_E, { kind: 'error', code: -32_000, message: 'refused by the test before the node' }],
    ['unknown', HOLD_F, { kind: 'drop' }],
  ] as const) {
    it(`a broadcast answered ${answer}: the same recorded operation stays, byte for byte, and the next run sends nothing while it is not found`, async () => {
      const c = holdCase(holdId);
      await finalAt('latest');
      relay.rules = rules((x) => (x.calls.some(isSend) ? verdict : FORWARD));
      const from = relay.exchanges.length;
      const run = await handRun(c.settings);
      relay.rules = rules();
      const sent = sentOf(run);
      expect([run.code, sent?.n, sent?.answer]).toEqual([1, 1, answer]);
      if (sent === null) return;
      expect(readOperation(c.state, holdId)).toMatchObject({ kind: 'recorded', n: 1, txHash: sent.tx });
      const before = journalDigests(c.state);
      const again = await handRun(c.settings);
      expect([again.code, refusalOf(again), again.signed.length]).toEqual([1, 'operationOpen', 0]);
      expect(journalDigests(c.state)).toEqual(before);
      expect(await rig.rpc('eth_getTransactionByHash', [sent.tx])).toBeNull();
      const sends = sendsSince(from);
      expect([run.signed.length, sends.facts, sends.raws.length, sends.forwarded]).toEqual([1, 1, 1, 0]);
      expect(sends.raws.map((raw) => keccak256(raw))).toEqual(run.signed.map((raw) => keccak256(raw)));
      const raw = sends.raws[0];
      expect(raw === undefined ? null : keccak256(raw)).toBe(sent.tx);
      expect([relay.faults, refuser.exchanges.length]).toEqual([[], 0]);
    });
  }

  it('a record that fails: nothing sent, and the next run finds the claim and sends nothing either', async () => {
    const c = holdCase(HOLD_G);
    await finalAt('latest');
    const operations = join(c.state, OPERATIONS_FOLDER);
    const aside = join(c.root, 'operations-aside');
    let blocked = false;
    relay.rules = rules((x) => {
      if (!blocked && x.calls.some(isFacts)) {
        blocked = true;
        renameSync(operations, aside);
        writeFileSync(operations, 'a file where the journal folder was');
      }
      return FORWARD;
    });
    const from = relay.exchanges.length;
    const run = await handRun(c.settings);
    relay.rules = rules();
    if (blocked) {
      rmSync(operations);
      renameSync(aside, operations);
    }
    expect([run.code, refusalOf(run), run.signed.length]).toEqual([1, 'recordFailed', 1]);
    expect((await signedBy(run.signed[0])).by).toBe(account);
    expect(readOperation(c.state, HOLD_G)).toMatchObject({ kind: 'claimed', n: 1 });
    const again = await handRun(c.settings);
    expect([again.code, refusalOf(again), again.signed.length]).toEqual([1, 'operationOpen', 0]);
    const sends = sendsSince(from);
    expect([sends.facts, sends.raws.length, sends.forwarded]).toEqual([1, 0, 0]);
    expect([relay.faults, refuser.exchanges.length]).toEqual([[], 0]);
  });

  /** The hold case's settings again, in a folder of their own, naming a key file that does not exist: a run that opens the keystore fails. */
  function withoutKeyFile(c: HoldCase): string {
    const folder = mkdtempSync(join(c.root, 'no-key-'));
    return writeSettings(folder, { chainId, signpost: rig.addresses.signpost, entry: Number(rig.bettingEntryId), nodeUrl: relay.url, courierUrl: refuser.url, feedUrl: refuser.url, account, keystorePath: join(folder, 'no-key-file.json'), stateDir: c.state });
  }

  /** One run of the built `resend-held` on a settings file, in folders of its own, with its signing watch. A run its watchdog stopped fails the set-up. */
  async function replayRun(settings: string): Promise<WatchedRun> {
    const place = placeFor('replay');
    try {
      const child = startChild(program(), ['v3', 'resend-held', '-c', settings], place, HAND_LIMIT_MS, watchSigning(program(), place));
      const end = await child.ended;
      if (end.stopped !== null) throw new Error(`resend-held was stopped by the ${end.stopped}: ${child.stderr()}`);
      return { code: end.code, out: child.stdout(), err: child.stderr(), signed: signedIn(place) };
    } finally {
      rmSync(place.root, { recursive: true, force: true });
    }
  }

  /** The line `resend-held` prints when it sent: the operation, the transaction and the node's answer. */
  const REPLAYED_LINE = /^resend-held: hold [0-9a-f]+, operation (\d+), (0x[0-9a-f]{64}) sent again from its kept bytes; the node's answer: (\w+)/m;

  function replayedOf(run: HandRun): { n: number; tx: string; answer: string } | null {
    const m = REPLAYED_LINE.exec(run.out);
    return m === null ? null : { n: Number(m[1]), tx: m[2] ?? '', answer: m[3] ?? '' };
  }

  const HOLD_R = '8b'.repeat(16);

  it('a broadcast dropped before the node, then the built resend-held: exit 0, the node has the recorded hash, nothing signed again and the journal the same; once its block is final, the hold is released at operation 1', async () => {
    const c = holdCase(HOLD_R);
    await finalAt('latest');
    relay.rules = rules((x) => (x.calls.some(isSend) ? { kind: 'drop' } : FORWARD));
    const from = relay.exchanges.length;
    const run = await handRun(c.settings);
    relay.rules = rules();
    const sent = sentOf(run);
    expect([run.code, sent?.n, sent?.answer]).toEqual([1, 1, 'unknown']);
    if (sent === null) return;
    expect(await rig.rpc('eth_getTransactionByHash', [sent.tx])).toBeNull();
    const before = journalDigests(c.state);
    const replay = await replayRun(withoutKeyFile(c));
    expect(replay.code, `${replay.out}${replay.err}`).toBe(0);
    expect(replayedOf(replay)).toEqual({ n: 1, tx: sent.tx, answer: 'accepted' });
    expect(journalDigests(c.state)).toEqual(before);
    expect(await rig.rpc('eth_getTransactionByHash', [sent.tx])).not.toBeNull();
    expect([run.signed.length, replay.signed.length]).toEqual([1, 0]);
    const receipt = await minedAs(sent.tx, run.signed[0]);
    await rig.mine(Number(PAST_FINAL));
    await finalAt(BigInt(receipt.blockNumber) + PAST_FINAL);
    const after = await handRun(c.settings);
    expect([after.code, refusalOf(after), after.signed.length]).toEqual([1, 'released', 0]);
    expect(after.out).toContain(`operation 1, ${sent.tx}, ends the hold`);
    const sends = sendsSince(from);
    expect([sends.facts, sends.raws.map((raw) => keccak256(raw)), sends.forwarded]).toEqual([1, [sent.tx, sent.tx], 1]);
    expect([relay.faults, refuser.exchanges.length]).toEqual([[], 0]);
  });
});
