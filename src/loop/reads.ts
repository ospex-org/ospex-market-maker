import type { Address, Hex } from 'viem';

import { readColdStart, readCut, readFills, readGameOnce, readHandStep, readHeads, walk, type BettingSet, type BlockRef, type ChainNode, type Cut, type Fill, type GameIdentity, type LineKey, type Skip } from '../chain/index.js';
import type { FeedClient, Instant, OddsAnswer } from '../feed/index.js';
import type { Finality, HandStepFacts } from '../hold/release.js';
import { chooseLowest, tieBeforeFeed, tieWithRow, type TieAnswer, type Tied } from '../policy/tie.js';
import { distinctLines, lineOfPrice, priceGame } from './markets.js';
import { readOutcomes, type MarketAt, type OutcomeRead } from './settle.js';

/** A block the maker holds a fill in, not yet shown final: its number and hash. */
export interface BlockMark {
  number: bigint;
  hash: Hex;
}

/** What one pass's read phase is given: no signer, no sender, nothing that writes. */
export interface ReadInput {
  passId: number;
  set: BettingSet;
  account: Address;
  /** The fills cursor: the first block not yet read. */
  cursorNext: bigint;
  /** The maker's own record of the last final block, or null. */
  finalSeen: BlockMark | null;
  /** Games with a signature or a fill on a line, not known to have ended. */
  trackedGames: readonly bigint[];
  /** Lines held, or with a counted signature. */
  heldLines: readonly LineKey[];
  /** The lines of every number the maker keeps from an earlier read: a chosen game's are read with their floor. */
  pricedLines: readonly LineKey[];
  /** Blocks of fills not yet shown final: each is checked against H's chain. */
  openFillBlocks: readonly BlockMark[];
  /** Games whose identity is known: never read again. */
  identities: readonly GameIdentity[];
  /** The courier's published reporters, read this pass. */
  published: readonly Address[];
  marginBps: number;
  /** The hold's recorded transaction, read at this cut while the maker holds; null otherwise. */
  holdTx: Hex | null;
  /** The Crosses that handed-off signatures' stops named, each read by its hash and its block judged against F's chain. */
  handOffTxs: readonly Hex[];
  /** The markets of scored games with fills not yet settled: each one's outcome is read at the final tip. */
  settling: readonly MarketAt[];
  /** The open list's page size; the adapter's own unless a test asks for another. */
  pageSize?: bigint;
}

/** What a block of a fill turned out to be at H: on H's chain or not. */
export interface BlockOnChain extends BlockMark {
  onChain: boolean;
}

/** A complete read phase: one coherent cut, completed for every candidate line, and everything read beside it. */
export interface ReadResult {
  passId: number;
  H: BlockRef;
  F: BlockRef;
  /** H when F is at or above H, else F: the highest block of H's chain that is final. */
  finalTip: BlockRef;
  cut: Cut;
  /** Identities read this pass, for games not known before. */
  identities: GameIdentity[];
  /** Each open game's tie, after the feed's row where it was read; the lowest of copies is chosen by `chooseLowest`. */
  ties: TieAnswer[];
  /** Each row read this pass: its game, and the feed's bounded earliest start. */
  matchTimes: Array<{ gameId: bigint; matchTime: Instant }>;
  /** The chosen game for each key, and its odds as read this pass. */
  odds: Array<{ gameId: bigint; answer: OddsAnswer }>;
  /** The lines the feed's numbers name this pass, each in the cut's scope with its floor. */
  candidates: LineKey[];
  matched: Fill[];
  skipped: Skip[];
  /** The cursor after the fills read. */
  cursorNext: bigint;
  blocks: BlockOnChain[];
  /** The hold's operation as the node answered for it at this cut, or null where none was asked. */
  handStep: HandStepFacts | null;
  /** Of the Crosses asked for, those whose receipts are in a block on F's chain, at or under its tip. */
  handOffsFinal: Hex[];
  /** Each settling market's outcome at the final tip, or null where the read gave none. */
  outcomes: OutcomeRead[];
}

export type ReadOutcome = { kind: 'read'; result: ReadResult } | { kind: 'incomplete'; detail: string };

/** The clients the read phase uses: the node and the feed, both read only. */
export interface ReadClients {
  node: ChainNode;
  feed: FeedClient;
}

/** A block named by number and hash only, for a walk that checks the hash the chain holds at that number. */
function markRef(mark: BlockMark): BlockRef {
  return { number: mark.number, hash: mark.hash, parentHash: mark.hash, timestamp: 0n };
}

/** H and F, and H walked onto F's chain: the final tip, and every header the walk verified. */
export type JoinedHeads = { kind: 'joined'; H: BlockRef; F: BlockRef; finalTip: BlockRef; known: BlockRef[] } | { kind: 'incomplete'; detail: string };

/** Reads H and F and walks H onto F's chain; incomplete with no finalized block, or with H not on F's chain. */
export async function readJoinedHeads(node: ChainNode): Promise<JoinedHeads> {
  const heads = await readHeads(node);
  if (heads.kind === 'incomplete') return heads;
  const { H, F } = heads;
  if (F === null) return { kind: 'incomplete', detail: 'the node gave no finalized block' };
  const joined = await walk(node, H, F);
  if (joined.kind === 'incomplete') return joined;
  if (joined.kind === 'apart') return { kind: 'incomplete', detail: `H ${H.number} (${H.hash}) is not on F's chain: at ${joined.at} the walk found ${joined.found.hash}` };
  return { kind: 'joined', H, F, finalTip: joined.finalTip, known: joined.headers };
}

/**
 * Where a receipt's block stands against F's chain: above the final tip, or walked from the final tip down to its
 * number and found there by its hash, or not.
 */
async function finalityOf(node: ChainNode, block: BlockRef, finalTip: BlockRef, known: readonly BlockRef[]): Promise<Finality> {
  if (block.number > finalTip.number) return { kind: 'notFinal' };
  const w = await walk(node, finalTip, block, known);
  if (w.kind === 'incomplete') return { kind: 'unread', detail: w.detail };
  return w.kind === 'joined' ? { kind: 'final' } : { kind: 'offChain' };
}

/**
 * A transaction read by its hash, the hold's recorded one or a Cross a stop's hand-off named, and its block, where it
 * has one, judged against F's chain.
 */
export async function readHandFacts(node: ChainNode, set: BettingSet, account: Address, txHash: Hex, finalTip: BlockRef, known: readonly BlockRef[]): Promise<HandStepFacts> {
  const answer = await readHandStep(node, set, account, txHash);
  const finality = answer.kind === 'step' || answer.kind === 'failed' || answer.kind === 'noVersionLog' ? await finalityOf(node, answer.block, finalTip, known) : null;
  return { txHash, answer, finality };
}

/** One chosen game's odds as a pass read them. */
export type GameOddsRead = ReadResult['odds'][number];

/**
 * One pass's reads, in order: H and F, the walk that proves H on F's chain, the open list and each new game's
 * identity, the tie's tests 1 and 2, the feed for the games that pass them, the cut completed at the same H and final
 * tip for every line held, counted, named by the feed or named by a number kept for a chosen game, the fills from the
 * cursor to H, and each held fill's block against H's chain. Any read that fails makes the whole phase incomplete:
 * nothing partial is returned. Each game's odds are also given to `onOdds` as they are read, so that a number the feed
 * no longer shows is known even where the phase then ends incomplete, or never ends. They are given only once they are
 * priced here: odds that the pricing throws on end this phase, and never reach the caller's own. While the maker holds,
 * the hold's recorded transaction is read last, by its hash, and its block walked against F's chain; that read failing is
 * an answer about the operation, not an incomplete phase. Each handed-off signature's Cross is read the same way after
 * it, and only one whose block is shown final is returned; a read that fails leaves it unreturned. A state with no fills
 * read yet reads from the deploy block.
 */
export async function readPhase(input: ReadInput, clients: ReadClients, onOdds: (read: GameOddsRead) => void): Promise<ReadOutcome> {
  const { node, feed } = clients;
  const { set, account } = input;
  const joined = await readJoinedHeads(node);
  if (joined.kind === 'incomplete') return joined;
  const { H, F, known } = joined;
  const seen = input.finalSeen;
  if (seen !== null) {
    const there = [...known, F].find((b) => b.number === seen.number);
    if (there !== undefined && there.hash.toLowerCase() !== seen.hash.toLowerCase()) {
      return { kind: 'incomplete', detail: `the final block ${seen.number} is ${there.hash} on this chain, and the maker's record holds ${seen.hash}` };
    }
  }
  const at = { H, finalTip: joined.finalTip };
  const base = { account, trackedGames: input.trackedGames, ...(input.pageSize === undefined ? {} : { pageSize: input.pageSize }) };
  const first = await readCut(node, set, at, { ...base, lines: [], signLines: [] });
  if (first.kind === 'incomplete') return first;

  const identities = new Map(input.identities.map((g) => [g.gameId, g]));
  const fresh: GameIdentity[] = [];
  for (const open of first.cut.openGames) {
    if (identities.has(open.gameId)) continue;
    const once = await readGameOnce(node, set, open.gameId, H);
    if (once.kind === 'incomplete') return once;
    if (once.kind === 'game') {
      identities.set(open.gameId, once.game);
      fresh.push(once.game);
    }
  }

  const ties: TieAnswer[] = [];
  const matchTimes: ReadResult['matchTimes'] = [];
  for (const open of first.cut.openGames) {
    const identity = identities.get(open.gameId);
    if (identity === undefined) continue;
    const before = tieBeforeFeed(open, identity, input.published, H.timestamp);
    if (before.kind !== 'readFeed') {
      ties.push(before);
      continue;
    }
    const row = await feed.gameRow(before.key);
    if (row.kind === 'row') matchTimes.push({ gameId: open.gameId, matchTime: row.matchTime });
    ties.push(tieWithRow(open, identity, before.key, row));
  }
  const tied = ties.filter((t): t is Tied => t.kind === 'tied');
  const { chosen } = chooseLowest(tied);
  const odds: ReadResult['odds'] = [];
  const candidates: LineKey[] = [];
  for (const [key, gameId] of chosen) {
    const answer = await feed.gameOdds(key);
    const priced = answer.kind === 'odds' ? priceGame(answer, input.marginBps) : [];
    for (const price of priced) if (price.kind === 'priced') candidates.push(lineOfPrice(set, gameId, price));
    const read: GameOddsRead = { gameId, answer };
    odds.push(read);
    onOdds(read);
  }

  const chosenGames = new Set(chosen.values());
  const signLines = distinctLines([...candidates, ...input.pricedLines.filter((l) => chosenGames.has(l.gameId))]);
  const lines = distinctLines([...input.heldLines, ...signLines]);
  const whole = await readCut(node, set, at, { ...base, lines, signLines });
  if (whole.kind === 'incomplete') return whole;
  const fills = input.cursorNext === set.deployBlock ? await readColdStart(node, set, account, H) : await readFills(node, set, account, { next: input.cursorNext }, H);
  if (fills.kind === 'incomplete') return fills;

  const blocks: BlockOnChain[] = [];
  for (const mark of input.openFillBlocks) {
    if (mark.number > H.number) return { kind: 'incomplete', detail: `a fill's block ${mark.number} is above H ${H.number}` };
    const w = await walk(node, H, markRef(mark), known);
    if (w.kind === 'incomplete') return w;
    blocks.push({ ...mark, onChain: w.kind === 'joined' });
  }

  const handStep = input.holdTx === null ? null : await readHandFacts(node, set, account, input.holdTx, joined.finalTip, known);
  const handOffsFinal: Hex[] = [];
  for (const tx of input.handOffTxs) {
    const facts = await readHandFacts(node, set, account, tx, joined.finalTip, known);
    if (facts.finality?.kind === 'final') handOffsFinal.push(tx);
  }
  const outcomes = await readOutcomes(node, input.settling, joined.finalTip);
  if (outcomes.kind === 'incomplete') return outcomes;

  return {
    kind: 'read',
    result: {
      passId: input.passId,
      H,
      F,
      finalTip: joined.finalTip,
      cut: whole.cut,
      identities: fresh,
      ties,
      matchTimes,
      odds,
      candidates: distinctLines(candidates),
      matched: fills.matched,
      skipped: fills.skipped,
      cursorNext: fills.cursor.next,
      blocks,
      handStep,
      handOffsFinal,
      outcomes: outcomes.outcomes,
    },
  };
}
