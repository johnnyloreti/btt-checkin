// shop.js — gear on the tab (§15.14): what the kiosk shop shows, and
// whether a size is left.
//
// The products, sizes and prices are in shop-items.json (committed, like
// tab-items.json). Stock is the one thing read live, because it changes
// between deploys: GHL tracks it per size (per price). A size reads sold out
// when GHL tracks it, does not allow selling past zero, and has nothing left
// once the kiosk's own sales are taken off.
//
// "The kiosk's own sales": a tab invoice may or may not lower GHL's count
// (not verified), so purchases recorded here since the price was last
// changed in GHL are subtracted. If GHL does lower the count, that change
// moves the price's updatedAt past those purchases and they stop counting.
// Either way an error leans towards "sold out", which sends a member to the
// desk, never towards selling a gi that is not on the shelf.
//
// A stock read that fails (no scope yet, GHL down) shows every size. The
// staff review before the charge is still there.

import { formatCents } from './tab.js';

export const STOCK_TTL_MS = 5 * 60_000;     // the shop screen
export const BUY_STOCK_TTL_MS = 60_000;     // just before a purchase
const FAIL_TTL_MS = 60_000;                 // a failed read is retried after a minute

const cache = new Map(); // productId → { at, ok, prices: Map, error }
let lastRead = null;     // { at, ok, error } for /health

export function resetShopStock() {
  cache.clear();
  lastRead = null;
}

/** SHOP_STOCK = "off" shows every size without asking GHL. */
export function shopStockEnabled(env = {}) {
  return String(env.SHOP_STOCK ?? '').trim().toLowerCase() !== 'off';
}

/** What /health says about stock. */
export function shopStockStatus(env = {}) {
  if (!shopStockEnabled(env)) return 'off';
  if (!lastRead) return 'not read yet';
  return lastRead.ok ? 'live' : `unreadable: ${lastRead.error}`;
}

async function readProduct(env, deps, productId, nowMs, maxAge) {
  const hit = cache.get(productId);
  if (hit && nowMs - hit.at < (hit.ok ? maxAge : Math.min(maxAge, FAIL_TTL_MS))) return hit;
  let entry;
  try {
    if (!deps || typeof deps.listPrices !== 'function') throw new Error('no price reader');
    const rows = await deps.listPrices(env, productId);
    const prices = new Map();
    for (const r of Array.isArray(rows) ? rows : []) {
      const id = r && (r._id || r.id);
      if (!id) continue;
      prices.set(String(id), {
        track: r.trackInventory === true,
        available: Number(r.availableQuantity),
        allowOut: r.allowOutOfStockPurchases === true,
        updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
      });
    }
    entry = { at: nowMs, ok: true, prices };
  } catch (e) {
    entry = { at: nowMs, ok: false, error: String((e && e.message) || e).slice(0, 160) };
  }
  cache.set(productId, entry);
  lastRead = { at: nowMs, ok: entry.ok, error: entry.error || null };
  return entry;
}

/** Purchases recorded here, per price, after that price was last changed in GHL. */
async function soldHere(env, productId, stock) {
  const since = [...stock.prices.values()].map((p) => p.updatedAt).filter(Boolean).sort()[0];
  if (!since) return new Map();
  const { results } = await env.DB.prepare(
    "SELECT price_id, purchased_at, qty FROM purchases WHERE product_id = ? AND status != 'voided' AND purchased_at > ?",
  ).bind(productId, since).all();
  const out = new Map();
  for (const r of results) {
    const p = stock.prices.get(String(r.price_id));
    if (!p || !p.updatedAt || r.purchased_at <= p.updatedAt) continue;
    out.set(String(r.price_id), (out.get(String(r.price_id)) || 0) + Number(r.qty || 1));
  }
  return out;
}

/** Sold out per price id for one product: Map priceId → true. Empty when stock is unknown. */
async function soldOutFor(env, deps, product, nowMs, maxAge) {
  const out = new Map();
  if (!shopStockEnabled(env)) return out;
  const stock = await readProduct(env, deps, product.productId, nowMs, maxAge);
  if (!stock.ok) return out;
  const sold = await soldHere(env, product.productId, stock);
  for (const sz of product.sizes) {
    const p = stock.prices.get(sz.priceId);
    if (!p || !p.track || p.allowOut || !Number.isFinite(p.available)) continue;
    if (p.available - (sold.get(sz.priceId) || 0) <= 0) out.set(sz.priceId, true);
  }
  return out;
}

/**
 * The shop as the kiosk shows it: each product, its lowest price, and its
 * sizes with a sold-out flag. No member, no ids beyond the item keys.
 */
export async function shopView(env, cfg, deps, now = new Date()) {
  const products = [];
  for (const p of cfg.shop || []) {
    const soldOut = await soldOutFor(env, deps, p, now.getTime(), STOCK_TTL_MS);
    const from = Math.min(...p.sizes.map((s) => s.amountCents));
    const same = p.sizes.every((s) => s.amountCents === from);
    products.push({
      key: p.key,
      label: p.label,
      price: same ? formatCents(from) : `from ${formatCents(from)}`,
      sizes: p.sizes.map((s) => ({
        key: s.key,
        size: s.size,
        label: s.label,
        amountCents: s.amountCents,
        price: formatCents(s.amountCents),
        soldOut: soldOut.has(s.priceId),
      })),
    });
  }
  return { products };
}

/** The shop size for an item key, or null when the key is a drink or unknown. */
export function shopSize(cfg, key) {
  const k = String(key || '').toLowerCase();
  for (const p of cfg.shop || []) {
    const sz = p.sizes.find((s) => s.key === k);
    if (sz) return { product: p, size: sz };
  }
  return null;
}

/** Just before a purchase: is this size still there? Unknown stock says yes. */
export async function sizeAvailable(env, cfg, deps, key, now = new Date()) {
  const hit = shopSize(cfg, key);
  if (!hit) return true;
  const soldOut = await soldOutFor(env, deps, hit.product, now.getTime(), BUY_STOCK_TTL_MS);
  return !soldOut.has(hit.size.priceId);
}
