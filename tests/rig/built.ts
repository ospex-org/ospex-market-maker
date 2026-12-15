import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { KeystoreSigner } from '@ospex/sdk/signers/keystore';
import { bytesToHex, isHex, type Address, type Hex } from 'viem';

import { PASSPHRASE_ENV } from '../../src/cli/v3/passphrase.js';
import { readMonth, utcDay } from '../../src/records/index.js';
import { loadSettings } from '../../src/settings/index.js';
import type { RigAccount } from './courier.js';
import type { EventLine } from './maker.js';
import type { RpcCall } from './proxy.js';

/** The tree under test: the copy of the repository this file is in, wherever the cases run it. */
export const TREE = fileURLToPath(new URL('../../', import.meta.url));

/** The tree's own TypeScript compiler. */
const COMPILER = join(TREE, 'node_modules', 'typescript', 'bin', 'tsc');

/** The tree's build settings: the ones its ordinary build reads. */
const BUILD_SETTINGS = join(TREE, 'tsconfig.json');

/** Where each fresh output folder is made: in the tree's own ignored build folder, so the package's module type and its dependencies resolve from it as they do from the ordinary build's. */
const OUTPUT_PARENT = join(TREE, 'dist');

/** The start of each fresh output folder's name. */
const OUTPUT_PREFIX = 'rig-built-';

/** The longest one compile of the tree may take before it is stopped and the cases fail at their set-up. */
const COMPILE_MS = 300_000;

/** A compiler diagnostic as the compiler prints it. */
const DIAGNOSTIC = /error TS\d+:/;

/** The program's entry and its read worker, under the output folder. */
const ENTRY = ['cli', 'index.js'];
const READ_WORKER = ['loop', 'read-worker.js'];

/** How long a child asked to stop has before its whole process tree is stopped. */
const STOP_GRACE_MS = 5_000;

/** The longest the stop of a process tree on Windows may take. */
const STOP_TREE_MS = 60_000;

/** The most of a child's output kept, its last characters: enough for every line a case reads. */
const KEPT_OUTPUT = 1_000_000;

/** The seconds between the child maker's ordinary passes, as the rig's makers run. */
const PASS_SECONDS = 1;

/** The only host a child is given: this machine's loopback, where every listener of the rig is. */
const LOOPBACK = '127.0.0.1';

/** A passphrase that says by its form that it guards nothing. */
const MADE_UP_PASSPHRASE = 'made-up-rig-passphrase-guards-nothing';

/** The file in a child's own folder where its signing watch writes each transaction it signed, one a line. */
const SIGNED_FILE = 'signed-transactions';

/** The end of a build's signing watch's name: the watch is beside the build's output folder, never in it. */
const WATCH_SUFFIX = '-signing-watch.mjs';

/** The name, in the watch's URL, of the file the watch writes to. */
const WATCH_INTO = 'signed';

/**
 * The signing watch: a module of the tests' own that a `cancel-held` child imports first. It wraps the keystore
 * signer's own `signTransaction`, the method the hand step's signer calls: each call goes to it unchanged, and the
 * transaction it returns is written to the file the watch's URL names, then returned. It replaces no unlock, no check
 * and no signing.
 */
const WATCH_SOURCE = [
  "import { appendFileSync } from 'node:fs';",
  "import { KeystoreSigner } from '@ospex/sdk/signers/keystore';",
  `const into = new URL(import.meta.url).searchParams.get('${WATCH_INTO}');`,
  "if (into === null) throw new Error('the signing watch was named without its file');",
  'const sign = KeystoreSigner.prototype.signTransaction;',
  'KeystoreSigner.prototype.signTransaction = async function signTransaction(tx) {',
  '  const raw = await sign.call(this, tx);',
  "  appendFileSync(into, raw + '\\n');",
  '  return raw;',
  '};',
];

const ON_WINDOWS = process.platform === 'win32';

/** The Windows variable that names the system folder: a Windows process needs it for its network and its shell. */
const WINDOWS_ROOT = 'SystemRoot';

/** Stops every process whose parent is in the list, the list starting at one process: the tree under it, on Windows. */
const STOP_TREE = [
  '$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId)',
  '$ids = [System.Collections.Generic.List[uint32]]::new(); $ids.Add(ROOT)',
  'for ($i = 0; $i -lt $ids.Count; $i++) { foreach ($p in $all) { if ($p.ParentProcessId -eq $ids[$i] -and -not $ids.Contains($p.ProcessId)) { $ids.Add($p.ProcessId) } } }',
  'Stop-Process -Id $ids -Force -ErrorAction SilentlyContinue',
].join('; ');

/** The program built afresh from the tree: its output folder, its entry, its read worker, and the signing watch beside them. */
export interface Built {
  out: string;
  entry: string;
  worker: string;
  watch: string;
}

/** How a child process ended: its exit code or signal, and whether a stop of the test's own ended it. */
export interface Ending {
  code: number | null;
  signal: string | null;
  stopped: 'watchdog' | 'test' | null;
}

/** A child's own folders: the root that holds them, its home, its temporary folder, its state folder and its working folder. */
export interface Place {
  root: string;
  home: string;
  temp: string;
  state: string;
  work: string;
}

/** A child started from the built program. `ended` settles once it has exited and its output has closed. */
export interface Child {
  pid: number;
  ended: Promise<Ending>;
  running(): boolean;
  stdout(): string;
  stderr(): string;
  stop(): Promise<Ending>;
}

/** The settings a child is given, every listener on this machine's loopback. */
export interface ChildSettings {
  chainId: number;
  signpost: Address;
  entry: number;
  nodeUrl: string;
  courierUrl: string;
  feedUrl: string;
  account: Address;
  keystorePath: string;
  stateDir: string;
}

/** One exchange through a relay, timed by the relay's clock, and its arrival by the wall clock too: what came, and how it ended. */
export interface Exchange {
  n: number;
  at: number;
  wall: number;
  method: string;
  path: string;
  body: unknown;
  calls: RpcCall[];
  verdict: Verdict['kind'] | null;
  status: number | null;
  answeredAt: number | null;
  closedAt: number | null;
}

/** What a relay does with an exchange: forward it, its answer given no sooner than `holdMs` after it arrived; answer each call with an error of the test's own; or close the connection with no answer. */
export type Verdict = { kind: 'forward'; holdMs?: number } | { kind: 'error'; code: number; message: string } | { kind: 'drop' };

/** A relay's rules: a decision when an exchange arrives, which may wait first; and a result of the test's own for one JSON-RPC call, where it gives one. */
export interface RelayRules {
  arrive?(exchange: Exchange): Verdict | Promise<Verdict>;
  local?(call: RpcCall): Promise<unknown>;
}

/** A recording relay on the loopback in front of one of the rig's listeners. `faults` holds what it refused: a redirect, or an answer it could not read. */
export interface Relay {
  url: string;
  exchanges: Exchange[];
  faults: string[];
  rules: RelayRules;
  close(): Promise<void>;
}

/** The relay's clock: the test process's monotonic milliseconds. */
export function now(): number {
  return performance.now();
}

/** Whether a URL names this machine's loopback, the only host the rig listens on. */
export function isLoopback(url: string): boolean {
  return new URL(url).hostname === LOOPBACK;
}

function windowsRoot(): Record<string, string> {
  const root = process.env[WINDOWS_ROOT];
  return ON_WINDOWS && root !== undefined ? { [WINDOWS_ROOT]: root } : {};
}

/** A signal to a child's process group, its whole tree; a group already gone is no fault. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    return;
  }
}

function stopTree(pid: number): void {
  if (!ON_WINDOWS) return signalGroup(pid, 'SIGKILL');
  const shell = join(windowsRoot()[WINDOWS_ROOT] ?? '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', STOP_TREE.replace('ROOT', String(pid))], { env: windowsRoot(), windowsHide: true, timeout: STOP_TREE_MS });
}

function launch(command: string, args: readonly string[], cwd: string, env: Record<string, string>): ChildProcess {
  return spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: !ON_WINDOWS, windowsHide: true });
}

function ended(child: ChildProcess, stopped: () => Ending['stopped']): Promise<Ending> {
  return new Promise((resolve) => {
    child.once('error', () => resolve({ code: null, signal: null, stopped: stopped() }));
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => resolve({ code, signal, stopped: stopped() }));
  });
}

/**
 * The tree's source compiled by the tree's own compiler with its own build settings into a fresh folder: once a file,
 * so each phase of the battery builds from the source as it stands then. A compile that does not end cleanly, prints a
 * diagnostic, or leaves no entry or no read worker throws, and the folder is removed.
 */
export async function buildTree(): Promise<Built> {
  mkdirSync(OUTPUT_PARENT, { recursive: true });
  const out = mkdtempSync(join(OUTPUT_PARENT, OUTPUT_PREFIX));
  const child = launch(process.execPath, [COMPILER, '-p', BUILD_SETTINGS, '--outDir', out, '--pretty', 'false'], TREE, windowsRoot());
  let text = '';
  child.stdout?.on('data', (b: Buffer) => (text += b.toString('utf8')));
  child.stderr?.on('data', (b: Buffer) => (text += b.toString('utf8')));
  let cut = false;
  const timer = setTimeout(() => {
    cut = true;
    if (child.pid !== undefined) stopTree(child.pid);
  }, COMPILE_MS);
  const end = await ended(child, () => (cut ? 'watchdog' : null));
  clearTimeout(timer);
  const built = { out, entry: join(out, ...ENTRY), worker: join(out, ...READ_WORKER), watch: `${out}${WATCH_SUFFIX}` };
  const faults = [
    ...(end.code === 0 && end.stopped === null ? [] : [`the compiler ended with ${end.stopped ?? `exit ${end.code} signal ${end.signal}`}`]),
    ...(DIAGNOSTIC.test(text) ? ['the compiler printed a diagnostic'] : []),
    ...[built.entry, built.worker].filter((path) => !existsSync(path)).map((path) => `no ${path}`),
  ];
  if (faults.length > 0) {
    removeBuilt(built);
    throw new Error(`the tree did not build cleanly: ${faults.join('; ')}\n${text}`);
  }
  writeFileSync(built.watch, `${WATCH_SOURCE.join('\n')}\n`, { flag: 'wx' });
  return built;
}

export function removeBuilt(built: Built): void {
  rmSync(built.out, { recursive: true, force: true });
  rmSync(built.watch, { force: true });
}

/** A child's own folders, fresh, under the machine's temporary folder. */
export function placeFor(prefix: string): Place {
  const root = mkdtempSync(join(tmpdir(), `cli-${prefix}-`));
  const place = { root, home: join(root, 'home'), temp: join(root, 'temp'), state: join(root, 'state'), work: join(root, 'work') };
  for (const folder of [place.home, place.temp, place.state, place.work]) mkdirSync(folder);
  return place;
}

/** The whole environment a child is given, each variable named: its home and temporary folders, the made-up passphrase, and on Windows the system folder's name. */
export function childEnvironment(place: Place): Record<string, string> {
  return { HOME: place.home, USERPROFILE: place.home, TEMP: place.temp, TMP: place.temp, TMPDIR: place.temp, [PASSPHRASE_ENV]: MADE_UP_PASSPHRASE, ...windowsRoot() };
}

/**
 * The built program started as a person starts it, `node <entry> <args>`, by this Node's own executable, in the
 * child's working folder with only `childEnvironment`. Given a watch's URL, the child imports it first: `node --import
 * <watch> <entry> <args>`. Past `limitMs` the watchdog stops its whole process tree.
 */
export function startChild(built: Built, args: readonly string[], place: Place, limitMs: number, watch?: string): Child {
  const first = watch === undefined ? [] : ['--import', watch];
  const child = launch(process.execPath, [...first, built.entry, ...args], place.work, childEnvironment(place));
  if (child.pid === undefined) throw new Error(`the built program did not start: ${built.entry}`);
  const pid = child.pid;
  let out = '';
  let err = '';
  child.stdout?.on('data', (b: Buffer) => (out = (out + b.toString('utf8')).slice(-KEPT_OUTPUT)));
  child.stderr?.on('data', (b: Buffer) => (err = (err + b.toString('utf8')).slice(-KEPT_OUTPUT)));
  let stopped: Ending['stopped'] = null;
  const end = ended(child, () => stopped);
  const watchdog = setTimeout(() => {
    stopped = 'watchdog';
    stopTree(pid);
  }, limitMs);
  void end.then(() => {
    clearTimeout(watchdog);
    if (!ON_WINDOWS) stopTree(pid);
  });
  const running = (): boolean => child.exitCode === null && child.signalCode === null;
  return {
    pid,
    ended: end,
    running,
    stdout: () => out,
    stderr: () => err,
    async stop() {
      if (!running()) return end;
      stopped = 'test';
      if (ON_WINDOWS) stopTree(pid);
      else signalGroup(pid, 'SIGTERM');
      const grace = setTimeout(() => {
        stopTree(pid);
        child.kill('SIGKILL');
      }, STOP_GRACE_MS);
      const ending = await end;
      clearTimeout(grace);
      return ending;
    },
  };
}

/**
 * The build's signing watch for one child, as the child's command line names it: its URL, carrying the child's own
 * file, which is made here, empty, before the child starts.
 */
export function watchSigning(built: Built, place: Place): string {
  const into = join(place.root, SIGNED_FILE);
  writeFileSync(into, '', { flag: 'wx' });
  const url = pathToFileURL(built.watch);
  url.searchParams.set(WATCH_INTO, into);
  return url.href;
}

/**
 * Every transaction a child signed, as its signing watch wrote them in the child's folder: each whole line one, the
 * same bytes twice counted twice. A file that is missing, cannot be read, ends inside a line or holds a line that is
 * not a transaction fails the set-up: it is never read as no signatures.
 */
export function signedIn(place: Place): Hex[] {
  const path = join(place.root, SIGNED_FILE);
  if (!existsSync(path)) throw new Error(`the signing watch's file is missing: ${path}`);
  const lines = readFileSync(path, 'utf8').split('\n');
  if (lines.pop() !== '') throw new Error(`the signing watch's file ends inside a line: ${path}`);
  return lines.map((line, at) => {
    if (!isHex(line)) throw new Error(`line ${at + 1} of the signing watch's file is not a transaction: ${path}`);
    return line;
  });
}

/** An account of the rig with its own key: the rig's accounts are the local chain's published ones. */
interface KeyedAccount extends RigAccount {
  getHdKey(): { privateKey: Uint8Array | null };
}

function isKeyed(who: RigAccount): who is KeyedAccount {
  return 'getHdKey' in who && typeof who.getHdKey === 'function';
}

/** A key file of a rig account, encrypted under the made-up passphrase and written in the folder: its path. */
export async function writeKeyFile(folder: string, who: RigAccount): Promise<string> {
  if (!isKeyed(who)) throw new Error(`the rig account ${who.address} carries no key`);
  const key = who.getHdKey().privateKey;
  if (key === null) throw new Error(`the rig account ${who.address} gave no key`);
  const path = join(folder, 'key.json');
  writeFileSync(path, await KeystoreSigner.encrypt(bytesToHex(key), MADE_UP_PASSPHRASE), { flag: 'wx' });
  return path;
}

/**
 * The child's settings written in the folder and read back by the program's own reader with no environment: every
 * listener on the loopback and no report command, or it throws. Their path.
 */
export function writeSettings(folder: string, s: ChildSettings): string {
  const path = join(folder, 'settings.yaml');
  const body = {
    passSeconds: PASS_SECONDS,
    chainId: s.chainId,
    signpost: { address: s.signpost, entry: s.entry, acceptBuilding: true },
    nodeUrl: s.nodeUrl,
    courierUrl: s.courierUrl,
    feedUrl: s.feedUrl,
    account: s.account,
    keystorePath: s.keystorePath,
    stateDir: s.stateDir,
    reportCommand: null,
  };
  writeFileSync(path, JSON.stringify(body, null, 1), { flag: 'wx' });
  const read = loadSettings(path, {});
  const away = [read.nodeUrl, read.courierUrl, read.feedUrl].map((url) => url.reveal()).filter((url) => !isLoopback(url));
  if (away.length > 0 || read.reportCommand !== null) throw new Error(`the child's settings reach past the rig: ${away.join(', ')}`);
  return path;
}

/** The months of the days from `since` to now, `YYYY-MM`, each once. */
function monthsSince(since: Date): string[] {
  return [...new Set([utcDay(since), utcDay(new Date())].map((day) => day.slice(0, 7)))];
}

/** The child's events so far, read by the program's own reader from each month since `since`. A line still being written is not read. */
export function childEvents(stateDir: string, since: Date): EventLine[] {
  return monthsSince(since).flatMap((month) => readMonth(stateDir, month).lines.flatMap((line) => (line.kind === 'event' ? [line.event] : [])));
}

function isCall(value: unknown): value is RpcCall {
  return typeof value === 'object' && value !== null && 'method' in value && typeof value.method === 'string' && 'id' in value && 'params' in value && Array.isArray(value.params);
}

function callsOf(body: unknown): RpcCall[] {
  const items = Array.isArray(body) ? body : [body];
  return items.every(isCall) ? items : [];
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString('utf8');
}

/** The answers of the test's own and the target's for an exchange's calls, in the calls' order; the target is asked once, for the calls with no answer of the test's own. */
async function answerCalls(target: string, calls: RpcCall[], batch: boolean, rules: RelayRules, faults: string[]): Promise<{ status: number; text: string }> {
  const answers = new Map<unknown, unknown>();
  const onward: RpcCall[] = [];
  for (const call of calls) {
    const result = rules.local === undefined ? undefined : await rules.local(call);
    if (result === undefined) onward.push(call);
    else answers.set(call.id, { jsonrpc: '2.0', id: call.id, result });
  }
  if (onward.length > 0) {
    const res = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batch ? onward : onward[0]), redirect: 'manual' });
    const got = parsed(await res.text());
    if (res.status >= 300 && res.status < 400) faults.push(`a redirect from ${target}: ${res.status}`);
    const items = Array.isArray(got) ? got : [got];
    for (const item of items) {
      if (typeof item === 'object' && item !== null && 'id' in item) answers.set(item.id, item);
      else faults.push(`an answer from ${target} that names no call`);
    }
  }
  const out = calls.map((call) => answers.get(call.id));
  return { status: 200, text: JSON.stringify(batch ? out : out[0]) };
}

/**
 * A relay of the test's own on the loopback in front of one of the rig's listeners, which must be on the loopback too.
 * Each exchange is recorded when it arrives, when it is answered, and when the client closes before an answer. JSON-RPC
 * calls may be answered by the test's own `local` rule; the rest go to the target in one exchange. A redirect is never
 * followed: it is recorded among the faults.
 */
export async function startRelay(target: string, rules: RelayRules = {}): Promise<Relay> {
  if (!isLoopback(target)) throw new Error(`a relay forwards only on the loopback, not to ${target}`);
  const relay: Relay = { url: '', exchanges: [], faults: [], rules, close: async () => undefined };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const text = await bodyOf(req);
      const body = parsed(text);
      const x: Exchange = { n: relay.exchanges.length, at: now(), wall: Date.now(), method: req.method ?? 'GET', path: req.url ?? '/', body, calls: callsOf(body), verdict: null, status: null, answeredAt: null, closedAt: null };
      relay.exchanges.push(x);
      res.on('close', () => {
        if (x.answeredAt === null) x.closedAt = now();
      });
      const verdict = (await relay.rules.arrive?.(x)) ?? { kind: 'forward' };
      x.verdict = verdict.kind;
      if (x.closedAt !== null) return;
      if (verdict.kind === 'drop') {
        res.socket?.destroy();
        return;
      }
      let answer: { status: number; text: string };
      if (verdict.kind === 'error') {
        const out = x.calls.map((call) => ({ jsonrpc: '2.0', id: call.id, error: { code: verdict.code, message: verdict.message } }));
        answer = { status: 200, text: JSON.stringify(Array.isArray(body) ? out : out[0]) };
      } else if (x.calls.length > 0) {
        answer = await answerCalls(target, x.calls, Array.isArray(body), relay.rules, relay.faults);
      } else {
        const res2 = await fetch(`${target}${x.path}`, { method: x.method, headers: { 'content-type': 'application/json' }, ...(x.method === 'GET' ? {} : { body: text }), redirect: 'manual' });
        if (res2.status >= 300 && res2.status < 400) relay.faults.push(`a redirect from ${target}${x.path}: ${res2.status}`);
        answer = { status: res2.status, text: await res2.text() };
      }
      const holdMs = verdict.kind === 'forward' ? (verdict.holdMs ?? 0) : 0;
      const wait = x.at + holdMs - now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      if (x.closedAt !== null) return;
      x.status = answer.status;
      x.answeredAt = now();
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(answer.text);
    })().catch((error: unknown) => {
      relay.faults.push(`an exchange failed in the relay: ${error instanceof Error ? error.message : String(error)}`);
      res.socket?.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error(`the relay listens at no port: ${String(address)}`);
  relay.url = `http://${LOOPBACK}:${address.port}`;
  relay.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return relay;
}
