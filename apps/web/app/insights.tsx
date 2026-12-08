'use client';

import { useCallback, useEffect, useState } from 'react';
import { errorText } from './ai-settings';
import { api, failure, hours } from './lib';

type Named = { id: string; name: string };
type QaRow = { key: string | null; label: string | null; value: number; entryCount: number };
type QaPlan = Record<string, unknown>;
type QaAnswer =
  | {
      status: 'answered' | 'no_data';
      answer: string;
      answerSource: 'ai' | 'template';
      metric: string;
      groupBy: string | null;
      filtersText: string;
      value: number | null;
      rows: QaRow[];
      entryCount: number;
      pending: { minutes: number; entries: number };
      sourceEntryIds: string[];
      sourceEntriesTruncated: boolean;
    }
  | { status: 'clarify'; field: string; message: string; options: Named[]; plan: QaPlan }
  | { status: 'unsupported'; answer: string }
  | { status: 'unavailable'; code: string };

const EXAMPLES = [
  'How many hours did each employee log this month?',
  'Hours on GST work this financial year, by client',
  'How many entries are pending review this quarter?',
];
const value = (metric: string, amount: number) => (metric === 'total_hours' ? `${hours(amount)} h` : String(amount));

function SourceIds({ ids, truncated, total }: { ids: string[]; truncated?: boolean; total?: number }) {
  if (!ids.length) return null;
  return (
    <details className="sources">
      <summary>Source entries: {truncated && total ? `${ids.length} newest of ${total}` : ids.length}</summary>
      <ul>
        {ids.map((id) => (
          <li key={id}>
            <code>{id}</code>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Ask box (PRD A-1): answer, supporting table, filters applied in words and source entry IDs. */
export function AskPanel() {
  const [question, setQuestion] = useState('');
  const [asked, setAsked] = useState('');
  const [result, setResult] = useState<QaAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function ask(text: string, extra: object = {}) {
    setBusy(true);
    setError('');
    try {
      setAsked(text);
      setResult(await api<QaAnswer>('/qa/ask', { method: 'POST', body: JSON.stringify({ question: text, ...extra }) }));
    } catch (cause) {
      setError(failure(cause, 'Could not answer'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section ask">
      <form
        className="ask-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (question.trim().length >= 3) void ask(question.trim());
        }}
      >
        <label htmlFor="question">Ask about hours</label>
        <div>
          <input
            id="question"
            value={question}
            maxLength={500}
            placeholder="How many hours did Riya spend on audits for Mehta Traders last quarter?"
            onChange={(e) => setQuestion(e.target.value)}
          />
          <button className="button primary" disabled={busy || question.trim().length < 3}>
            {busy ? 'Working…' : 'Ask'}
          </button>
        </div>
        <p className="hint">
          Answers come from the same figures as the dashboard. AI only reads the question and phrases the answer.
        </p>
        <div className="examples">
          {EXAMPLES.map((example) => (
            <button
              type="button"
              key={example}
              className="link"
              onClick={() => {
                setQuestion(example);
                void ask(example);
              }}
            >
              {example}
            </button>
          ))}
        </div>
      </form>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {result && (
        <div className="answer" aria-live="polite">
          <small className="asked">“{asked}”</small>
          {(result.status === 'answered' || result.status === 'no_data') && (
            <>
              <p className="answer-text">{result.answer}</p>
              <p className="applied">
                <b>Filters applied:</b> {result.filtersText}
              </p>
              {result.pending.entries > 0 && result.status === 'answered' && (
                <p className="hint">
                  Pending review: {hours(result.pending.minutes)} h in {result.pending.entries}{' '}
                  {result.pending.entries === 1 ? 'entry' : 'entries'}, not included above.
                </p>
              )}
              {result.rows.length > 0 && (
                <table className="entries">
                  <thead>
                    <tr>
                      <th>{result.groupBy}</th>
                      <th>{result.metric.replaceAll('_', ' ')}</th>
                      <th>Entries</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.rows.map((row) => (
                      <tr key={row.key ?? 'none'}>
                        <td>{row.label ?? `No ${result.groupBy}`}</td>
                        <td>{value(result.metric, row.value)}</td>
                        <td>{row.entryCount}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <small className="hint">
                {result.answerSource === 'ai' ? 'Worded by AI, checked against the figures.' : 'Calculated answer.'}
              </small>
              <SourceIds
                ids={result.sourceEntryIds}
                truncated={result.sourceEntriesTruncated}
                total={result.entryCount}
              />
            </>
          )}
          {result.status === 'clarify' && (
            <>
              <p className="answer-text">{result.message}</p>
              <div className="review-actions">
                {result.options.map((option) => (
                  <button
                    key={option.id}
                    className="button outline"
                    disabled={busy}
                    onClick={() => void ask(asked, { plan: result.plan, choices: { [result.field]: option.id } })}
                  >
                    {option.name}
                  </button>
                ))}
              </div>
            </>
          )}
          {result.status === 'unsupported' && <p className="answer-text">{result.answer}</p>}
          {result.status === 'unavailable' && (
            <p className="answer-text">
              Questions need a working AI connection ({errorText(result.code)}). The dashboard filters answer the same
              questions without AI.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

type Summary = {
  status: 'ok' | 'none' | 'no_data' | 'unavailable' | 'rejected';
  source?: 'cache' | 'generated';
  code?: string;
  scope: { type: string; name: string };
  period: { from: string; toInclusive: string; label: string | null };
  totals: { confirmedMinutes: number; confirmedEntries: number };
  sentences?: Array<{ text: string; entryIds: string[] }>;
  sourceEntryIds?: string[];
  generatedAt?: string;
};

/**
 * Summary of the work in view (PRD A-2) for the firm or one client, employee or category. The
 * figures beside it come from SQL; each sentence lists the entries it is based on.
 */
export function SummaryPanel({ params }: { params: Record<string, string> | null }) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const query = params ? new URLSearchParams(params).toString() : '';

  const load = useCallback(async () => {
    if (!query) return;
    setError('');
    try {
      setSummary(await api<Summary>(`/summaries?${query}`));
    } catch (cause) {
      setError(failure(cause, 'Could not load the summary'));
    }
  }, [query]);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function generate() {
    if (!params) return;
    setBusy(true);
    setError('');
    try {
      setSummary(await api<Summary>('/summaries', { method: 'POST', body: JSON.stringify(params) }));
    } catch (cause) {
      setError(failure(cause, 'Could not write the summary'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section summary">
      <div className="section-head">
        <div>
          <h2>Summary{summary ? ` of ${summary.scope.type === 'firm' ? 'the firm' : summary.scope.name}` : ''}</h2>
          <p>
            {params
              ? 'A short narrative of confirmed work in this period, with the entries behind each sentence.'
              : 'Choose just one client, employee or category (or none, for the whole firm) to summarise.'}
          </p>
        </div>
        {params && summary?.status !== 'no_data' && (
          <button className="button outline" disabled={busy} onClick={() => void generate()}>
            {busy ? 'Writing…' : summary?.status === 'ok' ? 'Refresh' : 'Write summary'}
          </button>
        )}
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {summary && params && (
        <>
          <p className="applied">
            {hours(summary.totals.confirmedMinutes)} h in {summary.totals.confirmedEntries} confirmed entries,{' '}
            {summary.period.from} to {summary.period.toInclusive}.
          </p>
          {summary.status === 'no_data' && (
            <p>No confirmed entries in this period, so there is nothing to summarise.</p>
          )}
          {summary.status === 'none' && <p className="hint">No current summary. Writing one uses the AI connection.</p>}
          {summary.status === 'unavailable' && (
            <p className="error">
              AI is not available ({errorText(summary.code ?? null)}). Figures above are unaffected.
            </p>
          )}
          {summary.status === 'rejected' && (
            <p className="error">
              The AI’s summary did not match the entries ({summary.code?.replaceAll('_', ' ').toLowerCase()}), so it was
              not shown. Try again.
            </p>
          )}
          {summary.status === 'ok' && summary.sentences && (
            <>
              <ol className="summary-text">
                {summary.sentences.map((sentence, index) => (
                  <li key={index}>
                    {sentence.text}{' '}
                    <small title={sentence.entryIds.join('\n')}>
                      [{sentence.entryIds.length} {sentence.entryIds.length === 1 ? 'entry' : 'entries'}]
                    </small>
                  </li>
                ))}
              </ol>
              <small className="hint">
                {summary.source === 'cache' ? 'Saved summary, still current.' : 'Just written.'} AI-written from
                confirmed entries; check the sources.
              </small>
              <SourceIds ids={summary.sourceEntryIds ?? []} />
            </>
          )}
        </>
      )}
    </section>
  );
}
