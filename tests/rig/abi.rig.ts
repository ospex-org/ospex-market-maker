// The chain module's ABI fragments, held to the compiled artifacts of the pinned contracts in the courier's checkout:
// every function, event and error it declares must be in the artifact, with the same inputs and outputs, the same
// tuple field names and the same indexed flags. The enums are held to the contracts' sources, and the module types to
// the core's own constants read on the rig.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Abi, AbiParameter, Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { COIN_ABI, CORE_ABI, ENTRY_KIND, ENTRY_STATUS, GAMES_ABI, GAME_STATUS, MARKETS_ABI, MATCHING_ABI, MODULE_TYPES, POSITIONS_ABI, RELAY_ABI, SIGNPOST_ABI } from '../../src/chain/index.js';
import { courierDir, startRig, type Rig } from './courier.js';
import { rawCall, rawHeader } from './chain.js';

function artifact(file: string, name: string): Abi {
  return (JSON.parse(readFileSync(join(courierDir(), 'contracts', 'out', file, `${name}.json`), 'utf8')) as { abi: Abi }).abi;
}

interface Item {
  type: string;
  name?: string;
  inputs?: readonly AbiParameter[];
  outputs?: readonly AbiParameter[];
  stateMutability?: string;
}

/** A parameter as decoding depends on it: its type, its tuple fields by name, and for an event its indexed flag (absent is false). */
function param(p: AbiParameter, keepName: boolean, event = false): unknown {
  const q = p as AbiParameter & { indexed?: boolean; components?: readonly AbiParameter[] };
  return {
    type: q.type,
    ...(keepName ? { name: q.name ?? '' } : {}),
    ...(event ? { indexed: q.indexed === true } : {}),
    ...(q.components !== undefined ? { components: q.components.map((c) => param(c, true)) } : {}),
  };
}

function shape(item: Item): unknown {
  const named = item.type === 'event';
  return {
    type: item.type,
    name: item.name,
    inputs: (item.inputs ?? []).map((p) => param(p, named, named)),
    ...(item.type === 'function' ? { outputs: (item.outputs ?? []).map((p) => param(p, false)), stateMutability: item.stateMutability } : {}),
  };
}

const PAIRS: Array<[string, Abi, Array<[string, string]>]> = [
  ['the signpost', SIGNPOST_ABI as Abi, [['OspexSignpost.sol', 'OspexSignpost']]],
  ['the core', CORE_ABI as Abi, [['OspexBetting.sol', 'OspexBetting']]],
  ['the matching contract', MATCHING_ABI as Abi, [['OspexMatching.sol', 'OspexMatching']]],
  ['the positions contract', POSITIONS_ABI as Abi, [['OspexPositions.sol', 'OspexPositions'], ['IOspexPositions.sol', 'IOspexPositions']]],
  ['the markets contract', MARKETS_ABI as Abi, [['OspexMarkets.sol', 'OspexMarkets'], ['IOspexMarkets.sol', 'IOspexMarkets']]],
  ['the games set', GAMES_ABI as Abi, [['OspexGames.sol', 'OspexGames'], ['IOspexGames.sol', 'IOspexGames']]],
  ['the relay', RELAY_ABI as Abi, [['OspexCourierRelay.sol', 'OspexCourierRelay']]],
  ['the coin', COIN_ABI as Abi, [['IERC20Metadata.sol', 'IERC20Metadata']]],
];

describe('the ABI fragments against the compiled artifacts at the pin', () => {
  for (const [what, mine, artifacts] of PAIRS) {
    for (const [file, name] of artifacts) {
      it(`${what}: every fragment is in ${name}'s ABI, the same`, () => {
        const theirs = artifact(file, name) as readonly Item[];
        expect((mine as readonly Item[]).length).toBeGreaterThan(0);
        for (const item of mine as readonly Item[]) {
          if (name.startsWith('I') && item.type === 'error' && !theirs.some((t) => t.type === 'error')) continue;
          const candidates = theirs.filter((t) => t.type === item.type && t.name === item.name).map(shape);
          expect(candidates, `${item.type} ${item.name ?? ''} in ${name}`).toContainEqual(shape(item));
        }
      });
    }
  }

  it('a fragment that differs is caught: the control', () => {
    const theirs = artifact('OspexGames.sol', 'OspexGames') as readonly Item[];
    const changed = { ...(GAMES_ABI as readonly Item[]).find((i) => i.name === 'getGameScores'), outputs: [{ type: 'uint64', name: 'homeScore' }, { type: 'uint32', name: 'awayScore' }] } as Item;
    expect(theirs.filter((t) => t.name === 'getGameScores').map(shape)).not.toContainEqual(shape(changed));
  });
});

describe('the numbers the module names, against the contracts', () => {
  const source = (path: string) => readFileSync(join(courierDir(), 'contracts', 'src', path), 'utf8');
  /** An enum's members in order, from its declaration, comments dropped. */
  function members(text: string, name: string): string[] {
    const m = new RegExp(`enum ${name} \\{([\\s\\S]*?)\\}`).exec(text);
    if (m === null) throw new Error(`no enum ${name}`);
    return (m[1] as string)
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, '').trim())
      .join('')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '');
  }

  it("the games set's statuses", () => {
    const names = members(source('games/IOspexGames.sol'), 'GameStatus');
    expect(names).toEqual(['None', 'Unverified', 'Verified', 'Disputed', 'Scored', 'Voided', 'Released']);
    expect(Object.values(GAME_STATUS)).toEqual(names.map((_, i) => i));
    expect(Object.keys(GAME_STATUS)).toEqual(names.map((n) => n.toLowerCase()));
  });

  it("the signpost's kinds and statuses", () => {
    const text = source('signpost/OspexSignpost.sol');
    expect(members(text, 'Kind')).toEqual(['Games', 'Betting', 'Both']);
    expect(ENTRY_KIND).toEqual({ games: 0, betting: 1, both: 2 });
    expect(members(text, 'Status')).toEqual(['Building', 'Live', 'Retired']);
    expect(ENTRY_STATUS).toEqual({ building: 0, live: 1, retired: 2 });
  });

  describe("the core's module types, read on the rig", () => {
    let rig: Rig;
    beforeAll(async () => {
      rig = await startRig();
    });
    afterAll(async () => {
      await rig?.close();
    });

    it('each equal to the constant the core holds', async () => {
      const at = (await rawHeader(rig, 'latest')).number;
      const constant = (n: string) => rawCall<Hex>(rig, rig.addresses.core, 'OspexBetting', n, [], at);
      expect(MODULE_TYPES).toEqual({
        markets: await constant('MARKET_MODULE'),
        positions: await constant('POSITION_MODULE'),
        matching: await constant('MATCHING_MODULE'),
        moneyline: await constant('MONEYLINE_SCORER_MODULE'),
        spread: await constant('SPREAD_SCORER_MODULE'),
        total: await constant('TOTAL_SCORER_MODULE'),
      });
    });
  });
});
