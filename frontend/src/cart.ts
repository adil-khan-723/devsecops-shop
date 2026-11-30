// The cart, kept in localStorage (it survives a reload; it's not a secret).
// Prices here are only for display: the orders service takes prices from the
// products service, never from the browser.

import type { Product } from './api';

export interface CartLine {
  productId: string;
  name: string;
  priceCents: number;
  quantity: number;
}

export const MAX_LINES = 20; // the API accepts at most 20 lines per order
export const MAX_QUANTITY = 99;
const KEY = 'shop.cart';

export interface Cart {
  lines(): CartLine[];
  count(): number;
  totalCents(): number;
  /** false if the cart already has MAX_LINES different products */
  add(p: Pick<Product, 'id' | 'name' | 'priceCents'>): boolean;
  setQuantity(productId: string, quantity: number): void;
  remove(productId: string): void;
  clear(): void;
  subscribe(listener: () => void): () => void;
}

export function createCart(storage: Storage = window.localStorage): Cart {
  let lines = load(storage);
  const listeners = new Set<() => void>();
  const save = (next: CartLine[]) => {
    lines = next; // a new array each time, so React sees the change
    storage.setItem(KEY, JSON.stringify(lines));
    listeners.forEach((l) => l());
  };
  const clamp = (q: number) => Math.min(MAX_QUANTITY, Math.max(1, Math.trunc(q)));

  return {
    lines: () => lines,
    count: () => lines.reduce((n, l) => n + l.quantity, 0),
    totalCents: () => lines.reduce((n, l) => n + l.priceCents * l.quantity, 0),
    add(p) {
      const existing = lines.find((l) => l.productId === p.id);
      if (existing) {
        save(lines.map((l) => (l === existing ? { ...l, quantity: clamp(l.quantity + 1) } : l)));
        return true;
      }
      if (lines.length >= MAX_LINES) return false;
      save([...lines, { productId: p.id, name: p.name, priceCents: p.priceCents, quantity: 1 }]);
      return true;
    },
    setQuantity(productId, quantity) {
      if (!Number.isFinite(quantity)) return;
      save(lines.map((l) => (l.productId === productId ? { ...l, quantity: clamp(quantity) } : l)));
    },
    remove: (productId) => save(lines.filter((l) => l.productId !== productId)),
    clear: () => save([]),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Whatever is in storage is untrusted (old versions, manual edits): keep only well-formed lines. */
function load(storage: Storage): CartLine[] {
  try {
    const raw: unknown = JSON.parse(storage.getItem(KEY) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (l): l is CartLine =>
          typeof l === 'object' && l !== null &&
          typeof l.productId === 'string' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(l.productId) &&
          typeof l.name === 'string' &&
          Number.isInteger(l.priceCents) && l.priceCents > 0 &&
          Number.isInteger(l.quantity) && l.quantity >= 1 && l.quantity <= MAX_QUANTITY,
      )
      .slice(0, MAX_LINES)
      .map((l) => ({ productId: l.productId, name: l.name, priceCents: l.priceCents, quantity: l.quantity }));
  } catch {
    return [];
  }
}

// --- the Idempotency-Key for checkout ---------------------------------------
//
// One key per attempt to buy THIS cart. If the request got no answer at all
// (network error), the next try re-sends the SAME key: the server either
// finishes it or returns the stored result, and never charges twice. Once the
// server has answered (paid, declined, failed), that order exists, so a new
// try needs a NEW key. A changed cart is a different order: new key too.

const CHECKOUT_KEY = 'shop.checkout';

export function cartFingerprint(lines: CartLine[]): string {
  return lines.map((l) => `${l.productId}x${l.quantity}`).join(',');
}

export function checkoutKey(
  lines: CartLine[],
  storage: Storage = window.sessionStorage,
  newKey: () => string = () => crypto.randomUUID(),
): string {
  const fingerprint = cartFingerprint(lines);
  try {
    const saved: unknown = JSON.parse(storage.getItem(CHECKOUT_KEY) ?? 'null');
    if (typeof saved === 'object' && saved !== null && (saved as { fingerprint?: unknown }).fingerprint === fingerprint) {
      const key = (saved as { key?: unknown }).key;
      if (typeof key === 'string') return key;
    }
  } catch {
    // ignore: make a new key
  }
  const key = newKey();
  storage.setItem(CHECKOUT_KEY, JSON.stringify({ fingerprint, key }));
  return key;
}

export function forgetCheckoutKey(storage: Storage = window.sessionStorage): void {
  storage.removeItem(CHECKOUT_KEY);
}
