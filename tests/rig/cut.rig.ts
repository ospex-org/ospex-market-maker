// The cut against the courier's chain rig: real games, a real fill, a real floor and real coin, read by the
// production reader at H's hash. Every expected value is a literal worked from what the test did, or a raw read of
// the rig's node at a block number, decoded with the compiled artifacts' ABIs.

import { decodeFunctionResult, encodeFunctionData, encodeFunctionResult, getAddress, toFunctionSelector, type Abi, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readCut, walk, type BettingSet, type BlockRef, type CutScope, type LineKey } from '../../src/chain/index.js';
import { cross, nodeFor, orders, quoteAndBet, rawCall, rawHeader, setOf, type Orders } from './chain.js';
import { startRig, type Rig, type RigOrder } from './courier.js';
import { callData, startProxy, type Proxy } from './proxy.js';

const PURSE = 1_000_000_000_000n;
const DAYS_31 = 31n * 86_400n;

interface RawOpenGame {
  gameId: bigint;
  status: number;
  start: bigint;
  window: bigint;
  day7Clock: bigint;
  disputedAt: bigint;
  league: string;
  date: bigint;
}

async function rawOpenGames(rig: Rig, block: bigint): Promise<{ rows: RawOpenGame[]; total: bigint }> {
  const [rows, total] = await rawCall<[RawOpenGame[], bigint]>(rig, rig.addresses.games, 'OspexGames', 'getOpenGames', [0n, 10_000n], block);
  return { rows: rows.map((r) => ({ ...r, status: Number(r.status) })), total };
}

function pageData(rig: Rig, offset: bigint, count: bigint): string {
  return encodeFunctionData({ abi: rig.abis.OspexGames as Abi, functionName: 'getOpenGames', args: [offset, count] } as never).toLowerCase();
}

/** A page's answer rewritten: its rows and total decoded with the artifact's ABI, changed, and encoded again. */
function rewritePage(rig: Rig, result: Hex, change: (rows: RawOpenGame[], total: bigint) => [RawOpenGame[], bigint]): Hex {
  const abi = rig.abis.OspexGames as Abi;
  const [rows, total] = decodeFunctionResult({ abi, functionName: 'getOpenGames', data: result } as never) as unknown as [RawOpenGame[], bigint];
  const [r, t] = change([...rows], total);
  return encodeFunctionResult({ abi, functionName: 'getOpenGames', result: [r, t] } as never);
}

describe('the cut: 71 open games in pages of 70, a fill, a floor and coin', () => {
  let rig: Rig;
  let o: Orders;
  let set: BettingSet;
  let proxy: Proxy;
  let H: BlockRef;
  let scope: CutScope;
  let filledLine: LineKey;
  let emptyLine: LineKey;
  let floorLine: LineKey;

  beforeAll(async () => {
    rig = await startRig();
    o = await orders();
    const t0 = Date.now();
    for (let i = 0; i < 70; i++) await rig.createGame({ startWritten: false });
    // Recorded for the evidence: the cost of making the 70 games beside the rig's own.
    console.log(`setup: 70 games created in ${Date.now() - t0} ms`);
    set = await setOf(rig);
    const maker = rig.accounts.maker;
    // A fill on the rig's game, the moneyline at line 0: 10,000 units each side at tick 200.
    const { quote, bet } = await quoteAndBet(rig, o, maker, rig.accounts.taker);
    await cross(rig, bet, [quote]);
    filledLine = { gameId: rig.gameId, scorer: getAddress(rig.addresses.moneyline), lineTicks: 0 };
    emptyLine = { gameId: rig.gameId, scorer: getAddress(rig.addresses.spread), lineTicks: -35 };
    floorLine = { gameId: rig.gameId, scorer: getAddress(rig.addresses.total), lineTicks: 4450 };
    await rig.write(maker, rig.addresses.matching, rig.abis.OspexMatching as Abi, 'raiseFloor', [maker.address, floorLine.gameId, floorLine.scorer, floorLine.lineTicks, 5n]);
    // The allowance, set apart from the balance: a literal, not the rig's unlimited one.
    await rig.write(maker, rig.addresses.coin, rig.abis.TestCoin as Abi, 'approve', [rig.addresses.positions, 5_000_000_000n]);
    // Past every game's day 30, so any game may be released.
    await rig.increaseTime(DAYS_31);
    H = await rawHeader(rig, 'latest');
    scope = { account: maker.address, trackedGames: [], lines: [filledLine, emptyLine], signLines: [floorLine] };
    proxy = await startProxy(rig.url);
  });
  afterAll(async () => {
    await proxy?.close();
    await rig?.close();
  });

  const viaProxy = () => nodeFor(proxy.url);

  it('every page at H: all 71 games, each id once, equal to the total; and every other field at H', async () => {
    const a = await readCut(nodeFor(rig.url), set, { H, finalTip: H }, scope);
    expect(a.kind).toBe('cut');
    if (a.kind !== 'cut') return;
    const c = a.cut;
    const raw = await rawOpenGames(rig, H.number);
    expect(raw.total).toBe(71n);
    expect(c.openTotal).toBe(71n);
    expect(c.openGames.map((g) => g.gameId)).toEqual(Array.from({ length: 71 }, (_, i) => BigInt(i + 1)));
    expect(c.openGames).toEqual(raw.rows);
    expect(c.H).toEqual(H);
    expect(c.balance).toBe(PURSE - 10_000n);
    expect(c.allowance).toBe(5_000_000_000n);
    expect(c.versionAtH).toBe(0n);
    expect(c.versionAtFinalTip).toBe(0n);
    expect(c.registered).toBe(true);
    expect(c.floors).toEqual([{ line: floorLine, floor: 5n }]);
    expect(c.lines).toEqual([
      {
        line: filledLine,
        marketId: 1n,
        held: 10_000n,
        positions: [
          { risk: 10_000n, profit: 10_000n, side: 0, claimed: false },
          { risk: 0n, profit: 0n, side: Number((await rawCall<{ side: number }>(rig, rig.addresses.positions, 'OspexPositions', 'getPosition', [1n, rig.accounts.maker.address, 1], H.number)).side), claimed: false },
        ],
      },
      { line: emptyLine, marketId: null, held: 0n, positions: [{ risk: 0n, profit: 0n, side: 0, claimed: false }, { risk: 0n, profit: 0n, side: 1, claimed: false }] },
    ]);
    // The raw reads agree with the literals.
    expect(await rawCall(rig, rig.addresses.positions, 'OspexPositions', 's_held', [1n, rig.accounts.maker.address], H.number)).toBe(10_000n);
    expect(await rawCall(rig, rig.addresses.matching, 'OspexMatching', 'getFloor', [rig.accounts.maker.address, floorLine.gameId, floorLine.scorer, floorLine.lineTicks], H.number)).toBe(5n);
  });

  it('another account: its own coin, no registration, no position', async () => {
    const a = await readCut(nodeFor(rig.url), set, { H, finalTip: H }, { ...scope, account: rig.accounts.stranger.address });
    expect(a).toMatchObject({ kind: 'cut', cut: { balance: 0n, allowance: 0n, registered: false, versionAtH: 0n, floors: [{ line: floorLine, floor: 0n }] } });
    if (a.kind === 'cut') expect(a.cut.lines[0]).toMatchObject({ marketId: 1n, held: 0n, positions: [{ risk: 0n, profit: 0n }, { risk: 0n, profit: 0n }] });
  });

  it('a game released after H and a block mined before page 2: the cut is still H\'s 71', async () => {
    const snap = (await rig.rpc('evm_snapshot', [])) as string;
    try {
      let released = false;
      proxy.rules = {
        between: async (_n, calls) => {
          if (!released && calls.some((c) => callData(c) === pageData(rig, 0n, 70n))) {
            released = true;
            await rig.write(rig.accounts.stranger, rig.addresses.games, rig.abis.OspexGames as Abi, 'release', [5n]);
            await rig.mine(1);
          }
        },
      };
      const a = await readCut(viaProxy(), set, { H, finalTip: H }, scope);
      proxy.rules = {};
      // The control: the release happened, and the list at the new head is 70, game 71 in game 5's place.
      const after = await rawOpenGames(rig, (await rawHeader(rig, 'latest')).number);
      expect(released).toBe(true);
      expect(after.total).toBe(70n);
      expect(after.rows[4]?.gameId).toBe(71n);
      expect(a.kind).toBe('cut');
      if (a.kind === 'cut') expect(a.cut.openGames.map((g) => g.gameId)).toEqual(Array.from({ length: 71 }, (_, i) => BigInt(i + 1)));
    } finally {
      proxy.rules = {};
      await rig.rpc('evm_revert', [snap]);
    }
  });

  it("a game released after H and a block mined before the cut's first read: the cut is H's 71, the first page among them", async () => {
    const snap = (await rig.rpc('evm_snapshot', [])) as string;
    try {
      await rig.write(rig.accounts.stranger, rig.addresses.games, rig.abis.OspexGames as Abi, 'release', [5n]);
      await rig.mine(1);
      // The control: before the cut reads anything, the list at the new head is 70, game 71 in game 5's place.
      const after = await rawOpenGames(rig, (await rawHeader(rig, 'latest')).number);
      expect(after.total).toBe(70n);
      expect(after.rows[4]?.gameId).toBe(71n);
      const a = await readCut(nodeFor(rig.url), set, { H, finalTip: H }, scope);
      expect(a.kind).toBe('cut');
      if (a.kind !== 'cut') return;
      expect(a.cut.openTotal).toBe(71n);
      expect(a.cut.openGames.map((g) => g.gameId)).toEqual(Array.from({ length: 71 }, (_, i) => BigInt(i + 1)));
    } finally {
      await rig.rpc('evm_revert', [snap]);
    }
  });

  it('page 2 refused by the node: incomplete, the page named; never a shorter list', async () => {
    proxy.rules = { intercept: (c) => (callData(c) === pageData(rig, 70n, 70n) ? { error: { code: -32000, message: 'made-up refusal' } } : undefined) };
    const a = await readCut(viaProxy(), set, { H, finalTip: H }, scope);
    proxy.rules = {};
    expect(a).toEqual({ kind: 'incomplete', detail: 'getOpenGames(70, 70): the node refused the call (code -32000)' });
  });

  it('page 2 short of the total, or with another total, or repeating an id: incomplete each time', async () => {
    const page2 = pageData(rig, 70n, 70n);
    const serve = async (change: (rows: RawOpenGame[], total: bigint) => [RawOpenGame[], bigint]) => {
      proxy.rules = { rewrite: (c, ans) => (callData(c) === page2 ? { ...ans, result: rewritePage(rig, ans.result as Hex, change) } : ans) };
      const a = await readCut(viaProxy(), set, { H, finalTip: H }, scope);
      proxy.rules = {};
      return a;
    };
    expect(await serve((_rows, total) => [[], total])).toEqual({ kind: 'incomplete', detail: 'the open list read 70 rows, 70 distinct, of a total of 71' });
    expect(await serve((rows) => [rows, 72n])).toEqual({ kind: 'incomplete', detail: 'getOpenGames(70, 70) gave a total of 72, and the first page 71' });
    expect(
      await serve((rows, total) => [rows.map((r) => ({ ...r, gameId: 3n })), total]),
    ).toEqual({ kind: 'incomplete', detail: 'the open list read 71 rows, 70 distinct, of a total of 71' });
    // The control: the same rewrite, changing nothing, gives the cut.
    expect((await serve((rows, total) => [rows, total])).kind).toBe('cut');
  });

  it("pages whose rows add up to their total, distinct, that the games contract's clip never returns: 80 and 0 of 80, and 50 and 90 of 140: incomplete each time; 70 and 1 of 71, the cut", async () => {
    const page1 = pageData(rig, 0n, 70n);
    const page2 = pageData(rig, 70n, 70n);
    // Rows the test plants: a real row under an id no game has.
    const planted = (from: RawOpenGame, ids: bigint[]) => ids.map((gameId) => ({ ...from, gameId }));
    const ids = (from: bigint, n: number) => Array.from({ length: n }, (_, i) => from + BigInt(i));
    const serve = async (first: (rows: RawOpenGame[]) => [RawOpenGame[], bigint], second: (rows: RawOpenGame[]) => [RawOpenGame[], bigint]) => {
      proxy.rules = {
        rewrite: (c, ans) =>
          callData(c) === page1 ? { ...ans, result: rewritePage(rig, ans.result as Hex, first) } : callData(c) === page2 ? { ...ans, result: rewritePage(rig, ans.result as Hex, second) } : ans,
      };
      const a = await readCut(viaProxy(), set, { H, finalTip: H }, scope);
      proxy.rules = {};
      return a;
    };
    // 80 and 0: the first page holds its 70, and 10 more; the second holds none.
    const eighty = await serve((rows) => [[...rows, ...planted(rows[0] as RawOpenGame, ids(1_001n, 10))], 80n], () => [[], 80n]);
    // 50 and 90: the first page holds 50 of its 70; the second its own 1, the first page's other 20, and 69 more.
    let held: RawOpenGame[] = [];
    const fifty = await serve(
      (rows) => {
        held = rows.slice(50);
        return [rows.slice(0, 50), 140n];
      },
      (rows) => [[...rows, ...held, ...planted(rows[0] as RawOpenGame, ids(2_001n, 69))], 140n],
    );
    const same = await serve((rows) => [rows, 71n], (rows) => [rows, 71n]);
    expect(eighty).toEqual({ kind: 'incomplete', detail: 'getOpenGames(0, 70) gave 80 rows, and a total of 80 leaves 70 from that offset' });
    expect(fifty).toEqual({ kind: 'incomplete', detail: 'getOpenGames(0, 70) gave 50 rows, and a total of 140 leaves 70 from that offset' });
    expect(same.kind).toBe('cut');
    if (same.kind === 'cut') expect(same.cut.openGames.map((g) => g.gameId)).toEqual(Array.from({ length: 71 }, (_, i) => BigInt(i + 1)));
  });

  it('H reorganised away between two reads: incomplete', async () => {
    const snap = (await rig.rpc('evm_snapshot', [])) as string;
    try {
      await rig.mine(1);
      const h = await rawHeader(rig, 'latest');
      let moved = false;
      proxy.rules = {
        between: async (_n, calls) => {
          if (!moved && calls.some((c) => callData(c) === pageData(rig, 0n, 70n))) {
            moved = true;
            await rig.rpc('evm_revert', [snap]);
            await rig.increaseTime(5n);
          }
        },
      };
      const a = await readCut(viaProxy(), set, { H: h, finalTip: h }, scope);
      proxy.rules = {};
      expect(moved).toBe(true);
      expect((await rawHeader(rig, h.number)).hash).not.toBe(h.hash);
      expect(a.kind).toBe('incomplete');
    } finally {
      proxy.rules = {};
    }
  });

  it('coin moved after H, balance and allowance each changed alone: the cut gives H\'s literals', async () => {
    const snap = (await rig.rpc('evm_snapshot', [])) as string;
    try {
      const maker = rig.accounts.maker;
      await rig.write(maker, rig.addresses.coin, rig.abis.TestCoin as Abi, 'transfer', [rig.accounts.stranger.address, 1_234n]);
      await rig.write(maker, rig.addresses.coin, rig.abis.TestCoin as Abi, 'approve', [rig.addresses.positions, 7_000_000_000n]);
      const now = await rawHeader(rig, 'latest');
      // The control: at the new head, both moved.
      const later = await readCut(nodeFor(rig.url), set, { H: now, finalTip: now }, scope);
      expect(later).toMatchObject({ kind: 'cut', cut: { balance: PURSE - 10_000n - 1_234n, allowance: 7_000_000_000n } });
      const a = await readCut(nodeFor(rig.url), set, { H, finalTip: H }, scope);
      expect(a).toMatchObject({ kind: 'cut', cut: { balance: PURSE - 10_000n, allowance: 5_000_000_000n } });
    } finally {
      await rig.rpc('evm_revert', [snap]);
    }
  });

  it('the account cancels everything above F: its version at H is the new one and at finalTip the old one', async () => {
    const snap = (await rig.rpc('evm_snapshot', [])) as string;
    try {
      const F = await rawHeader(rig, 'latest');
      await rig.write(rig.accounts.maker, rig.addresses.matching, rig.abis.OspexMatching as Abi, 'cancelAll', [rig.accounts.maker.address]);
      await rig.mine(2);
      const h = await rawHeader(rig, 'latest');
      const w = await walk(nodeFor(rig.url), h, F);
      expect(w).toMatchObject({ kind: 'joined', finalTip: F });
      const a = await readCut(nodeFor(rig.url), set, { H: h, finalTip: F }, scope);
      const atH = await rawCall<bigint>(rig, rig.addresses.matching, 'OspexMatching', 's_version', [rig.accounts.maker.address], h.number);
      const atF = await rawCall<bigint>(rig, rig.addresses.matching, 'OspexMatching', 's_version', [rig.accounts.maker.address], F.number);
      expect(atF).toBe(0n);
      expect(atH).toBeGreaterThan(0n);
      expect(a).toMatchObject({ kind: 'cut', cut: { versionAtH: atH, versionAtFinalTip: 0n } });
    } finally {
      await rig.rpc('evm_revert', [snap]);
    }
  });

  it('the probe pair: every answer with its keys in another order gives the same cut; a batch answer with a field renamed is incomplete', async () => {
    proxy.rules = { reorderKeys: true, reverse: true };
    const reordered = await readCut(viaProxy(), set, { H, finalTip: H }, scope);
    proxy.rules = { rewrite: (c, ans) => (callData(c) === pageData(rig, 70n, 70n) ? { jsonrpc: ans.jsonrpc, id: ans.id, value: ans.result } : ans) };
    const renamed = await readCut(viaProxy(), set, { H, finalTip: H }, scope);
    proxy.rules = {};
    const plain = await readCut(nodeFor(rig.url), set, { H, finalTip: H }, scope);
    expect(reordered).toEqual(plain);
    expect(renamed).toEqual({ kind: 'incomplete', detail: 'a batch answer is not a JSON-RPC answer' });
  });
});

describe('the cut: 7 open games in pages of 3, and a tracked game off the list', () => {
  let rig: Rig;
  let set: BettingSet;
  let proxy: Proxy;

  beforeAll(async () => {
    rig = await startRig();
    for (let i = 0; i < 7; i++) await rig.createGame({ startWritten: false });
    await rig.increaseTime(DAYS_31);
    // Game 2 released before H: off the list, status Released.
    await rig.write(rig.accounts.stranger, rig.addresses.games, rig.abis.OspexGames as Abi, 'release', [2n]);
    set = await setOf(rig);
    proxy = await startProxy(rig.url);
  });
  afterAll(async () => {
    await proxy?.close();
    await rig?.close();
  });

  it('three pages of 3, 3 and 1: all 7 ids once; game 2 off the list with its status', async () => {
    const H = await rawHeader(rig, 'latest');
    proxy.forwarded = [];
    const a = await readCut(nodeFor(proxy.url), set, { H, finalTip: H }, { account: rig.accounts.maker.address, trackedGames: [2n, 3n], lines: [], signLines: [], pageSize: 3n });
    const pages = proxy.forwarded.filter((c) => [0n, 3n, 6n, 9n].some((off) => callData(c) === pageData(rig, off, 3n)));
    expect(pages.map(callData)).toEqual([pageData(rig, 0n, 3n), pageData(rig, 3n, 3n), pageData(rig, 6n, 3n)]);
    const raw = await rawOpenGames(rig, H.number);
    expect(raw.total).toBe(7n);
    expect(a.kind).toBe('cut');
    if (a.kind !== 'cut') return;
    expect(a.cut.openTotal).toBe(7n);
    expect(new Set(a.cut.openGames.map((g) => g.gameId))).toEqual(new Set([1n, 3n, 4n, 5n, 6n, 7n, 8n]));
    expect(a.cut.openGames).toEqual(raw.rows);
    // Released is status 6.
    expect(a.cut.offList).toEqual([{ gameId: 2n, status: 6 }]);
  });

  it("pages of 3, 2 and 2 of 7, distinct: the second page short of what the games contract's clip gives from its offset, incomplete; 3, 3 and 1, the cut", async () => {
    const H = await rawHeader(rig, 'latest');
    const read = () => readCut(nodeFor(proxy.url), set, { H, finalTip: H }, { account: rig.accounts.maker.address, trackedGames: [], lines: [], signLines: [], pageSize: 3n });
    const plain = await read();
    expect(plain.kind).toBe('cut');
    // The list's order is the contract's: game 2's release moved the last game into its place.
    if (plain.kind === 'cut') expect(plain.cut.openGames).toEqual((await rawOpenGames(rig, H.number)).rows);
    // The second page gives up its last row; the third gains a row the test plants, under an id no game has.
    proxy.rules = {
      rewrite: (c, ans) =>
        callData(c) === pageData(rig, 3n, 3n)
          ? { ...ans, result: rewritePage(rig, ans.result as Hex, (rows, total) => [rows.slice(0, 2), total]) }
          : callData(c) === pageData(rig, 6n, 3n)
            ? { ...ans, result: rewritePage(rig, ans.result as Hex, (rows, total) => [[...rows, { ...(rows[0] as RawOpenGame), gameId: 99n }], total]) }
            : ans,
    };
    const shifted = await read();
    proxy.rules = {};
    expect(shifted).toEqual({ kind: 'incomplete', detail: 'getOpenGames(3, 3) gave 2 rows, and a total of 7 leaves 3 from that offset' });
  });

  it('a page size of 0: incomplete, with no page read; a page size of 1: the cut, all 7 in seven pages', async () => {
    const H = await rawHeader(rig, 'latest');
    const read = (pageSize: bigint) => readCut(nodeFor(proxy.url), set, { H, finalTip: H }, { account: rig.accounts.maker.address, trackedGames: [], lines: [], signLines: [], pageSize });
    proxy.forwarded = [];
    expect(await read(0n)).toEqual({ kind: 'incomplete', detail: 'the page size must be above zero' });
    expect(proxy.forwarded).toEqual([]);
    const one = await read(1n);
    expect(one.kind === 'cut' ? one.cut.openGames : one).toEqual((await rawOpenGames(rig, H.number)).rows);
  });
});

describe('the cut: a partial fill at +150, not even money', () => {
  let rig: Rig;
  let o: Orders;
  let set: BettingSet;

  beforeAll(async () => {
    rig = await startRig();
    o = await orders();
    set = await setOf(rig);
  });
  afterAll(async () => {
    await rig?.close();
  });

  it("each account's held amount and both its positions, worked from the contract's rule; each a raw read too", async () => {
    const { maker, taker } = rig.accounts;
    const line: LineKey = { gameId: rig.gameId, scorer: getAddress(rig.addresses.moneyline), lineTicks: 0 };
    const T = await rig.time();
    // The quote: 20,000 units on side 0 at tick 250 (+150). The bet: 10,000 units, the contract's cap on a taking
    // stake, on side 1 at tick 166, the highest that meets 250. The leg takes k = min(20,000 / 100, floor(10,000 /
    // 150)) = 66 lots: the maker stakes 66 x 100 = 6,600 and the taker 66 x 150 = 9,900. Each account's position
    // risks its own stake for a profit of the other's; and with nothing on its other side, what is held for it is its
    // worst loss, its own stake.
    const q = o.orderOn(rig, maker, { expiry: T + 600n, oddsTick: 250, riskAmount: 20_000n });
    const b: RigOrder = { ...o.orderOn(rig, taker, { expiry: T + 20n, oddsTick: 166, riskAmount: 10_000n }), positionType: 1 };
    await cross(rig, { order: b, signature: await o.sign(taker, b, 31337, rig.addresses.matching) }, [{ order: q, signature: await o.sign(maker, q, 31337, rig.addresses.matching) }]);
    const H = await rawHeader(rig, 'latest');
    const raw = async (account: Address) => ({
      held: await rawCall<bigint>(rig, rig.addresses.positions, 'OspexPositions', 's_held', [1n, account], H.number),
      side0: await rawCall<{ risk: bigint; profit: bigint; side: number }>(rig, rig.addresses.positions, 'OspexPositions', 'getPosition', [1n, account, 0], H.number),
      side1: await rawCall<{ risk: bigint; profit: bigint; side: number }>(rig, rig.addresses.positions, 'OspexPositions', 'getPosition', [1n, account, 1], H.number),
    });
    const cutOf = async (account: Address) => {
      const a = await readCut(nodeFor(rig.url), set, { H, finalTip: H }, { account, trackedGames: [], lines: [line], signLines: [] });
      return a.kind === 'cut' ? a.cut.lines : a;
    };

    const m = await raw(maker.address);
    expect([m.held, m.side0.risk, m.side0.profit, m.side1.risk, m.side1.profit]).toEqual([6_600n, 6_600n, 9_900n, 0n, 0n]);
    expect(await cutOf(maker.address)).toEqual([
      {
        line,
        marketId: 1n,
        held: 6_600n,
        positions: [
          { risk: 6_600n, profit: 9_900n, side: 0, claimed: false },
          { risk: 0n, profit: 0n, side: Number(m.side1.side), claimed: false },
        ],
      },
    ]);

    const t = await raw(taker.address);
    expect([t.held, t.side0.risk, t.side0.profit, t.side1.risk, t.side1.profit]).toEqual([9_900n, 0n, 0n, 9_900n, 6_600n]);
    expect(await cutOf(taker.address)).toEqual([
      {
        line,
        marketId: 1n,
        held: 9_900n,
        positions: [
          { risk: 0n, profit: 0n, side: Number(t.side0.side), claimed: false },
          { risk: 9_900n, profit: 6_600n, side: 1, claimed: false },
        ],
      },
    ]);
  });
});

describe('the cut: every field of the account read at H, each moved after H by a transaction of its own', () => {
  let rig: Rig;
  let o: Orders;
  let set: BettingSet;

  beforeAll(async () => {
    rig = await startRig();
    o = await orders();
    set = await setOf(rig);
  });
  afterAll(async () => {
    await rig?.close();
  });

  it("the version, the registration, a floor, a line's market, its held amount, both its positions and a tracked game's status: H's literals; the new head shows each moved", async () => {
    const { maker, taker } = rig.accounts;
    const filled: LineKey = { gameId: rig.gameId, scorer: getAddress(rig.addresses.moneyline), lineTicks: 0 };
    const empty: LineKey = { gameId: rig.gameId, scorer: getAddress(rig.addresses.spread), lineTicks: -35 };
    const floorAt: LineKey = { gameId: rig.gameId, scorer: getAddress(rig.addresses.total), lineTicks: 4450 };
    const scope: CutScope = { account: maker.address, trackedGames: [], lines: [filled, empty], signLines: [floorAt] };
    const matching = rig.abis.OspexMatching as Abi;
    // Before H: one fill on the moneyline, the maker on side 0, and a floor of 5.
    const first = await quoteAndBet(rig, o, maker, taker);
    await cross(rig, first.bet, [first.quote]);
    await rig.write(maker, rig.addresses.matching, matching, 'raiseFloor', [maker.address, floorAt.gameId, floorAt.scorer, floorAt.lineTicks, 5n]);
    const H = await rawHeader(rig, 'latest');

    // After H: the maker on side 0 again and then on side 1, on the moneyline, the side-1 fill half the size, so that
    // the held amount moves too (equal fills on both sides would leave it where it was); a fill on the spread line,
    // which makes its market; the floor raised; a game made; the relay dropped; and every order cancelled, last, since
    // it moves the version.
    const again = await quoteAndBet(rig, o, maker, taker);
    await cross(rig, again.bet, [again.quote]);
    const T = await rig.time();
    const q = o.orderOn(rig, maker, { expiry: T + 600n, oddsTick: 200, riskAmount: 5_000n, positionType: 1 });
    const b = o.orderOn(rig, taker, { expiry: T + 20n, oddsTick: 200, riskAmount: 5_000n, positionType: 0 });
    await cross(rig, { order: b, signature: await o.sign(taker, b, 31337, rig.addresses.matching) }, [{ order: q, signature: await o.sign(maker, q, 31337, rig.addresses.matching) }]);
    const onEmpty = await quoteAndBet(rig, o, maker, taker, { scorer: empty.scorer, lineTicks: empty.lineTicks });
    await cross(rig, onEmpty.bet, [onEmpty.quote]);
    await rig.write(maker, rig.addresses.matching, matching, 'raiseFloor', [maker.address, floorAt.gameId, floorAt.scorer, floorAt.lineTicks, 9n]);
    const made = await rig.createGame({ startWritten: false });
    await rig.write(maker, rig.addresses.matching, matching, 'unregisterCourier', [rig.addresses.relay]);
    await rig.write(maker, rig.addresses.matching, matching, 'cancelAll', [maker.address]);
    const now = await rawHeader(rig, 'latest');

    // The control: each of these raw reads differs between H and the new head.
    const atBoth = async (to: Address, artifact: string, fn: string, args: readonly unknown[]) => ({
      atH: await rawCall<unknown>(rig, to, artifact, fn, args, H.number),
      atNow: await rawCall<unknown>(rig, to, artifact, fn, args, now.number),
    });
    const version = await atBoth(rig.addresses.matching, 'OspexMatching', 's_version', [maker.address]);
    const registered = await atBoth(rig.addresses.matching, 'OspexMatching', 'isCourier', [maker.address, rig.addresses.relay]);
    const floor = await atBoth(rig.addresses.matching, 'OspexMatching', 'getFloor', [maker.address, floorAt.gameId, floorAt.scorer, floorAt.lineTicks]);
    const market = await atBoth(rig.addresses.markets, 'OspexMarkets', 'getMarketId', [empty.gameId, empty.scorer, empty.lineTicks]);
    const held = await atBoth(rig.addresses.positions, 'OspexPositions', 's_held', [1n, maker.address]);
    const side0 = await atBoth(rig.addresses.positions, 'OspexPositions', 'getPosition', [1n, maker.address, 0]);
    const side1 = await atBoth(rig.addresses.positions, 'OspexPositions', 'getPosition', [1n, maker.address, 1]);
    const games = await atBoth(rig.addresses.games, 'OspexGames', 'gameCount', []);
    for (const r of [version, registered, floor, market, held, side0, side1, games]) expect(r.atNow).not.toEqual(r.atH);
    // And the cut at the new head gives each new value.
    const later = await readCut(nodeFor(rig.url), set, { H: now, finalTip: now }, scope);
    expect(later.kind).toBe('cut');
    if (later.kind === 'cut') {
      const p0 = side0.atNow as { risk: bigint; profit: bigint };
      const p1 = side1.atNow as { risk: bigint; profit: bigint };
      expect(later.cut).toMatchObject({ versionAtH: version.atNow, registered: registered.atNow, floors: [{ line: floorAt, floor: floor.atNow }] });
      expect(later.cut.lines[0]).toMatchObject({ marketId: 1n, held: held.atNow, positions: [{ risk: p0.risk, profit: p0.profit }, { risk: p1.risk, profit: p1.profit }] });
      expect(later.cut.lines[1]?.marketId).toBe(market.atNow);
    }

    // The cut at H: every one of them as it stood at H, each a literal worked from the one fill and the one floor.
    const a = await readCut(nodeFor(rig.url), set, { H, finalTip: H }, scope);
    expect(a.kind).toBe('cut');
    if (a.kind !== 'cut') return;
    expect(a.cut).toMatchObject({ versionAtH: 0n, versionAtFinalTip: 0n, registered: true, floors: [{ line: floorAt, floor: 5n }] });
    expect(a.cut.lines).toEqual([
      {
        line: filled,
        marketId: 1n,
        held: 10_000n,
        positions: [
          { risk: 10_000n, profit: 10_000n, side: 0, claimed: false },
          { risk: 0n, profit: 0n, side: Number((side1.atH as { side: number }).side), claimed: false },
        ],
      },
      { line: empty, marketId: null, held: 0n, positions: [{ risk: 0n, profit: 0n, side: 0, claimed: false }, { risk: 0n, profit: 0n, side: 1, claimed: false }] },
    ]);

    // A tracked game made after H. At H there is no such game: its status, read at H, is refused, so the cut is
    // incomplete. At the new head the same game is on the open list, and nothing is off it.
    expect([games.atH, made]).toEqual([1n, 2n]);
    const tracking: CutScope = { ...scope, trackedGames: [made] };
    expect(await readCut(nodeFor(rig.url), set, { H: now, finalTip: now }, tracking)).toMatchObject({ kind: 'cut', cut: { offList: [] } });
    expect(await readCut(nodeFor(rig.url), set, { H, finalTip: H }, tracking)).toEqual({ kind: 'incomplete', detail: `getGameStatus: reverted (${toFunctionSelector('OspexGames__UnknownGame(uint256)')})` });
  });
});

export type { Address };
