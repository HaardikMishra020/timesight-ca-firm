import { decideConfirmation } from './confirmation';

describe('auto-confirmation', () => {
  const valid = {
    confidence: { client: 0.95, category: 0.91, hours: 0.99 },
    threshold: 0.85,
    minutes: 120,
    clientId: 'client-1',
    categoryId: 'gst',
    workDate: '2026-12-07',
  };
  test('sent-date fallback does not lower an otherwise valid entry', () => {
    expect(decideConfirmation({ ...valid, sentDateInferred: true })).toMatchObject({
      status: 'confirmed',
      reasons: [],
    });
  });
  test('missing hours cannot auto-confirm regardless of confidence', () => {
    expect(decideConfirmation({ ...valid, minutes: null }).reasons).toContain('invalid_hours');
  });
  test('unusual daily total requires review', () => {
    expect(decideConfirmation({ ...valid, employeeDayMinutes: 780 }).status).toBe('needs_review');
  });
  test('a future work date requires review', () => {
    expect(decideConfirmation({ ...valid, workDate: '2026-12-09', todayDate: '2026-12-08' }).reasons).toContain(
      'future_date',
    );
  });
});
