// The courier checkout's own test support, loaded from OSPEX_COURIER_DIR: its chain rig (anvil with the pinned
// contracts deployed), its order helpers, and its courier processes. The types below are the parts these tests use.

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { TypedDataSigner } from '@ospex/rules';
import type { Abi, Address, Hex } from 'viem';

export interface RigAccount {
  address: Address;
  signTypedData(args: unknown): Promise<Hex>;
}

export interface Rig {
  url: string;
  accounts: Record<'deployer' | 'timelockKey' | 'maker' | 'taker' | 'sender' | 'otherSender' | 'creator' | 'stranger', RigAccount>;
  addresses: Record<
    'timelock' | 'coin' | 'reporter' | 'games' | 'core' | 'markets' | 'positions' | 'matching' | 'moneyline' | 'spread' | 'total' | 'relay' | 'otherRelay' | 'signpost',
    Address
  > & { reporters: Address[] };
  bettingEntryId: bigint;
  gameId: bigint;
  abis: Record<string, Abi>;
  rpc(method: string, params: unknown[]): Promise<unknown>;
  mine(blocks: number): Promise<void>;
  increaseTime(seconds: bigint): Promise<void>;
  setCode(address: Address, code: Hex): Promise<void>;
  write(who: RigAccount, to: Address, abi: Abi, functionName: string, args?: readonly unknown[]): Promise<Hex>;
  read<T>(to: Address, abi: Abi, functionName: string, args?: readonly unknown[]): Promise<T>;
  account(index: number): RigAccount;
  wallet(who: RigAccount): { sendTransaction(args: { to: Address; data: Hex; gas?: bigint }): Promise<Hex> };
  setNextBlockTime(time: bigint): Promise<void>;
  fund(who: RigAccount): Promise<void>;
  time(): Promise<bigint>;
  createGame(options?: { startWritten?: boolean }): Promise<bigint>;
  close(): Promise<void>;
}

export interface RigOrder {
  account: Address;
  gameId: bigint;
  scorer: Address;
  lineTicks: number;
  positionType: 0 | 1;
  oddsTick: number;
  riskAmount: bigint;
  nonce: bigint;
  expiry: bigint;
  minFill: bigint;
}

export function courierDir(): string {
  const dir = process.env.OSPEX_COURIER_DIR;
  if (dir === undefined || dir === '') throw new Error('rig: OSPEX_COURIER_DIR is not set');
  return dir;
}

/** A module of the courier checkout, by its path there. */
export async function courierModule<T>(path: string): Promise<T> {
  return (await import(pathToFileURL(join(courierDir(), path)).href)) as T;
}

export async function startRig(options: { genesisTime?: bigint; reporters?: 1 | 2 } = {}): Promise<Rig> {
  const m = await courierModule<{ startRig(o: object): Promise<Rig> }>('tests/support/rig.ts');
  return m.startRig(options);
}

/** A rig account as the signing package's signer: its address, and its own typed-data signature. */
export function rigSigner(who: RigAccount): TypedDataSigner {
  return { address: who.address, signTypedData: (args) => who.signTypedData(args) };
}

/** A raw JSON-RPC request to the rig's node, with none of the code under test between: the tests' independent reads. */
export async function raw(rig: Rig, method: string, params: unknown[]): Promise<unknown> {
  return rig.rpc(method, params);
}

/** The courier's node proxy, in front of the rig's chain: the parts these tests use (the courier's tests/support/proxy.ts). */
export interface ChainProxy {
  rule(method: string, rule: Record<string, unknown> | null): void;
  count(method?: string): number;
  setFinal(number: bigint | null): void;
  finalFollows(lag: bigint | null): void;
  passThenError(method: string, error: { code: number; message: string }, when?: (params: unknown[]) => boolean): { forwarded: unknown[]; stop(): void };
}

/** A hold point the hooked courier reached, and its number, which `go` lets on. */
export interface Held {
  held: number;
  point: string;
  bet: Hex | null;
}

/** The test's side of the hooked courier's lane holds. */
export interface HookControl {
  arm(point: string, times?: number | 'all'): Promise<void>;
  disarm(point: string): Promise<void>;
  reached(point?: string): Promise<Held>;
  go(held: Held): Promise<void>;
}

/** The courier's whole rig for a file: the chain, its proxy, a throwaway database, and the courier as its own process. */
export interface Stack {
  rig: Rig & { account(index: number): RigAccount & { signTransaction(args: unknown): Promise<Hex> } };
  proxy: ChainProxy;
  databaseUrl: string;
  courier: { url: string; lines: string[]; hooks?: HookControl };
  close(): Promise<void>;
}

export async function startStack(prefix: string, options: { hooked?: boolean; blockTime?: number; sending?: true } = {}): Promise<Stack> {
  const m = await courierModule<{ startStack(prefix: string, options: object): Promise<Stack> }>('tests/support/stack.ts');
  return m.startStack(prefix, options);
}

/** The Cross as the courier's records hold it, read by the courier's own witness helpers. */
export interface CrossSeen {
  state: string;
  tx_hash: Hex | null;
  hand_offs: number;
}

/** The courier's named-error witnesses (its tests/support/named.ts): the parts these tests use. */
export interface Witnesses {
  prepare(): Promise<void>;
  people(): { maker: RigAccount; bettor: RigAccount; waiter: RigAccount; next: RigAccount };
  market(): { scorer: Address; lineTicks: number };
  quoteIn(market: { scorer: Address; lineTicks: number }): Promise<string>;
  betOf(who: RigAccount, market: { scorer: Address; lineTicks: number }): Promise<{ order: RigOrder; signature: Hex }>;
  post(who: RigAccount, made: { order: RigOrder; signature: Hex }): Promise<{ hash: string; order: RigOrder; signature: Hex; expiry: bigint }>;
  cross(bet: string): Promise<CrossSeen | null>;
  until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms: number, what: string): Promise<T>;
  final(bet: string, ms?: number): Promise<CrossSeen>;
  holdFinal(): Promise<void>;
  followFinal(): void;
}

export interface Named {
  namedWitnesses(stack: Stack, pool: unknown, opts: { firstAccount: number; firstLine: number }): Witnesses;
  carries(signature: Hex): (params: unknown[]) => boolean;
  nodeText(words: string): string;
}

export async function named(): Promise<Named & { NAMED_ERRORS: readonly string[] }> {
  const m = await courierModule<Named>('tests/support/named.ts');
  const rpc = await courierModule<{ NAMED_ERRORS: readonly string[] }>('courier/chain/rpc.ts');
  return { namedWitnesses: m.namedWitnesses, carries: m.carries, nodeText: m.nodeText, NAMED_ERRORS: rpc.NAMED_ERRORS };
}

/** A Postgres pool from the courier checkout's own dependency: the maker takes none. */
export function databasePool(url: string): { query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>; end(): Promise<void> } {
  const require = createRequire(join(courierDir(), 'package.json'));
  const pg = require('pg') as { Pool: new (o: object) => { query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>; end(): Promise<void> } };
  return new pg.Pool({ connectionString: url, max: 2 });
}
