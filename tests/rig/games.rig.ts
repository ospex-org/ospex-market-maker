// A game's reads against the courier's chain rig: its identity and reporters, read once, and its end, read as it
// moves to Scored. The rig's game is created by the rig with literal names and hints; the scores are the reporter's
// own report, sent by the test.

import { getAddress, type Abi } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GAME_STATUS, readGameEnd, readGameOnce, type BettingSet } from '../../src/chain/index.js';
import { nodeFor, rawCall, rawHeader, setOf } from './chain.js';
import { startRig, type Rig } from './courier.js';
import { startProxy, type Proxy } from './proxy.js';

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
});
