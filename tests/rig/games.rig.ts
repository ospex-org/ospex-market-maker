// A game's reads against the courier's chain rig: its identity and reporters, read once, and its end, read as it
// moves to Scored. The rig's game is created by the rig with literal names and hints; the scores are the reporter's
// own report, sent by the test.

import { encodeFunctionData, getAddress, type Abi } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GAME_STATUS, readGameEnd, readGameOnce, type BettingSet } from '../../src/chain/index.js';
import { nodeFor, rawCall, rawHeader, setOf } from './chain.js';
import { startRig, type Rig } from './courier.js';
import { callData, startProxy, type Proxy } from './proxy.js';

let rig: Rig;
let set: BettingSet;
let proxy: Proxy;

beforeAll(async () => {
  rig = await startRig();
  set = await setOf(rig);
  proxy = await startProxy(rig.url);
});
afterAll(async () => {
  await proxy?.close();
  await rig?.close();
});

describe('readGameOnce', () => {
  it("the rig's game: its league, names, date and hints as created, and its reporters as the games set lists them", async () => {
    const H = await rawHeader(rig, 'latest');
    const raw = await rawCall<[string, string, string, bigint, unknown]>(rig, rig.addresses.games, 'OspexGames', 'getGameIdentity', [rig.gameId], H.number);
    const [reporters, kinds] = await rawCall<[string[], number[]]>(rig, rig.addresses.games, 'OspexGames', 'getGameReporters', [rig.gameId], H.number);
    expect(reporters.length).toBeGreaterThan(0);
    const a = await readGameOnce(nodeFor(rig.url), set, rig.gameId, H);
    expect(a).toEqual({
      kind: 'game',
      game: {
        gameId: rig.gameId,
        league: 'nba',
        home: 'Home 1',
        away: 'Away 1',
        date: raw[3],
        hints: [
          { seat: 3, id: 'g-77121' },
          { seat: 1, id: '18433' },
        ],
        reporters: reporters.map((r, i) => ({ reporter: getAddress(r), kind: Number(kinds[i]) })),
      },
      at: H,
    });
  });

  it('a game the set does not have: unknownGame, never a game; the same read of a known game is the control above', async () => {
    const H = await rawHeader(rig, 'latest');
    expect(await readGameOnce(nodeFor(rig.url), set, 999n, H)).toEqual({ kind: 'unknownGame', gameId: 999n, at: H });
  });

  it('a game made after H: at H, unknownGame; at the new head, the game as the rig made it', async () => {
    const snap = (await rig.rpc('evm_snapshot', [])) as string;
    try {
      const H = await rawHeader(rig, 'latest');
      // The rig's second game: its names and hints as the rig writes them for its second.
      const made = await rig.createGame({ startWritten: false });
      const now = await rawHeader(rig, 'latest');
      expect(made).toBe(rig.gameId + 1n);
      const raw = await rawCall<[string, string, string, bigint, unknown]>(rig, rig.addresses.games, 'OspexGames', 'getGameIdentity', [made], now.number);
      const [reporters, kinds] = await rawCall<[string[], number[]]>(rig, rig.addresses.games, 'OspexGames', 'getGameReporters', [made], now.number);
      expect(await readGameOnce(nodeFor(rig.url), set, made, H)).toEqual({ kind: 'unknownGame', gameId: made, at: H });
      expect(await readGameOnce(nodeFor(rig.url), set, made, now)).toEqual({
        kind: 'game',
        game: {
          gameId: made,
          league: 'nba',
          home: 'Home 2',
          away: 'Away 2',
          date: raw[3],
          hints: [
            { seat: 3, id: 'g-77122' },
            { seat: 1, id: '18434' },
          ],
          reporters: reporters.map((r, i) => ({ reporter: getAddress(r), kind: Number(kinds[i]) })),
        },
        at: now,
      });
    } finally {
      await rig.rpc('evm_revert', [snap]);
    }
  });

  it('the probe pair: the answers with their keys in another order give the same game; a batch answer renamed is incomplete', async () => {
    const H = await rawHeader(rig, 'latest');
    const plain = await readGameOnce(nodeFor(rig.url), set, rig.gameId, H);
    proxy.rules = { reorderKeys: true, reverse: true };
    const reordered = await readGameOnce(nodeFor(proxy.url), set, rig.gameId, H);
    proxy.rules = { rewrite: (c, a) => (c.method === 'eth_call' ? { jsonrpc: a.jsonrpc, id: a.id, outcome: a.result } : a) };
    const renamed = await readGameOnce(nodeFor(proxy.url), set, rig.gameId, H);
    proxy.rules = {};
    expect(reordered).toEqual(plain);
    expect(renamed.kind).toBe('incomplete');
  });
});

describe('readGameEnd', () => {
  it('before its end: the status, and no scores; once scored: Scored and the reporter\'s scores', async () => {
    const H = await rawHeader(rig, 'latest');
    const before = await rawCall<number>(rig, rig.addresses.games, 'OspexGames', 'getGameStatus', [rig.gameId], H.number);
    expect(Number(before)).toBe(GAME_STATUS.verified);
    expect(await readGameEnd(nodeFor(rig.url), set, rig.gameId, H)).toEqual({ kind: 'end', gameId: rig.gameId, status: GAME_STATUS.verified, scores: null, at: H });

    const start = await rawCall<bigint>(rig, rig.addresses.games, 'OspexGames', 'getGameStart', [rig.gameId], H.number);
    await rig.setNextBlockTime(start + 1n);
    await rig.mine(1);
    const readings = [
      { seat: 1, kind: 2, homeScore: 104, awayScore: 97 },
      { seat: 2, kind: 2, homeScore: 104, awayScore: 97 },
      { seat: 3, kind: 2, homeScore: 104, awayScore: 97 },
      { seat: 4, kind: 0, homeScore: 0, awayScore: 0 },
    ];
    await rig.write(rig.accounts.deployer, rig.addresses.reporter, rig.abis.MockReporter as Abi, 'send', [
      { gameId: rig.gameId, kind: 2, start: 0n, homeScore: 104, awayScore: 97, readings, payout: rig.accounts.creator.address },
    ]);
    const after = await rawHeader(rig, 'latest');
    expect(Number(await rawCall<number>(rig, rig.addresses.games, 'OspexGames', 'getGameStatus', [rig.gameId], after.number))).toBe(4);
    expect(await readGameEnd(nodeFor(rig.url), set, rig.gameId, after)).toEqual({ kind: 'end', gameId: rig.gameId, status: 4, scores: { home: 104, away: 97 }, at: after });
    // Read at the block before the score: as it stood then.
    expect(await readGameEnd(nodeFor(rig.url), set, rig.gameId, H)).toMatchObject({ status: GAME_STATUS.verified, scores: null });
  });

  it('a game the set does not have: unknownGame', async () => {
    const H = await rawHeader(rig, 'latest');
    expect(await readGameEnd(nodeFor(rig.url), set, 999n, H)).toEqual({ kind: 'unknownGame', gameId: 999n, at: H });
  });

  it('scored at H, and the chain moved, between the status and the scores, to a branch that scored it otherwise: incomplete, never the other branch\'s scores', async () => {
    const score = (gameId: bigint, home: number, away: number) =>
      rig.write(rig.accounts.deployer, rig.addresses.reporter, rig.abis.MockReporter as Abi, 'send', [
        {
          gameId,
          kind: 2,
          start: 0n,
          homeScore: home,
          awayScore: away,
          readings: [
            { seat: 1, kind: 2, homeScore: home, awayScore: away },
            { seat: 2, kind: 2, homeScore: home, awayScore: away },
            { seat: 3, kind: 2, homeScore: home, awayScore: away },
            { seat: 4, kind: 0, homeScore: 0, awayScore: 0 },
          ],
          payout: rig.accounts.creator.address,
        },
      ]);
    const g = await rig.createGame();
    const start = await rawCall<bigint>(rig, rig.addresses.games, 'OspexGames', 'getGameStart', [g], (await rawHeader(rig, 'latest')).number);
    await rig.setNextBlockTime(start + 1n);
    await rig.mine(1);
    const snap = (await rig.rpc('evm_snapshot', [])) as string;
    await score(g, 104, 97);
    const H = await rawHeader(rig, 'latest');
    // The control: at H, scored 104 to 97.
    expect(await readGameEnd(nodeFor(rig.url), set, g, H)).toEqual({ kind: 'end', gameId: g, status: GAME_STATUS.scored, scores: { home: 104, away: 97 }, at: H });

    const statusData = encodeFunctionData({ abi: rig.abis.OspexGames as Abi, functionName: 'getGameStatus', args: [g] }).toLowerCase();
    let moved = false;
    proxy.rules = {
      between: async (_n, calls) => {
        if (!moved && calls.some((c) => callData(c) === statusData)) {
          moved = true;
          await rig.rpc('evm_revert', [snap]);
          await score(g, 110, 90);
        }
      },
    };
    const a = await readGameEnd(nodeFor(proxy.url), set, g, H);
    proxy.rules = {};
    // The control: the chain moved to a block at H's number, another than H, where the game is scored 110 to 90.
    const now = await rawHeader(rig, 'latest');
    expect(moved).toBe(true);
    expect([now.number, now.hash === H.hash]).toEqual([H.number, false]);
    expect(await readGameEnd(nodeFor(rig.url), set, g, now)).toEqual({ kind: 'end', gameId: g, status: GAME_STATUS.scored, scores: { home: 110, away: 90 }, at: now });
    expect(a).toMatchObject({ kind: 'incomplete', detail: expect.stringMatching(/^getGameScores: /) });
  });
});
