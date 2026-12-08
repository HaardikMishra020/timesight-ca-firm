import { OAuth2Client } from 'google-auth-library';
import { DatabaseService } from '../database/database.module';
import { bindGoogleUser } from './bind-google-user';
import { GoogleSignInService } from './google-signin.service';
import { verifySession } from './session';

jest.mock('./bind-google-user', () => ({ bindGoogleUser: jest.fn() }));

const secret = 'test-session-secret-at-least-32-characters';
const fakeClient = {
  generateCodeVerifierAsync: jest.fn(async () => ({ codeVerifier: 'verifier', codeChallenge: 'challenge' })),
  generateAuthUrl: jest.fn(() => 'https://accounts.google.test/authorize'),
  getToken: jest.fn(async () => ({ tokens: { id_token: 'test-id-token' } })),
  verifyIdToken: jest.fn(),
};

class TestGoogleSignInService extends GoogleSignInService {
  protected override client(): OAuth2Client {
    return fakeClient as unknown as OAuth2Client;
  }
}

describe('Google sign-in callback', () => {
  const oldSecret = process.env.SESSION_SECRET;
  const oldClientId = process.env.GOOGLE_CLIENT_ID;
  const service = new TestGoogleSignInService({ pool: {} } as DatabaseService);

  beforeAll(() => {
    process.env.SESSION_SECRET = secret;
    process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  });
  afterAll(() => {
    if (oldSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = oldSecret;
    if (oldClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = oldClientId;
  });
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(bindGoogleUser).mockResolvedValue('00000000-0000-0000-0000-000000000123');
  });

  async function flow() {
    const started = await service.begin();
    const payload = started.flowCookie.split('.')[0]!;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { state: string; nonce: string };
    return { ...started, ...data };
  }

  test('starts an identity-only PKCE flow and signs a verified callback session', async () => {
    const started = await flow();
    expect(fakeClient.generateAuthUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: ['openid', 'email', 'profile'],
        state: started.state,
        nonce: started.nonce,
        code_challenge: 'challenge',
      }),
    );
    fakeClient.verifyIdToken.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub',
        email: 'approved@example.test',
        email_verified: true,
        nonce: started.nonce,
      }),
    });
    const session = await service.complete('authorization-code', started.state, started.flowCookie);
    expect(fakeClient.getToken).toHaveBeenCalledWith({ code: 'authorization-code', codeVerifier: 'verifier' });
    expect(fakeClient.verifyIdToken).toHaveBeenCalledWith({ idToken: 'test-id-token', audience: 'test-client-id' });
    expect(bindGoogleUser).toHaveBeenCalledWith(expect.anything(), {
      sub: 'google-sub',
      email: 'approved@example.test',
      emailVerified: true,
    });
    expect(verifySession(session, secret)?.userId).toBe('00000000-0000-0000-0000-000000000123');
  });

  test('rejects missing, changed and expired flow cookies before token exchange', async () => {
    const started = await flow();
    await expect(service.complete('code', started.state, undefined)).rejects.toThrow('Invalid sign-in state');
    await expect(service.complete('code', 'other-state', started.flowCookie)).rejects.toThrow('Invalid sign-in state');
    await expect(service.complete('code', started.state, `${started.flowCookie}tampered`)).rejects.toThrow(
      'Invalid sign-in state',
    );
    jest.useFakeTimers();
    try {
      jest.setSystemTime(Date.now() + 11 * 60 * 1000);
      await expect(service.complete('code', started.state, started.flowCookie)).rejects.toThrow(
        'Invalid sign-in state',
      );
    } finally {
      jest.useRealTimers();
    }
    expect(fakeClient.getToken).not.toHaveBeenCalled();
  });

  test.each([
    { email_verified: false, nonce: 'valid' },
    { email_verified: true, nonce: 'wrong' },
  ])('rejects unverified email or wrong nonce', async (claims) => {
    const started = await flow();
    fakeClient.verifyIdToken.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub',
        email: 'approved@example.test',
        email_verified: claims.email_verified,
        nonce: claims.nonce === 'valid' ? started.nonce : claims.nonce,
      }),
    });
    await expect(service.complete('code', started.state, started.flowCookie)).rejects.toThrow(
      'Unverified Google identity',
    );
    expect(bindGoogleUser).not.toHaveBeenCalled();
  });
});
