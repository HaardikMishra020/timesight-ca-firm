import { Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { OAuth2Client, CodeChallengeMethod } from 'google-auth-library';
import { DatabaseService } from '../database/database.module';
import { bindGoogleUser } from './bind-google-user';
import { signSession } from './session';

type Flow = { state: string; nonce: string; verifier: string; expiresAt: number };

function signFlow(flow: Flow, secret: string): string {
  const payload = Buffer.from(JSON.stringify(flow)).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyFlow(cookie: string | undefined, secret: string): Flow | null {
  if (!cookie || !secret) return null;
  const [payload, signature, extra] = cookie.split('.');
  if (!payload || !signature || extra) return null;
  const expected = createHmac('sha256', secret).update(payload).digest();
  const actual = Buffer.from(signature, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const flow = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<Flow>;
    if (!flow.state || !flow.nonce || !flow.verifier || !flow.expiresAt || flow.expiresAt < Date.now()) return null;
    return flow as Flow;
  } catch {
    return null;
  }
}

@Injectable()
export class GoogleSignInService {
  constructor(private readonly database: DatabaseService) {}

  protected client() {
    const id = process.env.GOOGLE_CLIENT_ID;
    const secret = process.env.GOOGLE_CLIENT_SECRET;
    const redirect = process.env.GOOGLE_REDIRECT_URI;
    if (!id || !secret || !redirect || !process.env.SESSION_SECRET) {
      throw new ServiceUnavailableException('Google sign-in is not configured');
    }
    return new OAuth2Client(id, secret, redirect);
  }

  async begin() {
    const client = this.client();
    const code = await client.generateCodeVerifierAsync();
    const flow: Flow = {
      state: randomBytes(32).toString('base64url'),
      nonce: randomBytes(32).toString('base64url'),
      verifier: code.codeVerifier,
      expiresAt: Date.now() + 10 * 60 * 1000,
    };
    const url = client.generateAuthUrl({
      access_type: 'online',
      scope: ['openid', 'email', 'profile'],
      state: flow.state,
      nonce: flow.nonce,
      code_challenge: code.codeChallenge,
      code_challenge_method: CodeChallengeMethod.S256,
      prompt: 'select_account',
    });
    return { url, flowCookie: signFlow(flow, process.env.SESSION_SECRET!) };
  }

  async complete(code: string, state: string, flowCookie: string | undefined) {
    const client = this.client();
    const flow = verifyFlow(flowCookie, process.env.SESSION_SECRET!);
    if (!flow || state !== flow.state) throw new UnauthorizedException('Invalid sign-in state');
    const { tokens } = await client.getToken({ code, codeVerifier: flow.verifier });
    if (!tokens.id_token) throw new UnauthorizedException('Missing Google identity');
    const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: process.env.GOOGLE_CLIENT_ID! });
    const claims = ticket.getPayload();
    if (!claims?.sub || !claims.email || !claims.email_verified || claims.nonce !== flow.nonce) {
      throw new UnauthorizedException('Unverified Google identity');
    }
    const userId = await bindGoogleUser(this.database.pool, {
      sub: claims.sub,
      email: claims.email,
      emailVerified: claims.email_verified,
    });
    return signSession(userId, process.env.SESSION_SECRET!);
  }
}
