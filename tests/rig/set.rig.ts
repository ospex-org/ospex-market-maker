// The set read against the courier's chain rig: the production reader, through its JSON-RPC transport, into the
// pinned contracts deployed on anvil. Every expected value is the rig's own address or a raw read of the chain.

import { decodeFunctionResult, encodeFunctionData, encodeFunctionResult, getAddress, toFunctionSelector, type Abi, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ChainNode, readSet, type SetSettings } from '../../src/chain/index.js';
import { Url } from '../../src/settings/index.js';
import { startRig, type Rig } from './courier.js';
import { startProxy, type Proxy, type RpcCall } from './proxy.js';

let rig: Rig;
let node: ChainNode;

function settings(over: Partial<SetSettings['signpost']> = {}, chainId = 31337): SetSettings {
  return { chainId, signpost: { address: rig.addresses.signpost, entry: rig.bettingEntryId, acceptBuilding: true, addresses: {}, ...over } };
}

beforeAll(async () => {
  rig = await startRig();
  node = new ChainNode({ url: new Url(rig.url), timeoutMs: 20_000, batchSize: 100 });
});
afterAll(async () => {
  await rig?.close();
});

describe('readSet on the rig', () => {
  it('a building entry, accepted: the set, every address the rig deployed', async () => {
    const a = await readSet(node, settings());
    expect(a.kind).toBe('set');
    if (a.kind !== 'set') return;
    const s = a.set;
    expect(s.status).toBe('building');
    expect(s.entry).toBe(rig.bettingEntryId);
    expect(s.chainId).toBe(31337);
    expect({ core: s.core, markets: s.markets, positions: s.positions, matching: s.matching, moneyline: s.moneyline, spread: s.spread, total: s.total, relay: s.relay, coin: s.coin, games: s.games, timelock: s.timelock }).toEqual({
      core: getAddress(rig.addresses.core),
      markets: getAddress(rig.addresses.markets),
      positions: getAddress(rig.addresses.positions),
      matching: getAddress(rig.addresses.matching),
      moneyline: getAddress(rig.addresses.moneyline),
      spread: getAddress(rig.addresses.spread),
      total: getAddress(rig.addresses.total),
      relay: getAddress(rig.addresses.relay),
      coin: getAddress(rig.addresses.coin),
      games: getAddress(rig.addresses.games),
      timelock: getAddress(rig.addresses.timelock),
    });
    expect(s.sender).toBe(getAddress(rig.accounts.sender.address));
    expect(s.coinDecimals).toBe(6);
    const entry = await rig.read<{ deployBlock: bigint; commit: string }>(rig.addresses.signpost, rig.abis.OspexSignpost as Abi, 'getEntry', [rig.bettingEntryId]);
    expect(s.deployBlock).toBe(entry.deployBlock);
    expect(s.commit).toBe('0xe017cf330a2680afab82b65752611070d5c0bb25');
    const head = (await rig.rpc('eth_getBlockByNumber', ['latest', false])) as { number: string; hash: string };
    expect(s.readAt.number).toBeLessThanOrEqual(BigInt(head.number));
  });

  it('the same entry, building not accepted: refused BUILDING_NOT_ACCEPTED', async () => {
    const a = await readSet(node, settings({ acceptBuilding: false }));
    expect(a).toMatchObject({ kind: 'refused', reason: 'BUILDING_NOT_ACCEPTED' });
  });

  it("an address in the settings that is not the signpost's: refused CONFIG_ADDRESS_DIFFERS; the signpost's own: the set", async () => {
    expect(await readSet(node, settings({ addresses: { relay: rig.addresses.otherRelay } }))).toMatchObject({ kind: 'refused', reason: 'CONFIG_ADDRESS_DIFFERS' });
    expect((await readSet(node, settings({ addresses: { relay: getAddress(rig.addresses.relay), matching: rig.addresses.matching } }))).kind).toBe('set');
  });

  it('an entry the signpost does not have: refused NO_ENTRY', async () => {
    expect(await readSet(node, settings({ entry: rig.bettingEntryId + 5n }))).toMatchObject({ kind: 'refused', reason: 'NO_ENTRY' });
  });

  it('the games entry: refused NOT_A_BETTING_ENTRY', async () => {
    expect(await readSet(node, settings({ entry: 0n }))).toMatchObject({ kind: 'refused', reason: 'NOT_A_BETTING_ENTRY' });
  });

  it('another chain in the settings: refused CHAIN_ID_DIFFERS', async () => {
    expect(await readSet(node, settings({}, 137))).toMatchObject({ kind: 'refused', reason: 'CHAIN_ID_DIFFERS' });
  });

  it("a contract's code changed on the chain: refused CODE_DIFFERS; restored: the set", async () => {
    const snap = await rig.rpc('evm_snapshot', []);
    try {
      const otherCode = (await rig.rpc('eth_getCode', [rig.addresses.total, 'latest'])) as `0x${string}`;
      await rig.setCode(rig.addresses.spread, otherCode);
      const a = await readSet(node, settings());
      expect(a).toMatchObject({ kind: 'refused', reason: 'CODE_DIFFERS' });
      if (a.kind === 'refused') expect(a.detail).toContain(getAddress(rig.addresses.spread));
    } finally {
      await rig.rpc('evm_revert', [snap]);
    }
    expect((await readSet(node, settings())).kind).toBe('set');
  });
});

describe('readSet through a proxy', () => {
  let proxy: Proxy;
  let viaProxy: ChainNode;
  beforeAll(async () => {
    proxy = await startProxy(rig.url);
    viaProxy = new ChainNode({ url: new Url(proxy.url), timeoutMs: 20_000, batchSize: 100 });
  });
  afterAll(async () => {
    await proxy?.close();
  });

  it('every answer with its keys in another order: the same set', async () => {
    proxy.rules = { reorderKeys: true, reverse: true };
    const a = await readSet(viaProxy, settings());
    proxy.rules = {};
    expect(a.kind).toBe('set');
    if (a.kind === 'set') expect(a.set.relay).toBe(getAddress(rig.addresses.relay));
  });

  it("a header's field renamed: incomplete", async () => {
    proxy.rules = {
      rewrite: (call, answer) => {
        if (call.method !== 'eth_getBlockByNumber' || typeof answer.result !== 'object' || answer.result === null) return answer;
        const { parentHash, ...rest } = answer.result as Record<string, unknown>;
        return { ...answer, result: { ...rest, parent_hash: parentHash } };
      },
    };
    const a = await readSet(viaProxy, settings());
    proxy.rules = {};
    expect(a.kind).toBe('incomplete');
  });

  it('the node refuses one call of a batch: incomplete, never a set', async () => {
    proxy.rules = { intercept: (call) => (call.method === 'eth_getCode' ? { error: { code: -32000, message: 'made-up refusal' } } : undefined) };
    const a = await readSet(viaProxy, settings());
    proxy.rules = {};
    expect(a).toMatchObject({ kind: 'incomplete' });
  });

  // A move of B is a reorg at B's number: the chain goes back to before B and mines another block there, with
  // another time and so another hash. Reads at the old B's hash then fail, and the reader must read again.
  async function moveB(times: number): Promise<{ hashes: string[]; done: () => void }> {
    let snap = (await rig.rpc('evm_snapshot', [])) as string;
    await rig.mine(1);
    const first = (await rig.rpc('eth_getBlockByNumber', ['latest', false])) as { hash: string };
    const hashes = [first.hash];
    let count = 0;
    proxy.rules = {
      between: async (_n, calls) => {
        if (count < times && calls.some((c) => c.method === 'eth_chainId')) {
          count += 1;
          await rig.rpc('evm_revert', [snap]);
          snap = (await rig.rpc('evm_snapshot', [])) as string;
          await rig.increaseTime(BigInt(7 * count));
          await rig.mine(1);
          hashes.push(((await rig.rpc('eth_getBlockByNumber', ['latest', false])) as { hash: string }).hash);
        }
      },
    };
    return { hashes, done: () => (proxy.rules = {}) };
  }

  it('block B reorged away once while the set is read: read again at the new block, and the set', async () => {
    const m = await moveB(1);
    const a = await readSet(viaProxy, settings());
    m.done();
    expect(m.hashes).toHaveLength(2);
    expect(m.hashes[0]).not.toBe(m.hashes[1]);
    expect(a.kind).toBe('set');
    if (a.kind === 'set') expect(a.set.readAt.hash).toBe(m.hashes[1]);
  });

  it('block B reorged away twice: incomplete, never a set read at a block the chain no longer has', async () => {
    const m = await moveB(2);
    const a = await readSet(viaProxy, settings());
    m.done();
    expect(m.hashes).toHaveLength(3);
    expect(a).toEqual({ kind: 'incomplete', detail: 'block B moved while the set was read, twice' });
  });

  // Each of the set's checks, met by one wrong answer to one call: the proxy rewrites that answer alone, decoded and
  // encoded with the compiled artifacts' ABIs, and every other read is the rig's own. The control is the first test
  // of this file, the same reads unaltered.
  describe('one answer wrong, each check refusing by its own name', () => {
    const to = (c: RpcCall) => ((c.params[0] as { to?: string } | undefined)?.to ?? '').toLowerCase();
    const data = (c: RpcCall) => ((c.params[0] as { data?: string } | undefined)?.data ?? '').toLowerCase();
    /** The answer to a call of `fn` on `at` (with `args`, where given), rewritten by `change`. */
    function onCall(at: string, artifact: string, fn: string, change: (decoded: unknown) => unknown, args?: readonly unknown[]) {
      const abi = rig.abis[artifact] as Abi;
      const want = args === undefined ? toFunctionSelector(abi.find((i) => i.type === 'function' && i.name === fn) as never) : encodeFunctionData({ abi, functionName: fn, args } as never).toLowerCase();
      proxy.rules = {
        rewrite: (c, a) => {
          if (c.method !== 'eth_call' || to(c) !== at.toLowerCase() || !data(c).startsWith(want) || typeof a.result !== 'string') return a;
          const decoded = decodeFunctionResult({ abi, functionName: fn, data: a.result as Hex } as never);
          return { ...a, result: encodeFunctionResult({ abi, functionName: fn, result: change(decoded) } as never) };
        },
      };
    }
    async function read(): Promise<unknown> {
      const a = await readSet(viaProxy, settings());
      proxy.rules = {};
      return a;
    }

    it('the entry marked retired: refused RETIRED', async () => {
      onCall(rig.addresses.signpost, 'OspexSignpost', 'getEntry', (e) => ({ ...(e as object), status: 2 }));
      expect(await read()).toMatchObject({ kind: 'refused', reason: 'RETIRED' });
    });

    it('the entry of kind Both: refused NOT_A_BETTING_ENTRY', async () => {
      onCall(rig.addresses.signpost, 'OspexSignpost', 'getEntry', (e) => ({ ...(e as object), kind: 2 }));
      expect(await read()).toMatchObject({ kind: 'refused', reason: 'NOT_A_BETTING_ENTRY' });
    });

    it('one contract with no code: refused CODE_DIFFERS, the contract named', async () => {
      proxy.rules = { rewrite: (c, a) => (c.method === 'eth_getCode' && (c.params[0] as string).toLowerCase() === rig.addresses.matching.toLowerCase() ? { ...a, result: '0x' } : a) };
      const a = await read();
      expect(a).toMatchObject({ kind: 'refused', reason: 'CODE_DIFFERS' });
      expect((a as { detail: string }).detail).toContain(`${getAddress(rig.addresses.matching)}, has no code`);
    });

    it('the coin with 18 decimals: refused COIN_NOT_SIX', async () => {
      onCall(rig.addresses.coin, 'TestCoin', 'decimals', () => 18);
      expect(await read()).toMatchObject({ kind: 'refused', reason: 'COIN_NOT_SIX' });
    });

    it('the core not finalized: refused CORE_NOT_FINALIZED', async () => {
      onCall(rig.addresses.core, 'OspexBetting', 's_finalized', () => false);
      expect(await read()).toMatchObject({ kind: 'refused', reason: 'CORE_NOT_FINALIZED' });
    });

    it("the core's coin another than the entry's: refused COIN_DIFFERS", async () => {
      onCall(rig.addresses.core, 'OspexBetting', 'i_token', () => rig.addresses.otherRelay);
      expect(await read()).toMatchObject({ kind: 'refused', reason: 'COIN_DIFFERS' });
    });

    it('the core naming no games set: refused GAMES_NOT_FOUND', async () => {
      onCall(rig.addresses.core, 'OspexBetting', 'i_games', () => '0x0000000000000000000000000000000000000000');
      expect(await read()).toMatchObject({ kind: 'refused', reason: 'GAMES_NOT_FOUND' });
    });

    it('a module of the core outside the entry: refused MODULE_NOT_IN_ENTRY', async () => {
      const spreadType = encodeFunctionData({ abi: rig.abis.OspexBetting as Abi, functionName: 'SPREAD_SCORER_MODULE', args: [] } as never);
      const type = (await rig.rpc('eth_call', [{ to: rig.addresses.core, data: spreadType }, 'latest'])) as Hex;
      onCall(rig.addresses.core, 'OspexBetting', 'getModule', () => rig.accounts.stranger.address, [type]);
      expect(await read()).toMatchObject({ kind: 'refused', reason: 'MODULE_NOT_IN_ENTRY' });
    });

    it("the relay's matching contract, or its timelock, another: refused RELAY_DIFFERS", async () => {
      onCall(rig.addresses.relay, 'OspexCourierRelay', 'i_matching', () => rig.addresses.otherRelay);
      expect(await read()).toMatchObject({ kind: 'refused', reason: 'RELAY_DIFFERS' });
      onCall(rig.addresses.relay, 'OspexCourierRelay', 'i_timelock', () => rig.addresses.otherRelay);
      expect(await read()).toMatchObject({ kind: 'refused', reason: 'RELAY_DIFFERS' });
    });

    it('the same rewrite changing nothing: the set (the control for the rewriting itself)', async () => {
      onCall(rig.addresses.core, 'OspexBetting', 's_finalized', (v) => v);
      expect(await read()).toMatchObject({ kind: 'set' });
    });
  });
});
