'use client';

import { useCallback, useEffect, useState } from 'react';
import { API, api, failure } from './lib';
import { TraceDetails } from './trace';

type Connection = {
  status: string;
  googleAccount?: string;
  connectedAt?: string | null;
  connectionStartAt?: string | null;
  lastSyncAt?: string | null;
};
type Health = {
  connection: { status: string; lastSyncAt?: string | null };
  jobs: {
    ready: number;
    running: number;
    done: number;
    failed: number;
    oldestReadySeconds: number | null;
    stuck: boolean;
  };
  failures: Array<{ code: string | null; count: number }>;
  emails: Record<string, number>;
};
type Cleanup = { pending: number; oldestPendingAt: string | null; errors: Record<string, number> };
type EmailRow = {
  id: string;
  gmailMessageId: string;
  sentAt: string;
  status: string;
  statusReason: string | null;
  employeeName: string;
  pendingEntries: number;
};
type EmailPage = { items: EmailRow[]; nextBefore: string | null };
const STATUSES = ['', 'queued', 'processed', 'partial', 'failed', 'ignored'] as const;
const label = (code: string) => code.replaceAll('_', ' ');
const ERRORS: Record<string, string> = {
  EMAIL_NOT_REPROCESSABLE: 'Sample (synthetic) emails cannot be reprocessed.',
  EMAIL_BUSY: 'This email is already being processed.',
  ADMIN_REQUIRED: 'Only an Admin can do this.',
};
const when = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : 'never';
const CONNECTION_TEXT: Record<string, string> = {
  connected: 'Connected. New timesheet emails are read every 10 minutes.',
  reauthorization_required: 'Google needs the mailbox to be connected again. Nothing new is being read.',
  disconnected: 'Not connected. Connect the firm’s timesheet mailbox to start reading emails.',
};

/**
 * Mailbox and ingestion health for Admins (PRD 6.1 and 6.9): the Gmail grant, sync and job state,
 * failure codes, recent emails with their source trace, and deletions still owed to storage.
 */
export function MailboxPanel({ synthetic, onChange }: { synthetic: boolean; onChange: () => void }) {
  const [connection, setConnection] = useState<Connection | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [cleanup, setCleanup] = useState<Cleanup | null>(null);
  const [status, setStatus] = useState<(typeof STATUSES)[number]>('');
  const [emails, setEmails] = useState<EmailPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const [c, h, k, e] = await Promise.all([
        api<Connection>('/gmail/connection'),
        api<Health>('/gmail/health'),
        api<Cleanup>('/emails/cleanup'),
        api<EmailPage>(`/emails?limit=25${status ? `&status=${status}` : ''}`),
      ]);
      setConnection(c);
      setHealth(h);
      setCleanup(k);
      setEmails(e);
    } catch (cause) {
      setError(failure(cause, 'Could not load mailbox status'));
    }
  }, [status]);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function run(work: () => Promise<string>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      setMessage(await work());
      await load();
      onChange();
    } catch (cause) {
      const text = failure(cause, 'Action failed');
      setError(ERRORS[text] ?? text);
    } finally {
      setBusy(false);
    }
  }
  const syncNow = () =>
    run(async () => {
      const result = await api<{ status: string; queued: number }>('/gmail/sync', { method: 'POST' });
      return result.status === 'busy'
        ? 'A sync is already running.'
        : result.status === 'not_connected' || result.status === 'reauthorization_required'
          ? 'Connect the mailbox first.'
          : `Sync finished: ${result.queued} new ${result.queued === 1 ? 'message' : 'messages'} queued.`;
    });
  const disconnect = () =>
    run(async () => {
      await api('/gmail/connection/disconnect', { method: 'POST' });
      return 'Mailbox disconnected. The sync point is kept, so reconnecting resumes where it stopped.';
    });
  const reprocess = (id: string) =>
    run(async () => {
      await api(`/emails/${id}/reprocess`, { method: 'POST' });
      return 'Queued for a new extraction run. Confirmed entries are kept.';
    });
  async function more() {
    if (!emails?.nextBefore) return;
    setBusy(true);
    try {
      const params = new URLSearchParams({ limit: '25', before: emails.nextBefore, ...(status ? { status } : {}) });
      const next = await api<EmailPage>(`/emails?${params.toString()}`);
      setEmails({ nextBefore: next.nextBefore, items: [...emails.items, ...next.items] });
    } catch (cause) {
      setError(failure(cause, 'Could not load more'));
    } finally {
      setBusy(false);
    }
  }

  const state = connection?.status ?? 'disconnected';
  return (
    <>
      {error && (
        <div className="alert" role="alert">
          {error} <button onClick={() => void load()}>Retry</button>
        </div>
      )}
      {message && (
        <p className="notice" role="status">
          {message}
        </p>
      )}
      <section className="section">
        <div className="section-head">
          <div>
            <h2>Gmail connection</h2>
            <p>{connection ? (CONNECTION_TEXT[state] ?? label(state)) : 'Checking…'}</p>
          </div>
          <span className={`state ${state}`}>{label(state)}</span>
        </div>
        {synthetic && (
          <p className="hint">
            Synthetic workspace: sample emails are fixtures. Connecting needs real Google OAuth credentials in the API
            environment.
          </p>
        )}
        {connection?.googleAccount && (
          <dl className="facts">
            <div>
              <dt>Mailbox</dt>
              <dd>{connection.googleAccount}</dd>
            </div>
            <div>
              <dt>Reading emails sent after</dt>
              <dd>{when(connection.connectionStartAt)}</dd>
            </div>
            <div>
              <dt>Last sync</dt>
              <dd>{when(connection.lastSyncAt)}</dd>
            </div>
          </dl>
        )}
        <div className="review-actions">
          {state === 'connected' ? (
            <>
              <button className="button primary" disabled={busy} onClick={() => void syncNow()}>
                {busy ? 'Working…' : 'Sync now'}
              </button>
              <button
                className="button quiet"
                disabled={busy}
                onClick={() => {
                  if (window.confirm('Disconnect the mailbox? New emails stop being read until it is connected again.'))
                    void disconnect();
                }}
              >
                Disconnect
              </button>
            </>
          ) : (
            <a className="button primary" href={`${API}/gmail/connection/start`}>
              {state === 'reauthorization_required' ? 'Reconnect mailbox' : 'Connect mailbox'}
            </a>
          )}
        </div>
      </section>

      <section className="section">
        <div className="section-head">
          <div>
            <h2>Ingestion health</h2>
            <p>Messages waiting, in progress and failed, and what has happened to each email.</p>
          </div>
          <button className="button outline" disabled={busy} onClick={() => void load()}>
            Refresh
          </button>
        </div>
        {health ? (
          <>
            {health.jobs.stuck && (
              <p className="error" role="alert">
                A message has been in progress for over 15 minutes. The worker will retry it on its next pass; if this
                stays, check that the worker is running.
              </p>
            )}
            <div className="metrics small" aria-label="Message jobs">
              {(['ready', 'running', 'failed', 'done'] as const).map((key) => (
                <div className="metric" key={key}>
                  <span>{{ ready: 'Waiting', running: 'In progress', failed: 'Failed', done: 'Read' }[key]}</span>
                  <strong>{health.jobs[key]}</strong>
                  {key === 'ready' && health.jobs.oldestReadySeconds !== null && health.jobs.ready > 0 && (
                    <p>oldest {Math.round(health.jobs.oldestReadySeconds / 60)} min</p>
                  )}
                </div>
              ))}
            </div>
            <p>
              Emails:{' '}
              {Object.entries(health.emails)
                .map(([key, count]) => `${count} ${label(key)}`)
                .join(' · ') || 'none yet'}
            </p>
            {health.failures.length > 0 && (
              <p>
                Failure reasons:{' '}
                {health.failures.map((row) => `${label(row.code ?? 'unknown')} (${row.count})`).join(', ')}
              </p>
            )}
          </>
        ) : (
          !error && <p className="hint">Loading…</p>
        )}
        {cleanup && cleanup.pending > 0 && (
          <p className="hint">
            {cleanup.pending} stored {cleanup.pending === 1 ? 'file is' : 'files are'} still being removed after email
            deletion (since {when(cleanup.oldestPendingAt)}); this retries automatically.
          </p>
        )}
      </section>

      <section className="section">
        <div className="section-head">
          <div>
            <h2>Recent emails</h2>
            <p>Newest first. Open a trace to see extraction runs, attachments and entries. Email text is not shown.</p>
          </div>
          <label className="inline">
            Status
            <select value={status} onChange={(e) => setStatus(e.target.value as (typeof STATUSES)[number])}>
              {STATUSES.map((key) => (
                <option key={key} value={key}>
                  {key ? label(key)[0]!.toUpperCase() + label(key).slice(1) : 'All'}
                </option>
              ))}
            </select>
          </label>
        </div>
        {emails === null ? (
          !error && <p className="hint">Loading…</p>
        ) : emails.items.length ? (
          <ul className="email-list">
            {emails.items.map((email) => (
              <li key={email.id}>
                <div>
                  <b>{email.employeeName}</b> <small>{when(email.sentAt)}</small>
                  <span className={`state ${email.status}`}>{label(email.status)}</span>
                  {email.statusReason && <small> {label(email.statusReason)}</small>}
                  {email.pendingEntries > 0 && <em className="badge">{email.pendingEntries} pending</em>}
                </div>
                <div className="row-actions">
                  <TraceDetails emailId={email.id} />
                  {email.status !== 'queued' && (
                    <button className="link" disabled={busy} onClick={() => void reprocess(email.id)}>
                      Reprocess
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <div className="empty">No emails{status ? ` with status ${label(status)}` : ' yet'}.</div>
        )}
        {emails?.nextBefore && (
          <button className="button outline" disabled={busy} onClick={() => void more()}>
            Load more
          </button>
        )}
      </section>
    </>
  );
}

/**
 * Ingestion health for every Admin screen (PRD D-1, F-6): a banner when Google needs the mailbox
 * reconnected, a message is stuck or emails failed, and a one-line status on the Overview.
 */
export function IngestionStatus({ open, compact }: { open: () => void; compact?: boolean }) {
  const [health, setHealth] = useState<Health | null>(null);
  useEffect(() => {
    let live = true;
    api<Health>('/gmail/health')
      .then((value) => live && setHealth(value))
      .catch(() => live && setHealth(null));
    return () => {
      live = false;
    };
  }, []);
  if (!health) return null;
  const state = health.connection.status;
  const failed = health.emails.failed ?? 0;
  const problems = [
    state === 'reauthorization_required' &&
      'Google needs the timesheet mailbox to be connected again; no new emails are being read.',
    state === 'disconnected' && 'The timesheet mailbox is not connected.',
    health.jobs.stuck && 'A message has been in progress for over 15 minutes.',
    health.jobs.failed > 0 &&
      `${health.jobs.failed} ${health.jobs.failed === 1 ? 'message' : 'messages'} could not be read.`,
    failed > 0 && `${failed} ${failed === 1 ? 'email' : 'emails'} failed processing.`,
  ].filter((text): text is string => Boolean(text));
  if (compact)
    return (
      <p className="period-note ingestion-line">
        Ingestion: {label(state)} · last sync {when(health.connection.lastSyncAt)} · {health.jobs.ready} waiting ·{' '}
        {health.jobs.failed} failed{' '}
        <button className="link" onClick={open}>
          Mailbox →
        </button>
      </p>
    );
  if (!problems.length) return null;
  return (
    <div className="alert warning" role="alert">
      {problems.join(' ')}{' '}
      <button onClick={open}>{state === 'reauthorization_required' ? 'Reconnect' : 'Open mailbox'}</button>
    </div>
  );
}
