import { describe, expect, it } from 'vitest';

describe('suite directives', () => {
  it('passes', () => {
    expect(1).toBe(1);
  });

  describe.todo('a suite left to do');

  describe.skip('a skipped suite', () => {});
});
