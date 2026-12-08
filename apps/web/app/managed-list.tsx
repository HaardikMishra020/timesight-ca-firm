'use client';

import { useState, type ReactNode } from 'react';

/**
 * A compact Settings list: a header with counts and an Add button (the form stays hidden until
 * asked for), search, inactive items hidden by default, and a fixed-height scrolling list so the
 * page does not grow with every employee or category.
 */
export function ManagedList<T extends { id: string; active: boolean }>({
  title,
  description,
  noun,
  items,
  matches,
  renderRow,
  renderAdd,
  status,
  emptyText,
}: {
  title: string;
  description: string;
  /** Plural noun for counts and search, for example "employees". */
  noun: string;
  items: T[] | null;
  matches: (item: T, query: string) => boolean;
  renderRow: (item: T) => ReactNode;
  /** The add form; call `close` after a successful add. */
  renderAdd: (close: () => void) => ReactNode;
  status: ReactNode;
  emptyText: string;
}) {
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const active = items?.filter((item) => item.active).length ?? 0;
  const inactive = (items?.length ?? 0) - active;
  const needle = query.trim().toLowerCase();
  const shown = (items ?? []).filter((item) => (showInactive || item.active) && (!needle || matches(item, needle)));
  return (
    <section className="section managed">
      <div className="managed-head">
        <div>
          <h2>
            {title}
            {items && (
              <small>
                {active} active{inactive ? ` · ${inactive} inactive` : ''}
              </small>
            )}
          </h2>
          <p>{description}</p>
        </div>
        <button type="button" className={adding ? 'button quiet' : 'button primary'} onClick={() => setAdding(!adding)}>
          {adding ? 'Cancel' : `+ Add`}
        </button>
      </div>
      {adding && <div className="managed-add">{renderAdd(() => setAdding(false))}</div>}
      {status}
      {items === null ? null : items.length ? (
        <>
          <div className="managed-tools">
            <input
              type="search"
              aria-label={`Search ${noun}`}
              placeholder={`Search ${noun}`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {inactive > 0 && (
              <label className="check">
                <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
                Show inactive ({inactive})
              </label>
            )}
          </div>
          {shown.length ? (
            <ul className="managed-list">
              {shown.map((item) => (
                <li key={item.id} className={item.active ? '' : 'inactive'}>
                  {renderRow(item)}
                </li>
              ))}
            </ul>
          ) : (
            <p className="hint">No {noun} match.</p>
          )}
        </>
      ) : (
        <div className="empty">{emptyText}</div>
      )}
    </section>
  );
}
