import { describe, expect, it } from 'vitest';

describe('an expected failure', () => {
  it('passes', () => {
    expect(1).toBe(1);
  });

  it.fails('fails as it declares', () => {
    expect(1).toBe(2);
  });
});
