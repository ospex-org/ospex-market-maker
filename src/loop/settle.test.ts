import { describe, expect, it } from 'vitest';

import { fillSettlement, OUTCOME, SIDE } from './settle.js';

const fill = (side: number) => ({ makerPositionType: side, makerRisk: 1_000_000n, takerRisk: 900_000n });

describe("a fill's settlement on its market's outcome", () => {
  it('side A, home or over: won, the taker stake; away or under: lost, its own stake', () => {
    for (const o of [OUTCOME.home, OUTCOME.over]) expect(fillSettlement(fill(SIDE.a), o)).toEqual({ result: 'won', net: 900_000n });
    for (const o of [OUTCOME.away, OUTCOME.under]) expect(fillSettlement(fill(SIDE.a), o)).toEqual({ result: 'lost', net: -1_000_000n });
  });

  it('side B, away or under: won; home or over: lost', () => {
    for (const o of [OUTCOME.away, OUTCOME.under]) expect(fillSettlement(fill(SIDE.b), o)).toEqual({ result: 'won', net: 900_000n });
    for (const o of [OUTCOME.home, OUTCOME.over]) expect(fillSettlement(fill(SIDE.b), o)).toEqual({ result: 'lost', net: -1_000_000n });
  });

  it('a push or a void: every stake back, zero net, on either side', () => {
    for (const side of [SIDE.a, SIDE.b]) {
      expect(fillSettlement(fill(side), OUTCOME.push)).toEqual({ result: 'push', net: 0n });
      expect(fillSettlement(fill(side), OUTCOME.void)).toEqual({ result: 'void', net: 0n });
    }
  });

  it('no outcome yet, an outcome past the enum, or a side that is neither: nothing settled', () => {
    for (const o of [OUTCOME.none, 7, 255]) expect(fillSettlement(fill(SIDE.a), o)).toBeNull();
    expect(fillSettlement(fill(2), OUTCOME.home)).toBeNull();
  });
});
