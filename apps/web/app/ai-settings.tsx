'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, failure, isoDate } from './lib';

type Provider = { type: string; available: boolean };
type Connection = {
  id: string;
  providerType: string;
  displayName: string;
  keyLast4: string | null;
  baseUrl: string | null;
  defaultModel: string | null;
  status: string;
  lastTestedAt: string | null;
  lastTestStatus: string | null;
  lastErrorCode: string | null;
  capabilities: string[];
  usedBy: string[];
};
type Route = {
  task: string;
  connectionId: string;
  model: string;
  fallbackConnectionId: string | null;
  fallbackModel: string | null;
};
type AiConfig = {
  routingMode: 'single' | 'per_task';
  singleConnectionId: string | null;
  singleModel: string | null;
  budgetDailyUsd: number | null;
  budgetMonthlyUsd: number | null;
  hardStop: boolean;
  routes: Route[];
  tasks: string[];
};
type Price = { providerType: string; model: string; inputUsdPerMillion: number; outputUsdPerMillion: number };
type Usage = {
  task: string;
  providerType: string;
  model: string;
  connectionName: string | null;
  calls: number;
  succeeded: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  unpricedCalls: number;
};
export type AiStatus = {
  configured: boolean;
  paused: { since: string; until: string | null; reason: string | null } | null;
  budget: {
    daySpentUsd: number;
    monthSpentUsd: number;
    dailyLimitUsd: number | null;
    monthlyLimitUsd: number | null;
    hardStop: boolean;
    alert: 'none' | 'near' | 'exceeded';
  };
  brokenConnections: Array<{ id: string; displayName: string; status: string; lastErrorCode: string | null }>;
  heldEmails: Record<string, number>;
};

const ERRORS: Record<string, string> = {
  AI_AUTH_FAILED: 'The provider rejected the key',
  AI_NOT_CONFIGURED: 'no AI connection is set up yet; an Admin can add one in Settings',
  AI_PAUSED: 'AI work is paused; see Settings',
  AI_CAPABILITY_MISSING: 'the routed model lacks a needed capability',
  AI_RATE_LIMITED: 'The provider is rate limiting or out of quota',
  AI_UNAVAILABLE: 'The provider is unavailable',
  AI_TIMEOUT: 'The provider did not answer in time',
  AI_REQUEST_REJECTED: 'The model does not support structured output',
  AI_OUTPUT_INVALID: 'The model returned an unexpected answer',
  AI_PROVIDER_UNSUPPORTED: 'No adapter is installed for this provider yet',
  AI_KEY_UNAVAILABLE: 'The stored key could not be decrypted; save it again',
  AI_BUDGET_EXCEEDED: 'The AI budget is used up',
  MODEL_REQUIRED: 'Set a model to test with',
  CONNECTION_NOT_READY: 'That connection has not passed a test',
  CAPABILITY_MISSING: 'That connection lacks a capability the task needs',
  CONNECTION_IN_USE: 'Remove it from routing before deleting',
  NO_WORKING_CONNECTION: 'No routed connection is working; fix or replace the key first',
  FALLBACK_SAME_AS_PRIMARY: 'The fallback must differ from the primary',
  INVALID_BASE_URL: 'Use an https URL (http only for localhost) without credentials',
  PROVIDER_TYPE_UNKNOWN: 'Unknown provider type',
  ENCRYPTION_NOT_CONFIGURED: 'Server encryption keys are not configured, so keys cannot be stored',
};
export const errorText = (code: string | null) => (code ? (ERRORS[code] ?? code.replaceAll('_', ' ')) : '');
const usd = (value: number | null) =>
  value === null ? '–' : `$${value.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;
const taskLabel = (task: string) => task.replaceAll('_', ' ');

/** Shown to Admins on every page while AI work is paused, over budget or a routed key is broken. */
export function AiBanner({ status, open }: { status: AiStatus | null; open: () => void }) {
  if (!status) return null;
  const held = Object.values(status.heldEmails).reduce((sum, n) => sum + n, 0);
  const broken = status.brokenConnections[0];
  let message = '';
  if (status.paused) {
    const until = status.paused.until ? ` until ${new Date(status.paused.until).toLocaleTimeString()}` : '';
    message = `AI work is paused${until}: ${errorText(status.paused.reason)}.`;
  } else if (status.budget.alert === 'exceeded' && status.budget.hardStop) {
    message = 'The AI budget is used up, so AI work is stopped.';
  } else if (broken) {
    message = `${broken.displayName}: ${errorText(broken.lastErrorCode) || 'not working'}.`;
  } else if (status.budget.alert !== 'none') {
    message = `AI spend is ${status.budget.alert === 'near' ? 'near' : 'over'} the budget.`;
  }
  if (!message) return null;
  return (
    <div className="alert ai-banner" role="status">
      <span>
        {message} {held > 0 && `${held} email${held === 1 ? '' : 's'} waiting; none have failed.`}
      </span>
      <button onClick={open}>Open AI settings</button>
    </div>
  );
}

/** Admin AI provider settings (PRD 6.8): keys are entered here and shown back as the last four only. */
export function AiSettings({ onChange }: { onChange: () => void }) {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [config, setConfig] = useState<AiConfig | null>(null);
  const [prices, setPrices] = useState<Price[]>([]);
  const [usage, setUsage] = useState<Usage[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const notice = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (message) notice.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [message]);

  const load = useCallback(async () => {
    const now = new Date();
    const range = new URLSearchParams({
      from: isoDate(new Date(now.getFullYear(), now.getMonth(), 1)),
      toExclusive: isoDate(new Date(now.getFullYear(), now.getMonth() + 1, 1)),
    });
    const [p, c, s, pr, u] = await Promise.all([
      api<Provider[]>('/ai/providers'),
      api<Connection[]>('/ai/connections'),
      api<AiConfig>('/ai/settings'),
      api<Price[]>('/ai/prices'),
      api<Usage[]>(`/ai/usage?${range.toString()}`),
    ]);
    setProviders(p);
    setConnections(c);
    setConfig(s);
    setPrices(pr);
    setUsage(u);
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(
      () => void load().catch((cause) => setMessage(failure(cause, 'Could not load'))),
      0,
    );
    return () => window.clearTimeout(timer);
  }, [load]);

  async function run(work: () => Promise<string | void>) {
    setBusy(true);
    setMessage('');
    try {
      const note = await work();
      await load();
      onChange();
      if (note) setMessage(note);
    } catch (cause) {
      setMessage(errorText(failure(cause, 'Request failed')));
    } finally {
      setBusy(false);
    }
  }
  type Tested = Connection & { test: { status: string; errorCode: string | null } | null };
  const tested = (result: Tested) =>
    result.test?.status === 'failed'
      ? `${result.displayName} saved, but the test failed: ${errorText(result.test.errorCode)}.`
      : `${result.displayName} passed its test.`;
  const ready = connections.filter((c) => c.status === 'active' && c.lastTestStatus === 'passed');

  return (
    <section className="section ai-settings">
      <h2>AI providers</h2>
      <p>
        Bring your own key. Keys are encrypted, shown back only as the last four characters, and never logged. A
        connection is used only after its test passes. AI never calculates report totals.
      </p>
      {message && (
        <p className="ai-message" role="status" ref={notice}>
          {message}
        </p>
      )}

      <h3>Connections</h3>
      {connections.length ? (
        <div className="ai-table" role="table" aria-label="AI connections">
          {connections.map((c) => (
            <ConnectionRow
              key={c.id}
              connection={c}
              busy={busy}
              test={() =>
                run(async () => tested(await api<Tested>(`/ai/connections/${c.id}/test`, { method: 'POST' })))
              }
              replaceKey={(apiKey) =>
                run(async () =>
                  tested(
                    await api<Tested>(`/ai/connections/${c.id}`, { method: 'PATCH', body: JSON.stringify({ apiKey }) }),
                  ),
                )
              }
              remove={() =>
                run(async () => {
                  await api(`/ai/connections/${c.id}`, { method: 'DELETE' });
                  return `${c.displayName} deleted; its key was wiped.`;
                })
              }
            />
          ))}
        </div>
      ) : (
        <div className="empty">No connections yet. Add one below.</div>
      )}
      <AddConnection
        providers={providers}
        busy={busy}
        add={(body) =>
          run(async () => tested(await api<Tested>('/ai/connections', { method: 'POST', body: JSON.stringify(body) })))
        }
      />

      {config && (
        <Routing
          key={JSON.stringify(config)}
          config={config}
          ready={ready}
          busy={busy}
          save={(body) =>
            run(async () => {
              await api('/ai/settings', { method: 'PUT', body: JSON.stringify(body) });
              return 'Routing and budget saved.';
            })
          }
          saveRoute={(task, body) =>
            run(async () => {
              if (body) await api(`/ai/routes/${task}`, { method: 'PUT', body: JSON.stringify(body) });
              else await api(`/ai/routes/${task}`, { method: 'DELETE' });
              return `Route for ${taskLabel(task)} ${body ? 'saved' : 'removed'}.`;
            })
          }
        />
      )}

      <Prices
        prices={prices}
        busy={busy}
        save={(body) =>
          run(async () => {
            await api('/ai/prices', { method: 'PUT', body: JSON.stringify(body) });
          })
        }
        remove={(price) =>
          run(async () => {
            await api(`/ai/prices/${encodeURIComponent(price.providerType)}/${encodeURIComponent(price.model)}`, {
              method: 'DELETE',
            });
          })
        }
      />

      <h3>Usage this month</h3>
      {usage.length ? (
        <table className="ai-usage">
          <thead>
            <tr>
              <th>Task</th>
              <th>Connection</th>
              <th>Model</th>
              <th>Calls</th>
              <th>Failed</th>
              <th>Tokens in / out</th>
              <th>Est. cost</th>
            </tr>
          </thead>
          <tbody>
            {usage.map((row) => (
              <tr key={`${row.task}-${row.providerType}-${row.model}-${row.connectionName}`}>
                <td>{taskLabel(row.task)}</td>
                <td>{row.connectionName ?? row.providerType}</td>
                <td>{row.model}</td>
                <td>{row.calls}</td>
                <td>{row.failed}</td>
                <td>
                  {row.inputTokens.toLocaleString()} / {row.outputTokens.toLocaleString()}
                </td>
                <td>
                  {usd(row.estimatedCostUsd)}
                  {row.unpricedCalls > 0 && <small> ({row.unpricedCalls} unpriced)</small>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="empty">No AI calls this month.</div>
      )}
    </section>
  );
}

function ConnectionRow({
  connection: c,
  busy,
  test,
  replaceKey,
  remove,
}: {
  connection: Connection;
  busy: boolean;
  test: () => Promise<void>;
  replaceKey: (apiKey: string) => Promise<void>;
  remove: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState('');
  return (
    <div className="ai-row" role="row">
      <div>
        <b>{c.displayName}</b>
        <small>
          {c.providerType}
          {c.defaultModel && ` · ${c.defaultModel}`}
          {c.keyLast4 && ` · key ••••${c.keyLast4}`}
          {c.usedBy.length > 0 && ` · used for ${c.usedBy.map(taskLabel).join(', ')}`}
        </small>
      </div>
      <div>
        <span className={`pill ${c.status === 'active' ? 'ok' : 'bad'}`}>{c.status}</span>
        {c.lastTestStatus === 'failed' && <small className="error">{errorText(c.lastErrorCode)}</small>}
      </div>
      <div className="review-actions">
        <button className="button outline" disabled={busy} onClick={() => void test()}>
          Test
        </button>
        <button className="button quiet" disabled={busy} onClick={() => setEditing(!editing)}>
          Replace key
        </button>
        <button
          className="link danger"
          disabled={busy}
          onClick={() => {
            if (window.confirm(`Delete ${c.displayName}? Its stored key is wiped; usage history is kept.`))
              void remove();
          }}
        >
          Delete
        </button>
      </div>
      {editing && (
        <form
          className="ai-inline"
          onSubmit={(e) => {
            e.preventDefault();
            void replaceKey(key).then(() => {
              setKey('');
              setEditing(false);
            });
          }}
        >
          <input
            type="password"
            autoComplete="off"
            placeholder="New API key"
            aria-label="New API key"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            required
            minLength={8}
          />
          <button className="button primary" disabled={busy}>
            Save and test
          </button>
        </form>
      )}
    </div>
  );
}

function AddConnection({
  providers,
  busy,
  add,
}: {
  providers: Provider[];
  busy: boolean;
  add: (body: object) => Promise<void>;
}) {
  const [providerType, setProviderType] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [defaultModel, setDefaultModel] = useState('');
  const available = providers.some((p) => p.available);
  return (
    <form
      className="ai-form"
      onSubmit={(e) => {
        e.preventDefault();
        void add({
          providerType,
          displayName,
          ...(apiKey ? { apiKey } : {}),
          ...(baseUrl ? { baseUrl } : {}),
          ...(defaultModel ? { defaultModel } : {}),
        }).then(() => setApiKey(''));
      }}
    >
      <h3>Add a connection</h3>
      {!available && (
        <p className="hint">
          No provider adapter is installed in this build yet, so a new connection will be saved but its test will fail.
        </p>
      )}
      <div className="ai-fields">
        <label>
          Provider
          <select value={providerType} onChange={(e) => setProviderType(e.target.value)} required>
            <option value="">Choose</option>
            {providers.map((p) => (
              <option key={p.type} value={p.type}>
                {p.type.replaceAll('_', ' ')}
                {p.available ? '' : ' (adapter not installed)'}
              </option>
            ))}
          </select>
        </label>
        <label>
          Name
          <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} required maxLength={120} />
        </label>
        <label>
          API key
          <input
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            minLength={8}
          />
        </label>
        <label>
          Model
          <input value={defaultModel} onChange={(e) => setDefaultModel(e.target.value)} maxLength={200} />
        </label>
        <label>
          Base URL
          <input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https:// (optional)"
            inputMode="url"
          />
        </label>
      </div>
      <button className="button primary" disabled={busy}>
        Save and test
      </button>
    </form>
  );
}

function Routing({
  config,
  ready,
  busy,
  save,
  saveRoute,
}: {
  config: AiConfig;
  ready: Connection[];
  busy: boolean;
  save: (body: object) => Promise<void>;
  saveRoute: (task: string, body: object | null) => Promise<void>;
}) {
  const [mode, setMode] = useState(config.routingMode);
  const [single, setSingle] = useState(config.singleConnectionId ?? '');
  const [singleModel, setSingleModel] = useState(config.singleModel ?? '');
  const [daily, setDaily] = useState(config.budgetDailyUsd?.toString() ?? '');
  const [monthly, setMonthly] = useState(config.budgetMonthlyUsd?.toString() ?? '');
  const [hardStop, setHardStop] = useState(config.hardStop);
  const money = (value: string) => (value === '' ? null : Number(value));
  return (
    <>
      <form
        className="ai-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save({
            routingMode: mode,
            singleConnectionId: mode === 'single' && single ? single : null,
            singleModel: mode === 'single' && singleModel ? singleModel : null,
            budgetDailyUsd: money(daily),
            budgetMonthlyUsd: money(monthly),
            hardStop,
          });
        }}
      >
        <h3>Routing and budget</h3>
        <div className="segment" role="radiogroup" aria-label="Routing mode">
          {(
            [
              ['single', 'One connection for everything'],
              ['per_task', 'Choose per task'],
            ] as const
          ).map(([value, label]) => (
            <button
              type="button"
              key={value}
              role="radio"
              aria-checked={mode === value}
              className={mode === value ? 'selected' : ''}
              onClick={() => setMode(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="ai-fields">
          {mode === 'single' && (
            <>
              <label>
                Connection
                <select value={single} onChange={(e) => setSingle(e.target.value)}>
                  <option value="">None</option>
                  {ready.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.displayName}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Model override
                <input value={singleModel} onChange={(e) => setSingleModel(e.target.value)} />
              </label>
            </>
          )}
          <label>
            Daily budget (USD)
            <input type="number" min="0" step="0.01" value={daily} onChange={(e) => setDaily(e.target.value)} />
          </label>
          <label>
            Monthly budget (USD)
            <input type="number" min="0" step="0.01" value={monthly} onChange={(e) => setMonthly(e.target.value)} />
          </label>
          <label className="check">
            <input type="checkbox" checked={hardStop} onChange={(e) => setHardStop(e.target.checked)} />
            Stop AI work when the budget is used up (emails wait instead of failing)
          </label>
        </div>
        <button className="button primary" disabled={busy}>
          Save routing and budget
        </button>
      </form>
      {mode === 'per_task' && config.routingMode === 'per_task' && (
        <div className="ai-form">
          <h3>Per-task routes</h3>
          {config.tasks.map((task) => (
            <RouteForm
              key={task}
              task={task}
              route={config.routes.find((r) => r.task === task)}
              ready={ready}
              busy={busy}
              save={(body) => saveRoute(task, body)}
            />
          ))}
        </div>
      )}
      {mode === 'per_task' && config.routingMode !== 'per_task' && (
        <p className="hint">Save the routing mode first, then choose a connection for each task.</p>
      )}
    </>
  );
}

function RouteForm({
  task,
  route,
  ready,
  busy,
  save,
}: {
  task: string;
  route: Route | undefined;
  ready: Connection[];
  busy: boolean;
  save: (body: object | null) => Promise<void>;
}) {
  const [connectionId, setConnectionId] = useState(route?.connectionId ?? '');
  const [model, setModel] = useState(route?.model ?? '');
  const [fallbackConnectionId, setFallback] = useState(route?.fallbackConnectionId ?? '');
  const [fallbackModel, setFallbackModel] = useState(route?.fallbackModel ?? '');
  const options = ready.map((c) => (
    <option key={c.id} value={c.id}>
      {c.displayName}
    </option>
  ));
  return (
    <form
      className="ai-route"
      onSubmit={(e) => {
        e.preventDefault();
        void save({
          connectionId,
          model,
          fallbackConnectionId: fallbackConnectionId || null,
          fallbackModel: fallbackModel || null,
        });
      }}
    >
      <b>{taskLabel(task)}</b>
      <select
        aria-label={`${task} connection`}
        value={connectionId}
        onChange={(e) => setConnectionId(e.target.value)}
        required
      >
        <option value="">Connection</option>
        {options}
      </select>
      <input
        aria-label={`${task} model`}
        placeholder="Model"
        value={model}
        onChange={(e) => setModel(e.target.value)}
        required
      />
      <select
        aria-label={`${task} fallback`}
        value={fallbackConnectionId}
        onChange={(e) => setFallback(e.target.value)}
      >
        <option value="">No fallback</option>
        {options}
      </select>
      <input
        aria-label={`${task} fallback model`}
        placeholder="Fallback model"
        value={fallbackModel}
        onChange={(e) => setFallbackModel(e.target.value)}
      />
      <button className="button outline" disabled={busy}>
        Save
      </button>
      {route && (
        <button type="button" className="link danger" disabled={busy} onClick={() => void save(null)}>
          Remove
        </button>
      )}
    </form>
  );
}

function Prices({
  prices,
  busy,
  save,
  remove,
}: {
  prices: Price[];
  busy: boolean;
  save: (body: Price) => Promise<void>;
  remove: (price: Price) => Promise<void>;
}) {
  const [draft, setDraft] = useState({ providerType: '', model: '', input: '', output: '' });
  return (
    <div className="ai-form">
      <h3>Model prices</h3>
      <p className="hint">Used to estimate cost when the provider does not report it. Prices are per million tokens.</p>
      {prices.map((p) => (
        <div className="ai-price" key={`${p.providerType}/${p.model}`}>
          <span>
            {p.providerType} · {p.model}
          </span>
          <span>
            in {usd(p.inputUsdPerMillion)} · out {usd(p.outputUsdPerMillion)}
          </span>
          <button className="link danger" disabled={busy} onClick={() => void remove(p)}>
            Remove
          </button>
        </div>
      ))}
      <form
        className="ai-route"
        onSubmit={(e) => {
          e.preventDefault();
          void save({
            providerType: draft.providerType,
            model: draft.model,
            inputUsdPerMillion: Number(draft.input),
            outputUsdPerMillion: Number(draft.output),
          }).then(() => setDraft({ providerType: '', model: '', input: '', output: '' }));
        }}
      >
        <input
          aria-label="Price provider"
          placeholder="Provider"
          value={draft.providerType}
          onChange={(e) => setDraft({ ...draft, providerType: e.target.value })}
          required
        />
        <input
          aria-label="Price model"
          placeholder="Model"
          value={draft.model}
          onChange={(e) => setDraft({ ...draft, model: e.target.value })}
          required
        />
        <input
          aria-label="Input price per million"
          type="number"
          min="0"
          step="0.0001"
          placeholder="Input $/M"
          value={draft.input}
          onChange={(e) => setDraft({ ...draft, input: e.target.value })}
          required
        />
        <input
          aria-label="Output price per million"
          type="number"
          min="0"
          step="0.0001"
          placeholder="Output $/M"
          value={draft.output}
          onChange={(e) => setDraft({ ...draft, output: e.target.value })}
          required
        />
        <button className="button outline" disabled={busy}>
          Save price
        </button>
      </form>
    </div>
  );
}
