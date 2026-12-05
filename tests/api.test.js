'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');

let server;
let baseUrl;
let tmpDir;

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'greenos-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const uploadsDir = path.join(tmpDir, 'uploads');
  const app = createApp({ dbPath, uploadsDir, disableAutoBackup: true, disableAutoImageFetch: true });
  server = app.server;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(pathname, opts = {}) {
  const res = await fetch(baseUrl + pathname, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      'X-Greenos-Role': opts.role || 'owner',
      ...(opts.headers || {})
    }
  });
  const ct = res.headers.get('content-type') || '';
  const body = ct.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, body, headers: res.headers };
}

test('health and initial bootstrap data', async () => {
  const h = await req('/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.body.ok, true);
  assert.equal(h.body.plants, 55);

  const b = await req('/api/bootstrap');
  assert.equal(b.status, 200);
  assert.equal(b.body.nurseries.length, 3);
  assert.equal(b.body.plants.length, 55);
  assert.equal(b.body.zones.length, 24);
  assert.equal(b.body.quotations.length, 4);
  assert.equal(b.body.tasks.length, 7);
});

test('server-side RBAC blocks worker and enforces receptionist discount limits', async () => {
  const wb = await req('/api/bootstrap', { role: 'worker' });
  assert.equal(wb.status, 200);
  assert.equal(wb.body.plants[0].price, null);
  assert.equal(wb.body.leads.length, 0);
  assert.equal(wb.body.modules.finance.length, 0);

  const wPos = await req('/api/pos/checkout', {
    role: 'worker',
    method: 'POST',
    body: JSON.stringify({ items: [{ id: 0, q: 1 }], pay: 'Cash' })
  });
  assert.equal(wPos.status, 403);

  const rDisc = await req('/api/pos/checkout', {
    role: 'reception',
    method: 'POST',
    body: JSON.stringify({ items: [{ id: 0, q: 1 }], disc: 10, pay: 'UPI' })
  });
  assert.equal(rDisc.status, 403);

  const qAppr = await req('/api/quotations/QT-2291', {
    role: 'reception',
    method: 'PATCH',
    body: JSON.stringify({ status: 'Approved' })
  });
  assert.equal(qAppr.status, 403);
});

test('POS checkout updates stock, ledger, closing totals and blocks oversell', async () => {
  const before = (await req('/api/bootstrap')).body.plants[7]; // Marigold: stock 10950, res 1200
  const checkout = await req('/api/pos/checkout', {
    role: 'reception',
    method: 'POST',
    body: JSON.stringify({
      items: [{ id: 7, q: 10 }, { id: 5, q: 2 }, { id: 15, q: 1 }],
      combos: [0],
      disc: 5,
      pay: 'UPI',
      customer: 'Walk-in customer',
      nurseryId: 1
    })
  });
  assert.equal(checkout.status, 201);
  assert.equal(checkout.body.invoice.offer_savings ?? checkout.body.invoice.off, 71);

  const after = (await req('/api/bootstrap')).body.plants[7];
  assert.equal(after.stock, before.stock - 10);

  const led = await req('/api/plants/7/ledger');
  assert.equal(led.status, 200);
  assert.equal(led.body.entries[0].t, 'Sale');
  assert.equal(led.body.entries[0].q, -10);

  const oversell = await req('/api/pos/checkout', {
    method: 'POST',
    body: JSON.stringify({ items: [{ id: 1, q: 999 }], pay: 'Cash' })
  });
  assert.equal(oversell.status, 400);

  const closing = await req('/api/pos/closing');
  assert.equal(closing.status, 200);
  assert.ok(closing.body.count >= 1);
  assert.ok(closing.body.byPay.UPI > 0);
});

test('inventory adjust and audit enforce available bounds and log ledger entries', async () => {
  const bad = await req('/api/inventory/adjust', {
    method: 'POST',
    body: JSON.stringify({ plantId: 1, type: 'Damaged', qty: 500, reason: 'Test' })
  });
  assert.equal(bad.status, 400);

  const ok = await req('/api/inventory/adjust', {
    method: 'POST',
    body: JSON.stringify({ plantId: 0, type: 'Stock receipt', qty: 25, reason: 'GRN-TEST-1' })
  });
  assert.equal(ok.status, 200);

  const led = await req('/api/plants/0/ledger');
  assert.equal(led.body.entries[0].n, 'GRN-TEST-1');
  assert.equal(led.body.entries[0].q, 25);
});

test('quotation approval by owner and conversion reserves stock and creates order', async () => {
  const appr = await req('/api/quotations/QT-2291', {
    role: 'owner',
    method: 'PATCH',
    body: JSON.stringify({ status: 'Approved' })
  });
  assert.equal(appr.status, 200);

  const beforeRes = (await req('/api/bootstrap')).body.plants[1].res;
  const conv = await req('/api/quotations/QT-2291/convert', { method: 'POST' });
  assert.equal(conv.status, 200);
  assert.match(conv.body.orderNo, /^SO-\d+$/);

  const b = (await req('/api/bootstrap')).body;
  assert.equal(b.plants[1].res, beforeRes + 24);
  assert.equal(b.modules.orders[0][0], conv.body.orderNo);
});

test('CRM leads, shop enquiry, care tasks, worker logs, marketing & modules persist', async () => {
  const lead = await req('/api/leads', {
    method: 'POST',
    body: JSON.stringify({ n: 'Lotus Villa', d: '50 hibiscus', src: 'WhatsApp', val: 12000 })
  });
  assert.equal(lead.status, 201);

  const move = await req(`/api/leads/${lead.body.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ stage: 'Contacted' })
  });
  assert.equal(move.status, 200);

  const shopEnq = await req('/api/shop/enquiry', {
    method: 'POST',
    body: JSON.stringify({ n: 'Arjun', d: '10 Areca Palms', src: 'Website', val: 4500 })
  });
  assert.equal(shopEnq.status, 201);

  const task = await req('/api/care-tasks/2', {
    role: 'worker',
    method: 'PATCH',
    body: JSON.stringify({ done: true })
  });
  assert.equal(task.status, 200);

  const wlog = await req('/api/worker/logs', {
    role: 'worker',
    method: 'POST',
    body: JSON.stringify({ actionType: 'prob', zoneName: 'Shade house B', qty: 5, plantCode: 'KDM-B-00800' })
  });
  assert.equal(wlog.status, 201);

  const post = await req('/api/social-posts', {
    method: 'POST',
    body: JSON.stringify({ day: 6, pl: ['Instagram'], pid: 4, ty: 'Offer', cap: 'Special hibiscus' })
  });
  assert.equal(post.status, 201);

  const camp = await req('/api/campaigns', {
    method: 'POST',
    body: JSON.stringify({ title: 'Test Offer', audience: 'Retail customers', count: 500 })
  });
  assert.equal(camp.status, 201);

  const modStatus = await req('/api/modules/alerts/0', {
    method: 'PATCH',
    body: JSON.stringify({ statusIdx: 4, status: 'Read' })
  });
  assert.equal(modStatus.status, 200);

  const csv = await req('/api/reports/0/export');
  assert.equal(csv.status, 200);
  assert.match(csv.body, /Areca Palm/);
});

test('plant photo upload and add nursery work end-to-end', async () => {
  const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const up = await req('/api/plants/0/photo', {
    method: 'POST',
    body: JSON.stringify({ dataUrl: png1x1 })
  });
  assert.equal(up.status, 200);
  assert.match(up.body.img, /^\/uploads\/plant-0\.png/);

  const imgRes = await fetch(baseUrl + up.body.img);
  assert.equal(imgRes.status, 200);

  const nur = await req('/api/nurseries', {
    method: 'POST',
    body: JSON.stringify({ name: 'Tirupati Nursery', city: 'Tirupati', manager: 'Ramesh' })
  });
  assert.equal(nur.status, 201);
  const b = (await req('/api/bootstrap')).body;
  assert.equal(b.nurseries.length, 4);
  assert.equal(b.zones.length, 32);
});

test('OTP and PIN auth issues HttpOnly cookie and blocks privilege escalation', async () => {
  const pinLogin = await fetch(baseUrl + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mobile: '9848000001', otp: '1234', pin: '1234' })
  });
  assert.equal(pinLogin.status, 200);
  const pinJson = await pinLogin.json();
  assert.equal(pinJson.user.role, 'owner');

  const otpReq = await req('/api/auth/request-otp', {
    method: 'POST',
    body: JSON.stringify({ mobile: '9848000003' }) // Divya (reception)
  });
  assert.equal(otpReq.status, 200);
  assert.match(otpReq.body.demoOtp, /^\d{4}$/);

  const loginRes = await fetch(baseUrl + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mobile: '9848000003', otp: otpReq.body.demoOtp })
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^greenos_sid=/);

  // Authenticated receptionist cannot escalate via header or switch-role
  const escAttempt = await req('/api/auth/switch-role', {
    method: 'POST',
    headers: { Cookie: cookie },
    body: JSON.stringify({ role: 'owner' })
  });
  assert.equal(escAttempt.status, 403);

  const nurAttempt = await req('/api/nurseries', {
    method: 'POST',
    headers: { Cookie: cookie, 'X-Greenos-Role': 'owner' },
    body: JSON.stringify({ name: 'Hack Nursery', city: 'X' })
  });
  assert.equal(nurAttempt.status, 403);
});

test('cross-module automation: purchases stock-in, transfer move, finance receipt & low-stock alert', async () => {
  // 1. Purchase PO-0611 ("Areca seedlings × 5,000") marked Received -> adds +5000 to Areca Palm
  const beforeAreca = (await req('/api/bootstrap')).body.plants[0].stock;
  const poIdx = (await req('/api/bootstrap')).body.modules.purchases.findIndex(r => r[0] === 'PO-0611');
  const poRecv = await req(`/api/modules/purchases/${poIdx}`, {
    method: 'PATCH',
    body: JSON.stringify({ statusIdx: 6, status: 'Received' })
  });
  assert.equal(poRecv.status, 200);
  assert.match(poRecv.body.row[5], /^GRN-/);
  const afterAreca = (await req('/api/bootstrap')).body.plants[0].stock;
  assert.equal(afterAreca, beforeAreca + 5000);

  // 2. Transfer TR-0418 ("Kadiyam -> Hyderabad, Areca Palm × 600") marked Received -> updates per-nursery stock
  const beforePns = (await req('/api/bootstrap')).body.plants[0].byNursery;
  const trIdx = (await req('/api/bootstrap')).body.modules.transfers.findIndex(r => r[0] === 'TR-0418');
  const trRecv = await req(`/api/modules/transfers/${trIdx}`, {
    method: 'PATCH',
    body: JSON.stringify({ statusIdx: 6, status: 'Received' })
  });
  assert.equal(trRecv.status, 200);
  const afterPns = (await req('/api/bootstrap')).body.plants[0].byNursery;
  assert.equal(afterPns[1].stock, beforePns[1].stock - 600);
  assert.equal(afterPns[3].stock, beforePns[3].stock + 600);

  // 3. Finance payment receipt reduces customer outstanding
  const custBefore = (await req('/api/bootstrap')).body.customers.find(c => c.name === 'Sri Lakshmi Wholesale Plants');
  assert.equal(custBefore.outstanding, '₹3.6 L');
  const finRec = await req('/api/modules/finance', {
    method: 'POST',
    body: JSON.stringify({ row: ['RC-5599', 'Payment receipt', 'Sri Lakshmi Wholesale Plants', 'Kadiyam', '₹1,00,000', 'Today', 'Cleared'] })
  });
  assert.equal(finRec.status, 201);
  const custAfter = (await req('/api/bootstrap')).body.customers.find(c => c.name === 'Sri Lakshmi Wholesale Plants');
  assert.equal(custAfter.outstanding, '₹2.6 L');

  // 4. Low-stock auto-alert triggered when write-off pushes stock below min_stock (Snake Plant id 3: min 300)
  const snakeAvail = (await req('/api/bootstrap')).body.plants[3].stock;
  const drop = await req('/api/inventory/adjust', {
    method: 'POST',
    body: JSON.stringify({ plantId: 3, type: 'Damaged', qty: snakeAvail - 100, reason: 'Storm test' })
  });
  assert.equal(drop.status, 200);
  const alerts = (await req('/api/bootstrap')).body.modules.alerts;
  assert.ok(alerts.some(a => a[0].includes('Snake Plant') && a[4] === 'New'));
});

test('branch analytics, messaging outbox, GSTR-1/Tally export, weather & DB backup', async () => {
  const b2 = await req('/api/bootstrap?nur=2');
  assert.equal(b2.status, 200);
  assert.equal(b2.body.nurseryId, 2);
  assert.ok(b2.body.analytics.totalStock > 0);
  assert.ok(b2.body.analytics.categoryShare.length === 6);

  const msg = await req('/api/messages/send', {
    method: 'POST',
    body: JSON.stringify({ channel: 'whatsapp', recipient: '9848000001', templateName: 'Invoice PDF', body: 'Test msg', refCode: 'INV-1' })
  });
  assert.equal(msg.status, 201);
  assert.ok(msg.body.externalId);

  const wh = await req('/api/webhooks/whatsapp', {
    method: 'POST',
    body: JSON.stringify({ externalId: msg.body.externalId, status: 'Delivered' })
  });
  assert.equal(wh.status, 200);

  const gstr = await req('/api/finance/export?format=gstr1');
  assert.equal(gstr.status, 200);
  assert.match(gstr.body, /"Invoice No","Date","Customer"/);

  const tally = await req('/api/finance/export?format=tally');
  assert.equal(tally.status, 200);
  assert.match(tally.body, /<ENVELOPE>/);

  const wx = await req('/api/weather?nur=1');
  assert.equal(wx.status, 200);
  assert.equal(wx.body.city, 'Kadiyam');

  const bkp = await req('/api/system/backup', { method: 'POST' });
  assert.equal(bkp.status, 201);
  assert.match(bkp.body.filename, /^greenos-backup-.*\.db$/);
  assert.ok(bkp.body.sizeBytes > 0);
});

test('PWA manifest, service worker, and iOS/Android icons are served cleanly', async () => {
  const man = await fetch(baseUrl + '/manifest.webmanifest');
  assert.equal(man.status, 200);
  assert.match(man.headers.get('content-type'), /manifest\+json/);
  const mj = await man.json();
  assert.equal(mj.display, 'standalone');
  assert.equal(mj.icons.length, 3);

  const sw = await fetch(baseUrl + '/sw.js');
  assert.equal(sw.status, 200);
  assert.equal(sw.headers.get('service-worker-allowed'), '/');

  for (const iconPath of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png', '/apple-touch-icon.png']) {
    const icRes = await fetch(baseUrl + iconPath);
    assert.equal(icRes.status, 200, iconPath);
    assert.match(icRes.headers.get('content-type'), /image\/png/);
  }
});
