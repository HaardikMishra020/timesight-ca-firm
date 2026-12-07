import { normalizeClientName, resolveExactAlias } from './client-name';

describe('client alias matching', () => {
  test('normalizes punctuation and legal suffixes', () => {
    expect(normalizeClientName('Sharma & Sons Pvt. Ltd.')).toBe('sharma and sons');
  });
  test('does not guess an unknown client', () => {
    expect(resolveExactAlias('Mehta Traders', [{ clientId: '1', normalizedText: 'sharma and sons' }])).toBeNull();
  });
});

