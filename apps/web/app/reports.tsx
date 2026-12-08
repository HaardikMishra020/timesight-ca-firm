'use client';

import { useCallback, useEffect, useState } from 'react';
import { SummaryPanel } from './insights';
import { API, api, failure, hours } from './lib';
import { gmailLink, TraceDetails } from './trace';

type Named = { id: string; name: string };
export type Refs = { clients: Named[]; categories: Named[]; employees: Named[] };
export type Dimension = 'client' | 'employee' | 'category';
type Overview = {
  period: { from: string; toExclusive: string; label: string | null };
  confirmedMinutes: number;
  confirmedEntries: number;
  pendingMinutes: number;
  pendingEntries: number;
  pendingEntriesMissingMinutes: number;
  previous: { confirmedMinutes: number; pendingMinutes: number };
};
type Group = {
  id: string | null;
  name: string | null;
  minutes: number;
  entry_count: number;
  pending_minutes: number;
  pending_count: number;
};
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
  source: { emailId: string; gmailMessageId: string; sourceRef: string };
};
type Entries = { nextCursor: string | null; items: EntryItem[] };
type MissingDay = { employeeId: string; employeeName: string; day: string };
type Status = 'confirmed' | 'pending' | 'all';
type TrendPoint = { bucket: string; minutes: number; pendingMinutes: number };

/** Day buckets for up to about six weeks, weeks up to about half a year, months beyond. */
function bucketFor(range: URLSearchParams) {
  const period = range.get('period');
  if (period) {
    if (period.endsWith('week') || period.endsWith('month')) return 'day';
    if (period.endsWith('quarter')) return 'week';
    return 'month';
  }
  const days = (Date.parse(range.get('toExclusive') ?? '') - Date.parse(range.get('from') ?? '')) / 86_400_000;
  return days <= 45 ? 'day' : days <= 200 ? 'week' : 'month';
}

/** Every client, employee or category with its hours in the period, searchable; zero rows included. */
function EntityList({
  dimension,
  options,
  rows,
  selected,
  select,
}: {
  dimension: Dimension;
  options: Named[];
  rows: Group[];
  selected: string;
  select: (id: string) => void;
}) {
  const [search, setSearch] = useState('');
  const totals = new Map(rows.map((row) => [row.id, row]));
  const listed = options
    .filter((option) => option.name.toLowerCase().includes(search.trim().toLowerCase()))
    .map((option) => ({ option, row: totals.get(option.id) }))
    .sort((a, b) => (b.row?.minutes ?? 0) - (a.row?.minutes ?? 0) || a.option.name.localeCompare(b.option.name));
  return (
    <section className="section entity-list">
      <label>
        Find {dimension === 'category' ? 'a category' : `an ${dimension}`.replace('an client', 'a client')}
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Type a name" />
      </label>
      <ul aria-label={`${TITLE[dimension]} list`}>
        {listed.map(({ option, row }) => (
          <li key={option.id}>
            <button
              className={option.id === selected ? 'active' : ''}
              aria-current={option.id === selected ? 'true' : undefined}
              onClick={() => select(option.id)}
            >
              <span>{option.name}</span>
              <b>{hours(row?.minutes ?? 0)} h</b>
              <small>
                {row?.entry_count ?? 0} entries{row?.pending_count ? ` · ${hours(row.pending_minutes)} h pending` : ''}
              </small>
            </button>
          </li>
        ))}
        {!listed.length && <li className="hint">No match.</li>}
      </ul>
    </section>
  );
}

const LISTS = { client: 'clients', employee: 'employees', category: 'categories' } as const;
const TITLE: Record<Dimension, string> = { client: 'Client', employee: 'Employee', category: 'Category' };
const others = (dimension: Dimension) => (['client', 'employee', 'category'] as const).filter((x) => x !== dimension);

function Breakdown({ title, groups, empty }: { title: string; groups: Group[]; empty: string }) {
  const max = Math.max(1, ...groups.map((x) => x.minutes));
  return (
    <section className="section">
      <h2>{title}</h2>
      {groups.length ? (
        <ul className="group-list static">
          {groups.map((x) => (
            <li className="group-row" key={x.id ?? 'none'}>
              <span>{x.name ?? empty}</span>
              <div className="bar" aria-hidden="true">
                <i style={{ width: `${Math.max(2, (x.minutes / max) * 100)}%` }} />
              </div>
              <b>{hours(x.minutes)} h</b>
              <small>
                {x.entry_count} entries{x.pending_count > 0 && ` · ${hours(x.pending_minutes)} h pending`}
              </small>
            </li>
          ))}
        </ul>
      ) : (
        <div className="empty">No confirmed hours in this period.</div>
      )}
    </section>
  );
}

/**
 * Detailed report for one client, employee or category (PRD 6.6): confirmed and pending hours,
 * the split by the other two dimensions, the entries with their sources, missing days for an
 * employee, and a summary. Every figure comes from the same report endpoints as the Overview.
 */
export function EntityReport({
  refs,
  range,
  rangeText,
  admin,
  selection,
  select,
}: {
  refs: Refs;
  range: Record<string, string>;
  rangeText: string;
  admin: boolean;
  selection: { dimension: Dimension; id: string };
  select: (next: { dimension: Dimension; id: string }) => void;
}) {
  const { dimension, id } = selection;
  const [overview, setOverview] = useState<Overview | null>(null);
  const [groups, setGroups] = useState<Record<string, Group[]>>({});
  const [status, setStatus] = useState<Status>('confirmed');
  const [entries, setEntries] = useState<Entries | null>(null);
  const [missing, setMissing] = useState<MissingDay[]>([]);
  const [list, setList] = useState<Group[]>([]);
  const [trend, setTrend] = useState<TrendPoint[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const options = refs[LISTS[dimension]];
  const name = options.find((x) => x.id === id)?.name;
  // The period arrives as a fresh object on every render; its query string is the stable key.
  const rangeKey = new URLSearchParams(range).toString();
  const params = useCallback(
    (extra: Record<string, string> = {}) =>
      new URLSearchParams({
        ...Object.fromEntries(new URLSearchParams(rangeKey)),
        ...(id ? { [`${dimension}Id`]: id } : {}),
        ...extra,
      }).toString(),
    [rangeKey, dimension, id],
  );

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError('');
    try {
      const [first, second] = others(dimension);
      const bucket = bucketFor(new URLSearchParams(rangeKey));
      const [o, g1, g2, e, m, t, l] = await Promise.all([
        api<Overview>(`/reports/overview?${params()}`),
        api<Group[]>(`/reports/breakdown?${params({ groupBy: first })}`),
        api<Group[]>(`/reports/breakdown?${params({ groupBy: second })}`),
        api<Entries>(`/reports/entries?${params({ status, limit: '25' })}`),
        dimension === 'employee' ? api<MissingDay[]>(`/reports/missing-days?${params()}`) : Promise.resolve([]),
        api<TrendPoint[]>(`/reports/trend?${params({ bucket })}`),
        api<Group[]>(
          `/reports/breakdown?${new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(rangeKey)), groupBy: dimension }).toString()}`,
        ),
      ]);
      setTrend(t);
      setList(l);
      setOverview(o);
      setGroups({ [first]: g1, [second]: g2 });
      setEntries(e);
      setMissing(m);
    } catch (cause) {
      setError(failure(cause, 'Could not load the report'));
    } finally {
      setLoading(false);
    }
  }, [id, dimension, params, status, rangeKey]);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function more() {
    if (!entries?.nextCursor) return;
    setLoading(true);
    try {
      const next = await api<Entries>(
        `/reports/entries?${params({ status, limit: '25', cursor: entries.nextCursor })}`,
      );
      setEntries({ nextCursor: next.nextCursor, items: [...entries.items, ...next.items] });
    } catch (cause) {
      setError(failure(cause, 'Could not load more'));
    } finally {
      setLoading(false);
    }
  }

  const change = overview
    ? overview.previous.confirmedMinutes
      ? `${Math.round(((overview.confirmedMinutes - overview.previous.confirmedMinutes) / overview.previous.confirmedMinutes) * 100)}% vs previous period`
      : overview.confirmedMinutes
        ? 'new this period'
        : 'no change'
    : '';

  return (
    <>
      <div className="filters entity-picker">
        <div className="segment" role="group" aria-label="Report on">
          {(['client', 'employee', 'category'] as const).map((key) => (
            <button
              key={key}
              className={dimension === key ? 'selected' : ''}
              aria-pressed={dimension === key}
              onClick={() => select({ dimension: key, id: refs[LISTS[key]][0]?.id ?? '' })}
            >
              {TITLE[key]}
            </button>
          ))}
        </div>
        <label>
          {TITLE[dimension]}
          <select value={id} onChange={(e) => select({ dimension, id: e.target.value })}>
            {!options.length && <option value="">None yet</option>}
            {options.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
        <p className="period-note">{rangeText}. Change the period on the Overview.</p>
      </div>
      {error && (
        <div className="alert" role="alert">
          {error} <button onClick={() => void load()}>Retry</button>
        </div>
      )}
      {!id ? (
        <div className="empty large">
          <h2>Nothing to report yet</h2>
          <p>Add {LISTS[dimension]} to see a detailed report.</p>
        </div>
      ) : (
        <>
          <EntityList
            dimension={dimension}
            options={options}
            rows={list}
            selected={id}
            select={(next) => select({ dimension, id: next })}
          />
          <h2 className="entity-title">{name}</h2>
          <section className="metrics" aria-label={`${name ?? TITLE[dimension]} hours`} aria-busy={loading}>
            <div className="metric leading">
              <span>Confirmed hours</span>
              <strong>
                {overview ? hours(overview.confirmedMinutes) : '—'}
                <small> h</small>
              </strong>
              <p>
                {overview?.confirmedEntries ?? '—'} entries · {change}
              </p>
            </div>
            <div className="metric">
              <span>Pending hours</span>
              <strong>
                {overview ? hours(overview.pendingMinutes) : '—'}
                <small> h</small>
              </strong>
              <p>{overview?.pendingEntries ?? '—'} entries awaiting review, not in confirmed totals</p>
            </div>
            <div className="metric">
              <span>Missing hours</span>
              <strong>{overview?.pendingEntriesMissingMinutes ?? '—'}</strong>
              <p>Pending entries without usable time</p>
            </div>
          </section>
          {trend.length > 1 && (
            <section className="section">
              <h2>Trend</h2>
              <div
                className="trend"
                role="img"
                aria-label={`Confirmed hours by ${bucketFor(new URLSearchParams(rangeKey))}, ${trend[0]?.bucket} to ${trend.at(-1)?.bucket}`}
              >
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
          <div className="split">
            {others(dimension).map((key) => (
              <Breakdown
                key={key}
                title={`By ${key}`}
                groups={groups[key] ?? []}
                empty={key === 'client' ? 'No client' : key === 'category' ? 'No category' : 'Unknown'}
              />
            ))}
          </div>
          <section className="section">
            <div className="section-head">
              <div>
                <h2>Entries</h2>
                <p>Newest first, with the email each line came from.</p>
              </div>
              <div className="segment" role="group" aria-label="Entry status">
                {(['confirmed', 'pending', 'all'] as const).map((x) => (
                  <button
                    className={status === x ? 'selected' : ''}
                    aria-pressed={status === x}
                    key={x}
                    onClick={() => setStatus(x)}
                  >
                    {x[0].toUpperCase() + x.slice(1)}
                  </button>
                ))}
              </div>
            </div>
            {entries === null ? (
              <p className="hint">Loading…</p>
            ) : entries.items.length ? (
              <ul className="entry-cards">
                {entries.items.map((x) => (
                  <li key={x.id} className={x.status === 'needs_review' ? 'pending' : ''}>
                    <div className="entry-line">
                      <span>
                        {x.workDate}
                        {x.workDateInferred && <small title="Dated from the email sent date"> inferred</small>}
                      </span>
                      <b>{x.minutes === null ? '— h' : `${hours(x.minutes)} h`}</b>
                    </div>
                    <p>
                      {x.description}
                      {x.status === 'needs_review' && <em className="badge">pending</em>}
                    </p>
                    <small>
                      {[
                        dimension !== 'employee' && x.employeeName,
                        dimension !== 'client' && (x.clientName ?? 'No client'),
                        dimension !== 'category' && (x.categoryName ?? 'No category'),
                      ]
                        .filter(Boolean)
                        .join(' · ')}{' '}
                      ·{' '}
                      <a href={gmailLink(x.source.gmailMessageId)} target="_blank" rel="noreferrer">
                        Email
                      </a>{' '}
                      {x.source.sourceRef}
                    </small>
                    {admin && <TraceDetails emailId={x.source.emailId} entryId={x.id} />}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="empty">No {status === 'all' ? '' : `${status} `}entries in this period.</div>
            )}
            <div className="review-actions">
              {entries?.nextCursor && (
                <button className="button outline" disabled={loading} onClick={() => void more()}>
                  Load more
                </button>
              )}
              <a className="button quiet" href={`${API}/reports/entries.csv?${params({ status })}`}>
                Export CSV
              </a>
            </div>
          </section>
          {dimension === 'employee' && (
            <section className="section">
              <h2>Missing days</h2>
              <p>
                {missing.length
                  ? `${missing.length} working day${missing.length === 1 ? '' : 's'} (Monday to Saturday) with no entries: ${missing
                      .slice(0, 20)
                      .map((x) => x.day)
                      .join(', ')}${missing.length > 20 ? ' …' : ''}`
                  : 'Entries on every working day in this period.'}
              </p>
            </section>
          )}
          <SummaryPanel params={{ scope: dimension, scopeId: id, ...range }} />
        </>
      )}
    </>
  );
}
