import { useState, type FormEvent } from 'react';
import type { Product } from '../api';
import { useApp } from '../app-context';
import { ErrorBox } from '../ErrorBox';
import { formatCents, parseDollars } from '../money';

const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function AdminPage() {
  const { api, session } = useApp();
  const [form, setForm] = useState({ id: '', name: '', description: '', price: '' });
  const [problem, setProblem] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [created, setCreated] = useState<Product | null>(null);
  const [busy, setBusy] = useState(false);

  // Hiding the page is only for convenience: the API refuses non-admins (403) anyway.
  if (!session?.isAdmin) return <p>This page is for shop admins.</p>;

  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setProblem(null);
    setError(null);
    setCreated(null);
    const priceCents = parseDollars(form.price);
    if (!ID.test(form.id) || form.id.length < 2 || form.id.length > 32) return setProblem('ID: 2–32 lowercase letters, digits and single hyphens, like "kb-03".');
    if (!form.name.trim()) return setProblem('Name is required.');
    if (priceCents === null) return setProblem('Price: a dollar amount like 12.99.');
    setBusy(true);
    try {
      const r = await api.createProduct({ id: form.id, name: form.name.trim(), description: form.description.trim(), priceCents }, session.accessToken);
      setCreated(r.data);
      setForm({ id: '', name: '', description: '', price: '' });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h1>Add a product</h1>
      <form className="form" onSubmit={(e) => void submit(e)}>
        <label>
          ID <input value={form.id} onChange={set('id')} maxLength={32} required />
        </label>
        <label>
          Name <input value={form.name} onChange={set('name')} maxLength={100} required />
        </label>
        <label>
          Description <textarea value={form.description} onChange={set('description')} maxLength={1000} />
        </label>
        <label>
          Price (USD) <input value={form.price} onChange={set('price')} inputMode="decimal" placeholder="12.99" required />
        </label>
        {problem && (
          <p className="error" role="alert">
            {problem}
          </p>
        )}
        {error !== null && <ErrorBox error={error} />}
        {created && (
          <p className="notice" role="status">
            Added {created.name} ({formatCents(created.priceCents)}).
          </p>
        )}
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Adding…' : 'Add product'}
        </button>
      </form>
    </section>
  );
}
