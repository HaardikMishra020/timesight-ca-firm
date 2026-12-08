'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, failure } from './lib';

type Employee = {
  id: string;
  name: string;
  email: string;
  active: boolean;
  entryCount: number;
  lastEmailAt: string | null;
};
const ERRORS: Record<string, string> = {
  EMAIL_TAKEN: 'Another employee already uses this address.',
  NOT_FOUND: 'This employee no longer exists. Refresh the page.',
};
const message = (cause: unknown, fallback: string) => {
  const text = failure(cause, fallback);
  return ERRORS[text] ?? text;
};

function EmployeeRow({ employee, save }: { employee: Employee; save: (patch: object) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(employee.name);
  const [email, setEmail] = useState(employee.email);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run(patch: object) {
    setBusy(true);
    setError('');
    try {
      await save(patch);
      setEditing(false);
    } catch (cause) {
      setError(message(cause, 'Could not save'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <li className={employee.active ? '' : 'inactive'}>
      {editing ? (
        <form
          className="employee-edit"
          onSubmit={(e) => {
            e.preventDefault();
            void run({
              ...(name.trim() !== employee.name ? { name: name.trim() } : {}),
              ...(email.trim().toLowerCase() !== employee.email ? { email: email.trim() } : {}),
            });
          }}
        >
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} />
          </label>
          <label>
            Email
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required maxLength={254} />
          </label>
          <div className="review-actions">
            <button
              className="button primary"
              disabled={busy || (name.trim() === employee.name && email.trim().toLowerCase() === employee.email)}
            >
              Save
            </button>
            <button type="button" className="button quiet" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="employee-line">
          <div>
            <b>{employee.name}</b> {!employee.active && <em className="badge">inactive</em>}
            <small>
              {employee.email} · {employee.entryCount} entries
              {employee.lastEmailAt
                ? ` · last email ${new Date(employee.lastEmailAt).toLocaleDateString('en-IN')}`
                : ''}
            </small>
          </div>
          <div className="row-actions">
            <button className="link" disabled={busy} onClick={() => setEditing(true)}>
              Edit
            </button>
            <button
              className="link"
              disabled={busy}
              onClick={() => {
                if (
                  employee.active &&
                  !window.confirm(
                    `Stop reading mail from ${employee.email}? Their existing entries stay in every report.`,
                  )
                )
                  return;
                void run({ active: !employee.active });
              }}
            >
              {employee.active ? 'Deactivate' : 'Reactivate'}
            </button>
          </div>
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}

/**
 * The employee list (PRD F-3). Only mail from active employees' addresses is fetched; deactivating
 * someone stops new mail from the next sync and keeps their entries.
 */
export function EmployeesForm({ onChange }: { onChange: () => void }) {
  const [employees, setEmployees] = useState<Employee[] | null>(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      setEmployees(await api<Employee[]>('/employees'));
    } catch (cause) {
      setError(message(cause, 'Could not load employees'));
    }
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function save(id: string, patch: object) {
    await api(`/employees/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
    await load();
    onChange();
  }

  return (
    <section className="section employees">
      <h2>Employees</h2>
      <p>Timesight reads timesheet mail only from these addresses. Deactivating someone keeps their entries.</p>
      <form
        className="employee-add"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          setNote('');
          try {
            await api('/employees', {
              method: 'POST',
              body: JSON.stringify({ name: name.trim(), email: email.trim() }),
            });
            setNote(`Added ${name.trim()}. Their mail is read from the next sync.`);
            setName('');
            setEmail('');
            await load();
            onChange();
          } catch (cause) {
            setError(message(cause, 'Could not add the employee'));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} />
        </label>
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required maxLength={254} />
        </label>
        <button className="button primary" disabled={busy}>
          {busy ? 'Adding…' : 'Add employee'}
        </button>
      </form>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {note && <p role="status">{note}</p>}
      {employees === null ? (
        !error && <p className="hint">Loading…</p>
      ) : employees.length ? (
        <ul className="employee-list">
          {employees.map((employee) => (
            <EmployeeRow
              key={`${employee.id}-${employee.name}-${employee.email}-${employee.active}`}
              employee={employee}
              save={(patch) => save(employee.id, patch)}
            />
          ))}
        </ul>
      ) : (
        <div className="empty">No employees yet. Add the first one above.</div>
      )}
    </section>
  );
}
