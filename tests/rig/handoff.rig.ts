// A stop of a quote that a Cross names, past the courier's hand-off gate, against the real courier at its pin: its own
// process started through its tests' start file, with the lane's holds, on a sending stack whose chain makes a block
// every two seconds. The courier's own test helpers lay the quote and the bet, hold the final block, withhold the
// receipt, and answer the hand-off with a named error after the chain took it, so that the Cross stays unknown and
// then pending, never final, while it is read. The gate holds the quote's hash lock, and a stop takes the same lock,
// so the stop is started while the gate holds and awaited only once the gate is let go.

import { signStop } from '@ospex/rules';
import { getAddress, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CourierClient } from '../../src/courier/index.js';
import { Url } from '../../src/settings/index.js';
import { databasePool, named, rigSigner, startStack, type Held, type Stack, type Witnesses } from './courier.js';

const CHAIN = 31337;

let stack: Stack;
let pool: ReturnType<typeof databasePool>;
let w: Witnesses;
let n: Awaited<ReturnType<typeof named>>;
let client: CourierClient;

beforeAll(async () => {
  stack = await startStack('mm_handoff', { hooked: true, blockTime: 2, sending: true });
  stack.proxy.finalFollows(1n);
  pool = databasePool(stack.databaseUrl);
  n = await named();
  w = n.namedWitnesses(stack, pool, { firstAccount: 70, firstLine: 4_000 });
  await w.prepare();
  client = new CourierClient({ url: new Url(stack.courier.url), timeoutMs: 120_000, chainId: CHAIN, matching: stack.rig.addresses.matching });
});
afterAll(async () => {
  await pool?.end();
  await stack?.close();
});

describe('a stop of a quote a Cross names past the gate', () => {
  it("waits on the gate; once the hand-off's answer is lost, stopped, with the hand-off uncertain and no block; once its receipt is seen above the final block, already stopped, with the hand-off pending and the receipt's block, number and hash", async () => {
    const hooks = stack.courier.hooks;
    if (hooks === undefined) throw new Error('a hooked courier');
    const words = n.NAMED_ERRORS[0] as string;
    const { maker, bettor } = w.people();
    const market = w.market();
    const quote = (await w.quoteIn(market)).toLowerCase() as Hex;
    const made = await w.betOf(bettor, market);
    const events: string[] = [];
    let gate: Held | null = null;
    let bet: Hex | null = null;
    await w.holdFinal();
    stack.proxy.rule('eth_getTransactionReceipt', { kind: 'answer', result: () => null });
    const passed = stack.proxy.passThenError('eth_sendRawTransaction', { code: -32000, message: n.nodeText(words) }, n.carries(made.signature));
    try {
      await hooks.arm('after-gate', 1);
      bet = (await w.post(bettor, made)).hash.toLowerCase() as Hex;
      gate = await hooks.reached('after-gate');
      events.push('the gate reached');
      const signature = await signStop(getAddress(maker.address), [quote], CHAIN, stack.rig.addresses.relay, rigSigner(maker));
      let settled = false;
      const stopping = client.stop(maker.address, [quote], signature).then((a) => {
        settled = true;
        events.push('the stop answered');
        return a;
      });
      events.push('the stop sent');
      await new Promise((r) => setTimeout(r, 2_000));
      // The positive control: two seconds on, the stop still waits on the lock the gate holds.
      expect(settled).toBe(false);
      events.push('the stop still waiting at two seconds');
      const held = gate;
      gate = null;
      await hooks.go(held);
      events.push('the gate let go');
      const first = await stopping;
      const unknown = await w.cross(bet);
      // The courier's own record of the Cross, read from its database: the answer not known, the transaction kept.
      expect(unknown).toMatchObject({ state: 'unknown', hand_offs: 1 });
      expect(first).toEqual({ kind: 'answered', status: 200, results: [{ hash: quote, status: 'stopped', handOff: { txHash: unknown?.tx_hash, state: 'uncertain', bet, block: null } }] });
      // The receipt given, the final block still held below it: the Cross is pending at the receipt's block.
      stack.proxy.rule('eth_getTransactionReceipt', null);
      await w.until(() => w.cross(bet as string), (c) => c?.state === 'pending', 60_000, 'the Cross pending');
      events.push('the Cross pending');
      const receipt = (await stack.rig.rpc('eth_getTransactionReceipt', [unknown?.tx_hash])) as { blockNumber: Hex; blockHash: Hex };
      const again = await client.stop(maker.address, [quote], signature);
      events.push('the second stop answered');
      expect(again).toEqual({
        kind: 'answered',
        status: 200,
        results: [{ hash: quote, status: 'already stopped', handOff: { txHash: unknown?.tx_hash, state: 'pending', bet, block: { number: BigInt(receipt.blockNumber), hash: receipt.blockHash.toLowerCase() } } }],
      });
      console.log(`# the order of the stop and the gate: ${events.join(' > ')}`);
      expect(events).toEqual(['the gate reached', 'the stop sent', 'the stop still waiting at two seconds', 'the gate let go', 'the stop answered', 'the Cross pending', 'the second stop answered']);
    } finally {
      if (gate !== null) await hooks.go(gate).catch(() => undefined);
      passed.stop();
      stack.proxy.rule('eth_getTransactionReceipt', null);
      w.followFinal();
    }
    // Let go, the Cross ends confirmed from its own receipt, and the stack's close holds the courier's sends to it.
    expect((await w.final(bet as string)).state).toBe('confirmed');
  });
});

