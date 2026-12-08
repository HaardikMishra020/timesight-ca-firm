import { classify, GmailApiError } from './gmail-api';
import { senderAddress } from './gmail-sync.service';

describe('senderAddress', () => {
  test.each([
    ['Asha Rao <Asha.Rao@Example.test>', 'asha.rao@example.test'],
    ['asha@example.test', 'asha@example.test'],
    ['"Rao, Asha" <asha@example.test>', 'asha@example.test'],
  ])('reads %s', (from, expected) => expect(senderAddress(from)).toBe(expected));

  test.each(['', 'Asha Rao', '<>', 'a@b@c', 'Name <x@y> trailing'])('rejects %p', (from) =>
    expect(senderAddress(from)).toBeNull(),
  );
});

describe('classify', () => {
  test('treats an explicit OAuth rejection as reauthorization', () => {
    expect(classify({ response: { status: 400, data: { error: 'invalid_grant' } } }).code).toBe(
      'GMAIL_REAUTHORIZATION_REQUIRED',
    );
  });

  test('keeps network and server faults retryable', () => {
    expect(classify(new Error('ECONNRESET')).code).toBe('GMAIL_UNAVAILABLE');
    expect(classify({ response: { status: 503 } }).code).toBe('GMAIL_UNAVAILABLE');
  });

  test('passes Gmail errors through', () => {
    const error = new GmailApiError('GMAIL_REQUEST_FAILED');
    expect(classify(error)).toBe(error);
  });
});
