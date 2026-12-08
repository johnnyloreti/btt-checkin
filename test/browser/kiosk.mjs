// Browser check for the kiosk page. Not part of `npm test`: it needs
// Playwright with Chromium. Run with:
//   NODE_PATH=$(npm root -g) node test/browser/kiosk.mjs [screenshot-dir]
// Serves public/ with mocked /api routes, drives the flow at iPad and
// phone sizes, exercises the offline queue, and writes screenshots.

import http from 'node:http';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = process.argv[2] || join(ROOT, '.screenshots');
mkdirSync(OUT, { recursive: true });

const ROSTER = [
  { id: 'aaaaaaaaaaaaaaaaaaaa', first: 'Jack', last: 'Silva', program: 'Kids 6-9', programs: ['kids-6-9'] },
  // Two programs both in the mocked window so the two-button confirm screen renders.
  { id: 'bbbbbbbbbbbbbbbbbbbb', first: 'Leo', last: 'Ortiz', program: 'Kids 6-9 / Kids 10-14', programs: ['kids-6-9', 'kids-10-14'] },
  { id: 'cccccccccccccccccccc', first: 'María', last: 'Núñez', program: 'Adult', programs: ['adult'] },
  { id: 'dddddddddddddddddddd', first: 'Jamie', last: 'Baker', program: 'Kids 3-5', programs: ['kids-3-5'] },
  { id: 'eeeeeeeeeeeeeeeeeeee', first: 'Jaden', last: 'Adams', program: 'Kids 3-5', programs: ['kids-3-5'] },
  { id: 'ffffffffffffffffffff', first: 'Jasmine', last: 'Kim', program: 'Kids 6-9', programs: ['kids-6-9'] },
  { id: '11111111111111111111', first: 'Jax', last: 'Tan', program: 'Kids 6-9', programs: ['kids-6-9'] },
  { id: '22222222222222222222', first: 'Jayden', last: 'Ross', program: 'Kids 6-9', programs: ['kids-6-9'] },
  { id: '33333333333333333333', first: 'Jake', last: 'Miller', program: 'Adult', programs: ['adult'] },
];
// Sat 11:00 ET: Kids 6-9 (11:00) and Kids 10-14 (11:45) are in window; adults are not.
const CURRENT = {
  now: '2026-09-05T15:00:00.000Z', nowLocal: '2026-09-05T11:00', date: '2026-09-05', weekday: 'Sat',
  window: { earlyMin: 180, lateMin: 180 },
  matches: [
    { name: 'Kids 6-9', program: 'kids-6-9', programLabel: 'Kids 6-9', start: '11:00', minutes: 45, startLocal: '2026-09-05T11:00', startsInMin: 0 },
    { name: 'Kids 10-14', program: 'kids-10-14', programLabel: 'Kids 10-14', start: '11:45', minutes: 60, startLocal: '2026-09-05T11:45', startsInMin: 45 },
  ],
};

const state = { failCheckins: false, checkins: [], seen: new Set(), purchases: [], links: [], pins: { cccccccccccccccccccc: '1234' }, failPurchases: false, locked: new Set(), statusCalls: [], failStatus: false };
const TAB_ITEMS = [{ key: 'water', label: 'Water', amountCents: 100, price: '$1' }, { key: 'hydration', label: 'Hydrate', amountCents: 300, price: '$3' }, { key: 'gatorade', label: 'Gatorade', amountCents: 200, price: '$2' }, { key: 'protein', label: 'Protein', amountCents: 400, price: '$4' }];
// Gear (section 15.14): what /api/shop answers. Gi A5 is sold out.
const SHOP = [
  { key: 'gi', label: 'BTT Gi', price: 'from $139', sizes: ['C0', 'C1', 'A1', 'A2', 'A2H', 'A5'].map((sz) => ({ key: `gi-${sz.toLowerCase()}`, size: sz, label: `BTT Gi ${sz}`, amountCents: sz[0] === 'C' ? 13900 : 15900, price: sz[0] === 'C' ? '$139' : '$159', soldOut: sz === 'A5' })) },
  { key: 'shorts', label: 'BTT Youth Shorts', price: '$45', sizes: ['M', 'L', 'XL'].map((sz) => ({ key: `shorts-${sz.toLowerCase()}`, size: sz, label: `BTT Youth Shorts ${sz}`, amountCents: 4500, price: '$45', soldOut: false })) },
];
const SHOP_SIZES = SHOP.flatMap((p) => p.sizes);
// Adults may buy (María has a PIN, Jake does not); kids never see the row.
const ADULTS = new Set(['cccccccccccccccccccc', '33333333333333333333']);
const readBody = (req) => new Promise((resolve) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => resolve(JSON.parse(b || '{}'))); });
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (url.pathname === '/api/roster') return send(200, ROSTER);
  if (url.pathname === '/api/current-class') return send(200, CURRENT);
  if (url.pathname === '/api/checkin' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (state.failCheckins) return send(500, { error: 'boom' });
      const rec = JSON.parse(body);
      state.checkins.push(rec);
      const key = `${rec.contactId}|${rec.classStartLocal}`;
      const duplicate = state.seen.has(key);
      state.seen.add(key);
      const count = [...state.seen].filter((k) => k.startsWith(rec.contactId)).length;
      const out = { ok: true, duplicate, className: rec.className, classStartLocal: rec.classStartLocal, classCount: count, classCountLabel: `Class #${count}`, waiverNeeded: rec.contactId === 'ffffffffffffffffffff' };
      if (ADULTS.has(rec.contactId)) out.tab = { items: TAB_ITEMS, hasPin: Boolean(state.pins[rec.contactId]), locked: state.locked.has(rec.contactId) };
      send(200, out);
    });
    return;
  }
  if (url.pathname === '/api/tab/available') return send(200, { enabled: true, shop: true });
  if (url.pathname === '/api/shop') return state.failShop ? send(500, { error: 'boom' }) : send(200, { enabled: true, products: SHOP });
  if (url.pathname === '/api/tab/status' && req.method === 'POST') {
    readBody(req).then((b) => {
      state.statusCalls.push(b.contactId);
      if (state.failStatus) return send(500, { error: 'boom' });
      const m = ROSTER.find((r) => r.id === b.contactId);
      if (!m) return send(404, { error: 'unknown member' });
      if (!ADULTS.has(b.contactId)) return send(200, { tab: null, reason: 'not_eligible', first: m.first });
      send(200, { tab: { items: TAB_ITEMS, hasPin: Boolean(state.pins[b.contactId]), locked: state.locked.has(b.contactId) }, first: m.first });
    });
    return;
  }
  if (url.pathname === '/api/tab/purchase' && req.method === 'POST') {
    readBody(req).then((b) => {
      if (state.failPurchases) return send(500, { error: 'boom' });
      if (!ADULTS.has(b.contactId)) return send(403, { reason: 'not_eligible' });
      if (state.locked.has(b.contactId)) return send(423, { ok: false, reason: 'locked' });
      if (!state.pins[b.contactId]) return send(409, { ok: false, reason: 'no_pin' });
      if (state.pins[b.contactId] !== b.pin) return send(401, { ok: false, reason: 'wrong' });
      if (state.soldOut === b.item) return send(409, { ok: false, reason: 'sold_out' });
      const item = TAB_ITEMS.find((i) => i.key === b.item) || SHOP_SIZES.find((i) => i.key === b.item);
      state.purchases.push(b);
      send(200, { ok: true, item: item.key, label: item.label, amountCents: item.amountCents, message: `Added to your tab. ${item.label}, ${item.price}.` });
    });
    return;
  }
  if (url.pathname === '/api/tab/pin-link' && req.method === 'POST') {
    readBody(req).then((b) => {
      const sent = !state.links.includes(b.contactId);
      state.links.push(b.contactId);
      send(200, { ok: true, sent, reason: sent ? undefined : 'recent' });
    });
    return;
  }
  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  const p = join(ROOT, 'public', file);
  if (!existsSync(p)) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': TYPES[extname(p)] || 'application/octet-stream' });
  // For the self-update step: a wifi sign-in page in place of the kiosk, or
  // a new deploy of it.
  if (file === '/index.html' && state.portal) return res.end('<!doctype html><title>Sign in to wifi</title><p>Accept the terms to continue.</p>');
  if (file === '/index.html' && state.deployed) return res.end(`${readFileSync(p)}<!-- deploy ${state.deployed} -->`);
  res.end(readFileSync(p));
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
let failures = 0;
let activePage = null;
async function step(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures += 1;
    const lines = e.message.split('\n');
    const waiting = lines.find((l) => /waiting for|locator\(/.test(l));
    console.log(`FAIL ${name}\n     ${lines[0]}${waiting ? `\n     ${waiting.trim()}` : ''}`);
    if (activePage) await activePage.reload().catch(() => {});
  }
}

// ---------- iPad portrait ----------
const ipad = await browser.newContext({ ...devices['iPad (gen 7)'], viewport: { width: 820, height: 1180 }, deviceScaleFactor: 1 });
const page = await ipad.newPage();
activePage = page;
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
await page.goto(`${base}/`);
await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'name-input');
await page.screenshot({ path: join(OUT, 'ipad-home.png') });

await step('home: input focused, no tiles under 2 chars', async () => {
  await page.fill('#name-input', 'j');
  assert.equal(await page.locator('.tile').count(), 0);
});
await step('search: "ja" shows at most 6 tiles with first and last name, program', async () => {
  await page.fill('#name-input', 'ja');
  await page.waitForSelector('.tile');
  const tiles = await page.locator('.tile').allTextContents();
  assert.equal(tiles.length, 6, `got ${tiles.length}`);
  assert.match(tiles[0], /Jack Silva/);
  assert.match(tiles[0], /Kids 6-9/);
  await page.screenshot({ path: join(OUT, 'ipad-search.png') });
});
await step('confirm: Jack pre-selects Kids 6-9 at 11:00 AM', async () => {
  await page.click('.tile:has-text("Jack Silva")');
  await page.waitForSelector('#checkin');
  const line = await page.locator('#confirm .class-line').textContent();
  assert.match(line, /Kids 6-9\s*11:00 AM/);
  assert.equal(await page.locator('#confirm-name').textContent(), 'Jack Silva');
  assert.equal(await page.locator('#confirm-program').textContent(), 'Kids 6-9');
  await page.screenshot({ path: join(OUT, 'ipad-confirm.png') });
});
await step('success: shows class, time, and Class #1, then returns home', async () => {
  await page.click('#checkin');
  await page.waitForSelector('#success.active');
  assert.equal(await page.locator('#success-class').textContent(), 'Kids 6-9, 11:00 AM');
  assert.equal(await page.locator('#success-count').textContent(), 'Class #1');
  assert.match(await page.locator('#success h2').textContent(), /You're checked in/);
  await page.screenshot({ path: join(OUT, 'ipad-success.png') });
  await page.waitForSelector('#home.active', { timeout: 7000 });
  assert.equal(await page.inputValue('#name-input'), '');
  assert.equal(state.checkins.length, 1);
  assert.equal(state.checkins[0].className, 'Kids 6-9');
  assert.equal(state.checkins[0].classStartLocal, '2026-09-05T11:00');
});
await step('duplicate: second tap still shows the success screen', async () => {
  await page.fill('#name-input', 'jack');
  await page.click('.tile:has-text("Jack Silva")');
  await page.click('#checkin');
  await page.waitForSelector('#success.active');
  assert.equal(await page.locator('#success-count').textContent(), 'Class #1');
  await page.waitForSelector('#home.active', { timeout: 7000 });
});
await step('two programs: Leo sees two large buttons', async () => {
  await page.fill('#name-input', 'leo');
  await page.click('.tile:has-text("Leo Ortiz")');
  await page.waitForSelector('#confirm .btn[data-class]');
  const labels = await page.locator('#confirm .btn[data-class]').allTextContents();
  assert.equal(labels.length, 2);
  assert.match(labels[0], /Kids 6-9/);
  assert.match(labels[1], /Kids 10-14/);
  await page.screenshot({ path: join(OUT, 'ipad-two-classes.png') });
  await page.click('#confirm .btn[data-class="Kids 10-14"]');
  await page.waitForSelector('#success.active');
  assert.equal(await page.locator('#success-class').textContent(), 'Kids 10-14, 11:45 AM');
  await page.waitForSelector('#home.active', { timeout: 7000 });
});
await step('no class: María (adult) gets "Check in anyway" and records open mat', async () => {
  await page.fill('#name-input', 'nun');
  await page.click('.tile:has-text("María Núñez")');
  await page.waitForSelector('#checkin-anyway');
  assert.match(await page.locator('#confirm .class-line').textContent(), /No class right now/);
  await page.screenshot({ path: join(OUT, 'ipad-no-class.png') });
  await page.click('#checkin-anyway');
  await page.waitForSelector('#success.active');
  const last = state.checkins.at(-1);
  assert.equal(last.className, 'open mat / unscheduled');
  assert.equal(last.classStartLocal, '2026-09-05T00:00');
  await page.waitForSelector('#home.active', { timeout: 7000 });
});
await step('waiver missing: success screen adds the prompt and holds longer', async () => {
  await page.fill('#name-input', 'jas');
  await page.click('.tile:has-text("Jasmine Kim")');
  await page.click('#checkin');
  await page.waitForSelector('#success.active');
  assert.equal(await page.locator('#waiver').isVisible(), true);
  assert.match(await page.locator('#waiver p').textContent(), /sign the waiver/);
  await page.screenshot({ path: join(OUT, 'ipad-waiver.png') });
  await page.waitForTimeout(4000);
  assert.equal(await page.locator('#success.active').count(), 1, 'still on the success screen after 4 s');
  await page.waitForSelector('#home.active', { timeout: 12000 });
  // A member with a waiver never sees it.
  await page.fill('#name-input', 'jack');
  await page.click('.tile:has-text("Jack Silva")');
  await page.click('#checkin');
  await page.waitForSelector('#success.active');
  assert.equal(await page.locator('#waiver').isVisible(), false);
  await page.waitForSelector('#home.active', { timeout: 7000 });
});

await step('drink tab: an adult with a PIN sees the row, types the PIN, the drink lands on the tab', async () => {
  await page.fill('#name-input', 'nun');
  await page.click('.tile:has-text("María Núñez")');
  await page.waitForSelector('#checkin-anyway');
  await page.click('#checkin-anyway');
  await page.waitForSelector('#success.active');
  await page.waitForSelector('#tab.active');
  assert.deepEqual(await page.locator('.drink .n').allTextContents(), ['Water', 'Hydrate', 'Gatorade', 'Protein']);
  assert.deepEqual(await page.locator('.drink .p').allTextContents(), ['$1', '$3', '$2', '$4']);
  assert.equal(await page.locator('#tab-ask').textContent(), 'Thirsty?');
  assert.match(await page.locator('#tab-note').textContent(), /Charged to your account/);
  await page.screenshot({ path: join(OUT, 'ipad-drinks.png') });

  await page.click('.drink[data-item="water"]');
  await page.waitForSelector('#pad.active');
  assert.match(await page.locator('#pad-sub').textContent(), /Water, \$1/);
  await page.screenshot({ path: join(OUT, 'ipad-pin-pad.png') });
  // A wrong PIN says so and stays on the pad.
  for (const k of ['0', '0', '0', '0']) await page.click(`.key[data-key="${k}"]`);
  await page.waitForFunction(() => /didn't match/.test(document.getElementById('pad-msg').textContent));
  assert.equal(await page.locator('#pad.active').count(), 1);
  assert.equal(await page.locator('.dot.on').count(), 0, 'dots cleared for another try');
  // The right one.
  for (const k of ['1', '2', '3', '4']) await page.click(`.key[data-key="${k}"]`);
  await page.waitForFunction(() => /Added to your tab\. Water, \$1\./.test(document.getElementById('tab-msg').textContent));
  assert.equal(await page.locator('#pad.active').count(), 0);
  assert.equal(await page.locator('.drink').count(), 0, 'one drink per check-in screen');
  assert.equal(state.purchases.length, 1);
  assert.equal(state.purchases[0].item, 'water');
  assert.equal(state.purchases[0].pin, '1234');
  assert.equal(state.purchases[0].contactId, 'cccccccccccccccccccc');
  await page.screenshot({ path: join(OUT, 'ipad-drink-added.png') });
  // The screen held past the normal 5 seconds, then goes home.
  await page.waitForSelector('#home.active', { timeout: 12000 });
});
await step('drink tab: a kid never sees the row', async () => {
  await page.fill('#name-input', 'jack');
  await page.click('.tile:has-text("Jack Silva")');
  await page.click('#checkin');
  await page.waitForSelector('#success.active');
  assert.equal(await page.locator('#tab.active').count(), 0);
  await page.waitForSelector('#home.active', { timeout: 7000 });
});
await step('drink tab: no PIN yet shows the drinks and a gold setup panel; a drink tap points at it', async () => {
  await page.fill('#name-input', 'jake');
  await page.click('.tile:has-text("Jake Miller")');
  await page.waitForSelector('#checkin-anyway');
  await page.click('#checkin-anyway');
  await page.waitForSelector('#pin-link');
  assert.equal(await page.locator('.drink.preview').count(), 4);
  assert.equal(await page.locator('#tab-ask').textContent(), 'Thirsty?');
  assert.match(await page.locator('#pin-panel .pin-head').textContent(), /Put drinks on your tab/);
  assert.match(await page.locator('#pin-panel .pin-line').textContent(), /Set up a purchase PIN once/);
  assert.equal(await page.locator('#pin-link').textContent(), 'Text me a setup link');
  const gold = await page.evaluate(() => getComputedStyle(document.getElementById('pin-link')).backgroundColor);
  assert.equal(gold, 'rgb(231, 194, 76)', 'setup button is the gold primary');
  await page.screenshot({ path: join(OUT, 'ipad-pin-setup.png') });
  await page.click('.drink[data-item="water"]');
  await page.waitForFunction(() => /Set up your PIN first/.test(document.getElementById('tab-msg').textContent));
  assert.equal(await page.locator('#pad.active').count(), 0, 'no pad without a PIN');
  assert.deepEqual(state.links, [], 'a drink tap sends no text');
  // Held past the normal 5 seconds after that tap.
  await page.waitForTimeout(6000);
  assert.equal(await page.locator('#success.active').count(), 1);
  await page.click('#pin-link');
  await page.waitForFunction(() => /Check your texts for a link/.test(document.getElementById('tab-msg').textContent));
  assert.deepEqual(state.links, ['33333333333333333333']);
  assert.equal(await page.locator('.drink').count(), 0);
  await page.waitForSelector('#home.active', { timeout: 12000 });
  // Straight away again: not resent, and it says so.
  await page.fill('#name-input', 'jake');
  await page.click('.tile:has-text("Jake Miller")');
  await page.waitForSelector('#checkin-anyway');
  await page.click('#checkin-anyway');
  await page.waitForSelector('#pin-link');
  await page.click('#pin-link');
  await page.waitForFunction(() => /We just sent one/.test(document.getElementById('tab-msg').textContent));
  await page.waitForSelector('#home.active', { timeout: 12000 });
});
await step('drink tab: a failed purchase says so and nothing is queued', async () => {
  state.failPurchases = true;
  const before = state.purchases.length;
  await page.fill('#name-input', 'nun');
  await page.click('.tile:has-text("María Núñez")');
  await page.waitForSelector('#checkin-anyway');
  await page.click('#checkin-anyway');
  await page.waitForSelector('.drink[data-item="hydration"]');
  await page.click('.drink[data-item="hydration"]');
  await page.waitForSelector('#pad.active');
  for (const k of ['1', '2', '3', '4']) await page.click(`.key[data-key="${k}"]`);
  await page.waitForFunction(() => /didn't go through\. Nothing was added to your tab\./.test(document.getElementById('tab-msg').textContent));
  assert.equal(state.purchases.length, before);
  const queued = await page.evaluate(() => JSON.parse(localStorage.getItem('btt.checkin.queue') || '[]'));
  assert.equal(queued.length, 0, 'purchases are never queued');
  state.failPurchases = false;
  await page.waitForSelector('#home.active', { timeout: 12000 });
});
await step('drink tab: Cancel on the pad, and the locked state', async () => {
  await page.fill('#name-input', 'nun');
  await page.click('.tile:has-text("María Núñez")');
  await page.waitForSelector('#checkin-anyway');
  await page.click('#checkin-anyway');
  await page.waitForSelector('.drink[data-item="water"]');
  await page.click('.drink[data-item="water"]');
  await page.waitForSelector('#pad.active');
  await page.click('.key[data-key="1"]');
  await page.click('.key[data-key="Delete"]');
  assert.equal(await page.locator('.dot.on').count(), 0);
  await page.click('.key[data-key="Cancel"]');
  assert.equal(await page.locator('#pad.active').count(), 0);
  await page.waitForSelector('#home.active', { timeout: 12000 });

  state.locked.add('cccccccccccccccccccc');
  await page.fill('#name-input', 'nun');
  await page.click('.tile:has-text("María Núñez")');
  await page.waitForSelector('#checkin-anyway');
  await page.click('#checkin-anyway');
  await page.waitForSelector('#tab.active');
  assert.equal(await page.locator('.drink').count(), 0);
  assert.match(await page.locator('#tab-msg').textContent(), /Purchases are paused for this account/);
  state.locked.delete('cccccccccccccccccccc');
  await page.waitForSelector('#home.active', { timeout: 7000 });
});

await step('success: "Back to check in" goes home at once, even on the long waiver hold, and the next person can start', async () => {
  await page.fill('#name-input', 'jas');
  await page.click('.tile:has-text("Jasmine Kim")');
  await page.click('#checkin');
  await page.waitForSelector('#success.active');
  assert.equal(await page.locator('#success-home').textContent(), 'Back to check in');
  const t0 = Date.now();
  await page.click('#success-home');
  await page.waitForSelector('#home.active', { timeout: 1000 });
  assert.ok(Date.now() - t0 < 1000, 'no wait for the timer');
  assert.equal(await page.inputValue('#name-input'), '');
  assert.equal(await page.locator('.tile').count(), 0);
  // The skipped timer does not fire later and bounce the next person home.
  await page.fill('#name-input', 'jack');
  await page.click('.tile:has-text("Jack Silva")');
  await page.waitForTimeout(5500);
  assert.equal(await page.locator('#confirm.active').count(), 1, 'still on the next person\'s confirm screen');
  await page.click('#back');
  await page.waitForSelector('#home.active');
});

await step('success: holds 5 seconds, not 3', async () => {
  await page.fill('#name-input', 'jack');
  await page.click('.tile:has-text("Jack Silva")');
  await page.click('#checkin');
  await page.waitForSelector('#success.active');
  await page.waitForTimeout(4000);
  assert.equal(await page.locator('#success.active').count(), 1, 'still up at 4 s');
  await page.waitForTimeout(2000);
  assert.equal(await page.locator('#home.active').count(), 1, 'home by 6 s');
});

await step('drink only: the home button opens drink mode; a tile says hi, no check-in, and a PIN buys', async () => {
  const checkinsBefore = state.checkins.length;
  const purchasesBefore = state.purchases.length;
  assert.equal(await page.locator('#drink-mode').isVisible(), true);
  assert.equal(await page.locator('#drink-mode').textContent(), 'Just a drink? Buy one here');
  assert.equal(await page.locator('#drink-exit').isVisible(), false);
  await page.click('#drink-mode');
  assert.equal(await page.locator('#home-title').textContent(), 'Buy a drink');
  assert.equal(await page.locator('#drink-mode').isVisible(), false);
  assert.equal(await page.locator('#drink-exit').isVisible(), true);
  await page.screenshot({ path: join(OUT, 'ipad-drink-mode.png') });
  await page.fill('#name-input', 'nun');
  await page.click('.tile:has-text("María Núñez")');
  await page.waitForSelector('#success.active.drink-only');
  await page.waitForSelector('.drink[data-item="gatorade"]');
  assert.equal(await page.locator('#drink-hello').textContent(), 'Hi María');
  assert.equal(await page.locator('#success .check').isVisible(), false);
  assert.equal(await page.locator('#success h2').isVisible(), false);
  assert.equal(await page.locator('#success-class').isVisible(), false);
  assert.equal(await page.locator('#tab-ask').textContent(), 'Thirsty?');
  await page.screenshot({ path: join(OUT, 'ipad-drink-only.png') });
  // Held well past the check-in screen's 5 seconds.
  await page.waitForTimeout(6000);
  assert.equal(await page.locator('#success.active').count(), 1);
  await page.click('.drink[data-item="gatorade"]');
  await page.waitForSelector('#pad.active');
  for (const k of ['1', '2', '3', '4']) await page.click(`.key[data-key="${k}"]`);
  await page.waitForFunction(() => /Added to your tab\. Gatorade, \$2\./.test(document.getElementById('tab-msg').textContent));
  assert.equal(state.purchases.length, purchasesBefore + 1);
  assert.equal(state.purchases.at(-1).item, 'gatorade');
  assert.equal(state.checkins.length, checkinsBefore, 'no check-in posted');
  await page.click('#success-home');
  await page.waitForSelector('#home.active');
  assert.equal(await page.locator('#home-title').textContent(), 'Check in', 'back to check-in mode');
  // The next person tapping a tile gets the check-in confirm, not drink mode.
  await page.fill('#name-input', 'jack');
  await page.click('.tile:has-text("Jack Silva")');
  await page.waitForSelector('#confirm.active');
  await page.click('#back');
  await page.waitForSelector('#home.active');
});
await step('drink only: a kid gets the adults line, a failure says so, and Back to check in leaves drink mode', async () => {
  const checkinsBefore = state.checkins.length;
  await page.click('#drink-mode');
  await page.fill('#name-input', 'jack');
  await page.click('.tile:has-text("Jack Silva")');
  await page.waitForFunction(() => /Drinks on the tab are for adult members\. Ask at the desk\./.test(document.getElementById('tab-msg').textContent));
  assert.equal(await page.locator('.drink').count(), 0);
  assert.equal(await page.locator('#drink-hello').textContent(), 'Hi Jack');
  await page.click('#success-home');
  await page.waitForSelector('#home.active');

  state.failStatus = true;
  await page.click('#drink-mode');
  await page.fill('#name-input', 'nun');
  await page.click('.tile:has-text("María Núñez")');
  await page.waitForFunction(() => /That didn't go through\. Ask at the desk\./.test(document.getElementById('tab-msg').textContent));
  assert.equal(await page.locator('.drink').count(), 0);
  state.failStatus = false;
  await page.click('#success-home');
  await page.waitForSelector('#home.active');
  assert.equal(state.checkins.length, checkinsBefore, 'no check-in posted');
  const queued = await page.evaluate(() => JSON.parse(localStorage.getItem('btt.checkin.queue') || '[]'));
  assert.equal(queued.length, 0, 'nothing queued');

  await page.click('#drink-mode');
  await page.fill('#name-input', 'ja');
  await page.waitForSelector('.tile');
  await page.click('#drink-exit');
  assert.equal(await page.locator('#home-title').textContent(), 'Check in');
  assert.equal(await page.locator('.tile').count(), 0);
  assert.equal(await page.inputValue('#name-input'), '');
  assert.equal(await page.locator('#drink-mode').isVisible(), true);
  // A check-in after drink mode shows the normal success screen.
  await page.fill('#name-input', 'jack');
  await page.click('.tile:has-text("Jack Silva")');
  await page.click('#checkin');
  await page.waitForSelector('#success.active');
  assert.equal(await page.locator('#success.drink-only').count(), 0);
  assert.equal(await page.locator('#success h2').isVisible(), true);
  assert.equal(await page.locator('#drink-hello').isVisible(), false);
  await page.waitForSelector('#home.active', { timeout: 7000 });
});

await step('shop: the home button opens the shop; products, then sizes, sold out greyed, a PIN buys', async () => {
  const checkinsBefore = state.checkins.length;
  const purchasesBefore = state.purchases.length;
  assert.equal(await page.locator('#shop-mode').isVisible(), true);
  assert.equal(await page.locator('#shop-mode').textContent(), 'Shop BTT gear');
  await page.click('#shop-mode');
  assert.equal(await page.locator('#home-title').textContent(), 'Shop BTT gear');
  assert.equal(await page.locator('#shop-mode').isVisible(), false);
  assert.equal(await page.locator('#drink-mode').isVisible(), false);
  assert.equal(await page.locator('#drink-exit').isVisible(), true);
  await page.fill('#name-input', 'nun');
  await page.click('.tile:has-text("María Núñez")');
  await page.waitForSelector('#success.active.drink-only');
  await page.waitForSelector('.drink:has-text("BTT Gi")');
  assert.equal(await page.locator('#drink-hello').textContent(), 'Hi María');
  assert.equal(await page.locator('#tab-ask').textContent(), 'Pick an item');
  assert.equal(await page.locator('#tab-note').textContent(), 'Charged to your account.');
  assert.deepEqual(await page.locator('.drink .n').allTextContents(), ['BTT Gi', 'BTT Youth Shorts']);
  assert.deepEqual(await page.locator('.drink .p').allTextContents(), ['from $139', '$45']);
  await page.screenshot({ path: join(OUT, 'ipad-shop-products.png') });
  await page.click('.drink:has-text("BTT Gi")');
  assert.equal(await page.locator('#tab-ask').textContent(), 'BTT Gi: pick a size');
  assert.equal(await page.locator('.drinks.sizes .drink').count(), 6);
  assert.equal(await page.locator('.drink:has-text("A5")').isDisabled(), true);
  assert.equal(await page.locator('.drink:has-text("A5") .p').textContent(), 'Sold out');
  await page.screenshot({ path: join(OUT, 'ipad-shop-sizes.png') });
  await page.click('.shop-back');
  assert.equal(await page.locator('#tab-ask').textContent(), 'Pick an item');
  await page.click('.drink:has-text("BTT Gi")');
  await page.click('.drink:has-text("A2H")');
  await page.waitForSelector('#pad.active');
  assert.equal(await page.locator('#pad-sub').textContent(), 'BTT Gi A2H, $159');
  for (const k of ['1', '2', '3', '4']) await page.click(`.key[data-key="${k}"]`);
  await page.waitForFunction(() => /Added to your tab\. BTT Gi A2H, \$159\./.test(document.getElementById('tab-msg').textContent));
  assert.equal(state.purchases.length, purchasesBefore + 1);
  assert.equal(state.purchases.at(-1).item, 'gi-a2h');
  assert.equal(state.checkins.length, checkinsBefore, 'no check-in posted');
  await page.click('#success-home');
  await page.waitForSelector('#home.active');
  assert.equal(await page.locator('#home-title').textContent(), 'Check in');
});
await step('shop: sold out at the last moment, no PIN yet, a kid, and a failure', async () => {
  // Sold out between the screen and the PIN.
  state.soldOut = 'shorts-m';
  await page.click('#shop-mode');
  await page.fill('#name-input', 'nun');
  await page.click('.tile:has-text("María Núñez")');
  await page.click('.drink:has-text("BTT Youth Shorts")');
  await page.click('.drink:has-text("M")');
  for (const k of ['1', '2', '3', '4']) await page.click(`.key[data-key="${k}"]`);
  await page.waitForFunction(() => /That size just sold out\. Ask at the desk\./.test(document.getElementById('tab-msg').textContent));
  state.soldOut = null;
  await page.click('#success-home');

  // No PIN: the products show with the setup panel, and a tap points at it.
  await page.click('#shop-mode');
  await page.fill('#name-input', 'jake');
  await page.click('.tile:has-text("Jake Miller")');
  await page.waitForSelector('#pin-panel');
  assert.equal(await page.locator('#pin-panel .pin-head').textContent(), 'Put purchases on your tab');
  await page.click('.drink:has-text("BTT Gi")');
  assert.equal(await page.locator('#tab-msg').textContent(), 'Set up your PIN first');
  assert.equal(await page.locator('.drinks.sizes').count(), 0);
  await page.click('#success-home');

  await page.click('#shop-mode');
  await page.fill('#name-input', 'jack');
  await page.click('.tile:has-text("Jack Silva")');
  await page.waitForFunction(() => /Purchases on the tab are for adult members\. Ask at the desk\./.test(document.getElementById('tab-msg').textContent));
  assert.equal(await page.locator('.drink').count(), 0);
  await page.click('#success-home');

  state.failShop = true;
  await page.click('#shop-mode');
  await page.fill('#name-input', 'nun');
  await page.click('.tile:has-text("María Núñez")');
  await page.waitForFunction(() => /That didn't go through\. Ask at the desk\./.test(document.getElementById('tab-msg').textContent));
  state.failShop = false;
  await page.click('#success-home');
  await page.waitForSelector('#home.active');
  assert.equal(await page.locator('#shop-mode').isVisible(), true);
});

await step('back button returns home', async () => {
  await page.fill('#name-input', 'jam');
  await page.click('.tile:has-text("Jamie Baker")');
  await page.click('#back');
  await page.waitForSelector('#home.active');
});
await step('offline: failed POST still shows success and queues with its original timestamp', async () => {
  state.failCheckins = true;
  const before = state.checkins.length;
  await page.fill('#name-input', 'jas');
  await page.click('.tile:has-text("Jasmine Kim")');
  await page.click('#checkin');
  await page.waitForSelector('#success.active');
  assert.equal(await page.locator('#success-class').textContent(), 'Kids 6-9, 11:00 AM');
  assert.equal(await page.locator('#success-count').textContent(), '');
  const queued = await page.evaluate(() => JSON.parse(localStorage.getItem('btt.checkin.queue') || '[]'));
  assert.equal(queued.length, 1);
  assert.equal(state.checkins.length, before);
  assert.match(await page.locator('#status').textContent(), /1 check-in waiting to sync/);
  await page.waitForSelector('#home.active', { timeout: 7000 });
  state.failCheckins = false;
  const ts = queued[0].clientTs;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => (localStorage.getItem('btt.checkin.queue') || '[]') === '[]');
  assert.equal(state.checkins.at(-1).clientTs, ts, 'original tap time retried');
  assert.equal(await page.locator('#status').textContent(), '');
});
await step('a new deploy is picked up on its own, only when nobody is at the screen', async () => {
  // A fresh page with a clock we can wind: the checks run every ten minutes
  // and wait for a minute of quiet.
  const ctx = await browser.newContext({ viewport: { width: 820, height: 1180 } });
  const kiosk = await ctx.newPage();
  await kiosk.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
  await kiosk.clock.install();
  let loads = 0;
  kiosk.on('load', () => { loads += 1; });
  await kiosk.goto(`${base}/`);
  await kiosk.waitForSelector('#name-input');
  await kiosk.waitForTimeout(300); // the page's first look at what is being served
  assert.equal(loads, 1);
  const settle = async (ms) => { await kiosk.clock.runFor(ms); await kiosk.waitForTimeout(400); };

  // Nothing new: ten quiet minutes later it is still the same page.
  await settle(11 * 60_000);
  assert.equal(loads, 1, 'no reload when nothing changed');

  // The wifi drops to a sign-in page. That is not a new version.
  state.portal = true;
  await settle(11 * 60_000);
  assert.equal(loads, 1, 'a sign-in page must never trigger a reload');
  state.portal = false;

  // A deploy lands, and the next look (at 30 minutes; we are at 22) comes
  // while someone is typing a name: it waits.
  state.deployed = 'one';
  await settle(8 * 60_000 - 20_000);
  await kiosk.fill('#name-input', 'ja');
  await settle(40_000);
  assert.equal(loads, 1, 'not while someone is at the screen');
  assert.equal(await kiosk.locator('#name-input').inputValue(), 'ja');
  await kiosk.fill('#name-input', 'jac');

  // They walk away. A minute later the screen goes home and the page reloads.
  await settle(61_000);
  await kiosk.waitForSelector('#name-input');
  assert.equal(loads, 2, 'reloaded once the screen was quiet');
  assert.equal(await kiosk.locator('#name-input').inputValue(), '');

  // The new page is now the one loaded: it does not reload again.
  await settle(25 * 60_000);
  assert.equal(loads, 2, 'one reload per deploy');

  // Offline: the check fails quietly, the page stays, and a queued check-in is still there after the next update.
  await ctx.setOffline(true);
  await settle(11 * 60_000);
  assert.equal(loads, 2, 'offline changes nothing');
  await ctx.setOffline(false);
  await kiosk.evaluate(() => localStorage.setItem('btt.checkin.queue', JSON.stringify([{ contactId: 'x', classStartLocal: '2026-09-05T11:00', className: 'Kids 6-9', clientTs: '2026-09-05T15:00:00.000Z' }])));
  state.deployed = 'two';
  await settle(11 * 60_000);
  await settle(61_000);
  await kiosk.waitForSelector('#name-input');
  assert.equal(loads, 3);
  state.deployed = null;
  await ctx.close();
});

await step('page text never shows an email, phone, billing, or status', async () => {
  const text = await page.evaluate(() => document.body.innerText);
  assert.doesNotMatch(text, /@|billing|inactive|balance/i);
  assert.doesNotMatch(text, /!/);
  assert.doesNotMatch(text, /—/);
});
await step('no page errors', () => assert.deepEqual(errors, []));
await ipad.close();

// ---------- phone ----------
const phone = await browser.newContext({ ...devices['iPhone 13'], deviceScaleFactor: 1 });
const p2 = await phone.newPage();
activePage = p2;
await p2.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
await p2.goto(`${base}/`);
await p2.waitForSelector('#name-input');
await p2.screenshot({ path: join(OUT, 'phone-home.png') });
await step('phone: search and confirm fit the viewport without horizontal scroll', async () => {
  await p2.fill('#name-input', 'ja');
  await p2.waitForSelector('.tile');
  await p2.screenshot({ path: join(OUT, 'phone-search.png') });
  const wide = await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(wide, false, 'horizontal overflow');
  const scrolls = await p2.evaluate(() => { const h = document.getElementById('home'); return h.scrollHeight > h.clientHeight && getComputedStyle(h).overflowY === 'auto'; });
  assert.equal(scrolls, true, 'tile list scrolls on a phone');
  await p2.click('.tile:has-text("Jack Silva")');
  await p2.waitForSelector('#checkin');
  const box = await p2.locator('#checkin').boundingBox();
  const vh = await p2.evaluate(() => window.innerHeight);
  assert.ok(box.y + box.height <= vh, 'check-in button is on screen');
  await p2.screenshot({ path: join(OUT, 'phone-confirm.png') });
});
await phone.close();

await browser.close();
server.close();
console.log(failures === 0 ? `\nall browser checks passed; screenshots in ${OUT}` : `\n${failures} browser check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
