import { Injectable } from '@nestjs/common';
import { OAuth2Client } from 'google-auth-library';

export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

export type GmailErrorCode =
  'GMAIL_NOT_CONFIGURED' | 'GMAIL_REAUTHORIZATION_REQUIRED' | 'GMAIL_UNAVAILABLE' | 'GMAIL_REQUEST_FAILED';

/** Error codes only: no tokens, response bodies or message content. */
export class GmailApiError extends Error {
  constructor(readonly code: GmailErrorCode) {
    super(code);
    this.name = 'GmailApiError';
  }
}

export type GmailMessageMetadata = { from: string; subject: string | null; internalDate: string };
export type HistoryPage = { messageIds: string[]; historyId: string; nextPageToken?: string };
export type MessagePage = { messageIds: string[]; nextPageToken?: string };

/**
 * Every Google call the Gmail module makes. Production uses {@link GoogleGmailApi}; tests use a
 * recorded-response fake. Methods return `null` where Gmail answers 404.
 */
export interface GmailApi {
  /** `loginHint` pre-selects that Google account on the consent screen. */
  authorizationUrl(state: string, loginHint?: string): string;
  exchangeCode(code: string): Promise<{ accessToken: string; refreshToken?: string }>;
  accessToken(refreshToken: string): Promise<string>;
  revoke(refreshToken: string): Promise<void>;
  profile(accessToken: string): Promise<{ emailAddress: string; historyId: string }>;
  /** `null` means the start history ID has expired and a rescan is required. */
  history(accessToken: string, startHistoryId: string, pageToken?: string): Promise<HistoryPage | null>;
  listMessages(accessToken: string, query: string, pageToken?: string): Promise<MessagePage>;
  messageMetadata(accessToken: string, id: string): Promise<GmailMessageMetadata | null>;
  messageRaw(accessToken: string, id: string): Promise<Buffer | null>;
}

export const GMAIL_API = Symbol('GMAIL_API');

@Injectable()
export class GoogleGmailApi implements GmailApi {
  private oauth() {
    const { GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret, GOOGLE_GMAIL_REDIRECT_URI: redirect } = process.env;
    if (!id || !secret || !redirect) throw new GmailApiError('GMAIL_NOT_CONFIGURED');
    return new OAuth2Client(id, secret, redirect);
  }

  authorizationUrl(state: string, loginHint?: string) {
    return this.oauth().generateAuthUrl({
      access_type: 'offline',
      ...(loginHint ? { login_hint: loginHint } : {}),
      prompt: 'consent',
      include_granted_scopes: false,
      state,
      scope: [GMAIL_READONLY_SCOPE],
    });
  }

  async exchangeCode(code: string) {
    try {
      const { tokens } = await this.oauth().getToken(code);
      if (!tokens.access_token) throw new GmailApiError('GMAIL_REAUTHORIZATION_REQUIRED');
      if (tokens.scope && !tokens.scope.split(' ').includes(GMAIL_READONLY_SCOPE)) {
        throw new GmailApiError('GMAIL_REAUTHORIZATION_REQUIRED');
      }
      return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token ?? undefined };
    } catch (error) {
      throw classify(error);
    }
  }

  async accessToken(refreshToken: string) {
    const client = this.oauth();
    client.setCredentials({ refresh_token: refreshToken });
    try {
      const { token } = await client.getAccessToken();
      if (!token) throw new GmailApiError('GMAIL_REAUTHORIZATION_REQUIRED');
      return token;
    } catch (error) {
      throw classify(error);
    }
  }

  async revoke(refreshToken: string) {
    try {
      await this.oauth().revokeToken(refreshToken);
    } catch {
      /* Disconnect still wipes the stored token; Google expires unused grants. */
    }
  }

  async profile(accessToken: string) {
    const data = await this.get(accessToken, 'profile');
    const emailAddress = typeof data?.emailAddress === 'string' ? data.emailAddress.toLowerCase() : '';
    if (!emailAddress || data?.historyId === undefined) throw new GmailApiError('GMAIL_REQUEST_FAILED');
    return { emailAddress, historyId: String(data.historyId) };
  }

  async history(accessToken: string, startHistoryId: string, pageToken?: string) {
    const params = new URLSearchParams({ startHistoryId, historyTypes: 'messageAdded' });
    if (pageToken) params.set('pageToken', pageToken);
    const data = await this.get(accessToken, `history?${params}`);
    if (!data) return null;
    const messageIds: string[] = [];
    for (const event of (data.history ?? []) as Array<{ messagesAdded?: Array<{ message?: { id?: string } }> }>) {
      for (const item of event.messagesAdded ?? []) if (item.message?.id) messageIds.push(item.message.id);
    }
    return {
      messageIds,
      historyId: String(data.historyId ?? startHistoryId),
      nextPageToken: typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined,
    };
  }

  async listMessages(accessToken: string, query: string, pageToken?: string) {
    const params = new URLSearchParams({ q: query, maxResults: '500' });
    if (pageToken) params.set('pageToken', pageToken);
    const data = await this.get(accessToken, `messages?${params}`);
    return {
      messageIds: ((data?.messages ?? []) as Array<{ id?: string }>).flatMap((item) => (item.id ? [item.id] : [])),
      nextPageToken: typeof data?.nextPageToken === 'string' ? data.nextPageToken : undefined,
    };
  }

  async messageMetadata(accessToken: string, id: string) {
    const params = new URLSearchParams({ format: 'metadata' });
    params.append('metadataHeaders', 'From');
    params.append('metadataHeaders', 'Subject');
    const data = await this.get(accessToken, `messages/${encodeURIComponent(id)}?${params}`);
    if (!data) return null;
    const headers = (data.payload as { headers?: Array<{ name: string; value: string }> } | undefined)?.headers ?? [];
    const header = (name: string) => headers.find((item) => item.name.toLowerCase() === name)?.value;
    return { from: header('from') ?? '', subject: header('subject') ?? null, internalDate: String(data.internalDate) };
  }

  async messageRaw(accessToken: string, id: string) {
    const data = await this.get(accessToken, `messages/${encodeURIComponent(id)}?format=raw`);
    if (!data) return null;
    if (typeof data.raw !== 'string') throw new GmailApiError('GMAIL_REQUEST_FAILED');
    return Buffer.from(data.raw, 'base64url');
  }

  private async get(accessToken: string, path: string) {
    let response: Response;
    try {
      response = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new GmailApiError('GMAIL_UNAVAILABLE');
    }
    if (response.status === 404) return null;
    if (response.status === 401) throw new GmailApiError('GMAIL_REAUTHORIZATION_REQUIRED');
    if (response.status === 429 || response.status >= 500) throw new GmailApiError('GMAIL_UNAVAILABLE');
    if (!response.ok) throw new GmailApiError('GMAIL_REQUEST_FAILED');
    return (await response.json()) as Record<string, unknown>;
  }
}

/** Only an explicit OAuth rejection means the grant is gone; network faults stay retryable. */
export function classify(error: unknown): GmailApiError {
  if (error instanceof GmailApiError) return error;
  const response = (error as { response?: { status?: number; data?: { error?: unknown } } } | null)?.response;
  if (response?.data?.error === 'invalid_grant' || response?.data?.error === 'unauthorized_client') {
    return new GmailApiError('GMAIL_REAUTHORIZATION_REQUIRED');
  }
  if (response?.status === 400 || response?.status === 401) {
    return new GmailApiError('GMAIL_REAUTHORIZATION_REQUIRED');
  }
  return new GmailApiError('GMAIL_UNAVAILABLE');
}
