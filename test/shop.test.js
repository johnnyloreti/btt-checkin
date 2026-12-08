// §15.14: gear on the tab. Products and sizes from shop-items.json, stock
// read live from GHL (faked here), bought with the purchase PIN exactly as a
// drink is. Fixtures only, no network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSetupToken, completeSetup } from '../src/pin.js';
import { tabConfig, loadTabItems, validateShopItems, itemLabel, TabItemsError } from '../src/tab.js';
import { resetShopStock, shopStockStatus } from '../src/shop.js';
import { reviewPayers } from '../src/closeout.js';
import { createApp } from '../src/app.js';
import { syncRoster } from '../src/roster.js';
import { loadSchedule } from '../src/schedule.js';
import { opaqueId } from '../src/ids.js';
import { resetFallback } from '../src/ratelimit.js';
import { readRepoFile } from './helpers.js';
import { memoryD1 } from './d1.js';
import { CONTACTS } from './fixtures/contacts.js';

const schedule = loadSchedule(readRepoFile('schedule.json'));
const ITEMS = loadTabItems(readRepoFile('tab-items.json'));
const SHOP = validateShopItems(JSON.parse(readRepoFile('shop-items.json')));
const PEPPER = 'a-long-pepper-for-tests';
const SALT = 'unit-test-salt-value';
const NOW = new Date('2026-12-08T22:20:00Z');
const ON = { TAB_ITEMS: 'water,hydration', TAB_PROGRAMS: 'adult', SHOP_ITEMS: 'gi,rashguard,shorts,tshirt', PIN_PEPPER: PEPPER };

const GI = SHOP.gi;
const priceOf = (product, size) => product.sizes.find((s) => s.size === size).price_id;
const STOCK_CHANGED = '2026-11-19T10:49:00.000Z';

// What GHL says: every size tracked, one left of each, except Gi A5 (none)
// and Rash Guard M (none, but selling past zero allowed).
function ghlPrices(productId) {
  const product = Object.values(SHOP).find((p) => p.product_id === productId);
  return product.sizes.map((s) => ({
    _id: s.price_id,
    amount: s.amount_cents / 100,
    trackInventory: true,
    availableQuantity: (product === GI && s.size === 'A5') || (product === SHOP.rashguard && s.size === 'M') ? 0 : 1,
    allowOutOfStockPurchases: product === SHOP.rashguard && s.size === 'M',
    updatedAt: STOCK_CHANGED,
  }));
}

async function setup({ env: extra = {}, listPrices } = {}) {
  resetFallback();
  resetShopStock();
  const reads = [];
  const DB = memoryD1();
  const env = { MEMBER_TAGS: 'founding-member', MEMBER_TAG_PREFIXES: 'foundations-', STAFF_PIN: '1234', ID_SALT: SALT, TZ: 'America/New_York', DB, ...ON, ...extra };
  await syncRoster(env, schedule, { fetchContacts: async () => ({ contacts: CONTACTS, pages: 1 }), now: new Date(NOW.getTime() - 3600_000) });
  const deps = {
    runRosterSync: async () => ({ outcome: 'ok' }),
    pinLink: async () => ({ ok: true }),
    listPrices: async (e, productId) => { reads.push(productId); return (listPrices || ghlPrices)(productId); },
    now: () => NOW,
  };
  const app = createApp(schedule, deps, { tabItems: ITEMS, shopItems: SHOP });
  const call = (path, { method = 'GET', body } = {}) =>
    app.fetch(new Request(`https://kiosk.test${path}`, { method, headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.0.0.2' }, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil: () => {} });
  const give = async (contactId, pin = '4821') => {
    const t = await createSetupToken(env, contactId, 'staff', NOW);
    assert.equal((await completeSetup(env, t.token, pin, NOW)).ok, true);
  };
  const buy = async (contact, item, pin = '4821') => call('/api/tab/purchase', { method: 'POST', body: { contactId: await opaqueId(contact, SALT), item, pin } });
  return { env, call, give, buy, reads };
}

test('shop-items.json validates, and every size carries a real-looking price id and a price', () => {
  assert.deepEqual(Object.keys(SHOP), ['gi', 'rashguard', 'shorts', 'tshirt']);
  assert.equal(SHOP.tshirt.sizes.length, 8);
  assert.ok(SHOP.tshirt.sizes.every((s) => s.amount_cents === 3000));
  assert.equal(GI.sizes.length, 20);
  assert.equal(GI.sizes.find((s) => s.size === 'C1').amount_cents, 13900);
  assert.equal(GI.sizes.find((s) => s.size === 'A2').amount_cents, 15900);
});

test('validateShopItems refuses a bad file', () => {
  const ok = { label: 'Gi', product_id: 'abcdef123456', sizes: [{ size: 'A1', price_id: 'abcdef654321', amount_cents: 100 }] };
  assert.doesNotThrow(() => validateShopItems({ gi: ok }));
  const bad = [
    [{ 'Gi': ok }, /bad product key/],
    [{ gi: { ...ok, label: '' } }, /needs a label/],
    [{ gi: { ...ok, product_id: 'x' } }, /product_id/],
    [{ gi: { ...ok, sizes: [] } }, /at least one size/],
    [{ gi: { ...ok, sizes: [{ ...ok.sizes[0], size: 'A 1' }] } }, /bad size/],
    [{ gi: { ...ok, sizes: [ok.sizes[0], { ...ok.sizes[0], size: 'a1' }] } }, /twice/],
    [{ gi: { ...ok, sizes: [{ ...ok.sizes[0], price_id: '' }] } }, /price_id/],
    [{ gi: { ...ok, sizes: [{ ...ok.sizes[0], amount_cents: 1.5 }] } }, /amount_cents/],
    [[], /expected an object/],
  ];
  for (const [input, re] of bad) assert.throws(() => validateShopItems(input), (e) => e instanceof TabItemsError && re.test(e.message), JSON.stringify(input));
});

test('tabConfig: the shop is a list of products, and every size is an item on the tab', () => {
  const cfg = tabConfig(ON, ITEMS, SHOP);
  assert.equal(cfg.enabled, true);
  assert.deepEqual(cfg.shop.map((p) => p.key), ['gi', 'rashguard', 'shorts', 'tshirt']);
  assert.equal(cfg.catalog.length, 2 + 41);
  assert.deepEqual(cfg.items.map((i) => i.key), ['water', 'hydration'], 'the drink row is unchanged');
  const a2h = cfg.catalog.find((i) => i.key === 'gi-a2h');
  assert.deepEqual(a2h, { key: 'gi-a2h', size: 'A2H', label: 'BTT Gi A2H', productId: GI.product_id, priceId: priceOf(GI, 'A2H'), amountCents: 15900, shop: 'gi' });
  assert.equal(itemLabel(cfg, 'shorts-xl'), 'BTT Youth Shorts XL');
  assert.equal(itemLabel(cfg, 'gone-item'), 'gone-item');

  assert.deepEqual(tabConfig({ ...ON, SHOP_ITEMS: '' }, ITEMS, SHOP).shop, [], 'blank SHOP_ITEMS: no shop');
  const typo = tabConfig({ ...ON, SHOP_ITEMS: 'gi,hats' }, ITEMS, SHOP);
  assert.equal(typo.enabled, true, 'a shop typo never stops the drinks');
  assert.deepEqual(typo.shop, []);
  assert.match(typo.shopError, /hats/);
  const clash = tabConfig({ ...ON, TAB_ITEMS: 'water,gi-a2' }, { ...ITEMS, 'gi-a2': ITEMS.water }, SHOP);
  assert.match(clash.shopError, /gi-a2 has the same key as a drink/);
  assert.deepEqual(clash.shop, []);
  assert.deepEqual(clash.catalog.map((i) => i.key), ['water', 'gi-a2']);
  assert.equal(tabConfig({ ...ON, TAB_ITEMS: '' }, ITEMS, SHOP).shop.length, 0, 'no tab, no shop');
});

test('/api/shop lists products and prices, hides nothing, and marks sold-out sizes', async () => {
  const { call, reads, env } = await setup();
  assert.deepEqual(await (await call('/api/tab/available')).json(), { enabled: true, shop: true });
  const shop = await (await call('/api/shop')).json();
  assert.equal(shop.enabled, true);
  assert.deepEqual(shop.products.map((p) => [p.key, p.label, p.price]), [['gi', 'BTT Gi', 'from $139'], ['rashguard', 'BTT Rash Guard', 'from $45'], ['shorts', 'BTT Youth Shorts', '$45'], ['tshirt', 'BTT T-shirt', '$30']]);
  const gi = shop.products[0];
  assert.deepEqual(gi.sizes.find((s) => s.size === 'A2'), { key: 'gi-a2', size: 'A2', label: 'BTT Gi A2', amountCents: 15900, price: '$159', soldOut: false });
  assert.equal(gi.sizes.find((s) => s.size === 'A5').soldOut, true);
  assert.equal(shop.products[1].sizes.find((s) => s.size === 'M').soldOut, false, 'selling past zero is allowed for that size');
  const text = JSON.stringify(shop);
  for (const p of Object.values(SHOP)) assert.ok(!text.includes(p.product_id), 'no GHL ids on a public route');
  assert.equal(reads.length, 4);
  await call('/api/shop');
  assert.equal(reads.length, 4, 'stock is cached for a few minutes');
  assert.equal(shopStockStatus(env), 'live');
});

test('a stock read that fails shows every size, and SHOP_STOCK off never asks', async () => {
  const failing = await setup({ listPrices: () => { throw new Error('GHL 401 on /products/x/price'); } });
  const shop = await (await failing.call('/api/shop')).json();
  assert.equal(shop.products.flatMap((p) => p.sizes).some((s) => s.soldOut), false);
  assert.match(shopStockStatus(failing.env), /^unreadable: GHL 401/);
  const health = await (await failing.call('/health')).json();
  assert.equal(health.shop.products, 4);
  assert.match(health.shop.stock, /^unreadable/);

  const off = await setup({ env: { SHOP_STOCK: 'off' } });
  const s2 = await (await off.call('/api/shop')).json();
  assert.equal(s2.products[0].sizes.find((s) => s.size === 'A5').soldOut, false);
  assert.equal(off.reads.length, 0);

  const none = await setup({ env: { SHOP_ITEMS: '' } });
  assert.deepEqual(await (await none.call('/api/shop')).json(), { enabled: false, products: [] });
  assert.deepEqual(await (await none.call('/api/tab/available')).json(), { enabled: true, shop: false });
});

test('buying gear: PIN first, recorded on the tab with its own product and price', async () => {
  const { env, give, buy } = await setup();
  await give('c_dan');
  const wrong = await buy('c_dan', 'gi-a2', '9999');
  assert.equal(wrong.status, 401);
  const r = await (await buy('c_dan', 'GI-A2')).json();
  assert.equal(r.ok, true);
  assert.equal(r.message, 'Added to your tab. BTT Gi A2, $159.');
  const row = env.DB.raw.prepare('SELECT * FROM purchases').get();
  assert.equal(row.item_key, 'gi-a2');
  assert.equal(row.product_id, GI.product_id);
  assert.equal(row.price_id, priceOf(GI, 'A2'));
  assert.equal(row.unit_amount_cents, 15900);
  assert.equal(row.buyer_contact_id, 'c_dan');
  assert.equal(row.payer_contact_id, 'c_dan');

  // The close-out reads it like any drink, and a $159 tab is due at once.
  const cfg = tabConfig(env, ITEMS, SHOP);
  const [payer] = await reviewPayers(env, cfg, NOW);
  assert.deepEqual(payer.lines.map((l) => [l.label, l.amountCents]), [['BTT Gi A2', 15900]]);
  assert.equal(payer.charge, true);
});

test('gear is for the same people as drinks: a kid cannot buy, and an unknown size is refused', async () => {
  const { env, give, buy } = await setup();
  await give('c_jack');
  assert.equal((await buy('c_jack', 'shorts-m')).status, 403);
  await give('c_dan');
  assert.equal((await buy('c_dan', 'gi-z9')).status, 400);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 0);
});

test('a sold-out size records nothing, and the kiosk counts its own sales against the last one', async () => {
  const { env, give, buy, call } = await setup();
  await give('c_dan');
  const gone = await buy('c_dan', 'gi-a5');
  assert.equal(gone.status, 409);
  assert.deepEqual(await gone.json(), { ok: false, reason: 'sold_out' });

  // One A3 left: the first sale takes it, the second is refused.
  assert.equal((await (await buy('c_dan', 'gi-a3')).json()).ok, true);
  const shop = await (await call('/api/shop')).json();
  assert.equal(shop.products[0].sizes.find((s) => s.size === 'A3').soldOut, true, 'the shop shows it gone straight away');
  assert.equal((await buy('c_dan', 'gi-a3')).status, 409);

  // A voided sale gives it back.
  env.DB.raw.prepare("UPDATE purchases SET status = 'voided' WHERE item_key = 'gi-a3'").run();
  assert.equal((await (await buy('c_dan', 'gi-a3')).json()).ok, true);

  // A sale from before the stock was last set in GHL is already in GHL's count.
  env.DB.raw.prepare("INSERT INTO purchases (buyer_contact_id, payer_contact_id, item_key, product_id, price_id, unit_amount_cents, qty, purchased_at, method, status) VALUES ('c_dan','c_dan','gi-a4',?,?,15900,1,'2026-11-01T00:00:00Z','kiosk','invoiced')")
    .run(GI.product_id, priceOf(GI, 'A4'));
  assert.equal((await (await buy('c_dan', 'gi-a4')).json()).ok, true);

  // Selling past zero allowed: never sold out.
  assert.equal((await (await buy('c_dan', 'rashguard-m')).json()).ok, true);
});

test('a purchase still goes through when stock cannot be read', async () => {
  const { give, buy } = await setup({ listPrices: () => { throw new Error('down'); } });
  await give('c_dan');
  assert.equal((await (await buy('c_dan', 'gi-a5')).json()).ok, true);
});
