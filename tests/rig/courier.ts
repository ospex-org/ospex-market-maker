// The courier checkout's own test support, loaded from OSPEX_COURIER_DIR: its chain rig (anvil with the pinned
// contracts deployed), its order helpers, and its courier processes. The types below are the parts these tests use.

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
