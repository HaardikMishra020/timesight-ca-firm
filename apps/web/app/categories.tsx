'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, failure } from './lib';
import { ManagedList } from './managed-list';

type Category = {
  id: string;
  name: string;
  description: string;
  examplePhrases: string[];
  active: boolean;
  mergedIntoId: string | null;
  entryCount: number;
};
const ERRORS: Record<string, string> = {
  NAME_TAKEN: 'A category with this name already exists.',
  CATEGORY_MERGED: 'This category was merged into another and can no longer be changed.',
  NOT_FOUND: 'This category no longer exists. Refresh the page.',
};
const message = (cause: unknown, fallback: string) => {
  const text = failure(cause, fallback);
  return ERRORS[text] ?? text;
};
/** "stat audit, bank audit" -> ["stat audit", "bank audit"], at most 50 phrases of 100 characters. */
const toPhrases = (text: string) =>
  [...new Set(text.split(/[,\n]/).map((phrase) => phrase.trim().slice(0, 100)))].filter(Boolean).slice(0, 50);

function CategoryRow({ category, save }: { category: Category; save: (patch: object) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(category.name);
  const [description, setDescription] = useState(category.description);
  const [phrases, setPhrases] = useState(category.examplePhrases.join(', '));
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
  const merged = Boolean(category.mergedIntoId);
  const meta = [
    `${category.entryCount} entries`,
    category.description !== category.name ? category.description : null,
    category.examplePhrases.length ? `phrases: ${category.examplePhrases.join(', ')}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      {editing ? (
        <form
          className="managed-edit wide"
          onSubmit={(e) => {
            e.preventDefault();
            void run({
              ...(name.trim() !== category.name ? { name: name.trim() } : {}),
              ...(description.trim() !== category.description ? { description: description.trim() } : {}),
              examplePhrases: toPhrases(phrases),
            });
          }}
        >
          <input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} />
          <input
            aria-label="Description"
            placeholder="Description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            required
            maxLength={500}
          />
          <input
            aria-label="Example phrases"
            placeholder="Example phrases, comma separated"
            value={phrases}
            onChange={(e) => setPhrases(e.target.value)}
          />
          <button className="button primary" disabled={busy}>
            Save
          </button>
          <button type="button" className="button quiet" onClick={() => setEditing(false)}>
            Cancel
          </button>
        </form>
      ) : (
        <div className="managed-row">
          <b>{category.name}</b>
          {merged && <em className="badge">merged</em>}
          {!merged && !category.active && <em className="badge">inactive</em>}
          <small title={meta}>{meta}</small>
          {!merged && (
            <span className="managed-actions">
              <button className="link" disabled={busy} onClick={() => setEditing(true)}>
                Edit
              </button>
              <button
                className="link"
                disabled={busy}
                onClick={() => {
                  if (
                    category.active &&
                    !window.confirm(
                      `Deactivate ${category.name}? It stays on existing entries but is no longer offered or matched.`,
                    )
                  )
                    return;
                  void run({ active: !category.active });
                }}
              >
                {category.active ? 'Deactivate' : 'Reactivate'}
              </button>
            </span>
          )}
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function AddCategory({ added }: { added: (name: string) => Promise<void> }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [phrases, setPhrases] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <form
      className="managed-edit wide"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError('');
        try {
          await api('/categories', {
            method: 'POST',
            body: JSON.stringify({
              name: name.trim(),
              description: description.trim() || name.trim(),
              examplePhrases: toPhrases(phrases),
            }),
          });
          await added(name.trim());
        } catch (cause) {
          setError(message(cause, 'Could not add the category'));
        } finally {
          setBusy(false);
        }
      }}
    >
      <input
        aria-label="Name"
        placeholder="Name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        required
        maxLength={120}
      />
      <input
        aria-label="Description"
        placeholder="Description (optional)"
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        maxLength={500}
      />
      <input
        aria-label="Example phrases"
        placeholder="Example phrases, comma separated (optional)"
        value={phrases}
        onChange={(e) => setPhrases(e.target.value)}
      />
      <button className="button primary" disabled={busy}>
        {busy ? 'Adding…' : 'Add category'}
      </button>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/**
 * Work categories. A new category is offered in review and reports at once, and its name and
 * example phrases are used for matching and by AI classification. Deactivating keeps history.
 */
export function CategoriesForm({ onChange }: { onChange: () => void }) {
  const [categories, setCategories] = useState<Category[] | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      setCategories(await api<Category[]>('/categories'));
    } catch (cause) {
      setError(message(cause, 'Could not load categories'));
    }
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function save(id: string, patch: object) {
    await api(`/categories/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
    await load();
    onChange();
  }

  return (
    <ManagedList
      title="Categories"
      description="Types of work entries are filed under. Example phrases help match lines such as “stat audit”."
      noun="categories"
      items={categories}
      matches={(category, query) =>
        [category.name, category.description, ...category.examplePhrases].join(' ').toLowerCase().includes(query)
      }
      renderRow={(category) => (
        <CategoryRow
          key={`${category.name}-${category.description}-${category.active}-${category.examplePhrases.join('|')}`}
          category={category}
          save={(patch) => save(category.id, patch)}
        />
      )}
      renderAdd={(close) => (
        <AddCategory
          added={async (name) => {
            setNote(`Added ${name}. It is offered in review and used for matching from now on.`);
            close();
            await load();
            onChange();
          }}
        />
      )}
      status={
        <>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {note && (
            <p className="hint" role="status">
              {note}
            </p>
          )}
        </>
      }
      emptyText="No categories yet. Use + Add to create one."
    />
  );
}
