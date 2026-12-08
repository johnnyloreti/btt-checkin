// tab.js — drink tab (§15.3): items, config, and who may buy.
// Pure functions. The PIN lives in pin.js, purchases in purchases.js, and
// the close-out in closeout.js (step 6, gated).

import { parseList } from './roster.js';

export class TabItemsError extends Error {
  constructor(message) {
    super(`tab-items.json: ${message}`);
    this.name = 'TabItemsError';
  }
}

const KEY_RE = /^[a-z0-9][a-z0-9-]*$/;
const GHL_ID_RE = /^[A-Za-z0-9]{6,64}$/;

/**
 * Parse tab-items.json text. Tolerates a UTF-8 BOM and CRLF, since the file
 * is edited on Windows. Then validates.
 */
export function loadTabItems(text) {
  if (typeof text !== 'string') throw new TabItemsError('expected text');
  let obj;
  try {
    obj = JSON.parse(text.replace(/^﻿/, ''));
  } catch (e) {
    throw new TabItemsError(`invalid JSON (${e.message})`);
  }
  return validateTabItems(obj);
}

/**
 * Validate a parsed items map: key → { label, product_id, price_id, amount_cents }.
 * Every id must look like a GHL id, every amount a positive whole number of
 * cents. Returns the same object. Throws TabItemsError on the first problem.
 */
export function validateTabItems(items) {
  if (!items || typeof items !== 'object' || Array.isArray(items)) throw new TabItemsError('expected an object of items');
  for (const [key, it] of Object.entries(items)) {
    if (!KEY_RE.test(key)) throw new TabItemsError(`bad item key "${key}" (lowercase letters, digits, hyphens)`);
    if (!it || typeof it !== 'object') throw new TabItemsError(`item "${key}" must be an object`);
    if (typeof it.label !== 'string' || !it.label.trim()) throw new TabItemsError(`item "${key}" needs a label`);
    for (const f of ['product_id', 'price_id']) {
      if (typeof it[f] !== 'string' || !GHL_ID_RE.test(it[f])) throw new TabItemsError(`item "${key}" ${f} does not look like a GHL id`);
    }
    if (!Number.isInteger(it.amount_cents) || it.amount_cents <= 0) throw new TabItemsError(`item "${key}" amount_cents must be a positive whole number`);
  }
  return items;
}

/**
 * Validate a parsed shop map (§15.14): product key → { label, product_id,
 * sizes: [{ size, price_id, amount_cents }] }. Each size becomes one item
 * on the tab, keyed "<product>-<size>" ("gi-a2"), so a purchase, a staff
 * row and an invoice line work exactly as a drink does.
 */
export function validateShopItems(items) {
  if (!items || typeof items !== 'object' || Array.isArray(items)) throw new TabItemsError('shop-items.json: expected an object of products');
  const seen = new Set();
  for (const [key, it] of Object.entries(items)) {
    const where = `shop product "${key}"`;
    if (!KEY_RE.test(key)) throw new TabItemsError(`shop-items.json: bad product key "${key}" (lowercase letters, digits, hyphens)`);
    if (!it || typeof it !== 'object') throw new TabItemsError(`shop-items.json: ${where} must be an object`);
    if (typeof it.label !== 'string' || !it.label.trim()) throw new TabItemsError(`shop-items.json: ${where} needs a label`);
    if (typeof it.product_id !== 'string' || !GHL_ID_RE.test(it.product_id)) throw new TabItemsError(`shop-items.json: ${where} product_id does not look like a GHL id`);
    if (!Array.isArray(it.sizes) || it.sizes.length === 0) throw new TabItemsError(`shop-items.json: ${where} needs at least one size`);
    for (const sz of it.sizes) {
      if (!sz || typeof sz.size !== 'string' || !SIZE_RE.test(sz.size)) throw new TabItemsError(`shop-items.json: ${where} has a bad size (letters and digits)`);
      const k = sizeKey(key, sz.size);
      if (seen.has(k)) throw new TabItemsError(`shop-items.json: ${where} lists size ${sz.size} twice`);
      seen.add(k);
      if (typeof sz.price_id !== 'string' || !GHL_ID_RE.test(sz.price_id)) throw new TabItemsError(`shop-items.json: ${where} size ${sz.size} price_id does not look like a GHL id`);
      if (!Number.isInteger(sz.amount_cents) || sz.amount_cents <= 0) throw new TabItemsError(`shop-items.json: ${where} size ${sz.size} amount_cents must be a positive whole number`);
    }
  }
  return items;
}

const SIZE_RE = /^[A-Za-z0-9]{1,12}$/;
/** "gi" + "A2H" → "gi-a2h". */
export function sizeKey(productKey, size) {
  return `${productKey}-${String(size).toLowerCase()}`;
}

export const DEFAULT_MIN_CENTS = 500;

/** "20" → 20; blank, "off" or anything outside 0..23 → null. */
export function autoHourFrom(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'off') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : null;
}
export const DEFAULT_MAX_ROLL_DAYS = 28;

/**
 * The tab as configured for this deploy.
 *
 * enabled is false when TAB_ITEMS is empty (the feature is off), or when it
 * names something not in tab-items.json (misconfigured; `error` says so and
 * /health shows it). Nothing about the tab runs while enabled is false.
 */
export function tabConfig(env = {}, allItems = {}, shopItems = {}) {
  const keys = parseList(env.TAB_ITEMS);
  const shopKeys = parseList(env.SHOP_ITEMS);
  const programs = parseList(env.TAB_PROGRAMS);
  const whole = (value, fallback) => {
    const raw = String(value ?? '').trim();
    if (raw === '') return fallback;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : fallback;
  };
  const cfg = {
    enabled: false,
    error: null,
    items: [],
    // §15.14: gear on the same tab. shop is the products as the kiosk shows
    // them; catalog is every item that can be on a tab, drinks and sizes
    // alike, for recording, labels and invoices.
    shop: [],
    catalog: [],
    shopError: null,
    programs,
    minCents: whole(env.TAB_MIN_CENTS, DEFAULT_MIN_CENTS),
    maxRollDays: whole(env.TAB_MAX_ROLL_DAYS, DEFAULT_MAX_ROLL_DAYS),
    publicOrigin: String(env.PUBLIC_ORIGIN || '').trim().replace(/\/+$/, ''),
    // ET hour at which the cron closes out everyone who is due; null means
    // the staff button only. Johnny, 2026-09-26: the PIN is the authorization,
    // so nobody has to press anything for a member who crossed the line.
    autoHour: autoHourFrom(env.TAB_AUTO_HOUR),
  };
  if (keys.length === 0) return cfg;
  const unknown = keys.filter((k) => !allItems[k]);
  if (unknown.length) {
    cfg.error = `TAB_ITEMS names item(s) not in tab-items.json: ${unknown.join(', ')}`;
    return cfg;
  }
  if (programs.length === 0) {
    cfg.error = 'TAB_PROGRAMS is empty, so nobody could buy';
    return cfg;
  }
  cfg.items = keys.map((k) => ({
    key: k,
    label: allItems[k].label,
    productId: allItems[k].product_id,
    priceId: allItems[k].price_id,
    amountCents: allItems[k].amount_cents,
  }));
  cfg.enabled = true;
  const unknownShop = shopKeys.filter((k) => !shopItems[k]);
  if (unknownShop.length) {
    // The drinks still work; the shop stays shut and /health says why.
    cfg.shopError = `SHOP_ITEMS names product(s) not in shop-items.json: ${unknownShop.join(', ')}`;
  } else {
    cfg.shop = shopKeys.map((k) => {
      const p = shopItems[k];
      return {
        key: k,
        label: p.label,
        productId: p.product_id,
        sizes: p.sizes.map((sz) => ({
          key: sizeKey(k, sz.size),
          size: sz.size,
          label: `${p.label} ${sz.size}`,
          productId: p.product_id,
          priceId: sz.price_id,
          amountCents: sz.amount_cents,
          shop: k,
        })),
      };
    });
  }
  const clash = cfg.shop.flatMap((p) => p.sizes).find((sz) => cfg.items.some((i) => i.key === sz.key));
  if (clash) {
    cfg.shopError = `shop size ${clash.key} has the same key as a drink in tab-items.json`;
    cfg.shop = [];
  }
  cfg.catalog = [...cfg.items, ...cfg.shop.flatMap((p) => p.sizes)];
  return cfg;
}

/** The label for an item key, or the key itself for an item no longer listed. */
export function itemLabel(cfg, key) {
  const it = cfg && Array.isArray(cfg.catalog) ? cfg.catalog.find((i) => i.key === key) : null;
  return it ? it.label : key;
}

/** "$1", "$3", "$2.50". */
export function formatCents(cents) {
  const n = Number(cents) || 0;
  const dollars = Math.floor(n / 100);
  const rest = n % 100;
  return rest === 0 ? `$${dollars}` : `$${dollars}.${String(rest).padStart(2, '0')}`;
}

/**
 * Who may buy (Phase 1): a member every one of whose programs is in
 * TAB_PROGRAMS, and who has at least one. Subset, not overlap: the
 * 14-year-old in the adult class carries kids-10-14 too, so they are out
 * until Phase 1b bills them to a parent. `noCard` is the tab_flags row set
 * when their last close-out found nothing to charge; staff clear it.
 */
export function canBuy(programs, cfg, { noCard = false } = {}) {
  if (!cfg || !cfg.enabled || noCard) return false;
  const list = Array.isArray(programs) ? programs : [];
  if (list.length === 0) return false;
  return list.every((p) => cfg.programs.includes(String(p).toLowerCase()));
}
