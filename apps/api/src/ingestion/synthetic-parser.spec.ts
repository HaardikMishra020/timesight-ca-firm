import { parseSyntheticBody } from './synthetic-parser';

describe('synthetic timesheet fixture', () => {
  test('creates traceable lines and preserves missing hours for review', () => {
    const entries = parseSyntheticBody(
      'Sharma & Sons | GSTR-3B filing | 2h\nMehta Traders | ITR draft | unknown',
      new Date('2026-12-07T20:00:00Z'),
      'Asia/Kolkata',
    );
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      sourceRef: 'body:1',
      minutes: 120,
      workDate: '2026-12-08',
      workDateInferred: true,
    });
    expect(entries[1]).toMatchObject({ sourceRef: 'body:2', minutes: null });
  });
});
