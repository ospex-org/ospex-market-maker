import { decodeFunctionData, getAddress, parseTransaction, type Abi, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import type { PassReport } from '../../src/loop/pass.js';
import { coinText } from '../../src/policy/cap.js';
import { fillIdentity } from '../../src/policy/ledger.js';
import { USDC_DECIMALS } from '../../src/pricing/constants.js';
import { loadState, type StoredReservation, type StoredTrip } from '../../src/state/v3/index.js';
import { contractHash, orders, rawCall, rawHeader, receiptOnceMined } from './chain.js';
import type { RigOrder } from './courier.js';
import { CENT, GOLDEN, openReleased, postsArrived, startMakerRig, type MakerOnRig, type MakerRig } from './maker.js';

/** A cent bet at this tick crosses Flow A's golden spread quotes at 204: each cent fills 9,600 of the quote's risk. */
const CROSS_204 = 196;
/** The tick Flow A quotes the golden spread at, on both sides. */
const QUOTED_TICK = 204;
/** What a cent of the taker's fills of a quote at 204. */
const A_CENT_AT_204 = 9_600n;
/** The taker's side against a quote on the first side. */
const AGAINST_SIDE_0 = 1;
/** The most cents one quote is filled with before the case gives up: a dime at 204 takes eleven. */
const MOST_CENTS = 20;
/** The default size and directional limit, S and D: a dime each. */
const DIME = 100_000n;
/** B's size, below the default directional limit, so a whole fill leaves lawful room smaller than a quote. */
const B_SIZE = '0.06';
const B_SIZE_UNITS = 60_000n;
/** C's cap. */
const CAP = '0.05';
const CAP_UNITS = 50_000n;
/** The cents made final before C's trip: five, 48,000, under the cap; a sixth reaches it. */
const C_FINAL_CENTS = 5;
/** D's cap once raised: above the six cents' matched total, 57,600, and at or under it with the dropped cent's 9,600 counted again. */
const RAISED_CAP_UNITS = 60_000n;
/** Every stake is whole lots of this many units. */
const LOT = 100n;
/**
 * E: the rig account that rests a quote of its own on the maker's side, at 204, to take most of the sixth cent's taking
 * order; registered as a courier by itself and the taker, it sends that Cross to the matching contract from its own
 * key, so the relay's sender keeps the nonce the sixth cent's transaction is sent again with.
 */
const E_OTHER_ACCOUNT = 11;
/** E: that quote's stake, 86 lots: they take 8,944 of the cent's 10,000 and leave it 1,056, ten lots at 204. */
const E_OTHER_REST = 8_600n;
/** E: what the sixth cent fills of the maker's quote when it is included again after that: ten lots. */
const E_AGAIN = 1_000n;
/** E: the other account's quote's life, in seconds. */
const E_REST_LIFE = 600n;
/** The primary type of an order's typed data, as the signing package builds it. */
const ORDER_TYPE = 'OspexOrder';
/** The golden spread, served again to a game that was listed without it. */
const GOLDEN_SPREAD = {
  market: 'spread' as const,
  homeLine: GOLDEN.spread.homeLine,
  awayLine: -GOLDEN.spread.homeLine,
  homeOddsAmerican: GOLDEN.spread.home,
  awayOddsAmerican: GOLDEN.spread.away,
  upstreamLastUpdated: '',
  pollCapturedAt: '',
  changedAt: '',
};

const text = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));

/** One order signature as the maker's signer made it: the pass it came in, and the order. */
interface OrderSigned {
  during: string;
  order: RigOrder;
}

/** A maker's passes, each named, and every order signature it makes from now, read at its signer. */
interface Watched {
  signed: OrderSigned[];
  pass(label: string): Promise<PassReport>;
}

function rigOrderOf(m: Record<string, unknown>): RigOrder {
  const big = (k: string): bigint => BigInt(String(m[k]));
  return {
    account: getAddress(String(m.account)),
    gameId: big('gameId'),
    scorer: getAddress(String(m.scorer)),
    lineTicks: Number(m.lineTicks),
    positionType: Number(m.positionType) === 0 ? 0 : 1,
    oddsTick: Number(m.oddsTick),
    riskAmount: big('riskAmount'),
    nonce: big('nonce'),
    expiry: big('expiry'),
    minFill: big('minFill'),
  };
}

/**
 * The maker's signer wrapped, so that each order signature is recorded where it is made, with the pass it came in;
 * each pass printed with its report, its header and the final tip it saved, that tip checked against the chain's block
 * at its number.
 */
function watch(mr: MakerRig, maker: MakerOnRig, name: string): Watched {
  const inner = maker.deps.signer;
  const signed: OrderSigned[] = [];
  let during = 'opened';
  maker.deps.signer = {
    address: inner.address,
    async signTypedData(args) {
      const signature = await inner.signTypedData(args);
      if (args.primaryType === ORDER_TYPE) signed.push({ during, order: rigOrderOf(args.message) });
      return signature;
    },
  };
  return {
    signed,
    async pass(label) {
      during = label;
      const report = await maker.pass();
      const H = maker.memory.lastHeader;
      const final = maker.state().finalSeen;
      const atH = await rawHeader(mr.rig, H);
      const there = final === null ? null : await rawHeader(mr.rig, final.number);
      console.log(`# ${name}, ${label}: ${text(report)}; H ${H} ${atH.hash}; final tip ${final?.number ?? 'none'} ${final?.hash ?? ''}; ${signed.filter((s) => s.during === label).length} order signatures`);
      if (final !== null) expect(there?.hash).toBe(final.hash.toLowerCase());
      return report;
    },
  };
}

async function headNumber(mr: MakerRig): Promise<bigint> {
  return (await rawHeader(mr.rig, 'latest')).number;
}

/** An order's filled risk as the matching contract holds it at the latest block. */
async function filledRisk(mr: MakerRig, hash: Hex): Promise<bigint> {
  return rawCall<bigint>(mr.rig, mr.rig.addresses.matching, 'OspexMatching', 's_filledRisk', [hash], await headNumber(mr));
}

/** One cent crossed at 196 against a quote of Flow A on the first side, through the other relay: its transaction and block. */
async function cent(mr: MakerRig, hash: Hex): Promise<{ tx: Hex; number: bigint; hash: Hex }> {
  const c = await mr.crossOld(hash, { positionType: AGAINST_SIDE_0, oddsTick: CROSS_204, risk: CENT });
  if (!c.filled) throw new Error(`the cent against ${hash}: ${c.reason}`);
  const receipt = await receiptOnceMined(mr.rig, c.hash);
  return { tx: c.hash.toLowerCase() as Hex, number: BigInt(receipt.blockNumber), hash: receipt.blockHash.toLowerCase() as Hex };
}

/** A quote of Flow A on the first side filled whole, a cent at a time. */
async function fillWhole(mr: MakerRig, hash: Hex, risk: bigint): Promise<Array<{ tx: Hex; number: bigint; hash: Hex }>> {
  const crosses: Array<{ tx: Hex; number: bigint; hash: Hex }> = [];
  while ((await filledRisk(mr, hash)) < risk) {
    if (crosses.length === MOST_CENTS) throw new Error(`${hash} is not filled whole after ${MOST_CENTS} cents`);
    crosses.push(await cent(mr, hash));
  }
  return crosses;
}

function liveQuote(maker: MakerOnRig, gameId: bigint, positionType: 0 | 1): StoredReservation {
  const q = maker.state().reservations.find((r) => r.gameId === gameId && r.positionType === positionType && r.state === 'live');
  if (q === undefined) throw new Error(`no live quote on game ${gameId}, position type ${positionType}: ${text(maker.state().reservations)}`);
  return q;
}

/** The maker's own record of a quote's fills: each fill's identity, whether it is canonical, its block and its stake. */
function fillsOf(maker: MakerOnRig, hash: Hex): Array<{ identity: string; canonical: boolean; blockNumber: bigint; makerRisk: bigint }> {
  return maker
    .state()
    .fills.filter((f) => f.fill.orderHash.toLowerCase() === hash.toLowerCase())
    .map((f) => ({ identity: fillIdentity(f.fill), canonical: f.canonical, blockNumber: f.fill.blockNumber, makerRisk: f.fill.makerRisk }));
}

/** The fill records the maker wrote for a quote's fills, as [kind, identity] in order. */
function fillRecords(mr: MakerRig, maker: MakerOnRig, hash: Hex): Array<[string, string]> {
  const ids = new Set(fillsOf(maker, hash).map((f) => f.identity));
  return mr
    .events(maker)
    .filter((e) => ['fill', 'fillMarked', 'fillFinal'].includes(e.kind) && ids.has(String(e.identity)))
    .map((e) => [e.kind, String(e.identity)]);
}

/** Signatures named by the contract's hash of each order, with the pass each came in and what it carries. */
async function named(mr: MakerRig, signed: readonly OrderSigned[]): Promise<Array<{ during: string; hash: Hex; gameId: bigint; positionType: number; lineTicks: number; riskAmount: bigint }>> {
  const at = await headNumber(mr);
  return Promise.all(
    signed.map(async (s) => ({ during: s.during, hash: await contractHash(mr.rig, s.order, at), gameId: s.order.gameId, positionType: s.order.positionType, lineTicks: s.order.lineTicks, riskAmount: s.order.riskAmount })),
  );
}

async function snapshot(mr: MakerRig): Promise<string> {
  return (await mr.rig.rpc('evm_snapshot', [])) as string;
}

/** The chain taken back to a snapshot, then mined past the maker's last header, so the blocks above are replaced. */
async function replaceAbove(mr: MakerRig, maker: MakerOnRig, snap: string, from: bigint): Promise<void> {
  expect(await mr.rig.rpc('evm_revert', [snap])).toBe(true);
  await mr.rig.mine(Number(maker.memory.lastHeader - from) + 1);
}

function savedTrip(maker: MakerOnRig): StoredTrip | null {
  const loaded = loadState(maker.stateDir);
  if (loaded.kind !== 'state') throw new Error(`the maker's saved state: ${text(loaded)}`);
  return loaded.state.capTrip;
}

describe('a wholly filled quote stays reserved until its fills are final, on rigs of their own', () => {
  it("A: one side's whole quote filled in blocks above the final tip and those blocks replaced: the next pass signs nothing on that side; a take of the first quote is then the side's only fill, and its filled stake is within the directional limit", async () => {
    const mr = await startMakerRig('mm_unfinal_a');
    try {
      const maker = await openReleased(mr);
      const w = watch(mr, maker, 'A');
      const control = await mr.tiedGame({ odds: { moneyline: null, total: null, spread: null } });
      const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
      await w.pass('quoted');
      const q = liveQuote(maker, game.gameId, 0);
      expect([q.oddsTick, q.riskAmount]).toEqual([QUOTED_TICK, DIME]);
      console.log(`# A, the quote: ${text({ orderHash: q.orderHash, account: q.account, gameId: q.gameId, scorer: q.scorer, lineTicks: q.lineTicks, positionType: q.positionType, oddsTick: q.oddsTick, riskAmount: q.riskAmount })}`);
      const fromFill = w.signed.length;
      const arrivedFill = mr.courier.arrived.length;
      const f0 = await headNumber(mr);
      mr.finalAt(f0);
      const snap = await snapshot(mr);
      const first = await fillWhole(mr, q.orderHash, q.riskAmount);
      expect(first.every((c) => c.number > f0)).toBe(true);
      await w.pass('filled above the final tip');
      console.log(`# A, after the fill: the maker's fills ${text(fillsOf(maker, q.orderHash))}; its record ${text(maker.state().reservations.find((r) => r.orderHash === q.orderHash) ?? null)}`);
      await replaceAbove(mr, maker, snap, f0);
      const replaced = await Promise.all(first.map(async (c) => ({ number: c.number, dropped: c.hash, now: (await rawHeader(mr.rig, c.number)).hash })));
      console.log(`# A, the first fills' blocks and what the chain holds at each number now: ${text(replaced)}`);
      expect(replaced.filter((b) => b.now === b.dropped)).toEqual([]);
      expect(await filledRisk(mr, q.orderHash)).toBe(0n);
      await mr.serve(control.key, { spread: GOLDEN_SPREAD });
      const after = await w.pass('after the replacement');
      expect(after.kind).toBe('complete');
      expect(w.signed.filter((s) => s.during === 'after the replacement' && s.order.gameId === control.gameId)).toHaveLength(2);
      console.log(`# A, after the replacement: the maker's fills ${text(fillsOf(maker, q.orderHash))}; its record ${text(maker.state().reservations.find((r) => r.orderHash === q.orderHash) ?? null)}`);
      const again = await fillWhole(mr, q.orderHash, q.riskAmount);
      const others = (await named(mr, w.signed.slice(fromFill))).filter((s) => s.gameId === game.gameId && s.positionType === 0 && s.hash !== q.orderHash.toLowerCase());
      const otherTakes: Array<{ hash: Hex; taken: string }> = [];
      for (const o of others) otherTakes.push({ hash: o.hash, taken: await fillWhole(mr, o.hash, o.riskAmount).then((c) => `${c.length} cents`, (e: unknown) => `not taken: ${String(e)}`) });
      await w.pass('the first quote taken again');
      mr.finalLag(0n);
      await mr.rig.mine(1);
      await w.pass('final');
      await w.pass('after final');
      const postedOnSide = postsArrived(mr, arrivedFill, { gameId: game.gameId, side: 0 });
      const sideSigned = (await named(mr, w.signed.slice(fromFill))).filter((s) => s.gameId === game.gameId && s.positionType === 0);
      const risk = (await mr.position(game.gameId, q.scorer, q.lineTicks, 0)).risk;
      const firstFilled = await filledRisk(mr, q.orderHash);
      const final = maker.state().finalSeen;
      console.log(`# A, the take of the first quote: ${text(again)}; the other first-side signatures taken: ${text(otherTakes)}`);
      console.log(`# A, the maker's fill records of the first quote: ${text(fillRecords(mr, maker, q.orderHash))}`);
      console.log(`# A, the maker's fills of the first quote at the end: ${text(fillsOf(maker, q.orderHash))}; final tip ${final?.number} ${final?.hash}`);
      console.log(`# A, the first side: chain risk ${risk}, the first quote's filled risk ${firstFilled}, its remainder ${q.riskAmount - firstFilled}, the limit ${DIME}`);
      console.log(`# A, first-side signatures from the fill on: ${text(sideSigned)}`);
      expect.soft(sideSigned).toEqual([]);
      expect.soft(risk).toBe(firstFilled);
      expect.soft(risk).toBeLessThanOrEqual(DIME);
      expect(postedOnSide).toBe(0);
      expect(postsArrived(mr, arrivedFill, { gameId: control.gameId })).toBeGreaterThan(0);
    } finally {
      await mr.close();
    }
  });

  it("B, the control: a quote filled whole in blocks above the final tip, those blocks kept: once they are final its record leaves the ledger and its filled stake stays counted; the side's next quote carries the lawful room left under the directional limit, and with none left no quote is signed", async () => {
    const mr = await startMakerRig('mm_unfinal_b');
    try {
      const maker = await openReleased(mr, { size: B_SIZE });
      const w = watch(mr, maker, 'B');
      const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
      await w.pass('quoted');
      const q1 = liveQuote(maker, game.gameId, 0);
      expect([q1.oddsTick, q1.riskAmount]).toEqual([QUOTED_TICK, B_SIZE_UNITS]);
      const fromFill = w.signed.length;
      const arrivedFill = mr.courier.arrived.length;
      const f0 = await headNumber(mr);
      mr.finalAt(f0);
      const fills = await fillWhole(mr, q1.orderHash, q1.riskAmount);
      expect(fills.every((c) => c.number > f0)).toBe(true);
      await w.pass('filled above the final tip');
      await w.pass('still above the final tip');
      mr.finalLag(0n);
      await mr.rig.mine(1);
      await w.pass('final');
      await w.pass('after final');
      const final = maker.state().finalSeen;
      const own = fillsOf(maker, q1.orderHash);
      const risk = (await mr.position(game.gameId, q1.scorer, q1.lineTicks, 0)).risk;
      const otherSide = (await mr.position(game.gameId, q1.scorer, q1.lineTicks, 1)).risk;
      const lawful = DIME - risk;
      const next = (await named(mr, w.signed.slice(fromFill))).filter((s) => s.gameId === game.gameId && s.positionType === 0);
      console.log(`# B, the quote ${q1.orderHash}: the maker's fills ${text(own)}; records ${text(fillRecords(mr, maker, q1.orderHash))}; final tip ${final?.number} ${final?.hash}`);
      console.log(`# B, the first side: chain risk ${risk}, the other side's ${otherSide}; lawful room D - risk = ${lawful} under S ${B_SIZE_UNITS}; signatures from the fill on: ${text(next)}`);
      expect(otherSide).toBe(0n);
      expect(lawful > 0n && lawful < B_SIZE_UNITS && lawful % LOT === 0n).toBe(true);
      expect(maker.state().reservations.filter((r) => r.orderHash === q1.orderHash)).toEqual([]);
      expect(own.filter((f) => !f.canonical || final === null || f.blockNumber > final.number)).toEqual([]);
      expect(own.reduce((sum, f) => sum + f.makerRisk, 0n)).toBe(q1.riskAmount);
      expect(risk).toBe(q1.riskAmount);
      expect(next.map((s) => s.riskAmount)).toEqual([lawful]);

      const q2 = liveQuote(maker, game.gameId, 0);
      expect(q2.orderHash.toLowerCase()).toBe(next[0]?.hash);
      const fromSecond = w.signed.length;
      const arrivedSecond = mr.courier.arrived.length;
      const f1 = await headNumber(mr);
      mr.finalAt(f1);
      await fillWhole(mr, q2.orderHash, q2.riskAmount);
      await w.pass('second filled above the final tip');
      mr.finalLag(0n);
      await mr.rig.mine(1);
      await w.pass('second final');
      await w.pass('after the second final');
      const postedAfterSecond = postsArrived(mr, arrivedSecond, { gameId: game.gameId, side: 0 });
      const none = (await named(mr, w.signed.slice(fromSecond))).filter((s) => s.gameId === game.gameId && s.positionType === 0);
      const full = (await mr.position(game.gameId, q1.scorer, q1.lineTicks, 0)).risk;
      console.log(`# B, no lawful room: chain risk ${full}; the second quote's record ${text(maker.state().reservations.find((r) => r.orderHash === q2.orderHash) ?? null)}; signatures from its fill on: ${text(none)}`);
      expect(full).toBe(DIME);
      expect(maker.state().reservations.filter((r) => r.orderHash === q2.orderHash)).toEqual([]);
      expect(none).toEqual([]);
      expect(postedAfterSecond).toBe(0);
      expect(postsArrived(mr, arrivedFill, { gameId: game.gameId, side: 0 })).toBeGreaterThan(0);
    } finally {
      await mr.close();
    }
  });

  it("C: the cap tripped by a fill above the final tip, that fill's block replaced so the matched total falls under the cap: the original trip stays saved and held, and no budget key it gives no room is signed for, through the same fill included again and final", async () => {
    const mr = await startMakerRig('mm_unfinal_c');
    try {
      const maker = await openReleased(mr, { cap: CAP });
      const w = watch(mr, maker, 'C');
      const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
      const arrivedOpen = mr.courier.arrived.length;
      await w.pass('quoted');
      const qa = liveQuote(maker, game.gameId, 0);
      expect([qa.oddsTick, qa.riskAmount]).toEqual([QUOTED_TICK, DIME]);
      const matched = async (): Promise<bigint> => (await mr.position(game.gameId, qa.scorer, qa.lineTicks, 0)).risk + (await mr.position(game.gameId, qa.scorer, qa.lineTicks, 1)).risk;
      for (let i = 0; i < C_FINAL_CENTS; i++) await cent(mr, qa.orderHash);
      await w.pass('five cents final');
      const beforeTrip = await matched();
      expect(beforeTrip).toBe(BigInt(C_FINAL_CENTS) * A_CENT_AT_204);
      expect(savedTrip(maker)).toBeNull();
      const later = await mr.tiedGame({ odds: { moneyline: null, total: null } });
      const f0 = await headNumber(mr);
      mr.finalAt(f0);
      const snap = await snapshot(mr);
      const sixth = await cent(mr, qa.orderHash);
      const raw = (await mr.rig.rpc('eth_getRawTransactionByHash', [sixth.tx])) as Hex;
      const fromTrip = w.signed.length;
      const arrivedTrip = mr.courier.arrived.length;
      await w.pass('the trip');
      const trip = savedTrip(maker);
      if (trip === null) throw new Error('the sixth cent did not trip the cap');
      expect([trip.threshold, trip.matchedAtTrip]).toEqual([CAP_UNITS, beforeTrip + A_CENT_AT_204]);
      const laterKeys = [0, 1].map((side) => `${later.gameId}:${getAddress(qa.scorer)}:${side}`);
      expect(trip.allotments.filter((a) => laterKeys.includes(a.key))).toEqual([]);
      console.log(`# C, the original trip as saved: ${text(trip)}; the later game's budget keys, with no allotment: ${text(laterKeys)}`);

      await replaceAbove(mr, maker, snap, f0);
      expect((await rawHeader(mr.rig, sixth.number)).hash).not.toBe(sixth.hash);
      const interval: Array<{ label: string; trip: StoredTrip | null; matched: bigint }> = [];
      for (const label of ['replaced', 'replaced, a second pass']) {
        await w.pass(label);
        interval.push({ label, trip: savedTrip(maker), matched: await matched() });
      }
      const dropped = maker.state().fills.find((f) => f.fill.transactionHash.toLowerCase() === sixth.tx);
      const finalThen = maker.state().finalSeen;
      console.log(`# C, the sixth cent ${sixth.tx} in block ${sixth.number} ${sixth.hash}; the maker's record of it now ${text(dropped ?? null)}; final tip ${finalThen?.number} ${finalThen?.hash}`);
      expect(dropped?.canonical).toBe(false);
      expect(finalThen !== null && dropped !== undefined && dropped.fill.blockNumber > finalThen.number).toBe(true);
      expect(interval[0]?.matched).toBe(trip.matchedAtTrip - (dropped?.fill.makerRisk ?? 0n));
      expect((interval[0]?.matched ?? CAP_UNITS) < CAP_UNITS).toBe(true);
      expect(mr.events(maker).filter((e) => e.kind === 'gameEnded')).toEqual([]);

      expect(await mr.rig.rpc('eth_sendRawTransaction', [raw])).toBe(sixth.tx);
      const restored = await receiptOnceMined(mr.rig, sixth.tx);
      expect(restored.blockHash.toLowerCase()).not.toBe(sixth.hash);
      await w.pass('included again above the final tip');
      interval.push({ label: 'included again above the final tip', trip: savedTrip(maker), matched: await matched() });
      mr.finalLag(0n);
      await mr.rig.mine(1);
      for (const label of ['included again and final', 'after final']) {
        await w.pass(label);
        interval.push({ label, trip: savedTrip(maker), matched: await matched() });
      }
      const postedOnLater = postsArrived(mr, arrivedTrip, { gameId: later.gameId });
      const caps = mr.events(maker).filter((e) => e.kind === 'capHeld' || e.kind === 'capReleased');
      const onLater = (await named(mr, w.signed.slice(fromTrip))).filter((s) => s.gameId === later.gameId);
      console.log(`# C, the trip saved at each pass: ${text(interval.map((i) => ({ label: i.label, matched: i.matched, same: text(i.trip) === text(trip), trip: i.trip })))}`);
      console.log(`# C, cap records: ${text(caps)}`);
      console.log(`# C, signatures from the trip on: ${text(await named(mr, w.signed.slice(fromTrip)))}`);
      expect.soft(interval.map((i) => ({ label: i.label, trip: i.trip }))).toEqual(interval.map((i) => ({ label: i.label, trip })));
      expect.soft(caps.map((e) => e.kind)).toEqual(['capHeld']);
      expect.soft(onLater).toEqual([]);
      expect(postedOnLater).toBe(0);
      expect(postsArrived(mr, arrivedOpen, { gameId: game.gameId })).toBeGreaterThan(0);
    } finally {
      await mr.close();
    }
  });

  it("D: the cap tripped by a fill above the final tip, that fill's block replaced and the same transaction included again above the final tip, so the maker holds a dropped and a canonical record of the one fill; the cap then raised by a restart to above the matched total and under it with the dropped record counted again: the trip is released as a raised cap releases it", async () => {
    const mr = await startMakerRig('mm_unfinal_d');
    try {
      const maker = await openReleased(mr, { cap: CAP });
      const w = watch(mr, maker, 'D');
      const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
      await w.pass('quoted');
      const qa = liveQuote(maker, game.gameId, 0);
      expect([qa.oddsTick, qa.riskAmount]).toEqual([QUOTED_TICK, DIME]);
      const matched = async (): Promise<bigint> => (await mr.position(game.gameId, qa.scorer, qa.lineTicks, 0)).risk + (await mr.position(game.gameId, qa.scorer, qa.lineTicks, 1)).risk;
      for (let i = 0; i < C_FINAL_CENTS; i++) await cent(mr, qa.orderHash);
      await w.pass('five cents final');
      expect(await matched()).toBe(BigInt(C_FINAL_CENTS) * A_CENT_AT_204);
      expect(savedTrip(maker)).toBeNull();
      const f0 = await headNumber(mr);
      mr.finalAt(f0);
      const snap = await snapshot(mr);
      const sixth = await cent(mr, qa.orderHash);
      const raw = (await mr.rig.rpc('eth_getRawTransactionByHash', [sixth.tx])) as Hex;
      await w.pass('the trip');
      const trip = savedTrip(maker);
      if (trip === null) throw new Error('the sixth cent did not trip the cap');
      console.log(`# D, the original trip as saved: ${text(trip)}`);

      await replaceAbove(mr, maker, snap, f0);
      expect((await rawHeader(mr.rig, sixth.number)).hash).not.toBe(sixth.hash);
      await w.pass('replaced');
      await w.pass('replaced, a second pass');
      expect(await mr.rig.rpc('eth_sendRawTransaction', [raw])).toBe(sixth.tx);
      const restored = await receiptOnceMined(mr.rig, sixth.tx);
      await w.pass('included again above the final tip');
      const final = maker.state().finalSeen;
      const records = maker
        .state()
        .fills.filter((f) => f.fill.transactionHash.toLowerCase() === sixth.tx)
        .map((f) => ({ canonical: f.canonical, blockNumber: f.fill.blockNumber, blockHash: f.fill.blockHash.toLowerCase(), orderHash: f.fill.orderHash.toLowerCase(), makerRisk: f.fill.makerRisk }))
        .sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : 1));
      const dropped = maker.state().fills.filter((f) => !f.canonical);
      const canonicalMatched = await matched();
      console.log(`# D, the sixth cent ${sixth.tx}: dropped from block ${sixth.number} ${sixth.hash}, included again in block ${BigInt(restored.blockNumber)} ${restored.blockHash}; the maker's records of it ${text(records)}; every noncanonical record ${text(dropped.map((f) => fillIdentity(f.fill)))}; final tip ${final?.number} ${final?.hash}; the chain's matched total ${canonicalMatched}`);
      expect(records).toEqual([
        { canonical: false, blockNumber: sixth.number, blockHash: sixth.hash, orderHash: qa.orderHash.toLowerCase(), makerRisk: A_CENT_AT_204 },
        { canonical: true, blockNumber: BigInt(restored.blockNumber), blockHash: restored.blockHash.toLowerCase(), orderHash: qa.orderHash.toLowerCase(), makerRisk: A_CENT_AT_204 },
      ]);
      expect(dropped.map((f) => f.fill.transactionHash.toLowerCase())).toEqual([sixth.tx]);
      expect(final !== null && records.every((r) => r.blockNumber > final.number)).toBe(true);
      expect(mr.events(maker).filter((e) => e.kind === 'gameEnded')).toEqual([]);
      expect(canonicalMatched).toBe(trip.matchedAtTrip);
      expect(savedTrip(maker)).toEqual(trip);
      expect(canonicalMatched < RAISED_CAP_UNITS && RAISED_CAP_UNITS <= canonicalMatched + A_CENT_AT_204).toBe(true);

      const raised = await mr.restart(maker, { cap: coinText(RAISED_CAP_UNITS, USDC_DECIMALS) });
      expect(raised.deps.settings.cap).toBe(RAISED_CAP_UNITS);
      const report = await watch(mr, raised, 'D').pass('the cap raised');
      expect(report.kind).toBe('complete');
      expect(raised.state().finalSeen?.number).toBe(final?.number);
      const caps = mr.events(raised).filter((e) => e.kind === 'capHeld' || e.kind === 'capReleased');
      const after = { trip: savedTrip(raised), caps: caps.map((e) => (e.kind === 'capReleased' ? { kind: e.kind, matched: e.matched, threshold: e.threshold } : { kind: e.kind })) };
      console.log(`# D, the cap raised to ${RAISED_CAP_UNITS}: the matched total ${canonicalMatched}, with the dropped record counted again ${canonicalMatched + A_CENT_AT_204}; the saved trip and cap records after the pass ${text(after)}`);
      expect(after).toEqual({ trip: null, caps: [{ kind: 'capHeld' }, { kind: 'capReleased', matched: String(canonicalMatched), threshold: String(CAP_UNITS) }] });
    } finally {
      await mr.close();
    }
  });

  it("E: the cap tripped by a fill above the final tip, that fill's block replaced, and the same transaction included again above the final tip filling less of the quote than before, a positive amount, so the matched total stays under the unchanged cap: the original trip stays saved and held at that pass and the next, and no budget key it gives no room is signed for", async () => {
    const mr = await startMakerRig('mm_unfinal_e');
    try {
      const maker = await openReleased(mr, { cap: CAP });
      const w = watch(mr, maker, 'E');
      const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
      const arrivedOpen = mr.courier.arrived.length;
      await w.pass('quoted');
      const qa = liveQuote(maker, game.gameId, 0);
      expect([qa.oddsTick, qa.riskAmount]).toEqual([QUOTED_TICK, DIME]);
      const matched = async (): Promise<bigint> => (await mr.position(game.gameId, qa.scorer, qa.lineTicks, 0)).risk + (await mr.position(game.gameId, qa.scorer, qa.lineTicks, 1)).risk;
      for (let i = 0; i < C_FINAL_CENTS; i++) await cent(mr, qa.orderHash);
      await w.pass('five cents final');
      const beforeTrip = await matched();
      expect(beforeTrip).toBe(BigInt(C_FINAL_CENTS) * A_CENT_AT_204);
      expect(savedTrip(maker)).toBeNull();
      const later = await mr.tiedGame({ odds: { moneyline: null, total: null } });
      const other = mr.rig.account(E_OTHER_ACCOUNT);
      await mr.rig.fund(other);
      for (const who of [other, mr.rig.accounts.taker]) await mr.rig.write(who, mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 'registerCourier', [other.address]);
      const f0 = await headNumber(mr);
      mr.finalAt(f0);
      const snap = await snapshot(mr);
      const sixth = await cent(mr, qa.orderHash);
      const raw = (await mr.rig.rpc('eth_getRawTransactionByHash', [sixth.tx])) as Hex;
      const bet = decodeFunctionData({ abi: mr.rig.abis.OspexCourierRelay as Abi, data: parseTransaction(raw).data ?? '0x' }).args?.[0] as { order: RigOrder; signature: Hex };
      const fromTrip = w.signed.length;
      const arrivedTrip = mr.courier.arrived.length;
      await w.pass('the trip');
      const trip = savedTrip(maker);
      if (trip === null) throw new Error('the sixth cent did not trip the cap');
      expect([trip.threshold, trip.matchedAtTrip]).toEqual([CAP_UNITS, beforeTrip + A_CENT_AT_204]);
      const laterKeys = [0, 1].map((side) => `${later.gameId}:${getAddress(qa.scorer)}:${side}`);
      expect(trip.allotments.filter((a) => laterKeys.includes(a.key))).toEqual([]);
      console.log(`# E, the original trip as saved: ${text(trip)}; the later game's budget keys, with no allotment: ${text(laterKeys)}`);

      await replaceAbove(mr, maker, snap, f0);
      expect((await rawHeader(mr.rig, sixth.number)).hash).not.toBe(sixth.hash);
      await w.pass('replaced');
      await w.pass('replaced, a second pass');
      const o = await orders();
      const rest: RigOrder = { ...o.orderOn(mr.rig, other, { expiry: (await mr.rig.time()) + E_REST_LIFE, gameId: game.gameId, scorer: qa.scorer, lineTicks: qa.lineTicks, oddsTick: QUOTED_TICK, riskAmount: E_OTHER_REST, minFill: 0n }), positionType: 0 };
      const restSignature = await o.sign(other, rest, Number(await mr.rig.rpc('eth_chainId', [])), mr.rig.addresses.matching);
      const toOther = await mr.rig.write(other, mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 'cross', [bet, [{ order: rest, signature: restSignature }]]);
      const toOtherBlock = await receiptOnceMined(mr.rig, toOther);
      const at = await headNumber(mr);
      const betHash = await contractHash(mr.rig, bet.order, at);
      const restHash = await contractHash(mr.rig, rest, at);
      const betTaken = await filledRisk(mr, betHash);
      expect(await filledRisk(mr, restHash)).toBe(E_OTHER_REST);
      expect(await filledRisk(mr, qa.orderHash)).toBe(beforeTrip);
      expect(await mr.rig.rpc('eth_sendRawTransaction', [raw])).toBe(sixth.tx);
      const restored = await receiptOnceMined(mr.rig, sixth.tx);
      expect(restored.blockHash.toLowerCase()).not.toBe(sixth.hash);
      console.log(`# E, the smaller inclusion: the sixth cent's taking order ${betHash} (stake ${bet.order.riskAmount}) crossed against the other account's quote ${restHash} (stake ${E_OTHER_REST}) in ${toOther}, block ${BigInt(toOtherBlock.blockNumber)} ${toOtherBlock.blockHash}: the taking order then filled ${betTaken}; the sixth cent included again in block ${BigInt(restored.blockNumber)} ${restored.blockHash}: the taking order now filled ${await filledRisk(mr, betHash)}, the maker's quote ${await filledRisk(mr, qa.orderHash)}`);

      const interval: Array<{ label: string; trip: StoredTrip | null; matched: bigint }> = [];
      for (const label of ['included again above the final tip, filling less', 'included again, the next pass']) {
        await w.pass(label);
        interval.push({ label, trip: savedTrip(maker), matched: await matched() });
      }
      const postedOnLater = postsArrived(mr, arrivedTrip, { gameId: later.gameId });
      const final = maker.state().finalSeen;
      const records = maker
        .state()
        .fills.filter((f) => f.fill.transactionHash.toLowerCase() === sixth.tx)
        .map((f) => ({ canonical: f.canonical, blockNumber: f.fill.blockNumber, blockHash: f.fill.blockHash.toLowerCase(), orderHash: f.fill.orderHash.toLowerCase(), makerRisk: f.fill.makerRisk }))
        .sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : 1));
      const dropped = maker.state().fills.filter((f) => !f.canonical);
      const caps = mr.events(maker).filter((e) => e.kind === 'capHeld' || e.kind === 'capReleased');
      const onLater = (await named(mr, w.signed.slice(fromTrip))).filter((s) => s.gameId === later.gameId);
      console.log(`# E, the sixth cent ${sixth.tx}: the maker's records of it ${text(records)}; every noncanonical record ${text(dropped.map((f) => fillIdentity(f.fill)))}; final tip ${final?.number} ${final?.hash}`);
      console.log(`# E, the trip saved at each pass: ${text(interval.map((i) => ({ label: i.label, matched: i.matched, same: text(i.trip) === text(trip), trip: i.trip })))}`);
      console.log(`# E, cap records: ${text(caps)}`);
      console.log(`# E, signatures from the trip on: ${text(await named(mr, w.signed.slice(fromTrip)))}`);
      expect(records).toEqual([
        { canonical: false, blockNumber: sixth.number, blockHash: sixth.hash, orderHash: qa.orderHash.toLowerCase(), makerRisk: A_CENT_AT_204 },
        { canonical: true, blockNumber: BigInt(restored.blockNumber), blockHash: restored.blockHash.toLowerCase(), orderHash: qa.orderHash.toLowerCase(), makerRisk: E_AGAIN },
      ]);
      expect(dropped.map((f) => f.fill.transactionHash.toLowerCase())).toEqual([sixth.tx]);
      expect(final !== null && final.number === f0 && records.every((r) => r.blockNumber > final.number)).toBe(true);
      expect(mr.events(maker).filter((e) => e.kind === 'gameEnded')).toEqual([]);
      expect(interval.map((i) => i.matched)).toEqual([beforeTrip + E_AGAIN, beforeTrip + E_AGAIN]);
      expect(beforeTrip + E_AGAIN < CAP_UNITS).toBe(true);
      expect(interval.map((i) => ({ label: i.label, trip: i.trip }))).toEqual(interval.map((i) => ({ label: i.label, trip })));
      expect(caps.map((e) => e.kind)).toEqual(['capHeld']);
      expect(onLater).toEqual([]);
      expect(postedOnLater).toBe(0);
      expect(postsArrived(mr, arrivedOpen, { gameId: game.gameId })).toBeGreaterThan(0);
    } finally {
      await mr.close();
    }
  });
});
