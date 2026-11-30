import { useEffect, useState, type FormEvent } from 'react';
import type { Product } from '../api';
import { useApp } from '../app-context';
import { MAX_LINES } from '../cart';
import { ErrorBox } from '../ErrorBox';
import { formatCents } from '../money';

export function CatalogPage() {
  const { api, cart } = useApp();
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [products, setProducts] = useState<Product[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    api
      .listProducts(search || undefined)
      .then((r) => !cancelled && setProducts(r.data.items))
      .catch((e: unknown) => !cancelled && setError(e));
    return () => {
      cancelled = true;
    };
  }, [api, search]);

  const onSearch = (e: FormEvent) => {
    e.preventDefault();
    setSearch(query.trim());
  };
  const add = (p: Product) => setNotice(cart.add(p) ? `${p.name} added to your cart.` : `Your cart is full (${MAX_LINES} different products at most).`);

  return (
    <section>
      <h1>Catalog</h1>
      <form className="search" onSubmit={onSearch} role="search">
        <input aria-label="Search products" placeholder="Search products" value={query} maxLength={64} onChange={(e) => setQuery(e.target.value)} />
        <button type="submit">Search</button>
      </form>
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {error !== null && <ErrorBox error={error} />}
      {products === null && error === null && <p className="muted">Loading…</p>}
      {products?.length === 0 && <p className="muted">No products match "{search}".</p>}
      <ul className="grid">
        {products?.map((p) => (
          <li key={p.id} className="card">
            <h2>{p.name}</h2>
            <p className="muted">{p.description}</p>
            <p className="price">{formatCents(p.priceCents)}</p>
            <button type="button" onClick={() => add(p)}>
              Add to cart
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
