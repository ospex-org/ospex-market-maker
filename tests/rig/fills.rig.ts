// Nothing is written per tick, and every fill is in the record. The oracle is the chain's own census of Flow A's fills,
// read with the contract's compiled interface, never the maker's; the month's table is read back from the maker's state
// folder and compared with it. The cases share one rig and run in order: the hour of passes comes first, before any game.

import { decodeEventLog, encodeEventTopics, encodeFunctionData, pad, type Abi, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GAME_STATUS } from '../../src/chain/abi.js';
import { monthOf, readV3Summary, type FillRow } from '../../src/cli/v3/summary.js';
import { OUTCOME, SCORER_ABI, SIDE } from '../../src/loop/settle.js';
import { loadState, type MakerState } from '../../src/state/v3/index.js';
import { receiptOnceMined } from './chain.js';
import { CENT, DAY, MOVED, openReleased, startMakerRig, type GameFixture, type MakerOnRig, type MakerRig, type QuoteOnBook } from './maker.js';

const CROSS_204 = 196;
const MINUTE = 60n;
const HOUR = 3_600n;
const SCORE_KIND = 2;
const SCORE_READINGS = [1, 2, 3, 4].map((seat) => ({ seat, kind: 2, homeScore: 104, awayScore: 97 }));
const ORDER_FIELDS = 10;
/** The report kind that voids a game, and four readings that answered without a final, so no two finals agree. */
const VOID_KIND = 3;
const NO_FINAL_READINGS = [1, 2, 3, 4].map((seat) => ({ seat, kind: 1, homeScore: 0, awayScore: 0 }));
/** Past the written start, the time a void is sent at: beyond the rig's void window and inside the day-30 clock. */
const VOID_AFTER = 2n * DAY;
/** The day-30 clock from a game's date, from which anyone may release it. */
const RELEASE_AFTER = 30n * DAY;
/** An outcome read's call data, past its 0x, through the game's word: the selector's 8 digits and the game id's 64. */
const OUTCOME_CALL_THROUGH_GAME = 2 + 8 + 64;

let mr: MakerRig;
let maker: MakerOnRig;

beforeAll(async () => {
  mr = await startMakerRig('mm_fills');
  maker = await openReleased(mr);
});
afterAll(async () => {
  await mr?.close();
});

const mine = (q: QuoteOnBook): boolean => q.account.toLowerCase() === mr.account.toLowerCase();

/** Flow A's fills as the chain holds them: every OrderMatched log naming it the maker, decoded with the compiled interface. */
async function census(): Promise<Array<{ transactionHash: string; logIndex: number; blockNumber: bigint; orderHash: string; args: Record<string, unknown> }>> {
  const abi = mr.rig.abis.OspexMatching as Abi;
  const [topic] = encodeEventTopics({ abi, eventName: 'OrderMatched' }) as [Hex];
  const logs = (await mr.rig.rpc('eth_getLogs', [{ address: mr.rig.addresses.matching, fromBlock: '0x0', toBlock: 'latest', topics: [topic, null, pad(mr.account.toLowerCase() as Hex, { size: 32 })] }])) as Array<{ topics: Hex[]; data: Hex; transactionHash: string; logIndex: string; blockNumber: string }>;
  return logs.map((l) => ({
    transactionHash: l.transactionHash.toLowerCase(),
    logIndex: Number(BigInt(l.logIndex)),
    blockNumber: BigInt(l.blockNumber),
    orderHash: String(l.topics[1]).toLowerCase(),
    args: namedArgs(decodeEventLog({ abi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }).args),
  }));
}

/** A decoded log's arguments by name; refused if the decoder gave them without names. */
function namedArgs(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new Error(`OrderMatched decoded without named arguments: ${String(args)}`);
  return Object.fromEntries(Object.entries(args));
}

function table(): FillRow[] {
  return readV3Summary(maker.stateDir, monthOf(new Date())).fills;
}

function rowFor(rows: readonly FillRow[], fill: { transactionHash: string; logIndex: number }): FillRow[] {
  return rows.filter((r) => String(r.fields.transactionHash).toLowerCase() === fill.transactionHash && Number(r.fields.logIndex) === fill.logIndex);
}

async function cent(gameId: bigint, lineTicks = -35, positionType: 0 | 1 = SIDE.b): Promise<void> {
  const r = await mr.takeFinal({ gameId, scorer: mr.rig.addresses.spread, lineTicks, positionType, oddsTick: CROSS_204, risk: CENT });
  expect(r.state).toBe('confirmed');
}

async function head(): Promise<bigint> {
  return BigInt(String(await mr.rig.rpc('eth_blockNumber', [])));
}

describe('nothing per tick; every fill recorded', () => {
  it('an hour of passes with no game and no feed change: no new line, the loop’s passes included', async () => {
    const base = mr.events(maker).length;
    for (let i = 0; i < 60; i++) {
      await mr.rig.increaseTime(MINUTE);
      await mr.rig.mine(1);
      await maker.pass();
    }
    const loop = await maker.loop(3, new AbortController().signal);
    console.log(`# the hour's loop: ${JSON.stringify(loop)}`);
    expect(mr.events(maker).slice(base)).toEqual([]);
  });

  it('the first quote’s event holds the order’s ten fields with the nonce as a decimal string, and no signature', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const first = mr.events(maker).find((e) => e.kind === 'quoteSigned');
    if (first === undefined) throw new Error('no quoteSigned line');
    const order = first.order as Record<string, unknown>;
    expect(Object.keys(order)).toHaveLength(ORDER_FIELDS);
    expect(order.gameId).toBe(game.gameId.toString());
    expect(typeof order.nonce).toBe('string');
    expect(String(order.nonce)).toMatch(/^\d+$/);
    expect(JSON.stringify(first)).not.toMatch(/signature/i);
    expect(JSON.stringify(first)).not.toMatch(/0x[0-9a-fA-F]{130}/);
  });

  it('fills over a day, one in the first block after a pass’s header and one after the feed moved, read back as the month’s table: one row per fill of the chain’s census, its quote’s hash, signed tick, block and stakes, and after the game its outcome and settlement', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null }, dateIn: 20n * HOUR });
    await maker.pass();
    const H = await head();
    await cent(game.gameId);
    const [firstFill] = (await census()).filter((f) => f.args.gameId === game.gameId);
    expect(firstFill?.blockNumber).toBe(H + 1n);
    await maker.pass();
    await maker.pass();
    await mr.rig.increaseTime(3n * HOUR);
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    await mr.rig.mine(1);
    await maker.pass();
    expect((await mr.book(game.gameId)).filter(mine).map((q) => q.lineTicks)).toEqual([-40, -40]);
    await cent(game.gameId, -40);
    await mr.rig.increaseTime(6n * HOUR);
    await mr.rig.mine(1);
    await maker.pass();
    await mr.rig.increaseTime(game.start - (await mr.rig.time()) + MINUTE);
    await mr.rig.write(mr.rig.accounts.deployer, mr.rig.addresses.reporter, mr.rig.abis.MockReporter as Abi, 'send', [
      { gameId: game.gameId, kind: SCORE_KIND, start: 0n, homeScore: 104, awayScore: 97, readings: SCORE_READINGS, payout: mr.rig.accounts.creator.address },
    ]);
    await maker.pass();
    await maker.pass();
    const fills = (await census()).filter((f) => f.args.gameId === game.gameId);
    expect(fills).toHaveLength(2);
    const rows = table();
    console.log(`# a row: ${JSON.stringify(rowFor(rows, fills[0] as (typeof fills)[0])[0], (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}; the log's fields: ${Object.keys(fills[0]?.args ?? {}).join(', ')}`);
    const signed = new Map(mr.events(maker).filter((e) => e.kind === 'quoteSigned').map((e) => [String(e.orderHash).toLowerCase(), e.order as { oddsTick: number }]));
    for (const f of fills) {
      const own = rowFor(rows, f);
      expect(own).toHaveLength(1);
      const row = own[0] as FillRow;
      expect([row.canonical, row.repeats]).toEqual([true, 0]);
      expect(String(row.fields.orderHash).toLowerCase()).toBe(f.orderHash);
      expect(String(row.fields.blockNumber)).toBe(f.blockNumber.toString());
      expect(Number(row.fields.oddsTick)).toBe(Number(f.args.oddsTick));
      expect(Number(row.fields.oddsTick)).toBe(Number(signed.get(f.orderHash)?.oddsTick));
      expect(row.settlement).toMatchObject({ outcome: OUTCOME.home });
      expect(row.settlement?.net).not.toBeNull();
    }
  });

  it('the process stopped after a fill’s line is durable and before its cursor moves: after the restart the same fill is read again, and the table holds it once', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    await cent(game.gameId);
    const before = maker.state().fills.length;
    const save = maker.deps.save;
    maker.deps.save = (s: MakerState): void => {
      if (s.fills.length > before) throw new Error('the barrier: the fill line durable, the cursor not moved');
      save(s);
    };
    await expect(maker.pass()).rejects.toThrow(/the barrier/);
    maker = await mr.restart(maker);
    await maker.pass();
    await maker.pass();
    const [fill] = (await census()).filter((f) => f.args.gameId === game.gameId);
    if (fill === undefined) throw new Error('no fill in the census');
    const rows = rowFor(table(), fill);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.repeats).toBe(0);
    expect(maker.state().fills.filter((f) => f.fill.transactionHash.toLowerCase() === fill.transactionHash)).toHaveLength(1);
  });

  it('a fill made while the maker was down: present after the next start', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const [q] = (await mr.book(game.gameId)).filter((x) => mine(x) && x.positionType === 0);
    if (q === undefined) throw new Error('no home quote');
    await maker.shutdown();
    expect(await mr.crossOld(q.orderHash, { positionType: 1, oddsTick: CROSS_204, risk: CENT })).toMatchObject({ filled: true });
    maker = await mr.restart(maker);
    await maker.pass();
    await maker.pass();
    const [fill] = (await census()).filter((f) => f.args.gameId === game.gameId);
    if (fill === undefined) throw new Error('no fill in the census');
    expect(rowFor(table(), fill)).toHaveLength(1);
  });

  it('a quote’s line that cannot be written: no post goes out for it; once the write succeeds, the post goes', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const writer = maker.deps.writer;
    const write = writer.write.bind(writer);
    writer.write = ((kind: Parameters<typeof write>[0], fields: Parameters<typeof write>[1]) => {
      if (kind === 'quoteSigned') throw new Error('the disk refused the write');
      return write(kind, fields);
    }) as typeof writer.write;
    const from = mr.courier.seen.length;
    await maker.pass().catch((e: unknown) => console.log(`# the pass: ${String(e)}`));
    expect(mr.courier.seen.slice(from).filter((s) => s.method === 'POST' && s.path === '/v1/orders')).toEqual([]);
    writer.write = write;
    await mr.rig.increaseTime(1n);
    await mr.rig.mine(1);
    await maker.pass();
    expect((await mr.book(game.gameId)).filter(mine)).toHaveLength(2);
  });

  it('a block removed and its transaction included again: the month’s table holds one canonical row for the fill, and keeps the orphan’s row, marked as in a dropped block', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const q = (await mr.book(game.gameId)).find((x) => mine(x) && x.positionType === 0);
    if (q === undefined) throw new Error('no home quote of Flow A');
    mr.finalAt(await head());
    const snap = (await mr.rig.rpc('evm_snapshot', [])) as string;
    const cross = await mr.crossOld(q.orderHash, { positionType: 1, oddsTick: CROSS_204, risk: CENT });
    if (!cross.filled) throw new Error(`the cent: ${cross.reason}`);
    const tx = cross.hash.toLowerCase();
    const raw = (await mr.rig.rpc('eth_getRawTransactionByHash', [cross.hash])) as Hex;
    const dropped = (await receiptOnceMined(mr.rig, cross.hash)).blockHash.toLowerCase();
    await maker.pass();
    await mr.rig.rpc('evm_revert', [snap]);
    await mr.rig.mine(1);
    await mr.rig.rpc('eth_sendRawTransaction', [raw]);
    const again = (await receiptOnceMined(mr.rig, cross.hash)).blockHash.toLowerCase();
    expect(again).not.toBe(dropped);
    await maker.pass();
    await maker.pass();
    mr.finalLag(0n);
    await mr.rig.mine(1);
    await maker.pass();
    const rows = table().filter((r) => String(r.fields.transactionHash).toLowerCase() === tx);
    const onChain = (await census()).filter((f) => f.transactionHash === tx);
    console.log(`# the fill's rows: ${JSON.stringify(rows.map((r) => [r.identity, r.canonical, r.final, r.repeats]))}; on chain ${onChain.length} at ${onChain.map((f) => f.blockNumber).join(', ')}`);
    expect(onChain).toHaveLength(1);
    expect(rows.map((r) => [r.identity.split(':')[0], r.canonical])).toEqual([
      [dropped, false],
      [again, true],
    ]);
    expect(rowFor(rows.filter((r) => r.canonical), onChain[0] as (typeof onChain)[0])).toHaveLength(1);
  });

  it('a voided game and a released game, each with a fill of Flow A: each fill’s settlement in the month’s table is Void with zero net, and no outcome is read for either game', async () => {
    const voided = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const released = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    await cent(voided.gameId);
    await cent(released.gameId);
    await maker.pass();
    await mr.rig.increaseTime(voided.start + VOID_AFTER - (await mr.rig.time()));
    await mr.rig.write(mr.rig.accounts.deployer, mr.rig.addresses.reporter, mr.rig.abis.MockReporter as Abi, 'send', [
      { gameId: voided.gameId, kind: VOID_KIND, start: 0n, homeScore: 0, awayScore: 0, readings: NO_FINAL_READINGS, payout: mr.rig.accounts.creator.address },
    ]);
    await mr.rig.increaseTime(released.date + RELEASE_AFTER - (await mr.rig.time()));
    await mr.rig.write(mr.rig.accounts.stranger, mr.rig.addresses.games, mr.rig.abis.OspexGames as Abi, 'release', [released.gameId]);
    await mr.rig.mine(1);
    const from = mr.node.forwarded.length;
    const lines = mr.events(maker).length;
    await maker.pass();
    await maker.pass();
    const ended = mr.events(maker).slice(lines).filter((e) => e.kind === 'gameEnded');
    const onChain = await census();
    const rows = table();
    const settled = (g: GameFixture): unknown[] => onChain.filter((f) => f.args.gameId === g.gameId).flatMap((f) => rowFor(rows, f).map((r) => r.settlement));
    const voidedRows = settled(voided);
    const releasedRows = settled(released);
    const scored = onChain.find((f) => rowFor(rows, f)[0]?.settlement?.outcome === OUTCOME.home);
    if (scored === undefined) throw new Error('no fill settled on an outcome before these games');
    const scoredGame = BigInt(String(scored.args.gameId));
    const scoredReads = outcomeReads(0, scoredGame);
    console.log(`# ended: ${JSON.stringify(ended.map((e) => [e.gameId, e.status, e.fills]))}; outcome reads of the scored game ${scoredGame}: ${scoredReads.length}; of these two since their ends: ${outcomeReads(from, voided.gameId).length + outcomeReads(from, released.gameId).length}`);
    expect(scoredReads.length).toBeGreaterThan(0);
    expect(ended.map((e) => [e.gameId, e.status])).toEqual([
      [voided.gameId.toString(), GAME_STATUS.voided],
      [released.gameId.toString(), GAME_STATUS.released],
    ]);
    const asVoid = { outcome: OUTCOME.void, result: 'void', net: '0' };
    expect([voidedRows, releasedRows]).toEqual([[asVoid], [asVoid]]);
    expect([...outcomeReads(from, voided.gameId), ...outcomeReads(from, released.gameId)]).toEqual([]);
  });

  it('a fill’s line that the disk refuses: the saved cursor has not moved past the fill, and a fresh start from disk records the fill once', async () => {
    const refusal = new Error('the disk refused the fill’s line');
    const saved = (): MakerState['cursor'] => {
      const loaded = loadState(maker.stateDir);
      if (loaded.kind !== 'state') throw new Error(`the saved state: ${loaded.kind === 'unreadable' ? loaded.detail : 'none'}`);
      return loaded.state.cursor;
    };
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const before = saved();
    await cent(game.gameId);
    const [fill] = (await census()).filter((f) => f.args.gameId === game.gameId);
    if (fill === undefined) throw new Error('no fill in the census');
    expect(before.next).toBeLessThanOrEqual(fill.blockNumber);
    const writer = maker.deps.writer;
    const write = writer.write.bind(writer);
    let refused = 0;
    writer.write = (kind: Parameters<typeof write>[0], payload: Parameters<typeof write>[1]): void => {
      if (kind === 'fill' && String(payload?.transactionHash).toLowerCase() === fill.transactionHash && Number(payload?.logIndex) === fill.logIndex) {
        refused += 1;
        throw refusal;
      }
      write(kind, payload);
    };
    try {
      await expect(maker.pass()).rejects.toBe(refusal);
      const atRefusal = saved();
      const lines = mr.events(maker).filter((e) => e.kind === 'fill' && String(e.transactionHash).toLowerCase() === fill.transactionHash && Number(e.logIndex) === fill.logIndex);
      console.log(`# the saved cursor before the fill ${before.next}, the fill's block ${fill.blockNumber}, the saved cursor at the refusal ${atRefusal.next}; refusals ${refused}, the fill's lines in the log ${lines.length}`);
      expect([refused, lines.length]).toEqual([1, 0]);
      expect(atRefusal.next).toBeLessThanOrEqual(fill.blockNumber);
    } finally {
      writer.write = write;
    }
    maker = await mr.restart(maker);
    await maker.pass();
    await maker.pass();
    const rows = rowFor(table(), fill);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.repeats).toBe(0);
    expect(maker.state().fills.filter((f) => f.fill.transactionHash.toLowerCase() === fill.transactionHash)).toHaveLength(1);
  });

  it('a quote signed while the feed reads A, filled after the feed moved to B, seen by a pass, then the feed at C and a start from disk: the fill’s line holds the quote’s fair chance worked from A, and the reading first observed with its fair chance as B, never A in its place and never C', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const signedAtA = new Map(mr.events(maker).filter((e) => e.kind === 'quoteSigned').map((e) => [String(e.orderHash).toLowerCase(), e.fair]));
    await mr.serve(game.key, { spread: READING_B });
    const stampsB = mr.feed.odds.get(game.key)?.spread;
    await cent(game.gameId);
    const [fill] = (await census()).filter((f) => f.args.gameId === game.gameId);
    if (fill === undefined) throw new Error('no fill in the census');
    const passFrom = Date.now();
    await maker.pass();
    const passTo = Date.now();
    await mr.serve(game.key, { spread: READING_C });
    const askedFrom = mr.feed.asked.length;
    maker = await mr.restart(maker);
    await maker.pass();
    await maker.pass();
    const rows = rowFor(table(), fill);
    const row = rows[0];
    if (row === undefined) throw new Error('no row for the fill in the month’s table');
    const side = Number(row.fields.positionType);
    const observed = row.fields.firstObserved as Record<string, unknown> | undefined;
    console.log(`# the fill's line: ${JSON.stringify(row.fields)}`);
    expect([rows.length, row.repeats]).toEqual([1, 0]);
    expect(signedAtA.get(fill.orderHash)).toEqual(FAIR_A[side]);
    expect(mr.feed.asked.slice(askedFrom)).toContain(`/v1/games/${game.key}/odds`);
    expect({ quoteFair: row.fields.quoteFair, source: observed?.source, key: observed?.key, served: observed?.served, stamps: observed?.stamps, fair: observed?.fair }).toEqual({
      quoteFair: FAIR_A[side],
      source: 'feed',
      key: game.key,
      served: { homeLine: READING_B.homeLine, homeOddsAmerican: READING_B.homeOddsAmerican, awayOddsAmerican: READING_B.awayOddsAmerican },
      stamps: { upstreamLastUpdated: stampsB?.upstreamLastUpdated, pollCapturedAt: stampsB?.pollCapturedAt, changedAt: stampsB?.changedAt },
      fair: FAIR_B[side],
    });
    expect(Date.parse(String(observed?.passAt))).toBeGreaterThanOrEqual(passFrom);
    expect(Date.parse(String(observed?.passAt))).toBeLessThanOrEqual(passTo);
  });

  it('a fill the maker wins, one it loses, one pushed and one on a voided game: each row’s two stakes are the chain’s own, and its net is the literal of its result in USDC’s base units', async () => {
    const scored = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const pushed = await mr.tiedGame({ odds: { spread: WHOLE_LINE, moneyline: null, total: null } });
    const voided = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    expect((await mr.book(pushed.gameId)).filter(mine).map((q) => q.lineTicks)).toEqual([WHOLE_LINE_TICKS, WHOLE_LINE_TICKS]);
    await cent(scored.gameId, -35, SIDE.b);
    await cent(scored.gameId, -35, SIDE.a);
    await cent(pushed.gameId, WHOLE_LINE_TICKS, SIDE.b);
    await cent(voided.gameId, -35, SIDE.b);
    await maker.pass();
    const lastStart = scored.start > pushed.start ? scored.start : pushed.start;
    await mr.rig.increaseTime(lastStart - (await mr.rig.time()) + MINUTE);
    for (const g of [scored, pushed]) {
      await mr.rig.write(mr.rig.accounts.deployer, mr.rig.addresses.reporter, mr.rig.abis.MockReporter as Abi, 'send', [
        { gameId: g.gameId, kind: SCORE_KIND, start: 0n, homeScore: 104, awayScore: 97, readings: SCORE_READINGS, payout: mr.rig.accounts.creator.address },
      ]);
    }
    await mr.rig.increaseTime(voided.start + VOID_AFTER - (await mr.rig.time()));
    await mr.rig.write(mr.rig.accounts.deployer, mr.rig.addresses.reporter, mr.rig.abis.MockReporter as Abi, 'send', [
      { gameId: voided.gameId, kind: VOID_KIND, start: 0n, homeScore: 0, awayScore: 0, readings: NO_FINAL_READINGS, payout: mr.rig.accounts.creator.address },
    ]);
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    const onChain = await census();
    const rows = table();
    const fillsOf = (g: GameFixture, makerSide: number) => onChain.filter((f) => f.args.gameId === g.gameId && Number(f.args.makerPositionType) === makerSide);
    const seen = ([[scored, SIDE.a], [scored, SIDE.b], [pushed, SIDE.a], [voided, SIDE.a]] as const).map(([g, side]) =>
      fillsOf(g, side).map((f) => {
        const own = rowFor(rows, f);
        return { rows: own.length, stakes: [own[0]?.fields.makerRisk, own[0]?.fields.takerRisk], chain: [String(f.args.makerRisk), String(f.args.takerRisk)], settlement: own[0]?.settlement };
      }),
    );
    console.log(`# the four fills: ${JSON.stringify(seen)}`);
    expect(seen.map((list) => list.map((s) => [s.rows, s.settlement]))).toEqual([
      [[1, { outcome: OUTCOME.home, result: 'won', net: '9984' }]],
      [[1, { outcome: OUTCOME.home, result: 'lost', net: '-9600' }]],
      [[1, { outcome: OUTCOME.push, result: 'push', net: '0' }]],
      [[1, { outcome: OUTCOME.void, result: 'void', net: '0' }]],
    ]);
    expect(seen.flat().map((s) => s.stakes)).toEqual(seen.flat().map((s) => s.chain));
  });
});

/** The spread at a whole line, home −7 at the golden −110 both ways: a game that ends 104–97 lands on it, a push. */
const WHOLE_LINE = { ...MOVED, homeLine: -7, awayLine: 7 };
const WHOLE_LINE_TICKS = -70;

/** The spread on the golden line at home −120 and away +100: the reading B, after the quote was signed at the golden −110 both ways. */
const READING_B = { market: 'spread' as const, homeLine: -3.5, awayLine: 3.5, homeOddsAmerican: -120, awayOddsAmerican: 100, upstreamLastUpdated: '', pollCapturedAt: '', changedAt: '' };

/** The spread on the golden line at home −130 and away +110: the reading C, served before the start from disk. */
const READING_C = { ...READING_B, homeOddsAmerican: -130, awayOddsAmerican: 110 };

/**
 * Each side's fair chance at A, the golden −110 both ways, worked by hand: each implied chance is 110/210, so each side
 * is 110·210 = 23,100 over 46,200.
 */
const FAIR_A = [
  { n: '23100', d: '46200' },
  { n: '23100', d: '46200' },
];

/**
 * Each side's fair chance at B, worked by hand: home 120/220, away 100/200; home 120·200 = 24,000 and away
 * 100·220 = 22,000, each over 46,000.
 */
const FAIR_B = [
  { n: '24000', d: '46000' },
  { n: '22000', d: '46000' },
];

/** The calls the maker's node forwarded from the one numbered `from` that read a market's outcome for the game given. */
function outcomeReads(from: number, gameId: bigint): string[] {
  const call = encodeFunctionData({ abi: SCORER_ABI, functionName: 'outcomeOf', args: [gameId, 0] });
  const needle = call.slice(2, OUTCOME_CALL_THROUGH_GAME).toLowerCase();
  return mr.node.forwarded.slice(from).flatMap((c) => {
    const text = JSON.stringify(c.params).toLowerCase();
    return text.includes(needle) ? [text] : [];
  });
}
