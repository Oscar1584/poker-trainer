import { describe, expect, it } from 'vitest';
import { parseCard } from '../src/core/cards';

describe('parseCard', () => {
  it('rejects strings shorter or longer than a card with the card error', () => {
    for (const input of ['', 'A', 'AsK']) {
      expect(() => parseCard(input)).toThrow(`Bad card: ${input}`);
    }
  });
});
