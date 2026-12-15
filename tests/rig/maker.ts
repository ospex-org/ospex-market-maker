// The maker on the rig: the real courier at its pin with its own database and node proxy, the rig's chain behind a
// second proxy for the maker's own node, the fake feed, and the maker opened by the same wiring `v3 run` uses, with
// the rig's maker account as its typed-data signer and a state folder of its own. The test drives its passes one by
// one, or its loop. What a test reads is what a user would: the courier's book and records over HTTP, the chain, and
// the maker's record files and stdout.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KeystoreSigner } from '@ospex/sdk/signers/keystore';
import { bytesToHex, getAddress, type Abi, type Address, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

import { openMaker, type Maker, type MakerSeams } from '../../src/cli/v3/run.js';
import type { BettingSet } from '../../src/chain/index.js';
import { cancelHeld, type HandAnswer } from '../../src/hand/cancel-held.js';
import { chainTransport } from '../../src/hand/transport.js';
import { parseSettings } from '../../src/settings/index.js';
import type { ProcessProbe } from '../../src/locks/index.js';
import { handSigner, type HandSigner } from '../../src/signer/hand.js';
import { nodeFor, rawHeader } from './chain.js';
import { courierModule, rigSigner, startStack, type HookControl, type Rig, type RigAccount, type RigOrder, type Stack } from './courier.js';
import { feedTime, stampsAt, startFeed, type Feed, type FeedOdds } from './feed.js';
import { startHttpProxy, type HttpProxy } from './httpproxy.js';
import { callData, startProxy, type Proxy, type RpcCall } from './proxy.js';

/** Anvil's published test mnemonic; the rig's maker is at index 2. No key is written in this file. */
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const MAKER_INDEX = 2;
/** The games set's creation fee on the rig (the courier's rig terms). */
const CREATION_FEE = 1_000_000n;
const ZERO: Address = '0x0000000000000000000000000000000000000000';
/** The rig's chain. */
const CHAIN_ID = 31337;
/** A day, in seconds: a game's date is this far past the chain's time unless a case says otherwise. */
export const DAY = 86_400n;
/** A written start this many seconds before the row's primary start: inside the hour's band. */
export const START_BEFORE_DATE = 600n;
/** The report kind that writes a game's start. */
const REPORT_START = 1;
/** One cent of the coin, which has six places: the matching contract's cap on a taking stake. */
export const CENT = 10_000n;
/** A bet's states once the courier has its end: refused or lapsed at its turn, or its Cross final. */
const BET_ENDS = ['refused', 'lapsed', 'stopped', 'confirmed', 'reverted', 'expired unmined', 'replaced', 'not sent'];
/** The longest a bet is waited on, and how often its record is read. */
const BET_WAIT_MS = 60_000;
const POLL_MS = 200;

/** The readings a start report carries, as the courier's rig writes them. */
const READINGS = [
  { seat: 1, kind: 2, homeScore: 104, awayScore: 97 },
  { seat: 2, kind: 2, homeScore: 104, awayScore: 97 },
  { seat: 3, kind: 1, homeScore: 88, awayScore: 90 },
  { seat: 4, kind: 0, homeScore: 0, awayScore: 0 },
];

/** The numbers a game is served with unless a case says otherwise: N9's golden cases (a), (b) and (c). */
export const GOLDEN = { spread: { homeLine: -3.5, home: -110, away: -110 }, moneyline: { home: -200, away: 170 }, total: { line: 224.5, over: -115, under: -105 } };
/** The spread at −4 on both sides at −110: a move from the golden −3.5. */
export const MOVED = { market: 'spread' as const, homeLine: -4, awayLine: 4, homeOddsAmerican: -110, awayOddsAmerican: -110, upstreamLastUpdated: '', pollCapturedAt: '', changedAt: '' };
/** MOVED's home line in tenths: the line its quotes carry. */
export const MOVED_LINE = -40;

export interface GameFixture {
  gameId: bigint;
  key: string;
  date: bigint;
  start: bigint;
  home: string;
  away: string;
}

export interface QuoteOnBook {
  orderHash: Hex;
  account: Address;
  positionType: number;
  oddsTick: number;
  bettorPrice: string;
  remaining: string;
  expiry: string;
  scorer: Address;
  lineTicks: number;
  side: 'A' | 'B';
}

export interface EventLine {
  at: string;
  kind: string;
  [key: string]: unknown;
}

interface OrdersModule {
  orderOn(rig: Rig, who: RigAccount, fields: Partial<RigOrder> & { expiry: bigint }): RigOrder;
  postOrder(url: string, rig: Rig, who: RigAccount, role: 'rest' | 'take', order: RigOrder, headers?: Record<string, string>): Promise<{ status: number; body: Record<string, unknown>; signature: Hex }>;
  sign(who: RigAccount, order: RigOrder, chainId: number, matching: Address): Promise<Hex>;
  crossFromTheTest(rig: Rig, taking: { order: RigOrder; signature: Hex }, resting: Array<{ order: RigOrder; signature: Hex }>): Promise<{ filled: true; hash: Hex } | { filled: false; reason: string }>;
}

export interface MakerOnRig extends Maker {
  stateDir: string;
  /** The account lock's folder this maker took. */
  lockFolder: string;
  /** Everything the maker printed. */
  printed: string[];
}

export interface MakerRig {
  stack: Stack;
  rig: Rig;
  feed: Feed;
  /** The maker's own node: a proxy in front of the rig's chain. */
  node: Proxy;
  /** The maker's courier: a proxy in front of the real one, which counts each request where the courier receives it. */
  courier: HttpProxy;
  account: Address;
  hand: HandSigner;
  /** A game created by the rig's creator, its start written, its row and its numbers served by the feed. */
  /**
   * A game and a feed row that tie: the chain's identity is the row's. `dateIn` is the date's distance from now
   * (a day by default), `startBefore` the written start's distance before the date (ten minutes), and `matchTime`
   * the row's second time, from the date (the date itself by default).
   */
  tiedGame(o?: { home?: string; away?: string; key?: string; seat2?: string | null; odds?: Partial<FeedOdds>; dateIn?: bigint; startBefore?: bigint; matchTime?: (date: bigint) => bigint }): Promise<GameFixture>;
  /** A game on chain only, as given: its start written by the rig's reporter unless `start` is null. */
  makeGame(g: { creator?: RigAccount; league?: string; home: string; away: string; date: bigint; hints: Array<{ seat: number; id: string }>; start: bigint | null }): Promise<bigint>;
  /** A feed row only, as given, served the golden numbers unless `odds` says otherwise. */
  makeRow(r: { key: string; home: string; away: string; date: bigint; seat2?: string | null; matchTime?: bigint; odds?: Partial<FeedOdds> }): Promise<void>;
  /** The feed's numbers for a game's key, at the chain's time now. */
  serve(key: string, odds: Partial<FeedOdds>): Promise<void>;
  /** The maker opened on the rig, with settings the case overrides. */
  open(overrides?: Record<string, unknown>, seams?: MakerSeams, stateDir?: string): Promise<MakerOnRig>;
  /**
   * A start on a maker's state folder and account lock after that maker was killed: in this one test process the old
   * holder's pid is this process's own, so the dead test is given a probe that finds every pid gone, as it would
   * find the killed process's.
   */
  restart(old: MakerOnRig, overrides?: Record<string, unknown>): Promise<MakerOnRig>;
  /** The hand step on a maker's state folder: the shared orchestration, the rig's maker key, the local chain. */
  handStep(maker: MakerOnRig): Promise<HandAnswer>;
  /** The maker's node answers `finalized` this many blocks behind its latest (0: the latest), or at this number. */
  finalLag(lag: bigint): void;
  finalAt(number: bigint): void;
  /**
   * The maker's node held at this block: `latest` answers it, and the block number too unless `headerOnly`, which
   * leaves the block number live. Null lets it go.
   */
  holdNodeAt(number: bigint | null, o?: { headerOnly?: boolean }): void;
  /** Every event line in a state folder's records, in order. */
  events(maker: MakerOnRig): EventLine[];
  /** The courier's book for a game over HTTP: every market, both sides, every page. */
  book(gameId: bigint): Promise<QuoteOnBook[]>;
  /** A bet by the rig's taker through the courier's door against a market, crossing at the tick given. */
  take(o: { gameId: bigint; scorer: Address; lineTicks: number; positionType: 0 | 1; oddsTick: number; risk: bigint }): Promise<{ status: number; body: Record<string, unknown> }>;
  /** A quote of another account, funded by the rig, posted to the courier to rest on the book. */
  rest(who: RigAccount, o: { gameId: bigint; scorer: Address; lineTicks: number; positionType: 0 | 1; oddsTick: number; risk: bigint }): Promise<{ status: number; body: Record<string, unknown> }>;
  /**
   * One Cross the test sends through the other relay, not the courier: a cent bet of the taker's, crossing at
   * `oddsTick`, against one of Flow A's quotes, named by its hash and read back signed from the courier's record.
   */
  crossOld(hash: Hex, bet: { positionType: 0 | 1; oddsTick: number; risk: bigint; at?: bigint }): Promise<{ filled: true; hash: Hex } | { filled: false; reason: string }>;
  /**
   * The test's own Cross, sent through the other relay, against an order the test signs with Flow A's key and the nonce
   * given; the taking order is on the other side, at `bet.oddsTick`.
   */
  crossSigned(
    resting: { gameId: bigint; scorer: Address; lineTicks: number; positionType: 0 | 1; oddsTick: number; risk: bigint; nonce: bigint },
    bet: { oddsTick: number; risk: bigint },
  ): Promise<{ filled: true; hash: Hex } | { filled: false; reason: string }>;
  /** The courier's lane holds, on a rig started hooked. */
  hooks(): HookControl;
  /** The courier's record of an order over HTTP. */
  record(hash: string): Promise<Record<string, unknown>>;
  /** A bet taken, then waited on until the courier's record shows it at an end: its record. */
  takeFinal(o: { gameId: bigint; scorer: Address; lineTicks: number; positionType: 0 | 1; oddsTick: number; risk: bigint }): Promise<Record<string, unknown>>;
  /** A bet taken, then waited on until the courier's record shows it in the state given, or at an end: its record. */
  takeUntil(o: { gameId: bigint; scorer: Address; lineTicks: number; positionType: 0 | 1; oddsTick: number; risk: bigint }, state: string): Promise<Record<string, unknown>>;
  /** Flow A's position on a market's side, read from the positions contract at the latest block. */
  position(gameId: bigint, scorer: Address, lineTicks: number, side: 0 | 1): Promise<{ risk: bigint; profit: bigint }>;
  close(): Promise<void>;
}

/** A probe that finds every pid gone: the dead test's view of a killed holder. */
const GONE: ProcessProbe = { pidState: () => 'gone', startToken: () => null };

const isTag = (c: RpcCall, tag: string): boolean => c.method === 'eth_getBlockByNumber' && c.params[0] === tag;

export async function startMakerRig(prefix: string, options: { hooked?: boolean } = {}): Promise<MakerRig> {
  const stack = await startStack(prefix, { sending: true, ...(options.hooked === true ? { hooked: true } : {}) });
  const rig = stack.rig;
  stack.proxy.finalFollows(0n);
  const feed = await startFeed();
  const node = await startProxy(rig.url);
  const courier = await startHttpProxy(stack.courier.url);
  const hd = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: MAKER_INDEX });
  const key = hd.getHdKey().privateKey;
  if (key === null) throw new Error('the test mnemonic gave no key');
  const account = getAddress(hd.address);
  if (account !== getAddress(rig.accounts.maker.address)) throw new Error("the mnemonic's index 2 is not the rig's maker");
  const hand = await handSigner(KeystoreSigner.fromPrivateKey(bytesToHex(key)), account);
  const orders = await courierModule<OrdersModule>('tests/support/orders.ts');
  const folders: string[] = [];
  let made = 0;
  let addressNumber = 0;
  const from = (): Record<string, string> => {
    const n = addressNumber++;
    return { 'x-forwarded-for': `198.19.${1 + Math.floor(n / 250)}.${1 + (n % 250)}` };
  };

  let final: { kind: 'lag'; lag: bigint } | { kind: 'at'; number: bigint } = { kind: 'lag', lag: 0n };
  let heldAt: bigint | null = null;
  let headerOnly = false;
  const header = async (n: bigint): Promise<unknown> => rig.rpc('eth_getBlockByNumber', [`0x${n.toString(16)}`, false]);
  node.rules = {
    intercept: async (c) => {
      if (heldAt !== null && isTag(c, 'latest')) return { result: await header(heldAt) };
      if (heldAt !== null && !headerOnly && c.method === 'eth_blockNumber') return { result: `0x${heldAt.toString(16)}` };
      if (!isTag(c, 'finalized')) return undefined;
      const latest = heldAt ?? (await rawHeader(rig, 'latest')).number;
      const at = final.kind === 'at' ? final.number : latest - final.lag;
      return { result: await header(at < latest ? at : latest) };
    },
  };

  const serve = async (key: string, odds: Partial<FeedOdds>): Promise<void> => {
    const at = stampsAt(await rig.time());
    const was = feed.odds.get(key) ?? { moneyline: null, spread: null, total: null };
    const next: FeedOdds = { ...was };
    if (odds.moneyline !== undefined) next.moneyline = odds.moneyline === null ? null : { ...odds.moneyline, ...at };
    if (odds.spread !== undefined) next.spread = odds.spread === null ? null : { ...odds.spread, ...at };
    if (odds.total !== undefined) next.total = odds.total === null ? null : { ...odds.total, ...at };
    feed.odds.set(key, next);
  };

  const betUntil = async (o: Parameters<MakerRig['take']>[0], state: string | null): Promise<Record<string, unknown>> => {
    const posted = await mr.take(o);
    if (posted.status !== 202) throw new Error(`the bet was not admitted: ${posted.status} ${JSON.stringify(posted.body)}`);
    const hash = String(posted.body.orderHash);
    const end = Date.now() + BET_WAIT_MS;
    for (;;) {
      const r = await mr.record(hash);
      if (String(r.state) === state || BET_ENDS.includes(String(r.state))) return r;
      if (Date.now() > end) throw new Error(`the bet ${hash} is still ${String(r.state)} after ${BET_WAIT_MS} ms; the courier's last lines: ${stack.courier.lines.slice(-6).join(' | ')}`);
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  };

  const mr: MakerRig = {
    stack,
    rig,
    feed,
    node,
    courier,
    account,
    hand,
    async makeGame(g) {
      const gamesAbi = rig.abis.OspexGames as Abi;
      await rig.write(g.creator ?? rig.accounts.creator, rig.addresses.games, gamesAbi, 'createGame', [g.league ?? 'nba', g.home, g.away, g.date, g.hints, CREATION_FEE]);
      const gameId = await rig.read<bigint>(rig.addresses.games, gamesAbi, 'gameCount');
      if (g.start !== null) await rig.write(rig.accounts.deployer, rig.addresses.reporter, rig.abis.MockReporter as Abi, 'send', [{ gameId, kind: REPORT_START, start: g.start, homeScore: 0, awayScore: 0, readings: READINGS, payout: ZERO }]);
      return gameId;
    },
    async makeRow(r) {
      const t = feedTime(r.date);
      feed.rows.set(r.key, {
        gameId: r.key,
        sport: 'NBA',
        homeTeam: { name: r.home, abbreviation: 'HOM' },
        awayTeam: { name: r.away, abbreviation: 'AWY' },
        gameMatchTime: t,
        matchTime: r.matchTime === undefined ? t : feedTime(r.matchTime),
        feedIds: { seat2: r.seat2 ?? null, seat3: r.key },
      });
      const g = GOLDEN;
      await serve(r.key, {
        spread: { market: 'spread', homeLine: g.spread.homeLine, awayLine: -g.spread.homeLine, homeOddsAmerican: g.spread.home, awayOddsAmerican: g.spread.away, ...stampsAt(0n) },
        moneyline: { market: 'moneyline', homeOddsAmerican: g.moneyline.home, awayOddsAmerican: g.moneyline.away, ...stampsAt(0n) },
        total: { market: 'total', line: g.total.line, overOddsAmerican: g.total.over, underOddsAmerican: g.total.under, ...stampsAt(0n) },
        ...r.odds,
      });
    },
    async tiedGame(o = {}) {
      const n = ++made;
      const home = o.home ?? `Home ${prefix} ${n}`;
      const away = o.away ?? `Away ${prefix} ${n}`;
      const gameKey = o.key ?? `m-${prefix}-${n}`;
      const seat2 = o.seat2 === undefined ? null : o.seat2;
      const date = (await rig.time()) + (o.dateIn ?? DAY);
      const start = date - (o.startBefore ?? START_BEFORE_DATE);
      const hints = [...(seat2 === null ? [] : [{ seat: 2, id: seat2 }]), { seat: 3, id: gameKey }];
      const gameId = await mr.makeGame({ home, away, date, hints, start });
      await mr.makeRow({ key: gameKey, home, away, date, seat2, ...(o.matchTime === undefined ? {} : { matchTime: o.matchTime(date) }), ...(o.odds === undefined ? {} : { odds: o.odds }) });
      return { gameId, key: gameKey, date, start, home, away };
    },
    serve,
    async open(overrides = {}, seams = {}, stateDir?: string) {
      const folder = stateDir ?? mkdtempSync(join(tmpdir(), `maker-${prefix}-`));
      if (stateDir === undefined) folders.push(folder);
      const lockFolder = seams.lockFolder ?? mkdtempSync(join(tmpdir(), `maker-lock-${prefix}-`));
      if (seams.lockFolder === undefined) folders.push(lockFolder);
      const settings = parseSettings({
        passSeconds: 1,
        chainId: CHAIN_ID,
        signpost: { address: rig.addresses.signpost, entry: Number(rig.bettingEntryId), acceptBuilding: true },
        nodeUrl: node.url,
        courierUrl: courier.url,
        feedUrl: feed.url,
        account,
        keystorePath: 'not read on the rig',
        stateDir: folder,
        ...overrides,
      });
      const printed: string[] = [];
      const maker = await openMaker(settings, rigSigner(rig.accounts.maker), { write: (t: string) => printed.push(t) }, { ...seams, lockFolder });
      return Object.assign(maker, { stateDir: folder, lockFolder, printed });
    },
    async restart(old, overrides = {}) {
      return mr.open(overrides, { lockFolder: old.lockFolder, probe: GONE }, old.stateDir);
    },
    async handStep(maker) {
      const set: BettingSet = maker.deps.set;
      return cancelHeld({ stateDir: maker.stateDir, set, account, signer: hand, transport: chainTransport(nodeFor(node.url), set, account) });
    },
    finalLag(lag) {
      final = { kind: 'lag', lag };
    },
    finalAt(number) {
      final = { kind: 'at', number };
    },
    holdNodeAt(number, o = {}) {
      headerOnly = o.headerOnly === true;
      heldAt = number;
    },
    events(maker) {
      const lines: EventLine[] = [];
      for (const name of readdirSync(maker.stateDir).filter((f) => /^events-\d{4}-\d{2}-\d{2}\.ndjson$/.test(f)).sort()) {
        for (const line of readFileSync(join(maker.stateDir, name), 'utf8').split('\n')) if (line !== '') lines.push(JSON.parse(line) as EventLine);
      }
      return lines;
    },
    async book(gameId) {
      const out: QuoteOnBook[] = [];
      const get = async (path: string): Promise<Record<string, unknown>> => {
        const res = await fetch(`${stack.courier.url}${path}`, { headers: from() });
        const body = (await res.json()) as Record<string, unknown>;
        if (res.status !== 200) throw new Error(`the book at ${path}: HTTP ${res.status} ${JSON.stringify(body)}`);
        return body;
      };
      let after: { scorer: Address; lineTicks: number } | null = null;
      do {
        const page = await get(`/v1/book?gameId=${gameId}${after === null ? '' : `&after=${after.scorer}:${after.lineTicks}`}`);
        for (const m of page.markets as Array<{ scorer: Address; lineTicks: number }>) {
          for (const side of ['A', 'B'] as const) {
            let cursor: string | null = null;
            do {
              const mp = await get(`/v1/book?gameId=${gameId}&scorer=${m.scorer}&lineTicks=${m.lineTicks}&side=${side}${cursor === null ? '' : `&after=${cursor}`}`);
              const sp = (mp.sides as Record<string, { quotes: Array<Omit<QuoteOnBook, 'scorer' | 'lineTicks' | 'side'>>; next: { oddsTick: number; recordNumber: number } | null } | undefined>)[side];
              for (const q of sp?.quotes ?? []) out.push({ ...q, scorer: getAddress(m.scorer), lineTicks: m.lineTicks, side });
              cursor = sp?.next ? `${sp.next.oddsTick}:${sp.next.recordNumber}` : null;
            } while (cursor !== null);
          }
        }
        after = page.next as { scorer: Address; lineTicks: number } | null;
      } while (after !== null);
      return out;
    },
    async take(o) {
      const T = await rig.time();
      const bet = { ...orders.orderOn(rig, rig.accounts.taker, { expiry: T + 30n, gameId: o.gameId, scorer: o.scorer, lineTicks: o.lineTicks, oddsTick: o.oddsTick, riskAmount: o.risk, minFill: 0n }), positionType: o.positionType };
      return orders.postOrder(stack.courier.url, rig, rig.accounts.taker, 'take', bet, from());
    },
    async rest(who, o) {
      const T = await rig.time();
      const quote = { ...orders.orderOn(rig, who, { expiry: T + 600n, gameId: o.gameId, scorer: o.scorer, lineTicks: o.lineTicks, oddsTick: o.oddsTick, riskAmount: o.risk, minFill: 0n }), positionType: o.positionType };
      return orders.postOrder(stack.courier.url, rig, who, 'rest', quote, from());
    },
    async crossOld(hash, bet) {
      const record = await mr.record(hash);
      const w = record.order as Record<string, string | number>;
      const quote: RigOrder = {
        account: getAddress(String(w.account)),
        gameId: BigInt(w.gameId as string),
        scorer: getAddress(String(w.scorer)),
        lineTicks: Number(w.lineTicks),
        positionType: Number(w.positionType) as 0 | 1,
        oddsTick: Number(w.oddsTick),
        riskAmount: BigInt(w.riskAmount as string),
        nonce: BigInt(w.nonce as string),
        expiry: BigInt(w.expiry as string),
        minFill: BigInt(w.minFill as string),
      };
      const T = bet.at ?? (await rig.time());
      const taking = { ...orders.orderOn(rig, rig.accounts.taker, { expiry: T + 30n, gameId: quote.gameId, scorer: quote.scorer, lineTicks: quote.lineTicks, oddsTick: bet.oddsTick, riskAmount: bet.risk, minFill: 0n }), positionType: bet.positionType };
      const signature = await orders.sign(rig.accounts.taker, taking, CHAIN_ID, rig.addresses.matching);
      if (bet.at !== undefined) await rig.setNextBlockTime(bet.at);
      return orders.crossFromTheTest(rig, { order: taking, signature }, [{ order: quote, signature: String(record.signature) as Hex }]);
    },
    async crossSigned(o, bet) {
      const T = await rig.time();
      const quote: RigOrder = { ...orders.orderOn(rig, rig.accounts.maker, { expiry: T + 600n, gameId: o.gameId, scorer: o.scorer, lineTicks: o.lineTicks, oddsTick: o.oddsTick, riskAmount: o.risk, minFill: 0n, nonce: o.nonce }), positionType: o.positionType };
      const signature = await orders.sign(rig.accounts.maker, quote, CHAIN_ID, rig.addresses.matching);
      const taking: RigOrder = { ...orders.orderOn(rig, rig.accounts.taker, { expiry: T + 30n, gameId: o.gameId, scorer: o.scorer, lineTicks: o.lineTicks, oddsTick: bet.oddsTick, riskAmount: bet.risk, minFill: 0n }), positionType: o.positionType === 0 ? 1 : 0 };
      const takingSignature = await orders.sign(rig.accounts.taker, taking, CHAIN_ID, rig.addresses.matching);
      return orders.crossFromTheTest(rig, { order: taking, signature: takingSignature }, [{ order: quote, signature }]);
    },
    hooks() {
      const hooks = stack.courier.hooks;
      if (hooks === undefined) throw new Error('this rig was not started hooked');
      return hooks;
    },
    async record(hash) {
      const res = await fetch(`${stack.courier.url}/v1/orders/${hash}`, { headers: from() });
      return (await res.json()) as Record<string, unknown>;
    },
    takeFinal(o) {
      return betUntil(o, null);
    },
    takeUntil(o, state) {
      return betUntil(o, state);
    },
    async position(gameId, scorer, lineTicks, side) {
      const marketId = await rig.read<bigint>(rig.addresses.markets, rig.abis.OspexMarkets as Abi, 'getMarketId', [gameId, scorer, lineTicks]);
      const p = await rig.read<{ risk: bigint; profit: bigint }>(rig.addresses.positions, rig.abis.OspexPositions as Abi, 'getPosition', [marketId, account, side]);
      return { risk: p.risk, profit: p.profit };
    },
    async close() {
      for (const f of folders) rmSync(f, { recursive: true, force: true });
      await courier.close();
      await node.close();
      await feed.close();
      await stack.close();
    },
  };
  return mr;
}

/** A proxy answers a call with `answer`'s word where it gives one, else as its rules already do; returns the undo. */
export function intercepting(node: Proxy, answer: (c: RpcCall) => Record<string, unknown> | undefined): () => void {
  const base = node.rules;
  node.rules = { ...base, intercept: async (c) => answer(c) ?? base.intercept?.(c) };
  return () => {
    node.rules = base;
  };
}

/** A maker opened on the rig and taken through its first start's hold: the pass that holds, the hand step, final. */
export async function openReleased(mr: MakerRig, overrides: Record<string, unknown> = {}): Promise<MakerOnRig> {
  const maker = await mr.open(overrides);
  await maker.pass();
  const step = await mr.handStep(maker);
  if (step.kind !== 'sent' || step.broadcast !== 'accepted') throw new Error(`the hand step: ${JSON.stringify(step)}`);
  await mr.rig.mine(1);
  await maker.pass();
  return maker;
}

/** Flow A's quotes on one market of a book, as [line, position type, tick] each, sorted. */
export function ownOn(mr: MakerRig, book: readonly QuoteOnBook[], scorer: Address): Array<[number, number, number]> {
  return book
    .filter((q) => getAddress(q.account) === mr.account && getAddress(q.scorer) === getAddress(scorer))
    .map((q) => [q.lineTicks, q.positionType, q.oddsTick] as [number, number, number])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

/** The courier's path for a quote's post. */
export const ORDERS_PATH = '/v1/orders';

/** The courier's posts of quotes on one game's side, among its requests from the one numbered `from` on. */
export function postsOn(mr: MakerRig, from: number, gameId: bigint, side: 0 | 1): number {
  return mr.courier.seen.filter((s, i) => {
    const order = (mr.courier.bodies[i] as { order?: { gameId?: unknown; positionType?: unknown } } | undefined)?.order;
    return i >= from && s.method === 'POST' && s.path === ORDERS_PATH && String(order?.gameId) === gameId.toString() && Number(order?.positionType) === side;
  }).length;
}

/**
 * A node that disagrees with itself: `result` for the one view call with this data at the block with this hash, a block
 * the node's own chain does not hold; undefined for every other call.
 */
export function viewAnsweredAt(c: RpcCall, data: Hex, blockHash: string, result: unknown): Record<string, unknown> | undefined {
  const at = c.params[1] as { blockHash?: unknown } | undefined;
  return callData(c) === data.toLowerCase() && typeof at?.blockHash === 'string' && at.blockHash.toLowerCase() === blockHash.toLowerCase() ? { result } : undefined;
}

/** Where a count of posts looks: each part given narrows it, and with none given it takes every post. */
export interface PostScope {
  gameId?: bigint | undefined;
  side?: 0 | 1 | undefined;
  scorer?: string | undefined;
  lineTicks?: number | undefined;
}

/**
 * The posts of quotes in `scope` among the courier's arrivals from the one numbered `from` on, each counted where it
 * arrived, before any hold, block, answer or forward.
 */
export function postsArrived(mr: MakerRig, from: number, scope: PostScope = {}): number {
  const { gameId, side, scorer, lineTicks } = scope;
  return mr.courier.arrived.slice(from).filter((a) => {
    const order = (a.body as { order?: { gameId?: unknown; positionType?: unknown; scorer?: unknown; lineTicks?: unknown } } | null)?.order;
    return (
      a.method === 'POST' &&
      a.path === ORDERS_PATH &&
      (gameId === undefined || String(order?.gameId) === gameId.toString()) &&
      (side === undefined || Number(order?.positionType) === side) &&
      (scorer === undefined || String(order?.scorer).toLowerCase() === scorer.toLowerCase()) &&
      (lineTicks === undefined || Number(order?.lineTicks) === lineTicks)
    );
  }).length;
}
