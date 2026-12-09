// Nothing is written per tick, and every fill is in the record. The oracle is the chain's own census of Flow A's fills,
// read with the contract's compiled interface, never the maker's; the month's table is read back from the maker's state
// folder and compared with it. The cases share one rig and run in order: the hour of passes comes first, before any game.

import { decodeEventLog, encodeEventTopics, pad, type Abi, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { monthOf, readV3Summary, type FillRow } from '../../src/cli/v3/summary.js';
import { OUTCOME } from '../../src/loop/settle.js';
import type { MakerState } from '../../src/state/v3/index.js';
import { CENT, openReleased, startMakerRig, type MakerOnRig, type MakerRig, type QuoteOnBook } from './maker.js';

const CROSS_204 = 196;
const MINUTE = 60n;
const HOUR = 3_600n;
const SCORE_KIND = 2;
const SCORE_READINGS = [1, 2, 3, 4].map((seat) => ({ seat, kind: 2, homeScore: 104, awayScore: 97 }));
const ORDER_FIELDS = 10;
/** The spread at −4 on both sides at −110. */
const MOVED = { market: 'spread' as const, homeLine: -4, awayLine: 4, homeOddsAmerican: -110, awayOddsAmerican: -110, upstreamLastUpdated: '', pollCapturedAt: '', changedAt: '' };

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
    args: decodeEventLog({ abi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }).args as unknown as Record<string, unknown>,
  }));
}

function table(): FillRow[] {
  return readV3Summary(maker.stateDir, monthOf(new Date())).fills;
}

function rowFor(rows: readonly FillRow[], fill: { transactionHash: string; logIndex: number }): FillRow[] {
  return rows.filter((r) => String(r.fields.transactionHash).toLowerCase() === fill.transactionHash && Number(r.fields.logIndex) === fill.logIndex);
}

async function cent(gameId: bigint, lineTicks = -35): Promise<void> {
  const r = await mr.takeFinal({ gameId, scorer: mr.rig.addresses.spread, lineTicks, positionType: 1, oddsTick: CROSS_204, risk: CENT });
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
});
