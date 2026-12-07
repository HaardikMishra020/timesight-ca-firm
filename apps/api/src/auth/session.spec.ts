import { signSession, verifySession } from './session';

const secret = 'a'.repeat(64);
const userId = '2eab3a76-6974-4fe2-80b1-b7c98ebdb038';

describe('signed session', () => {
  test('validates integrity and expiry', () => {
    const token = signSession(userId, secret, 1000);
    expect(verifySession(token, secret, 1001)).toMatchObject({ userId });
    expect(verifySession(token, secret, 1000 + 8 * 60 * 60 * 1000)).toBeNull();
    expect(verifySession(`${token}x`, secret, 1001)).toBeNull();
  });
});

