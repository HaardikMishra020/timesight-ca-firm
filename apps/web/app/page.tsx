'use client';

import { useCallback, useEffect, useState } from 'react';

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';
type Tab = 'overview' | 'review' | 'settings';
type Named = { id: string; name: string };
type Refs = { clients: Named[]; categories: Named[]; employees: Named[] };
type Hours = {
  confirmedMinutes: number;
  knownPendingMinutes: number;
  confirmedEntries: number;
  pendingEntriesWithMinutes: number;
  pendingEntriesMissingMinutes: number;
  unallocatedPendingEntriesAllTime: number;
};
type Group = Named & { minutes: number; entry_count: number };
type Review = {
  id: string;
  description: string;
  client_name_raw: string | null;
  client_id: string | null;
  category_id: string | null;
  minutes: number | null;
  work_date: string | null;
  source_ref: string;
  reasons: string[];
};
type Settings = { financial_year_start_month: number; timezone: string; confidence_threshold: string };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    ...init,
    credentials: 'include',
    cache: 'no-store',
    headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers },
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(typeof payload.message === 'string' ? payload.message : `Request failed (${response.status})`);
  }
  return response.json() as Promise<T>;
}
const hours = (minutes: number) => (minutes / 60).toLocaleString('en-IN', { maximumFractionDigits: 1 });
const isoDate = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
function initialPeriod() {
  const now = new Date();
  return {
    from: isoDate(new Date(now.getFullYear(), now.getMonth(), 1)),
    toExclusive: isoDate(new Date(now.getFullYear(), now.getMonth() + 1, 1)),
  };
}

export default function Page() {
  const [user, setUser] = useState<{ id: string; roles: string[] } | null>(null);
  const [checking, setChecking] = useState(true);
  const [tab, setTab] = useState<Tab>('overview');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [filters, setFilters] = useState({ ...initialPeriod(), clientId: '', employeeId: '', categoryId: '' });
  const [refs, setRefs] = useState<Refs>({ clients: [], categories: [], employees: [] });
  const [report, setReport] = useState<Hours | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [reviews, setReviews] = useState<Review[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [groupBy, setGroupBy] = useState<'client' | 'employee' | 'category'>('client');

  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const f = new URLSearchParams(Object.entries(filters).filter(([, v]) => v !== '')).toString();
      const [r, h, g, q, s] = await Promise.all([
        api<Refs>('/reference'),
        api<Hours>(`/reports/hours?${f}`),
        api<Group[]>(`/reports/breakdown?${f}&groupBy=${groupBy}`),
        api<Review[]>('/reviews?limit=100'),
        api<Settings>('/settings/firm'),
      ]);
      setRefs(r);
      setReport(h);
      setGroups(g);
      setReviews(q);
      setSettings(s);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load data');
    } finally {
      setBusy(false);
    }
  }, [filters, groupBy]);

  useEffect(() => {
    api<{ id: string; roles: string[] }>('/auth/me')
      .then(setUser)
      .catch(() => setUser(null))
      .finally(() => setChecking(false));
  }, []);
  useEffect(() => {
    if (!user) return;
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [user, load]);
  async function demo() {
    setBusy(true);
    setError('');
    try {
      await api('/auth/demo', { method: 'POST' });
      setUser(await api('/auth/me'));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Demo sign-in failed');
    } finally {
      setBusy(false);
    }
  }
  async function logout() {
    await api('/auth/logout', { method: 'POST' });
    setUser(null);
  }
  async function reviewAction(id: string, action: 'resolve' | 'discard', patch?: object) {
    await api(`/reviews/${id}/${action}`, { method: 'POST', body: patch ? JSON.stringify(patch) : undefined });
    await load();
  }
  async function createClient(name: string) {
    const created = await api<Named>('/reference/clients', { method: 'POST', body: JSON.stringify({ name }) });
    await load();
    return created.id;
  }

  if (checking)
    return (
      <main className="splash">
        <strong>
          Timesight<span>.</span>
        </strong>
        <p>Opening workspace…</p>
      </main>
    );
  if (!user)
    return (
      <main className="signin">
        <section className="signin-panel">
          <strong className="logo">
            Timesight<span>.</span>
          </strong>
          <div>
            <h1>Time, accounted for.</h1>
            <p>See the work behind every hour. Review exceptions, then explore the firm’s workload with confidence.</p>
          </div>
          <div className="signin-actions">
            <a className="button primary" href={`${API}/auth/google/start`}>
              Continue with Google
            </a>
            <button className="button light" onClick={() => void demo()} disabled={busy}>
              Explore with sample data
            </button>
            {error && (
              <p className="error" role="alert">
                {error}. Check the API and demo seed.
              </p>
            )}
          </div>
          <small>Sample data is synthetic. Google access is limited to approved accounts.</small>
        </section>
        <aside className="signin-aside">
          <div className="preview">
            <h2>Work in view</h2>
            <p>
              Client work <b>62%</b>
            </p>
            <i style={{ width: '62%' }} />
            <p>
              Compliance <b>24%</b>
            </p>
            <i style={{ width: '24%' }} />
            <p>
              Review <b>14%</b>
            </p>
            <i style={{ width: '14%' }} />
            <small>A clearer picture of every working day.</small>
          </div>
        </aside>
      </main>
    );

  const max = Math.max(1, ...groups.map((x) => x.minutes));
  return (
    <div className="shell">
      <aside className="sidebar">
        <strong className="logo">
          Timesight<span>.</span>
        </strong>
        <small>Firm workspace</small>
        <nav aria-label="Main navigation">
          {(
            [
              ['overview', 'Overview'],
              ['review', 'Review queue'],
              ['settings', 'Settings'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              className={tab === key ? 'active' : ''}
              onClick={() => setTab(key)}
              aria-current={tab === key ? 'page' : undefined}
            >
              <i />
              {label}
              {key === 'review' && reviews.length > 0 && <em>{reviews.length}</em>}
            </button>
          ))}
        </nav>
        <div className="profile">
          <span>FA</span>
          <div>
            <b>Firm admin</b>
            <small>Sample workspace</small>
          </div>
          <button onClick={() => void logout()}>Sign out</button>
        </div>
      </aside>
      <main className="main">
        <header className="topbar">
          <span>Timesight / {tab === 'review' ? 'Review queue' : tab === 'settings' ? 'Settings' : 'Overview'}</span>
          <span className="status">Synthetic data</span>
        </header>
        <div className="content">
          {error && (
            <div className="alert" role="alert">
              {error} <button onClick={() => void load()}>Retry</button>
            </div>
          )}
          {tab === 'overview' && (
            <>
              <div className="heading">
                <div>
                  <h1>Overview</h1>
                  <p>Firm hours and pending work, in one place.</p>
                </div>
                <button className="button outline" disabled={busy} onClick={() => void load()}>
                  {busy ? 'Refreshing…' : 'Refresh data'}
                </button>
              </div>
              <div className="filters">
                <label>
                  From
                  <input
                    type="date"
                    value={filters.from}
                    onChange={(e) => setFilters({ ...filters, from: e.target.value })}
                  />
                </label>
                <label>
                  To (exclusive)
                  <input
                    type="date"
                    value={filters.toExclusive}
                    onChange={(e) => setFilters({ ...filters, toExclusive: e.target.value })}
                  />
                </label>
                {(
                  [
                    ['clientId', 'Client', 'clients'],
                    ['employeeId', 'Employee', 'employees'],
                    ['categoryId', 'Category', 'categories'],
                  ] as const
                ).map(([key, label, list]) => (
                  <label key={key}>
                    {label}
                    <select value={filters[key]} onChange={(e) => setFilters({ ...filters, [key]: e.target.value })}>
                      <option value="">All {list}</option>
                      {refs[list].map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
              <section className="metrics" aria-label="Hours summary">
                <div className="metric leading">
                  <span>Confirmed hours</span>
                  <strong>
                    {report ? hours(report.confirmedMinutes) : '—'}
                    <small> h</small>
                  </strong>
                  <p>{report?.confirmedEntries ?? '—'} confirmed entries</p>
                </div>
                <div className="metric">
                  <span>Pending known hours</span>
                  <strong>
                    {report ? hours(report.knownPendingMinutes) : '—'}
                    <small> h</small>
                  </strong>
                  <p>{report?.pendingEntriesWithMinutes ?? '—'} entries await review</p>
                </div>
                <div className="metric">
                  <span>Missing hours</span>
                  <strong>{report?.pendingEntriesMissingMinutes ?? '—'}</strong>
                  <p>Pending entries without usable time</p>
                </div>
              </section>
              <section className="section">
                <div className="section-head">
                  <div>
                    <h2>Work distribution</h2>
                    <p>Confirmed hours in the selected period</p>
                  </div>
                  <div className="segment" role="group" aria-label="Group by">
                    {(['client', 'employee', 'category'] as const).map((x) => (
                      <button className={groupBy === x ? 'selected' : ''} key={x} onClick={() => setGroupBy(x)}>
                        {x[0].toUpperCase() + x.slice(1)}
                      </button>
                    ))}
                  </div>
                </div>
                {groups.length ? (
                  <div className="group-list">
                    {groups.map((x) => (
                      <div className="group-row" key={x.id}>
                        <span>{x.name}</span>
                        <div className="bar">
                          <i style={{ width: `${Math.max(2, (x.minutes / max) * 100)}%` }} />
                        </div>
                        <b>{hours(x.minutes)} h</b>
                        <small>{x.entry_count} entries</small>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="empty">No confirmed entries match these filters. Try a wider period.</div>
                )}
              </section>
              <div className="coverage">
                <strong>Coverage note</strong>
                <p>
                  {report?.unallocatedPendingEntriesAllTime ?? '—'} pending entries lack a client or date across all
                  time and may not appear in filtered totals.
                </p>
                <button onClick={() => setTab('review')}>Open review queue →</button>
              </div>
            </>
          )}
          {tab === 'review' && (
            <>
              <div className="heading">
                <div>
                  <h1>
                    Review queue <span className="count">{reviews.length}</span>
                  </h1>
                  <p>Confirm corrected entries or discard lines that should not count.</p>
                </div>
                <button className="button outline" disabled={busy} onClick={() => void load()}>
                  {busy ? 'Refreshing…' : 'Refresh queue'}
                </button>
              </div>
              <SampleForm employees={refs.employees} onAdded={load} />
              {reviews.length ? (
                <div className="review-list">
                  {reviews.map((entry) => (
                    <ReviewCard
                      key={entry.id}
                      entry={entry}
                      refs={refs}
                      act={reviewAction}
                      createClient={createClient}
                    />
                  ))}
                </div>
              ) : (
                <div className="empty large">
                  <h2>Queue is clear</h2>
                  <p>New lines needing a decision will appear here.</p>
                </div>
              )}
            </>
          )}
          {tab === 'settings' && (
            <>
              <div className="heading">
                <div>
                  <h1>Firm settings</h1>
                  <p>Reporting rules for this workspace.</p>
                </div>
              </div>
              {settings && (
                <SettingsForm
                  key={JSON.stringify(settings)}
                  settings={settings}
                  save={async (patch) => {
                    await api('/settings/firm', { method: 'PUT', body: JSON.stringify(patch) });
                    await load();
                  }}
                />
              )}
              <section className="section info">
                <h2>How entries are dated</h2>
                <p>
                  When a line has no work date, Timesight uses the email sent date in the firm timezone. The entry
                  remains marked as inferred for audit.
                </p>
              </section>
            </>
          )}
        </div>
      </main>
    </div>
  );
}

function SampleForm({ employees, onAdded }: { employees: Named[]; onAdded: () => Promise<void> }) {
  const [employeeId, setEmployeeId] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  return (
    <form
      className="sample-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setMessage('');
        try {
          const result = await api<{ entries: number; pending: number }>('/demo/messages', {
            method: 'POST',
            body: JSON.stringify({ employeeId, body }),
          });
          setMessage(`Added ${result.entries} sample entries; ${result.pending} need review.`);
          setBody('');
          await onAdded();
        } catch (cause) {
          setMessage(cause instanceof Error ? cause.message : 'Could not process sample');
        } finally {
          setBusy(false);
        }
      }}
    >
      <div>
        <h2>Try a sample timesheet</h2>
        <p>
          Local demo only. One line per entry: Client | Work description | Hours. Example: Sharma & Sons | GST filing |
          2h
        </p>
      </div>
      <div className="sample-fields">
        <label>
          Employee
          <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} required>
            <option value="">Choose employee</option>
            {employees.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Timesheet lines
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Sharma & Sons | GST filing | 2h"
            required
            rows={3}
          />
        </label>
      </div>
      <div className="sample-footer">
        <button className="button primary" disabled={busy}>
          {busy ? 'Processing…' : 'Add sample entries'}
        </button>
        {message && <span role="status">{message}</span>}
      </div>
    </form>
  );
}

function ReviewCard({
  entry,
  refs,
  act,
  createClient,
}: {
  entry: Review;
  refs: Refs;
  act: (id: string, action: 'resolve' | 'discard', patch?: object) => Promise<void>;
  createClient: (name: string) => Promise<string>;
}) {
  const [clientId, setClientId] = useState(entry.client_id ?? '');
  const [categoryId, setCategoryId] = useState(entry.category_id ?? '');
  const [minutes, setMinutes] = useState(entry.minutes?.toString() ?? '');
  const [workDate, setWorkDate] = useState(entry.work_date ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [clientName, setClientName] = useState(entry.client_name_raw ?? '');
  async function action(kind: 'resolve' | 'discard') {
    setBusy(true);
    setError('');
    try {
      if (kind === 'resolve') {
        if (
          !clientId ||
          !categoryId ||
          !workDate ||
          !Number.isInteger(Number(minutes)) ||
          Number(minutes) < 1 ||
          Number(minutes) > 960
        )
          throw new Error('Choose a client, category, valid minutes and work date');
        await act(entry.id, kind, { clientId, categoryId, minutes: Number(minutes), workDate });
      } else await act(entry.id, kind);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Action failed');
    } finally {
      setBusy(false);
    }
  }
  async function addClient() {
    setBusy(true);
    setError('');
    try {
      setClientId(await createClient(clientName));
      setShowCreate(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not create client');
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="review-card">
      <div className="review-head">
        <div>
          <h2>{entry.description}</h2>
          <p>
            From: {entry.client_name_raw || 'Unspecified client'} · Source {entry.source_ref}
          </p>
        </div>
        <div className="reasons">
          {entry.reasons.map((x) => (
            <span key={x}>{x.replaceAll('_', ' ')}</span>
          ))}
        </div>
      </div>
      <div className="review-fields">
        <label>
          Client
          <select value={clientId} onChange={(e) => setClientId(e.target.value)}>
            <option value="">Choose client</option>
            {refs.clients.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Category
          <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">Choose category</option>
            {refs.categories.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Minutes
          <input type="number" min="1" max="960" value={minutes} onChange={(e) => setMinutes(e.target.value)} />
        </label>
        <label>
          Work date
          <input type="date" value={workDate} onChange={(e) => setWorkDate(e.target.value)} />
        </label>
      </div>
      <div className="client-create">
        <button onClick={() => setShowCreate(!showCreate)}>
          {showCreate ? 'Cancel new client' : 'Create new client'}
        </button>
        {showCreate && (
          <div>
            <input
              aria-label="New client name"
              value={clientName}
              onChange={(e) => setClientName(e.target.value)}
              maxLength={200}
            />
            <button className="button outline" disabled={busy || !clientName.trim()} onClick={() => void addClient()}>
              Add client
            </button>
          </div>
        )}
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="review-actions">
        <button className="button primary" disabled={busy} onClick={() => void action('resolve')}>
          Confirm entry
        </button>
        <button className="button quiet" disabled={busy} onClick={() => void action('discard')}>
          Discard entry
        </button>
      </div>
    </article>
  );
}

function SettingsForm({ settings, save }: { settings: Settings; save: (patch: object) => Promise<void> }) {
  const [month, setMonth] = useState(settings.financial_year_start_month);
  const [timezone, setTimezone] = useState(settings.timezone);
  const [threshold, setThreshold] = useState(Number(settings.confidence_threshold));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  return (
    <form
      className="settings-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setMessage('');
        try {
          await save({ financialYearStartMonth: month, timezone, confidenceThreshold: threshold });
          setMessage('Settings saved.');
        } catch (cause) {
          setMessage(cause instanceof Error ? cause.message : 'Could not save');
        } finally {
          setBusy(false);
        }
      }}
    >
      <label>
        Firm timezone<small>Used when a line has no work date.</small>
        <input value={timezone} onChange={(e) => setTimezone(e.target.value)} required />
      </label>
      <label>
        Financial year starts<small>Used to group reporting periods.</small>
        <select value={month} onChange={(e) => setMonth(Number(e.target.value))}>
          {Array.from({ length: 12 }, (_, i) => (
            <option key={i} value={i + 1}>
              {new Date(2024, i, 1).toLocaleString('en', { month: 'long' })}
            </option>
          ))}
        </select>
      </label>
      <label>
        Auto-confirm confidence threshold<small>Lower confidence sends a line to review.</small>
        <input
          type="number"
          min="0"
          max="1"
          step="0.01"
          value={threshold}
          onChange={(e) => setThreshold(Number(e.target.value))}
        />
      </label>
      <div>
        <button className="button primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save settings'}
        </button>
        <span role="status">{message}</span>
      </div>
    </form>
  );
}
