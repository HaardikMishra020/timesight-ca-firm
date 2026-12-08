'use client';

import { useEffect, useState } from 'react';
import { api, failure } from './lib';

type EmailDetail = {
  id: string;
  gmailMessageId: string;
  sentAt: string;
  status: string;
  statusReason: string | null;
  processingVersion: number;
  employeeName: string;
  runs: Array<{
    id: string;
    runNumber: number;
    provider: string | null;
    model: string | null;
    promptVersion: string | null;
    parserVersion: string | null;
    status: string;
    errorCode: string | null;
    createdAt: string;
  }>;
  attachments: Array<{
    partId: string;
    filename: string | null;
    mimeType: string;
    sizeBytes: number;
    extractionStatus: string | null;
    lineCount: number | null;
  }>;
  corrections: Array<{ correctingEmailId: string; originalEmailId: string; workDates: string[] | null }>;
  entryCounts: Record<string, number>;
};
type HistoryRow = {
  action: string;
  actorType: 'user' | 'system';
  changedByEmail: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  createdAt: string;
};

/** Opens the source email in the firm mailbox; the message ID is Gmail's own hex ID. */
export const gmailLink = (id: string) => `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(id)}`;
const label = (code: string) => code.replaceAll('_', ' ');
const when = (iso: string) => new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

/** Loads once, when first shown; a details element keeps the trace out of the way until asked for. */
function useOnce<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!path) return;
    let live = true;
    api<T>(path)
      .then((value) => live && setData(value))
      .catch((cause) => live && setError(failure(cause, 'Could not load')));
    return () => {
      live = false;
    };
  }, [path]);
  return { data, error, loading: Boolean(path) && !data && !error };
}

/**
 * Source trace for an email: processing state, extraction runs (provider, model, prompt and parser
 * versions), attachments, corrections and what became of its entries. No email content is shown.
 */
export function EmailTrace({ emailId }: { emailId: string }) {
  const { data, error, loading } = useOnce<EmailDetail>(`/emails/${emailId}`);
  if (loading) return <p className="hint">Loading trace…</p>;
  if (error)
    return (
      <p className="error" role="alert">
        {error}
      </p>
    );
  if (!data) return null;
  return (
    <div className="trace">
      <p>
        <b>{label(data.status)}</b>
        {data.statusReason ? ` (${label(data.statusReason)})` : ''} · {data.employeeName} · sent {when(data.sentAt)} ·
        processing version {data.processingVersion} ·{' '}
        <a href={gmailLink(data.gmailMessageId)} target="_blank" rel="noreferrer">
          Open in Gmail
        </a>
      </p>
      <p>
        Entries:{' '}
        {Object.entries(data.entryCounts)
          .map(([status, count]) => `${count} ${label(status)}`)
          .join(', ') || 'none'}
      </p>
      {data.runs.length > 0 && (
        <table className="entries compact">
          <caption>Extraction runs</caption>
          <thead>
            <tr>
              <th>Run</th>
              <th>Status</th>
              <th>Read by</th>
              <th>Versions</th>
              <th>When</th>
            </tr>
          </thead>
          <tbody>
            {data.runs.map((run) => (
              <tr key={run.id}>
                <td>{run.runNumber}</td>
                <td>
                  {label(run.status)}
                  {run.errorCode ? ` (${label(run.errorCode)})` : ''}
                </td>
                <td>{run.provider ? `${run.provider}${run.model ? ` · ${run.model}` : ''}` : 'Parser only'}</td>
                <td>{[run.parserVersion, run.promptVersion].filter(Boolean).join(' · ') || '—'}</td>
                <td>{when(run.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data.attachments.length > 0 && (
        <ul className="plain">
          {data.attachments.map((file) => (
            <li key={file.partId}>
              {file.filename ?? 'Unnamed attachment'} · {file.mimeType} · {Math.ceil(file.sizeBytes / 1024)} KB ·{' '}
              {file.extractionStatus ? label(file.extractionStatus) : 'not read'}
              {file.lineCount !== null ? ` · ${file.lineCount} lines` : ''}
            </li>
          ))}
        </ul>
      )}
      {data.corrections.map((correction) => (
        <p key={`${correction.correctingEmailId}-${correction.originalEmailId}`} className="hint">
          {correction.correctingEmailId === data.id ? 'Corrects an earlier email' : 'Corrected by a later email'}
          {correction.workDates?.length ? ` for ${correction.workDates.join(', ')}` : ' (all dates)'}.
        </p>
      ))}
    </div>
  );
}

const FIELDS: Array<[string, string]> = [
  ['status', 'status'],
  ['client_id', 'client'],
  ['category_id', 'category'],
  ['minutes', 'minutes'],
  ['work_date', 'date'],
];

/** What changed in one audit step, field by field; IDs are shortened, descriptions are not shown. */
function changes(before: HistoryRow['before'], after: HistoryRow['after']) {
  const show = (value: unknown) =>
    value === null || value === undefined
      ? '—'
      : typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)
        ? value.slice(0, 8)
        : String(value);
  return FIELDS.filter(([key]) => after && key in after && show(before?.[key]) !== show(after[key])).map(
    ([key, name]) => `${name} ${show(before?.[key])} → ${show(after?.[key])}`,
  );
}

/** Audit trail for one entry: who changed it, when and what changed. */
export function EntryHistory({ entryId }: { entryId: string }) {
  const { data, error, loading } = useOnce<HistoryRow[]>(`/entries/${entryId}/history`);
  if (loading) return <p className="hint">Loading history…</p>;
  if (error)
    return (
      <p className="error" role="alert">
        {error}
      </p>
    );
  if (!data?.length) return <p className="hint">No changes recorded since extraction.</p>;
  return (
    <ol className="history">
      {data.map((row, index) => (
        <li key={index}>
          <b>{label(row.action)}</b> by {row.actorType === 'system' ? 'Timesight' : (row.changedByEmail ?? 'a user')} ·{' '}
          {when(row.createdAt)}
          {changes(row.before, row.after).length > 0 && <small> · {changes(row.before, row.after).join('; ')}</small>}
        </li>
      ))}
    </ol>
  );
}

/** A collapsed "Trace" section that loads the email trace and entry history only when opened. */
export function TraceDetails({ emailId, entryId }: { emailId: string; entryId?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="trace-details" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Trace</summary>
      {open && (
        <>
          <EmailTrace emailId={emailId} />
          {entryId && (
            <>
              <h3>Entry history</h3>
              <EntryHistory entryId={entryId} />
            </>
          )}
        </>
      )}
    </details>
  );
}
