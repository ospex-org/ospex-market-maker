/**
 * The cut: everything a pass reads from the chain, at H's hash, and the
 * account's version again at finalTip's hash. A page, a batch or a read that
 * fails or comes back short makes the whole cut incomplete: never an empty or
 * shorter answer. The cut says what it read; it never says whether the two
 * versions agree.
 */

import { getAddress, type Address } from 'viem';
import { COIN_ABI, GAMES_ABI, MARKETS_ABI, MATCHING_ABI, POSITIONS_ABI } from './abi.js';
import { values, viewAt, type BlockRef, type Call } from './calls.js';
import type { ChainNode } from './node.js';
import type { BettingSet } from './set.js';

/** The open list's page size: 70 rows, the games interface's own sizing. */
export const OPEN_GAMES_PAGE = 70n;

export interface LineKey {
  gameId: bigint;
  scorer: Address;
  lineTicks: number;
}

export interface CutScope {
  account: Address;
  /** Games the pass tracks: for each that is not on the open list, its status is read. */
  trackedGames: readonly bigint[];
  /** Lines held, counted or to be signed: the market's held amount and both positions are read. */
  lines: readonly LineKey[];
  /** Lines to be signed: the account's floor on each is read. */
  signLines: readonly LineKey[];
  /** The open list's page size; 70 unless a test asks for another. */
  pageSize?: bigint;
}

export interface OpenGame {
  gameId: bigint;
  status: number;
  start: bigint;
  window: bigint;
  day7Clock: bigint;
  disputedAt: bigint;
  league: string;
  date: bigint;
}

export interface Position {
  risk: bigint;
  profit: bigint;
  side: number;
  claimed: boolean;
}

export interface LineState {
  line: LineKey;
  /** The line's market, or null where no market exists for it at H. */
  marketId: bigint | null;
  held: bigint;
  /** Side 0's position, then side 1's. */
  positions: [Position, Position];
}

export interface Cut {
  H: BlockRef;
  finalTip: BlockRef;
  openGames: OpenGame[];
  /** The open list's total, as each page gave it. */
  openTotal: bigint;
  /** Each tracked game not on the open list, with its status at H. */
  offList: Array<{ gameId: bigint; status: number }>;
  balance: bigint;
  allowance: bigint;
  versionAtH: bigint;
  versionAtFinalTip: bigint;
  registered: boolean;
  lines: LineState[];
  floors: Array<{ line: LineKey; floor: bigint }>;
}

export type CutAnswer = { kind: 'cut'; cut: Cut } | { kind: 'incomplete'; detail: string };

type Page = readonly [readonly OpenGame[], bigint];

/** Reads the cut. `at.finalTip` is the walk's: H itself when F is at or above H. */
export async function readCut(node: ChainNode, set: BettingSet, at: { H: BlockRef; finalTip: BlockRef }, scope: CutScope): Promise<CutAnswer> {
  const { H, finalTip } = at;
  const pageSize = scope.pageSize ?? OPEN_GAMES_PAGE;
  if (pageSize <= 0n) return { kind: 'incomplete', detail: 'the page size must be above zero' };
  const account = getAddress(scope.account);

  // Round 1: the first page, the account's reads, each line's market and each floor.
  const first: Call<unknown>[] = [
    viewAt(GAMES_ABI, set.games, 'getOpenGames', [0n, pageSize], H, `getOpenGames(0, ${pageSize})`),
    viewAt(COIN_ABI, set.coin, 'balanceOf', [account], H),
    viewAt(COIN_ABI, set.coin, 'allowance', [account, set.positions], H),
    viewAt(MATCHING_ABI, set.matching, 's_version', [account], H, 's_version at H'),
    viewAt(MATCHING_ABI, set.matching, 'isCourier', [account, set.relay], H),
    viewAt(MATCHING_ABI, set.matching, 's_version', [account], finalTip, 's_version at finalTip'),
    ...scope.lines.map((l) => viewAt(MARKETS_ABI, set.markets, 'getMarketId', [l.gameId, l.scorer, l.lineTicks], H)),
    ...scope.signLines.map((l) => viewAt(MATCHING_ABI, set.matching, 'getFloor', [account, l.gameId, l.scorer, l.lineTicks], H)),
  ];
  const r1 = await values(node, first);
  if (r1.kind === 'failed') return { kind: 'incomplete', detail: r1.detail };
  const v1 = r1.value;
  const [firstRows, total] = v1[0] as Page;
  const balance = v1[1] as bigint;
  const allowance = v1[2] as bigint;
  const versionAtH = v1[3] as bigint;
  const registered = v1[4] as boolean;
  const versionAtFinalTip = v1[5] as bigint;
  const marketIds = v1.slice(6, 6 + scope.lines.length) as bigint[];
  const floors = (v1.slice(6 + scope.lines.length) as bigint[]).map((floor, i) => ({ line: scope.signLines[i] as LineKey, floor }));

  // Round 2: the rest of the open list, and each line's held amount and positions.
  const pages: Call<unknown>[] = [];
  for (let offset = pageSize; offset < total; offset += pageSize) pages.push(viewAt(GAMES_ABI, set.games, 'getOpenGames', [offset, pageSize], H, `getOpenGames(${offset}, ${pageSize})`));
  const withMarket = marketIds.map((id, i) => ({ id, i })).filter((m) => m.id !== 0n);
  const held: Call<unknown>[] = withMarket.flatMap(({ id }) => [
    viewAt(POSITIONS_ABI, set.positions, 's_held', [id, account], H),
    viewAt(POSITIONS_ABI, set.positions, 'getPosition', [id, account, 0], H),
    viewAt(POSITIONS_ABI, set.positions, 'getPosition', [id, account, 1], H),
  ]);
  const r2 = await values(node, [...pages, ...held]);
  if (r2.kind === 'failed') return { kind: 'incomplete', detail: r2.detail };

  // The list is whole when every page gave the same total, and the rows read are that many, each id once.
  const rows: OpenGame[] = [...firstRows];
  const sizes: number[] = [firstRows.length];
  for (const [p, value] of r2.value.slice(0, pages.length).entries()) {
    const [pageRows, pageTotal] = value as Page;
    if (pageTotal !== total) return { kind: 'incomplete', detail: `getOpenGames(${pageSize * BigInt(p + 1)}, ${pageSize}) gave a total of ${pageTotal}, and the first page ${total}` };
    rows.push(...pageRows);
    sizes.push(pageRows.length);
  }
  const ids = new Set(rows.map((g) => g.gameId));
  if (BigInt(rows.length) !== total || ids.size !== rows.length) {
    return { kind: 'incomplete', detail: `the open list read ${rows.length} rows, ${ids.size} distinct, of a total of ${total}` };
  }
  // And each page, the first among them, holds what the games contract's clip gives from its offset: the page size,
  // or what is left of the total. Rows that only add up to the total can still be pages the contract never returns.
  for (const [p, size] of sizes.entries()) {
    const offset = pageSize * BigInt(p);
    const left = total - offset;
    const expected = left < pageSize ? left : pageSize;
    if (BigInt(size) !== expected) return { kind: 'incomplete', detail: `getOpenGames(${offset}, ${pageSize}) gave ${size} rows, and a total of ${total} leaves ${expected} from that offset` };
  }

  const heldValues = r2.value.slice(pages.length);
  const zero = (side: number): Position => ({ risk: 0n, profit: 0n, side, claimed: false });
  const lines: LineState[] = scope.lines.map((line, i) => {
    const at = withMarket.findIndex((m) => m.i === i);
    if (at < 0) return { line, marketId: null, held: 0n, positions: [zero(0), zero(1)] };
    const p0 = heldValues[at * 3 + 1] as Position;
    const p1 = heldValues[at * 3 + 2] as Position;
    return {
      line,
      marketId: marketIds[i] as bigint,
      held: heldValues[at * 3] as bigint,
      positions: [
        { risk: p0.risk, profit: p0.profit, side: Number(p0.side), claimed: p0.claimed },
        { risk: p1.risk, profit: p1.profit, side: Number(p1.side), claimed: p1.claimed },
      ],
    };
  });

  // Round 3: the status of each tracked game that is not on the open list.
  const off = scope.trackedGames.filter((g) => !ids.has(g));
  const r3 = await values(
    node,
    off.map((g) => viewAt(GAMES_ABI, set.games, 'getGameStatus', [g], H)),
  );
  if (r3.kind === 'failed') return { kind: 'incomplete', detail: r3.detail };

  return {
    kind: 'cut',
    cut: {
      H,
      finalTip,
      openGames: rows.map((g) => ({ ...g, status: Number(g.status) })),
      openTotal: total,
      offList: off.map((gameId, i) => ({ gameId, status: Number(r3.value[i]) })),
      balance,
      allowance,
      versionAtH,
      versionAtFinalTip,
      registered,
      lines,
      floors,
    },
  };
}
