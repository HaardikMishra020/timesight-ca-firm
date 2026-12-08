import { parseMinutes } from './hours';

describe('timesheet hours', () => {
  test.each([
    ['2', 120],
    ['2.5', 150],
    ['2h 30m', 150],
    ['1:45', 105],
    ['90 min', 90],
    ['0.25 hrs', 15],
  ])('parses %s into %i integer minutes', (raw, expected) => {
    expect(parseMinutes(raw as string)).toBe(expected);
  });
  test.each(['', '0', '17h', '1:90', '-1h', 'unknown'])('rejects %s', (raw) => {
    expect(parseMinutes(raw)).toBeNull();
  });
});
