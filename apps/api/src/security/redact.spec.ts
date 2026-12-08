import { REDACTED, redactSecrets } from './redact';

describe('redactSecrets', () => {
  test('replaces sensitive keys and buffers at any depth', () => {
    const result = redactSecrets({
      refreshToken: 'ya29.secret',
      refresh_token_ciphertext: Buffer.from('x'),
      client: { pan: 'ABCDE1234F', gstin: '27ABCDE1234F1Z5', apiKey: 'sk-1', api_key: 'sk-2' },
      headers: [{ authorization: 'Bearer abc', cookie: 'session=1' }],
      rawBody: 'email text',
      payload: Buffer.from('bytes'),
    });
    expect(result).toEqual({
      refreshToken: REDACTED,
      refresh_token_ciphertext: REDACTED,
      client: { pan: REDACTED, gstin: REDACTED, apiKey: REDACTED, api_key: REDACTED },
      headers: [{ authorization: REDACTED, cookie: REDACTED }],
      rawBody: REDACTED,
      payload: REDACTED,
    });
    expect(JSON.stringify(result)).not.toMatch(/ya29|ABCDE1234F|sk-|Bearer|email text/);
  });

  test('keeps ordinary metadata and boolean presence flags', () => {
    expect(
      redactSecrets({ companyName: 'Sharma & Sons', panSet: true, keyId: 'k1', count: 2, at: new Date(0) }),
    ).toEqual({ companyName: 'Sharma & Sons', panSet: true, keyId: 'k1', count: 2, at: '1970-01-01T00:00:00.000Z' });
  });
});
