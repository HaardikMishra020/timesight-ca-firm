import { GmailApi, GmailApiError, GmailMessageMetadata, HistoryPage, MessagePage } from '../../src/gmail/gmail-api';

export type RecordedMessage = GmailMessageMetadata & { raw: Buffer };

/**
 * A recorded-response Gmail adapter. Tests script the mailbox and failures; every call is logged
 * by name and message ID so a test can prove that raw content was never requested.
 */
export class RecordedGmail implements GmailApi {
  account = 'owner@example.test';
  historyId = '100';
  messages = new Map<string, RecordedMessage>();
  /** Message IDs the next history call reports; `null` simulates an expired cursor (HTTP 404). */
  pendingHistory: string[] | null = [];
  issueRefreshToken = true;
  refreshTokenRevoked = false;
  failures: Partial<Record<keyof GmailApi, GmailApiError[]>> = {};
  calls: string[] = [];
  revoked: string[] = [];
  private grants = 0;

  private fail(method: keyof GmailApi) {
    const next = this.failures[method]?.shift();
    if (next) throw next;
  }

  add(id: string, message: Partial<RecordedMessage> & { from: string }) {
    this.messages.set(id, {
      subject: 'Timesheet',
      internalDate: String(Date.parse('2026-12-07T12:00:00Z')),
      raw: Buffer.from(`From: ${message.from}\r\nSubject: Timesheet\r\n\r\nClient A | GST | 2h\r\n`),
      ...message,
    });
  }

  authorizationUrl(state: string, loginHint?: string) {
    const hint = loginHint ? `&login_hint=${encodeURIComponent(loginHint)}` : '';
    return `https://accounts.example.test/o/oauth2?state=${state}${hint}`;
  }

  async exchangeCode(code: string) {
    this.calls.push(`exchangeCode:${code}`);
    this.fail('exchangeCode');
    this.grants += 1;
    this.refreshTokenRevoked = false;
    return {
      accessToken: `access-${this.grants}`,
      refreshToken: this.issueRefreshToken ? `refresh-token-${this.grants}` : undefined,
    };
  }

  async accessToken(refreshToken: string) {
    this.calls.push('accessToken');
    this.fail('accessToken');
    if (this.refreshTokenRevoked) throw new GmailApiError('GMAIL_REAUTHORIZATION_REQUIRED');
    return `access-for-${refreshToken}`;
  }

  async revoke(refreshToken: string) {
    this.revoked.push(refreshToken);
  }

  async profile() {
    this.calls.push('profile');
    this.fail('profile');
    return { emailAddress: this.account, historyId: this.historyId };
  }

  async history(_token: string, startHistoryId: string): Promise<HistoryPage | null> {
    this.calls.push(`history:${startHistoryId}`);
    this.fail('history');
    if (this.pendingHistory === null) return null;
    const messageIds = this.pendingHistory;
    this.pendingHistory = [];
    return { messageIds, historyId: this.historyId };
  }

  async listMessages(_token: string, query: string): Promise<MessagePage> {
    this.calls.push(`listMessages:${query}`);
    this.fail('listMessages');
    return { messageIds: [...this.messages.keys()] };
  }

  async messageMetadata(_token: string, id: string) {
    this.calls.push(`metadata:${id}`);
    this.fail('messageMetadata');
    const message = this.messages.get(id);
    return message ? { from: message.from, subject: message.subject, internalDate: message.internalDate } : null;
  }

  async messageRaw(_token: string, id: string) {
    this.calls.push(`raw:${id}`);
    this.fail('messageRaw');
    return this.messages.get(id)?.raw ?? null;
  }
}
