'use client';

import { useCallback, useEffect, useState } from 'react';
import { AiBanner, AiSettings, type AiStatus } from './ai-settings';
import { CategoriesForm } from './categories';
import { EmployeesForm } from './employees';
import { AskPanel, SummaryPanel } from './insights';
import { API, api, failure, hours, isoDate } from './lib';
import { IngestionStatus, MailboxPanel } from './mailbox';
import { EntityReport, type Dimension, type Refs } from './reports';
import { gmailLink, TraceDetails } from './trace';

type Tab = 'overview' | 'reports' | 'ask' | 'review' | 'mailbox' | 'settings';
const TAB_LABELS: Record<Tab, string> = {
  overview: 'Overview',
  reports: 'Reports',
  ask: 'Ask',
  review: 'Review queue',
  mailbox: 'Mailbox',
  settings: 'Settings',
};
/** Tabs an Admin sees; the mailbox and its email trace are Admin-only in the API. */
const ADMIN_TABS = new Set<Tab>(['mailbox']);
type Named = { id: string; name: string };
type User = { id: string; roles: string[]; email: string | null; mode: 'synthetic' | 'live' };
type Period = { from: string; toExclusive: string; label: string | null };
type Overview = {
  period: Period;
  confirmedMinutes: number;
  confirmedEntries: number;
  pendingMinutes: number;
  pendingEntries: number;
  pendingEntriesMissingMinutes: number;
  previous: { confirmedMinutes: number; pendingMinutes: number };
  unallocatedPendingEntriesAllTime: number;
};
type Group = {
  id: string | null;
  name: string | null;
  minutes: number;
  entry_count: number;
  pending_minutes: number;
  pending_count: number;
};
type TrendPoint = { bucket: string; minutes: number; pendingMinutes: number };
type EntryStatus = 'confirmed' | 'pending' | 'all';
type EntryItem = {
  id: string;
  status: string;
  workDate: string;
  workDateInferred: boolean;
  minutes: number | null;
  description: string;
  clientName: string | null;
  employeeName: string;
  categoryName: string | null;
  source: { emailId: string; gmailMessageId: string; sentAt: string; sourceRef: string };
};
type Entries = { nextCursor: string | null; items: EntryItem[] };
type MissingDay = { employeeId: string; employeeName: string; day: string };
const PERIODS = [
  ['this_week', 'This week'],
  ['last_week', 'Last week'],
  ['this_month', 'This month'],
  ['last_month', 'Last month'],
  ['this_quarter', 'This quarter'],
  ['previous_quarter', 'Previous quarter'],
  ['this_financial_year', 'This financial year'],
  ['previous_financial_year', 'Previous financial year'],
  ['custom', 'Custom range'],
] as const;
type PeriodKey = (typeof PERIODS)[number][0];
/** Day buckets for short periods, weeks for a quarter, months for a year. */
function trendBucket(period: PeriodKey, from: string, toExclusive: string) {
  if (period.endsWith('week') || period.endsWith('month')) return 'day';
  if (period.endsWith('quarter')) return 'week';
  if (period.endsWith('financial_year')) return 'month';
  const days = (Date.parse(toExclusive) - Date.parse(from)) / 86_400_000;
  return days <= 45 ? 'day' : days <= 200 ? 'week' : 'month';
}
function change(current: number, previous: number) {
  if (!previous) return current ? 'new this period' : 'no change';
  const delta = Math.round(((current - previous) / previous) * 100);
  return `${delta > 0 ? '▲' : delta < 0 ? '▼' : ''} ${Math.abs(delta)}% vs previous period`;
}
type Candidate = { clientId: string; score: number; name: string | null };
type Review = {
  id: string;
  version: number;
  description: string;
  clientNameRaw: string | null;
  suggestion: {
    clientId: string | null;
    clientName: string | null;
    categoryId: string | null;
    categoryName: string | null;
    minutes: number | null;
    workDate: string | null;
    workDateInferred: boolean;
  };
  confidence: { overall: number | null; client: number | null; category: number | null; hours: number | null };
  reasons: Array<{
    code: string;
    clientCandidates: Candidate[];
    categoryCandidates: Array<{ categoryId: string; name: string | null }>;
  }>;
  sameNamePending: number;
  source: {
    emailId: string;
    gmailMessageId: string;
    sentAt: string;
    employeeName: string;
    sourceRef: string;
    attachmentFilename: string | null;
    provider: string | null;
    model: string | null;
  };
};
type Queue = { total: number; counts: Record<string, number>; items: Review[]; nextCursor: string | null };
type ReviewAct = (
  id: string,
  action: 'resolve' | 'discard' | 'accept',
  body?: object,
  bulk?: { clientNameRaw: string; clientId: string },
) => Promise<void>;
const reasonLabel = (code: string) => code.replaceAll('_', ' ');
const percent = (value: number | null) => (value === null ? '–' : `${Math.round(value * 100)}%`);
type Settings = { financial_year_start_month: number; timezone: string; confidence_threshold: string };

function initialPeriod() {
  const now = new Date();
  return {
    from: isoDate(new Date(now.getFullYear(), now.getMonth(), 1)),
    toExclusive: isoDate(new Date(now.getFullYear(), now.getMonth() + 1, 1)),
  };
}

export default function Page() {
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(true);
  const [tab, setTab] = useState<Tab>('overview');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [filters, setFilters] = useState({
    period: 'this_month' as PeriodKey,
    ...initialPeriod(),
    clientId: '',
    employeeId: '',
    categoryId: '',
  });
  const [refs, setRefs] = useState<Refs>({ clients: [], categories: [], employees: [] });
  const [report, setReport] = useState<Overview | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [trend, setTrend] = useState<TrendPoint[]>([]);
  const [entryStatus, setEntryStatus] = useState<EntryStatus>('confirmed');
  const [entries, setEntries] = useState<Entries>({ nextCursor: null, items: [] });
  const [missing, setMissing] = useState<MissingDay[]>([]);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const admin = user?.roles.includes('admin') ?? false;
  const [queue, setQueue] = useState<Queue>({ total: 0, counts: {}, items: [], nextCursor: null });
  const [reason, setReason] = useState('');
  const reviews = queue.items;
  const [settings, setSettings] = useState<Settings | null>(null);
  const [groupBy, setGroupBy] = useState<'client' | 'employee' | 'category'>('client');
  const [selection, setSelection] = useState<{ dimension: Dimension; id: string }>({ dimension: 'client', id: '' });
  const synthetic = user?.mode === 'synthetic';

  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const f = query();
      const bucket = trendBucket(filters.period, filters.from, filters.toExclusive);
      const [r, h, g, t, e, m, q, s, ai] = await Promise.all([
        api<Refs>('/reference'),
        api<Overview>(`/reports/overview?${f}`),
        api<Group[]>(`/reports/breakdown?${f}&groupBy=${groupBy}`),
        api<TrendPoint[]>(`/reports/trend?${f}&bucket=${bucket}`),
        api<Entries>(`/reports/entries?${f}&status=${entryStatus}&limit=25`),
        api<MissingDay[]>(`/reports/missing-days?${f}`),
        api<Queue>(`/reviews?limit=50${reason ? `&reason=${reason}` : ''}`),
        api<Settings>('/settings/firm'),
        admin ? api<AiStatus>('/ai/status').catch(() => null) : Promise.resolve(null),
      ]);
      setRefs(r);
      setSelection((current) =>
        current.id
          ? current
          : {
              ...current,
              id:
                r[
                  current.dimension === 'client'
                    ? 'clients'
                    : current.dimension === 'employee'
                      ? 'employees'
                      : 'categories'
                ][0]?.id ?? '',
            },
      );
      setReport(h);
      setGroups(g);
      setTrend(t);
      setEntries(e);
      setMissing(m);
      setQueue(q);
      setSettings(s);
      setAiStatus(ai);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load data');
    } finally {
      setBusy(false);
    }
    // query() reads filters, which are already a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters, groupBy, reason, entryStatus, admin]);

  useEffect(() => {
    api<User>('/auth/me')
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
      setUser(await api<User>('/auth/me'));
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
  const reviewAction: ReviewAct = async (id, action, body, bulk) => {
    await api(`/reviews/${id}/${action}`, { method: 'POST', body: JSON.stringify(body ?? {}) });
    // Resolving one spelling first teaches the alias; the bulk call then settles the other entries.
    if (bulk) await api('/reviews/bulk/client', { method: 'POST', body: JSON.stringify(bulk) });
    await load();
  };
  /** A named period goes to the API as a name, so it resolves in the firm's timezone and year. */
  /** Summary scope: the firm, or the one client, employee or category filtered on; null if several. */
  function summaryParams(): Record<string, string> | null {
    const chosen = (['client', 'employee', 'category'] as const).filter((key) => filters[`${key}Id`]);
    if (chosen.length > 1) return null;
    const range: Record<string, string> =
      filters.period === 'custom'
        ? { from: filters.from, toExclusive: filters.toExclusive }
        : { period: filters.period };
    const scope = chosen[0];
    return scope ? { scope, scopeId: filters[`${scope}Id`], ...range } : { scope: 'firm', ...range };
  }
  /** The Overview's period, shared with the detailed reports. */
  function range(): Record<string, string> {
    return filters.period === 'custom'
      ? { from: filters.from, toExclusive: filters.toExclusive }
      : { period: filters.period };
  }
  const rangeText = report
    ? `${report.period.label ? `${report.period.label}: ` : ''}${report.period.from} to ${isoDate(new Date(Date.parse(report.period.toExclusive) - 86_400_000))}`
    : 'Selected period';
  function query(extra: Record<string, string> = {}) {
    const { period, from, toExclusive, ...rest } = filters;
    const range: Record<string, string> = period === 'custom' ? { from, toExclusive } : { period };
    return new URLSearchParams({
      ...range,
      ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== '')),
      ...extra,
    }).toString();
  }
  async function moreEntries() {
    if (!entries.nextCursor) return;
    setBusy(true);
    try {
      const next = await api<Entries>(
        `/reports/entries?${query({ status: entryStatus, limit: '25', cursor: entries.nextCursor })}`,
      );
      setEntries({ nextCursor: next.nextCursor, items: [...entries.items, ...next.items] });
    } catch (cause) {
      setError(failure(cause, 'Could not load more'));
    } finally {
      setBusy(false);
    }
  }
  async function loadMore() {
    if (!queue.nextCursor) return;
    setBusy(true);
    try {
      const params = new URLSearchParams({ limit: '50', cursor: queue.nextCursor, ...(reason ? { reason } : {}) });
      const next = await api<Queue>(`/reviews?${params.toString()}`);
      setQueue({ ...next, items: [...queue.items, ...next.items] });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load more');
    } finally {
      setBusy(false);
    }
  }
  /** Deletes the source email and everything derived from it; returns a note if cleanup is still running. */
  async function deleteEmail(emailId: string) {
    const result = await api<{ cleanup: 'complete' | 'pending'; minutesRemoved: { confirmed: number } }>(
      `/emails/${emailId}`,
      { method: 'DELETE' },
    );
    await load();
    return result.cleanup === 'pending'
      ? 'Email deleted. Stored files are still being removed and will be retried automatically.'
      : '';
  }

  async function createClient(name: string) {
    const created = await api<Named>('/reference/clients', { method: 'POST', body: JSON.stringify({ name }) });
    await load();
    return created.id;
  }

  async function createCategory(name: string, description: string) {
    try {
      const created = await api<Named>('/categories', {
        method: 'POST',
        body: JSON.stringify({ name, description: description || name, examplePhrases: [] }),
      });
      await load();
      return created.id;
    } catch (cause) {
      const code = failure(cause, 'Could not create the category');
      throw new Error(code === 'NAME_TAKEN' ? 'A category with this name already exists.' : code);
    }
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
          {(Object.entries(TAB_LABELS) as Array<[Tab, string]>)
            .filter(([key]) => admin || !ADMIN_TABS.has(key))
            .map(([key, label]) => (
              <button
                key={key}
                className={tab === key ? 'active' : ''}
                onClick={() => setTab(key)}
                aria-current={tab === key ? 'page' : undefined}
              >
                <i />
                {label}
                {key === 'review' && queue.total > 0 && <em>{queue.total}</em>}
              </button>
            ))}
        </nav>
        <div className="profile">
          <span aria-hidden="true">{(user.email ?? 'U').slice(0, 2).toUpperCase()}</span>
          <div>
            <b title={user.email ?? undefined}>{user.email ?? 'Signed in'}</b>
            <small>
              {user.roles.map((role) => role[0].toUpperCase() + role.slice(1)).join(' & ')} ·{' '}
              {synthetic ? 'Sample workspace' : 'Firm workspace'}
            </small>
          </div>
          <button onClick={() => void logout()}>Sign out</button>
        </div>
      </aside>
      <main className="main">
        <header className="topbar">
          <span>Timesight / {TAB_LABELS[tab]}</span>
          <button className="topbar-signout" onClick={() => void logout()}>
            Sign out
          </button>
          {synthetic ? (
            <span
              className="status synthetic"
              title="Demo mode: sample employees, clients and timesheets. Not firm data."
            >
              Synthetic data
            </span>
          ) : (
            <span className="status live">Live data</span>
          )}
        </header>
        <div className="content">
          {error && (
            <div className="alert" role="alert">
              {error} <button onClick={() => void load()}>Retry</button>
            </div>
          )}
          {admin && <AiBanner status={aiStatus} open={() => setTab('settings')} />}
          {admin && tab !== 'mailbox' && <IngestionStatus open={() => setTab('mailbox')} />}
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
                  Period
                  <select
                    value={filters.period}
                    onChange={(e) => setFilters({ ...filters, period: e.target.value as PeriodKey })}
                  >
                    {PERIODS.map(([key, label]) => (
                      <option key={key} value={key}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                {filters.period === 'custom' && (
                  <>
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
                  </>
                )}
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
              {report && (
                <p className="period-note">
                  {report.period.label ? `${report.period.label}: ` : ''}
                  {report.period.from} to {isoDate(new Date(Date.parse(report.period.toExclusive) - 86_400_000))}
                </p>
              )}
              <section className="metrics" aria-label="Hours summary">
                <div className="metric leading">
                  <span>Confirmed hours</span>
                  <strong>
                    {report ? hours(report.confirmedMinutes) : '—'}
                    <small> h</small>
                  </strong>
                  <p>
                    {report?.confirmedEntries ?? '—'} entries ·{' '}
                    {report ? change(report.confirmedMinutes, report.previous.confirmedMinutes) : ''}
                  </p>
                </div>
                <div className="metric">
                  <span>
                    Pending hours{' '}
                    {report && report.pendingEntries > 0 && <em className="badge">{report.pendingEntries}</em>}
                  </span>
                  <strong>
                    {report ? hours(report.pendingMinutes) : '—'}
                    <small> h</small>
                  </strong>
                  <p>Not in confirmed totals until reviewed</p>
                </div>
                <div className="metric">
                  <span>Missing hours</span>
                  <strong>{report?.pendingEntriesMissingMinutes ?? '—'}</strong>
                  <p>Pending entries without usable time</p>
                </div>
              </section>
              {trend.length > 1 && (
                <section className="section">
                  <div className="section-head">
                    <div>
                      <h2>Trend</h2>
                      <p>Confirmed hours, with pending hours stacked in a lighter shade</p>
                    </div>
                  </div>
                  <div className="trend" role="img" aria-label="Hours over time">
                    {trend.map((point) => {
                      const top = Math.max(1, ...trend.map((x) => x.minutes + x.pendingMinutes));
                      return (
                        <div
                          key={point.bucket}
                          className="trend-col"
                          title={`${point.bucket}: ${hours(point.minutes)} h confirmed, ${hours(point.pendingMinutes)} h pending`}
                        >
                          <i className="pending" style={{ height: `${(point.pendingMinutes / top) * 100}%` }} />
                          <i style={{ height: `${(point.minutes / top) * 100}%` }} />
                        </div>
                      );
                    })}
                  </div>
                  <div className="trend-axis">
                    <span>{trend[0]?.bucket}</span>
                    <span>{trend.at(-1)?.bucket}</span>
                  </div>
                </section>
              )}
              <section className="section">
                <div className="section-head">
                  <div>
                    <h2>Work distribution</h2>
                    <p>Confirmed hours in the selected period. Select a row to filter everything by it.</p>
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
                      <button
                        className="group-row"
                        key={x.id ?? 'none'}
                        disabled={!x.id}
                        onClick={() => x.id && setFilters({ ...filters, [`${groupBy}Id`]: x.id })}
                      >
                        <span>{x.name ?? `No ${groupBy}`}</span>
                        <div className="bar">
                          <i style={{ width: `${Math.max(2, (x.minutes / max) * 100)}%` }} />
                        </div>
                        <b>{hours(x.minutes)} h</b>
                        <small>
                          {x.entry_count} entries
                          {x.pending_count > 0 && ` · ${hours(x.pending_minutes)} h pending`}
                        </small>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="empty">No entries match these filters. Try a wider period.</div>
                )}
              </section>
              <section className="section">
                <div className="section-head">
                  <div>
                    <h2>Entries</h2>
                    <p>The lines behind the figures above, newest first, with their source email.</p>
                  </div>
                  <div className="segment" role="group" aria-label="Entry status">
                    {(['confirmed', 'pending', 'all'] as const).map((x) => (
                      <button className={entryStatus === x ? 'selected' : ''} key={x} onClick={() => setEntryStatus(x)}>
                        {x[0].toUpperCase() + x.slice(1)}
                      </button>
                    ))}
                  </div>
                </div>
                {entries.items.length ? (
                  <table className="entries">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Employee</th>
                        <th>Client</th>
                        <th>Category</th>
                        <th>Hours</th>
                        <th>Work</th>
                        <th>Source</th>
                        {admin && <th>Trace</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {entries.items.map((x) => (
                        <tr key={x.id} className={x.status === 'needs_review' ? 'pending' : ''}>
                          <td>
                            {x.workDate}
                            {x.workDateInferred && <small title="Dated from the email sent date"> inferred</small>}
                          </td>
                          <td>{x.employeeName}</td>
                          <td>{x.clientName ?? '—'}</td>
                          <td>{x.categoryName ?? '—'}</td>
                          <td>{x.minutes === null ? '—' : hours(x.minutes)}</td>
                          <td>
                            {x.description}
                            {x.status === 'needs_review' && <em className="badge">pending</em>}
                          </td>
                          <td>
                            <a href={gmailLink(x.source.gmailMessageId)} target="_blank" rel="noreferrer">
                              Email
                            </a>
                            <small> {x.source.sourceRef}</small>
                          </td>
                          {admin && (
                            <td>
                              <TraceDetails emailId={x.source.emailId} entryId={x.id} />
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <div className="empty">No entries match these filters.</div>
                )}
                <div className="review-actions">
                  {entries.nextCursor && (
                    <button className="button outline" disabled={busy} onClick={() => void moreEntries()}>
                      Load more
                    </button>
                  )}
                  <a className="button quiet" href={`${API}/reports/entries.csv?${query({ status: entryStatus })}`}>
                    Export CSV
                  </a>
                </div>
              </section>
              <details className="section missing">
                <summary>
                  <h2>Missing days</h2>
                  <span>
                    {missing.length} working day{missing.length === 1 ? '' : 's'} (Monday to Saturday) with no entries
                    from an active employee
                  </span>
                </summary>
                {missing.length ? (
                  <ul>
                    {Object.entries(
                      missing.reduce<Record<string, string[]>>((acc, x) => {
                        (acc[x.employeeName] ??= []).push(x.day);
                        return acc;
                      }, {}),
                    ).map(([name, days]) => (
                      <li key={name}>
                        <b>{name}</b> {days.length} day{days.length === 1 ? '' : 's'}: {days.slice(0, 12).join(', ')}
                        {days.length > 12 && ' …'}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>Everyone has entries on every working day in this period.</p>
                )}
              </details>
              <SummaryPanel params={summaryParams()} />
              <div className="coverage">
                <strong>Coverage note</strong>
                <p>
                  {report?.unallocatedPendingEntriesAllTime ?? '—'} pending entries lack a client or date across all
                  time and may not appear in filtered totals.
                </p>
                <button onClick={() => setTab('review')}>Open review queue →</button>
              </div>
              {admin && <IngestionStatus compact open={() => setTab('mailbox')} />}
            </>
          )}
          {tab === 'reports' && (
            <>
              <div className="heading">
                <div>
                  <h1>Reports</h1>
                  <p>One client, employee or category in detail, with the entries behind every figure.</p>
                </div>
              </div>
              <EntityReport
                refs={refs}
                range={range()}
                rangeText={rangeText}
                admin={admin}
                selection={selection}
                select={setSelection}
              />
            </>
          )}
          {tab === 'mailbox' && admin && (
            <>
              <div className="heading">
                <div>
                  <h1>Mailbox</h1>
                  <p>The Gmail connection, ingestion health and the source trace of each email.</p>
                </div>
              </div>
              <MailboxPanel synthetic={synthetic} onChange={() => void load()} />
            </>
          )}
          {tab === 'ask' && (
            <>
              <div className="heading">
                <div>
                  <h1>Ask</h1>
                  <p>Questions about hours, answered from the same figures as the dashboard.</p>
                </div>
              </div>
              <AskPanel />
            </>
          )}
          {tab === 'review' && (
            <>
              <div className="heading">
                <div>
                  <h1>
                    Review queue <span className="count">{queue.total}</span>
                  </h1>
                  <p>Accept a suggestion, correct an entry, or discard lines that should not count.</p>
                </div>
                <button className="button outline" disabled={busy} onClick={() => void load()}>
                  {busy ? 'Refreshing…' : 'Refresh queue'}
                </button>
              </div>
              {synthetic && <SampleForm employees={refs.employees} onAdded={load} />}
              <div className="reason-filter" role="group" aria-label="Filter by reason">
                <button className={reason === '' ? 'active' : ''} onClick={() => setReason('')}>
                  All <span>{queue.total}</span>
                </button>
                {Object.entries(queue.counts)
                  .filter(([, count]) => count > 0)
                  .map(([code, count]) => (
                    <button key={code} className={reason === code ? 'active' : ''} onClick={() => setReason(code)}>
                      {reasonLabel(code)} <span>{count}</span>
                    </button>
                  ))}
              </div>
              {reviews.length ? (
                <div className="review-list">
                  {reviews.map((entry) => (
                    <ReviewCard
                      key={entry.id}
                      entry={entry}
                      refs={refs}
                      act={reviewAction}
                      createClient={createClient}
                      createCategory={createCategory}
                      deleteEmail={deleteEmail}
                    />
                  ))}
                  {queue.nextCursor && (
                    <button className="button outline" disabled={busy} onClick={() => void loadMore()}>
                      Load more
                    </button>
                  )}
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
              {admin && <EmployeesForm onChange={() => void load()} />}
              {admin && <CategoriesForm onChange={() => void load()} />}
              {user.roles.includes('admin') && (
                <MergeForm
                  refs={refs}
                  merge={async (kind, sourceId, targetId, dryRun) => {
                    const path =
                      kind === 'client' ? `/reference/clients/${sourceId}/merge` : `/categories/${sourceId}/merge`;
                    const result = await api<MergeResult>(path, {
                      method: 'POST',
                      body: JSON.stringify({ targetId, dryRun }),
                    });
                    if (!dryRun) await load();
                    return result;
                  }}
                />
              )}
              {admin && <AiSettings onChange={() => void load()} />}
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

/** Why a part scored what it did, in words a reviewer can act on. */
function confidenceNote(part: 'client' | 'category' | 'hours', score: number, entry: Review) {
  const codes = new Set(entry.reasons.map((reason) => reason.code));
  if (part === 'client') {
    if (score === 0) {
      if (!entry.clientNameRaw) return 'none written';
      return codes.has('ambiguous_client') ? 'several clients fit' : 'not a known client';
    }
    return score >= 1 ? 'exact match' : 'close or AI match';
  }
  if (part === 'category') {
    if (score === 0) return 'no category fits';
    return score >= 1 ? 'matched' : 'likely match';
  }
  if (score === 0) return entry.suggestion.minutes ? 'outside 1 min–16 h' : 'none written, or a range';
  return score >= 1 ? 'as written' : 'read by AI';
}

/**
 * The overall confidence is the lowest of the three parts, so the weakest part is highlighted:
 * it is the one to fix.
 */
function ConfidenceBreakdown({ entry }: { entry: Review }) {
  const parts = (['client', 'category', 'hours'] as const).flatMap((part) => {
    const score = entry.confidence[part];
    return score === null ? [] : [{ part, score }];
  });
  if (!parts.length) return null;
  const lowest = Math.min(...parts.map((x) => x.score));
  return (
    <p className="confidence-parts" aria-label="Confidence by part">
      {parts.map(({ part, score }) => (
        <span key={part} className={score === lowest && lowest < 1 ? 'weakest' : undefined}>
          <b>{part[0]!.toUpperCase() + part.slice(1)}</b> {percent(score)}{' '}
          <small>{confidenceNote(part, score, entry)}</small>
        </span>
      ))}
      <small className="rule">Overall is the lowest part.</small>
    </p>
  );
}

function ReviewCard({
  entry,
  refs,
  act,
  createClient,
  createCategory,
  deleteEmail,
}: {
  entry: Review;
  refs: Refs;
  act: ReviewAct;
  createClient: (name: string) => Promise<string>;
  createCategory: (name: string, description: string) => Promise<string>;
  deleteEmail: (emailId: string) => Promise<string>;
}) {
  const { suggestion } = entry;
  const [clientId, setClientId] = useState(suggestion.clientId ?? '');
  const [categoryId, setCategoryId] = useState(suggestion.categoryId ?? '');
  const [minutes, setMinutes] = useState(suggestion.minutes?.toString() ?? '');
  const [workDate, setWorkDate] = useState(suggestion.workDate ?? '');
  const [applyAll, setApplyAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [clientName, setClientName] = useState(entry.clientNameRaw ?? '');
  const [showCategory, setShowCategory] = useState(false);
  const [categoryName, setCategoryName] = useState('');
  const [categoryDescription, setCategoryDescription] = useState(entry.description.slice(0, 500));
  const complete = Boolean(suggestion.clientId && suggestion.categoryId && suggestion.minutes && suggestion.workDate);
  const candidates = entry.reasons.flatMap((reason) => reason.clientCandidates).filter((c) => c.name);
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Action failed');
    } finally {
      setBusy(false);
    }
  }
  const resolve = () =>
    run(async () => {
      const value = Number(minutes);
      if (!clientId || !categoryId || !workDate || !Number.isInteger(value) || value < 1 || value > 960)
        throw new Error('Choose a client, category, valid minutes and work date');
      const bulk = applyAll && entry.clientNameRaw ? { clientNameRaw: entry.clientNameRaw, clientId } : undefined;
      await act(
        entry.id,
        'resolve',
        { clientId, categoryId, minutes: value, workDate, expectedVersion: entry.version },
        bulk,
      );
    });
  const addClient = () =>
    run(async () => {
      setClientId(await createClient(clientName));
      setShowCreate(false);
    });
  const addCategory = () =>
    run(async () => {
      setCategoryId(await createCategory(categoryName.trim(), categoryDescription.trim()));
      setShowCategory(false);
      setCategoryName('');
    });
  return (
    <article className="review-card">
      <div className="review-head">
        <div>
          <h2>{entry.description}</h2>
          <p>
            Written as: {entry.clientNameRaw || 'Unspecified client'} · {entry.source.employeeName} ·{' '}
            {new Date(entry.source.sentAt).toLocaleDateString('en-IN')}
          </p>
          <p className="source">
            {entry.source.attachmentFilename ? `${entry.source.attachmentFilename} · ` : ''}
            {entry.source.sourceRef} · {entry.source.provider}
            {entry.source.model ? ` (${entry.source.model})` : ''} ·{' '}
            <a href={gmailLink(entry.source.gmailMessageId)} target="_blank" rel="noreferrer">
              Open email
            </a>{' '}
            ·{' '}
            <button
              className="link danger"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    'Delete this email and every entry, review and file derived from it? Report totals change at once. This cannot be undone.',
                  )
                )
                  void run(async () => {
                    const note = await deleteEmail(entry.source.emailId);
                    if (note) window.alert(note);
                  });
              }}
            >
              Delete email
            </button>
          </p>
        </div>
        <div className="reasons">
          {entry.reasons.map((x) => (
            <span key={x.code}>{reasonLabel(x.code)}</span>
          ))}
        </div>
      </div>
      <TraceDetails emailId={entry.source.emailId} entryId={entry.id} />
      <p className="suggestion">
        Suggestion: {suggestion.clientName ?? 'no client'} · {suggestion.categoryName ?? 'no category'} ·{' '}
        {suggestion.minutes ? `${hours(suggestion.minutes)} h` : 'no hours'} · {suggestion.workDate ?? 'no date'}
        {suggestion.workDateInferred ? ' (sent date)' : ''} — confidence {percent(entry.confidence.overall)}
      </p>
      <ConfidenceBreakdown entry={entry} />
      {candidates.length > 0 && (
        <div className="candidates" aria-label="Closest known clients">
          {candidates.map((candidate) => (
            <button
              key={candidate.clientId}
              className={clientId === candidate.clientId ? 'active' : ''}
              onClick={() => setClientId(candidate.clientId)}
            >
              {candidate.name} <span>{percent(candidate.score)}</span>
            </button>
          ))}
        </div>
      )}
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
      {entry.sameNamePending > 0 && (
        <label className="apply-all">
          <input type="checkbox" checked={applyAll} onChange={(e) => setApplyAll(e.target.checked)} />
          Also apply this client to {entry.sameNamePending} other pending{' '}
          {entry.sameNamePending === 1 ? 'entry' : 'entries'} written as “{entry.clientNameRaw}”
        </label>
      )}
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
      <div className="client-create">
        <button onClick={() => setShowCategory(!showCategory)}>
          {showCategory ? 'Cancel new category' : 'Create new category'}
        </button>
        {showCategory && (
          <div>
            <input
              aria-label="New category name"
              placeholder="Category name"
              value={categoryName}
              onChange={(e) => setCategoryName(e.target.value)}
              maxLength={120}
            />
            <input
              aria-label="New category description"
              placeholder="Description (optional)"
              value={categoryDescription}
              onChange={(e) => setCategoryDescription(e.target.value)}
              maxLength={500}
            />
            <button
              className="button outline"
              disabled={busy || !categoryName.trim()}
              onClick={() => void addCategory()}
            >
              Add category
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
        {complete && (
          <button
            className="button outline"
            disabled={busy}
            onClick={() => void run(() => act(entry.id, 'accept', { expectedVersion: entry.version }))}
          >
            Accept suggestion
          </button>
        )}
        <button className="button primary" disabled={busy} onClick={() => void resolve()}>
          Confirm entry
        </button>
        <button
          className="button quiet"
          disabled={busy}
          onClick={() => void run(() => act(entry.id, 'discard', { expectedVersion: entry.version }))}
        >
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

type MergeKind = 'client' | 'category';
type MergeResult = { entries: Record<string, number>; moved: number; flattened: number; dryRun: boolean };

/** Admin merge of a duplicate client or category into the record to keep; previews counts first. */
function MergeForm({
  refs,
  merge,
}: {
  refs: Refs;
  merge: (kind: MergeKind, sourceId: string, targetId: string, dryRun: boolean) => Promise<MergeResult>;
}) {
  const [kind, setKind] = useState<MergeKind>('client');
  const [sourceId, setSourceId] = useState('');
  const [targetId, setTargetId] = useState('');
  const [preview, setPreview] = useState<MergeResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const options = kind === 'client' ? refs.clients : refs.categories;
  const entryCount = (result: MergeResult) => Object.values(result.entries).reduce((sum, n) => sum + n, 0);
  const movedLabel = kind === 'client' ? 'aliases' : 'learned examples';
  async function run(dryRun: boolean) {
    setBusy(true);
    setMessage('');
    try {
      const result = await merge(kind, sourceId, targetId, dryRun);
      if (dryRun) setPreview(result);
      else {
        setPreview(null);
        setSourceId('');
        setTargetId('');
        setMessage(`Merged: ${entryCount(result)} entries and ${result.moved} ${movedLabel} moved.`);
      }
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : 'Merge failed');
    } finally {
      setBusy(false);
    }
  }
  const reset = () => {
    setPreview(null);
    setMessage('');
  };
  return (
    <section className="section merge-form">
      <h2>Merge duplicates</h2>
      <p>Entries, report totals and future matches move to the record you keep. The duplicate stays as history.</p>
      <div className="merge-fields">
        <label>
          Type
          <select
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as MergeKind);
              setSourceId('');
              setTargetId('');
              reset();
            }}
          >
            <option value="client">Client</option>
            <option value="category">Category</option>
          </select>
        </label>
        <label>
          Duplicate
          <select
            value={sourceId}
            onChange={(e) => {
              setSourceId(e.target.value);
              reset();
            }}
          >
            <option value="">Choose</option>
            {options.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Keep
          <select
            value={targetId}
            onChange={(e) => {
              setTargetId(e.target.value);
              reset();
            }}
          >
            <option value="">Choose</option>
            {options
              .filter((x) => x.id !== sourceId)
              .map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
          </select>
        </label>
      </div>
      {preview && (
        <p className="merge-preview">
          {entryCount(preview)} entries and {preview.moved} {movedLabel} will move. This cannot be undone.
        </p>
      )}
      {message && <p role="status">{message}</p>}
      <div className="review-actions">
        <button className="button outline" disabled={busy || !sourceId || !targetId} onClick={() => void run(true)}>
          Preview merge
        </button>
        <button className="button primary" disabled={busy || !preview} onClick={() => void run(false)}>
          Merge
        </button>
      </div>
    </section>
  );
}
