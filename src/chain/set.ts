/**
 * The betting set, read from the signpost and checked, every read at one block
 * B named by its hash, and B's hash read again at the end. Every address the
 * v3 maker uses comes from here: the settings name only the signpost, the
 * entry, whether a building entry is accepted, and any address they also want
 * checked.
 *
 * Ported from the by-hand tool in ospex-org/ospex-sdk (packages/by-hand, at
 * ac561d1936cb231f6ecd4f43e20dabd799f32433), with the entry and the building
 * rule taken from the settings and the reads batched by round.
 */

import { getAddress, keccak256, type Address, type Hex } from 'viem';
import type { SetAddressName, SignpostSettings } from '../settings/index.js';
import { CORE_ABI, COIN_ABI, ENTRY_KIND, ENTRY_STATUS, MATCHING_ABI, MODULE_TYPES, RELAY_ABI, SIGNPOST_ABI } from './abi.js';
import { codeAt, headerByNumber, quantity, run, viewAt, type BlockRef, type Call, type Decoded } from './calls.js';
import type { ChainNode } from './node.js';

export interface BettingSet {
  entry: bigint;
  status: 'building' | 'live';
  chainId: number;
  core: Address;
  markets: Address;
  positions: Address;
  matching: Address;
  moneyline: Address;
  spread: Address;
  total: Address;
  relay: Address;
  coin: Address;
  coinDecimals: number;
  games: Address;
  timelock: Address;
  sender: Address;
  /** The source commit the entry names. */
  commit: Hex;
  /** The block the set's first contract was created in, as the entry gives it. */
  deployBlock: bigint;
  /** The block B the set was read at. */
  readAt: BlockRef;
}

export type SetRefusal =
  | 'CHAIN_ID_DIFFERS'
  | 'NO_ENTRY'
  | 'NOT_A_BETTING_ENTRY'
  | 'RETIRED'
  | 'BUILDING_NOT_ACCEPTED'
  | 'CODE_DIFFERS'
  | 'COIN_NOT_SIX'
  | 'COIN_DIFFERS'
  | 'CORE_NOT_FINALIZED'
  | 'GAMES_NOT_FOUND'
  | 'MODULE_NOT_IN_ENTRY'
  | 'RELAY_DIFFERS'
  | 'CONFIG_ADDRESS_DIFFERS';

export type SetAnswer =
  | { kind: 'set'; set: BettingSet }
  | { kind: 'refused'; reason: SetRefusal; detail: string }
  | { kind: 'incomplete'; detail: string };

export interface SetSettings {
  chainId: number;
  signpost: SignpostSettings;
}

interface Entry {
  kind: number;
  coin: Address;
  contracts: readonly Address[];
  codeHashes: readonly Hex[];
  commit: Hex;
  deployBlock: bigint;
  status: number;
  reason: string;
}

const ZERO = '0x0000000000000000000000000000000000000000';
const NO_CODE_HASH = keccak256('0x');
const MODULES = ['markets', 'positions', 'matching', 'moneyline', 'spread', 'total'] as const;

class Stop {
  constructor(readonly answer: SetAnswer) {}
}

function refuse(reason: SetRefusal, detail: string): never {
  throw new Stop({ kind: 'refused', reason, detail });
}

function incomplete(detail: string): never {
  throw new Stop({ kind: 'incomplete', detail });
}

/** A value; a refusal by the contract is the step's refusal; any other failure leaves the read incomplete. */
function valueOf<T>(d: Decoded<unknown> | undefined, onRevert: SetRefusal, what: string): T {
  if (d === undefined) incomplete(`${what}: no answer`);
  if (d.kind === 'failed') incomplete(d.detail);
  if (d.kind === 'reverted') refuse(onRevert, `${what} reverted`);
  return d.value as T;
}

async function round(node: ChainNode, calls: readonly Call<unknown>[]): Promise<Decoded<unknown>[]> {
  const r = await run(node, calls);
  if (r.kind === 'failed') incomplete(r.detail);
  return r.value;
}

/** Round 1: the node's chain, and B, the latest block. */
async function readB(node: ChainNode, cfg: SetSettings): Promise<BlockRef> {
  const first = await node.batch([{ method: 'eth_chainId', params: [] }, headerByNumber('latest').request]);
  if (first.kind === 'failed') incomplete(first.detail);
  const [chainAnswer, latestAnswer] = first.value;
  if (chainAnswer === undefined || chainAnswer.kind !== 'result') incomplete('eth_chainId: no answer');
  const chainId = quantity(chainAnswer.result);
  if (chainId === null) incomplete('eth_chainId: the answer is not a number');
  if (chainId !== BigInt(cfg.chainId)) refuse('CHAIN_ID_DIFFERS', `the node is on chain ${chainId}, and the settings name chain ${cfg.chainId}`);
  const latest = headerByNumber('latest').decode(latestAnswer ?? { kind: 'error', error: { code: null, reverted: false, data: null } });
  if (latest.kind !== 'value' || latest.value === null) incomplete('eth_getBlockByNumber(latest): no header');
  return latest.value;
}

/** Whether the block at B's number is no longer B. */
async function moved(node: ChainNode, b: BlockRef): Promise<boolean> {
  const [header] = await round(node, [headerByNumber(b.number)]);
  if (header === undefined || header.kind !== 'value' || header.value === null) incomplete(`eth_getBlockByNumber(${b.number}): no header`);
  return (header.value as BlockRef).hash !== b.hash;
}

/**
 * One read at B, then B's hash read again by its number. A refusal or a failed read counts only while B is still the
 * chain's block at its number: where B has moved, the read is made again.
 */
async function readOnce(node: ChainNode, cfg: SetSettings): Promise<{ kind: 'set'; set: BettingSet } | 'moved'> {
  const b = await readB(node, cfg);
  let set: BettingSet;
  try {
    set = await readAtB(node, cfg, b);
  } catch (err) {
    if (err instanceof Stop && (await moved(node, b))) return 'moved';
    throw err;
  }
  if (await moved(node, b)) return 'moved';
  return { kind: 'set', set };
}

/** Rounds 2 to 4: the entry, the contracts, the coin, the core, its modules and the relay, every read at B's hash. */
async function readAtB(node: ChainNode, cfg: SetSettings, b: BlockRef): Promise<BettingSet> {
  const signpost = cfg.signpost.address;
  const entryId = cfg.signpost.entry;

  // Round 2: the entry.
  const [countD, entryD] = await round(node, [viewAt(SIGNPOST_ABI, signpost, 'entryCount', [], b), viewAt(SIGNPOST_ABI, signpost, 'getEntry', [entryId], b)]);
  const count = valueOf<bigint>(countD, 'NO_ENTRY', 'entryCount');
  if (entryId >= count) refuse('NO_ENTRY', `the signpost has ${count} entries, and the settings name entry ${entryId}`);
  const entry = valueOf<Entry>(entryD, 'NO_ENTRY', `getEntry(${entryId})`);
  if (entry.kind !== ENTRY_KIND.betting) refuse('NOT_A_BETTING_ENTRY', `entry ${entryId} is of kind ${entry.kind}`);
  if (entry.status === ENTRY_STATUS.retired) refuse('RETIRED', `entry ${entryId} is retired`);
  if (entry.status !== ENTRY_STATUS.building && entry.status !== ENTRY_STATUS.live) refuse('NOT_A_BETTING_ENTRY', `entry ${entryId} has status ${entry.status}`);
  if (entry.status === ENTRY_STATUS.building && !cfg.signpost.acceptBuilding) refuse('BUILDING_NOT_ACCEPTED', `entry ${entryId} is marked building, and the settings do not accept a building entry`);
  if (entry.contracts.length !== 8 || entry.codeHashes.length !== 8) refuse('NOT_A_BETTING_ENTRY', `entry ${entryId} lists ${entry.contracts.length} contracts and ${entry.codeHashes.length} code hashes`);
  const contracts = entry.contracts.map((a) => getAddress(a));
  if (new Set(contracts).size !== 8 || contracts.some((a) => a === ZERO)) refuse('NOT_A_BETTING_ENTRY', `entry ${entryId}'s contracts are not eight distinct addresses`);
  const coin = getAddress(entry.coin);
  const core = contracts[0] as Address;

  // Round 3: each contract's code, the coin, the core and its modules.
  const r3 = await round(node, [
    ...contracts.map((a) => codeAt(a, b)),
    codeAt(coin, b),
    viewAt(COIN_ABI, coin, 'decimals', [], b),
    viewAt(CORE_ABI, core, 's_finalized', [], b),
    viewAt(CORE_ABI, core, 'i_token', [], b),
    viewAt(CORE_ABI, core, 'i_games', [], b),
    ...MODULES.map((m) => viewAt(CORE_ABI, core, 'getModule', [MODULE_TYPES[m]], b)),
  ]);
  for (let i = 0; i < 8; i++) {
    const code = valueOf<Hex>(r3[i], 'CODE_DIFFERS', `eth_getCode(contracts[${i}])`);
    const h = keccak256(code);
    if (code === '0x' || h === NO_CODE_HASH) refuse('CODE_DIFFERS', `contracts[${i}], ${contracts[i]}, has no code at block ${b.number}`);
    if (h !== (entry.codeHashes[i] as Hex).toLowerCase()) refuse('CODE_DIFFERS', `contracts[${i}], ${contracts[i]}, hashes to ${h}, and the entry says ${(entry.codeHashes[i] as Hex).toLowerCase()}`);
  }
  if (coin === ZERO || valueOf<Hex>(r3[8], 'COIN_NOT_SIX', 'eth_getCode(coin)') === '0x') refuse('COIN_NOT_SIX', `the coin, ${coin}, has no code`);
  const coinDecimals = Number(valueOf<number>(r3[9], 'COIN_NOT_SIX', 'decimals'));
  if (coinDecimals !== 6) refuse('COIN_NOT_SIX', `the coin, ${coin}, has ${coinDecimals} decimals`);
  if (valueOf<boolean>(r3[10], 'CORE_NOT_FINALIZED', 's_finalized') !== true) refuse('CORE_NOT_FINALIZED', `the core, ${core}, is not finalized`);
  const token = getAddress(valueOf<Address>(r3[11], 'COIN_DIFFERS', 'i_token'));
  if (token !== coin) refuse('COIN_DIFFERS', `the core's coin is ${token}, and the entry's is ${coin}`);
  const games = getAddress(valueOf<Address>(r3[12], 'GAMES_NOT_FOUND', 'i_games'));
  if (games === ZERO) refuse('GAMES_NOT_FOUND', 'the core names no games set');
  const modules = {} as Record<(typeof MODULES)[number], Address>;
  const taken = new Set<Address>([core]);
  for (const [i, m] of MODULES.entries()) {
    const a = getAddress(valueOf<Address>(r3[13 + i], 'MODULE_NOT_IN_ENTRY', `getModule(${m})`));
    if (!contracts.includes(a) || taken.has(a)) refuse('MODULE_NOT_IN_ENTRY', `the core's ${m} module, ${a}, is not a contract of its own in the entry`);
    taken.add(a);
    modules[m] = a;
  }
  const rest = contracts.filter((a) => !taken.has(a));
  if (rest.length !== 1) refuse('RELAY_DIFFERS', `the entry leaves ${rest.length} contracts beside the core and its modules`);
  const relay = rest[0] as Address;

  // Round 4: the games set's code and the relay.
  const r4 = await round(node, [
    codeAt(games, b),
    viewAt(RELAY_ABI, relay, 'i_matching', [], b),
    viewAt(MATCHING_ABI, modules.matching, 'i_timelock', [], b),
    viewAt(RELAY_ABI, relay, 'i_timelock', [], b),
    viewAt(RELAY_ABI, relay, 's_sender', [], b),
  ]);
  if (valueOf<Hex>(r4[0], 'GAMES_NOT_FOUND', 'eth_getCode(games)') === '0x') refuse('GAMES_NOT_FOUND', `the games set, ${games}, has no code`);
  const relayMatching = getAddress(valueOf<Address>(r4[1], 'RELAY_DIFFERS', 'relay.i_matching'));
  if (relayMatching !== modules.matching) refuse('RELAY_DIFFERS', `the relay's matching contract is ${relayMatching}, and the core's is ${modules.matching}`);
  const timelock = getAddress(valueOf<Address>(r4[2], 'RELAY_DIFFERS', 'matching.i_timelock'));
  const relayTimelock = getAddress(valueOf<Address>(r4[3], 'RELAY_DIFFERS', 'relay.i_timelock'));
  if (relayTimelock !== timelock) refuse('RELAY_DIFFERS', `the relay's timelock is ${relayTimelock}, and the matching contract's is ${timelock}`);
  const sender = getAddress(valueOf<Address>(r4[4], 'RELAY_DIFFERS', 'relay.s_sender'));

  const found: Record<SetAddressName, Address> = { core, ...modules, relay, coin, games };
  for (const [name, written] of Object.entries(cfg.signpost.addresses) as Array<[SetAddressName, Address]>) {
    if (getAddress(written) !== found[name]) refuse('CONFIG_ADDRESS_DIFFERS', `the settings give ${name} as ${getAddress(written)}, and the signpost's entry gives ${found[name]}`);
  }

  return {
    entry: entryId,
    status: entry.status === ENTRY_STATUS.building ? 'building' : 'live',
    chainId: cfg.chainId,
    core,
    ...modules,
    relay,
    coin,
    coinDecimals,
    games,
    timelock,
    sender,
    commit: entry.commit.toLowerCase() as Hex,
    deployBlock: entry.deployBlock,
    readAt: b,
  };
}

/** Reads and checks the set: once, and once more if block B's hash changed while it was read. */
export async function readSet(node: ChainNode, cfg: SetSettings): Promise<SetAnswer> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let read: { kind: 'set'; set: BettingSet } | 'moved';
    try {
      read = await readOnce(node, cfg);
    } catch (err) {
      if (err instanceof Stop) return err.answer;
      throw err;
    }
    if (read !== 'moved') return read;
  }
  return { kind: 'incomplete', detail: 'block B moved while the set was read, twice' };
}
