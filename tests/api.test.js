'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createApp } = require('../server');

function makeMiniXlsx(rows) {
  const sheetRows = rows.map((r, ri) =>
    `<row r="${ri + 1}">${r.map((val, ci) => {
      const col = String.fromCharCode(65 + ci);
      const isNum = typeof val === 'number';
      return isNum
        ? `<c r="${col}${ri + 1}"><v>${val}</v></c>`
        : `<c r="${col}${ri + 1}" t="inlineStr"><is><t>${String(val)}</t></is></c>`;
    }).join('')}</row>`
  ).join('');
  const sheetXml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`;
  const data = Buffer.from(sheetXml, 'utf8');
  const comp = zlib.deflateRawSync(data);
  const nameBuf = Buffer.from('xl/worksheets/sheet1.xml', 'utf8');
  const hdr = Buffer.alloc(30);
  hdr.writeUInt32LE(0x04034b50, 0);
  hdr.writeUInt16LE(20, 4);
  hdr.writeUInt16LE(0, 6);
  hdr.writeUInt16LE(8, 8);
  hdr.writeUInt32LE(comp.length, 18);
  hdr.writeUInt32LE(data.length, 22);
  hdr.writeUInt16LE(nameBuf.length, 26);
  return Buffer.concat([hdr, nameBuf, comp]).toString('base64');
}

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

test('bag-size variants, pricing history, Plant+Pot POS & immutable historical invoices', async () => {
  const b0 = (await req('/api/bootstrap')).body;
  const areca = b0.plants[0];
  assert.equal(areca.variants.length, 7);
  const v15 = areca.variants.find(v => v.bag_size === '15x15');
  assert.equal(v15.price, 400);
  assert.equal(v15.loading_charge, 25);
  assert.equal(v15.stockStatus, 'Low Stock'); // 80 <= min 100

  const potCeramic = b0.pots.find(pt => pt.name.includes('Ceramic'));
  assert.ok(potCeramic && potCeramic.price === 150);

  // Add new bag-size variant (18x18)
  const addVar = await req('/api/plants/0/variants', {
    method: 'POST',
    body: JSON.stringify({ bagSize: '18x18', price: 620, loadingCharge: 35, stock: 60, minStock: 15, reorderQty: 40 })
  });
  assert.equal(addVar.status, 201);

  // POS checkout with Areca 15x15 (₹400) + Ceramic Pot (₹150) + Loading (₹25) = ₹575/unit x 2 = ₹1150 + 5% tax = ₹1207.5
  const potBefore = potCeramic.stock;
  const posRes = await req('/api/pos/checkout', {
    role: 'reception',
    method: 'POST',
    body: JSON.stringify({
      items: [{ id: 0, variantId: v15.id, potId: potCeramic.id, q: 2 }],
      pay: 'UPI',
      customer: 'Walk-in customer',
      nurseryId: 1
    })
  });
  assert.equal(posRes.status, 201);
  assert.equal(posRes.body.invoice.plantSub, 800);
  assert.equal(posRes.body.invoice.potTotal, 300);
  assert.equal(posRes.body.invoice.loadingTotal, 50);
  assert.equal(posRes.body.invoice.sub, 1150);

  // Variant stock and independent pot stock both deducted accurately
  const bAfter = (await req('/api/bootstrap')).body;
  assert.equal(bAfter.plants[0].variants.find(v => v.id === v15.id).stock, v15.stock - 2);
  assert.equal(bAfter.pots.find(pt => pt.id === potCeramic.id).stock, potBefore - 2);

  // Update variant price -> logs pricing history and NEVER changes historical invoice
  const upd = await req(`/api/variants/${v15.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ price: 460, loadingCharge: 30, reason: 'Summer revision' })
  });
  assert.equal(upd.status, 200);
  const varHist = await req('/api/plants/0/variants');
  assert.ok(varHist.body.pricingHistory.some(h => h.old_price === 400 && h.new_price === 460));

  const invs = await req('/api/invoices');
  const histInv = invs.body.invoices.find(i => i.invoice_no === posRes.body.invoice.no);
  assert.equal(histInv.items[0].price, 400);
  assert.equal(histInv.items[0].pot_price, 150);
  assert.equal(histInv.items[0].loading_charge, 25);

  // Restore original 400 price for clean subsequent assertions
  await req(`/api/variants/${v15.id}`, { method: 'PATCH', body: JSON.stringify({ price: 400, loadingCharge: 25, reason: 'Reset' }) });
});

test('variant image gallery strict isolation, customer sharing, and voice/text catalogue search', async () => {
  const b = (await req('/api/bootstrap')).body;
  const v9 = b.plants[0].variants.find(v => v.bag_size === '9x10');
  const v15 = b.plants[0].variants.find(v => v.bag_size === '15x15');
  const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  const up15 = await req(`/api/variants/${v15.id}/images`, {
    method: 'POST',
    body: JSON.stringify({ dataUrl: png1x1, caption: 'Areca 15x15 specimen' })
  });
  assert.equal(up15.status, 201);

  // Strict bag-size mapping: sharing a 15x15 image under 9x10 variant must be rejected
  const crossShare = await req('/api/images/share', {
    method: 'POST',
    body: JSON.stringify({
      variantId: v9.id,
      imageIds: [up15.body.image.id],
      channel: 'whatsapp',
      customerName: 'Green Vista Landscapes'
    })
  });
  assert.equal(crossShare.status, 400);

  // Valid share under 15x15 succeeds and records image share history
  const okShare = await req('/api/images/share', {
    method: 'POST',
    body: JSON.stringify({
      variantId: v15.id,
      imageIds: [up15.body.image.id],
      channel: 'email',
      customerName: 'Green Vista Landscapes'
    })
  });
  assert.equal(okShare.status, 201);

  // Unified text & voice search ("Areca Palm, 15 by 15 bag size" and typo "arika")
  const vs = await req('/api/catalogue/search?voice=1&q=' + encodeURIComponent('Areca Palm, 15 by 15 bag size'));
  assert.equal(vs.status, 200);
  assert.equal(vs.body.parsed.bagSize, '15x15');
  assert.equal(vs.body.results[0].plantId, 0);
  assert.equal(vs.body.results[0].matchedVariant.bag_size, '15x15');

  const typoSearch = await req('/api/catalogue/search?q=arika');
  assert.equal(typoSearch.status, 200);
  assert.equal(typoSearch.body.results[0].plantId, 0);
});

test('quotations separate workflow (no stock change until conversion), PDF/Excel/CSV AI import, and reorder PO', async () => {
  const b0 = (await req('/api/bootstrap')).body;
  const areca = b0.plants[0];
  const v8 = areca.variants.find(v => v.bag_size === '8x9');
  const v15 = areca.variants.find(v => v.bag_size === '15x15');
  const potCeramic = b0.pots[1];

  // Create new customer directly from quotation screen
  const newCust = await req('/api/customers', {
    method: 'POST',
    body: JSON.stringify({ name: 'Lotus Courtyard Villas', phone: '9848055566', email: 'buy@lotusvillas.in', address: 'Guntur' })
  });
  assert.equal(newCust.status, 201);

  // Create quotation -> must NOT deduct or reserve any variant/plant stock
  const qRes = await req('/api/quotations', {
    method: 'POST',
    body: JSON.stringify({
      cu: 'Lotus Courtyard Villas',
      disc: 0,
      tr: 1200,
      items: [{ plantId: 0, variantId: v8.id, potId: potCeramic.id, qty: 10 }]
    })
  });
  assert.equal(qRes.status, 201);
  const b1 = (await req('/api/bootstrap')).body;
  const v8AfterQuote = b1.plants[0].variants.find(v => v.id === v8.id);
  assert.equal(v8AfterQuote.stock, v8.stock);
  assert.equal(v8AfterQuote.res, v8.res);

  // Approve quotation -> locks snapshot & converts directly to invoice
  await req(`/api/quotations/${qRes.body.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'Approved' }) });
  const convInv = await req(`/api/quotations/${qRes.body.id}/convert`, {
    method: 'POST',
    body: JSON.stringify({ mode: 'invoice', pay: 'UPI' })
  });
  assert.equal(convInv.status, 200);
  assert.match(convInv.body.invoiceNo, /^INV-26-/);

  const b2 = (await req('/api/bootstrap')).body;
  assert.equal(b2.plants[0].variants.find(v => v.id === v8.id).stock, v8.stock - 10);

  // AI Document Import (CSV & PDF & XLSX)
  const impCsv = await req('/api/quotations/import-document', {
    method: 'POST',
    body: JSON.stringify({
      filename: 'villa-req.csv',
      rawText: 'Plant Name, Bag Size, Quantity\nArika Palm, 15x15, 50\nHibiscus, 11x11, 20\nUnknown Rare Orchid X, 8x9, 5'
    })
  });
  assert.equal(impCsv.status, 201);
  assert.equal(impCsv.body.matches[0].matchedPlantId, 0);
  assert.equal(impCsv.body.matches[0].matchedBagSize, '15x15');
  assert.equal(impCsv.body.matches[0].unitPrice, 400); // Strictly from DB!
  assert.equal(impCsv.body.matches[2].status, 'Unmatched');

  // Synthesize minimal uncompressed PDF and verify PDF extraction
  const pdfStr = '%PDF-1.4\n1 0 obj << /Length 68 >> stream\nBT /F1 12 Tf 72 720 Td (Jasmine 9x10 - 150) Tj ET\nendstream\nendobj\n%%EOF';
  const impPdf = await req('/api/quotations/import-document', {
    method: 'POST',
    body: JSON.stringify({ filename: 'garden-req.pdf', contentBase64: Buffer.from(pdfStr, 'latin1').toString('base64') })
  });
  assert.equal(impPdf.status, 201);
  assert.equal(impPdf.body.matches[0].matchedPlantName, 'Jasmine');
  assert.equal(impPdf.body.matches[0].qty, 150);

  // Synthesize real .xlsx (PKZIP OpenXML) and verify extraction + DB pricing match
  const xlsxB64 = makeMiniXlsx([
    ['Plant Name', 'Bag Size', 'Quantity'],
    ['Areca Palm', '15x15', 100],
    ['Hibiscus', '11x11', 50]
  ]);
  const impXlsx = await req('/api/quotations/import-document', {
    method: 'POST',
    body: JSON.stringify({ filename: 'customer-list.xlsx', contentBase64: xlsxB64 })
  });
  assert.equal(impXlsx.status, 201);
  assert.equal(impXlsx.body.fileType, 'excel');
  assert.equal(impXlsx.body.matches[0].matchedPlantName, 'Areca Palm');
  assert.equal(impXlsx.body.matches[0].matchedBagSize, '15x15');
  assert.equal(impXlsx.body.matches[0].qty, 100);
  assert.equal(impXlsx.body.matches[1].matchedPlantName, 'Hibiscus');
  assert.equal(impXlsx.body.matches[1].qty, 50);

  // Convert validated matches into Draft Quotation (requires approval)
  const draftRes = await req(`/api/quotations/import-document/${impCsv.body.importId}/create-draft`, {
    method: 'POST',
    body: JSON.stringify({
      customer: 'Lotus Courtyard Villas',
      lines: [
        { plantId: 0, variantId: v15.id, qty: 50 },
        { plantId: 4, qty: 20 }
      ]
    })
  });
  assert.equal(draftRes.status, 201);
  assert.match(draftRes.body.quotationId, /^QT-/);

  // Smart inventory reorder PO -> receiving PO updates exact 15x15 variant stock!
  const before15 = (await req('/api/bootstrap')).body.plants[0].variants.find(v => v.id === v15.id).stock;
  const poCreate = await req('/api/inventory/reorder-po', {
    method: 'POST',
    body: JSON.stringify({ variantId: v15.id, qty: 200 })
  });
  assert.equal(poCreate.status, 201);
  const poIdx = (await req('/api/bootstrap')).body.modules.purchases.findIndex(r => r[0] === poCreate.body.poNo);
  const poRecv = await req(`/api/modules/purchases/${poIdx}`, {
    method: 'PATCH',
    body: JSON.stringify({ statusIdx: 6, status: 'Received' })
  });
  assert.equal(poRecv.status, 200);
  const after15 = (await req('/api/bootstrap')).body.plants[0].variants.find(v => v.id === v15.id).stock;
  assert.equal(after15, before15 + 200);
});

test('POS manual loading charge override (per-item and bill-level)', async () => {
  await req('/api/auth/demo-enter', { method: 'POST', body: JSON.stringify({ role: 'owner' }) });
  const b0 = (await req('/api/bootstrap')).body;
  const v15 = b0.plants[0].variants.find(v => v.bag_size === '15x15');
  assert.ok(v15);

  // Per-item custom loading charge override (0 instead of default 25, or 65)
  const itemOverride = await req('/api/pos/checkout', {
    method: 'POST',
    body: JSON.stringify({
      items: [{ id: 0, variantId: v15.id, q: 2, loadingCharge: 65 }],
      customer: 'Walk-in customer',
      disc: 0,
      pay: 'Cash',
      nurseryId: 1
    })
  });
  assert.equal(itemOverride.status, 201);
  assert.equal(itemOverride.body.invoice.loadingTotal, 130);
  assert.equal(itemOverride.body.invoice.sub, 930);

  // Bill-level manualLoading override (e.g. negotiated flat loading ₹95 or ₹0)
  const billOverride = await req('/api/pos/checkout', {
    method: 'POST',
    body: JSON.stringify({
      items: [{ id: 0, variantId: v15.id, q: 2, loadingCharge: 25 }],
      manualLoading: 0,
      customer: 'Walk-in customer',
      disc: 0,
      pay: 'UPI',
      nurseryId: 1
    })
  });
  assert.equal(billOverride.status, 201);
  assert.equal(billOverride.body.invoice.loadingTotal, 0);
  assert.equal(billOverride.body.invoice.sub, 800);
});

test('POST /api/plants and /api/plants/import generate unique plant codes without constraint failure', async () => {
  await req('/api/auth/demo-enter', { method: 'POST', body: JSON.stringify({ role: 'owner' }) });
  const r1 = await req('/api/plants', {
    method: 'POST',
    body: JSON.stringify({ n: 'new flow', cat: 'Indoor', bagSize: '11x11', loadingCharge: 10, price: 20, stock: 82 })
  });
  assert.equal(r1.status, 201);
  assert.ok(r1.body.ok);

  const r2 = await req('/api/plants', {
    method: 'POST',
    body: JSON.stringify({ n: 'new flow 2', cat: 'Indoor', bagSize: '9x10', loadingCharge: 5, price: 35, stock: 40 })
  });
  assert.equal(r2.status, 201);
  assert.notEqual(r1.body.id, r2.body.id);

  const imp = await req('/api/plants/import', {
    method: 'POST',
    body: JSON.stringify({ items: [{ name: 'Bulk Fern', cat: 'Indoor', price: 120, stock: 25 }] })
  });
  assert.equal(imp.status, 201);
  assert.equal(imp.body.added, 1);

  // Multi-variant plant creation with sci, descr, photoDataUrl & PATCH metadata
  const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const mv = await req('/api/plants', {
    method: 'POST',
    body: JSON.stringify({
      n: 'Multi Palm',
      sci: 'Chrysalidocarpus',
      descr: 'Hardy patio palm',
      cat: 'Palms',
      bagSize: '11x11',
      price: 180,
      loadingCharge: 10,
      stock: 40,
      photoDataUrl: TINY_PNG,
      variants: [{ bagSize: '15x15', price: 420, loadingCharge: 25, stock: 15 }]
    })
  });
  assert.equal(mv.status, 201);
  assert.ok(mv.body.code);

  const patchP = await req(`/api/plants/${mv.body.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ name: 'Multi Palm Plus', descr: 'Updated care guide' })
  });
  assert.equal(patchP.status, 200);

  const bMv = (await req('/api/bootstrap')).body;
  const createdP = bMv.plants.find(x => x.id === mv.body.id);
  assert.equal(createdP.n, 'Multi Palm Plus');
  assert.equal(createdP.descr, 'Updated care guide');
  assert.equal(createdP.variants.length, 2);
  assert.equal(createdP.stock, 55);

  // Variant image primary & replace controls without affecting stock
  const v1 = createdP.variants[0];
  const img2 = await req(`/api/variants/${v1.id}/images`, {
    method: 'POST',
    body: JSON.stringify({ dataUrl: TINY_PNG, caption: 'Second angle' })
  });
  assert.equal(img2.status, 201);
  const setPrim = await req(`/api/variant-images/${img2.body.image.id}/primary`, { method: 'POST' });
  assert.equal(setPrim.status, 200);
  const repl = await req(`/api/variant-images/${img2.body.image.id}/replace`, {
    method: 'POST',
    body: JSON.stringify({ dataUrl: TINY_PNG, caption: 'Replaced angle' })
  });
  assert.equal(repl.status, 200);

  const bAfterImg = (await req('/api/bootstrap')).body;
  const v1After = bAfterImg.plants.find(x => x.id === mv.body.id).variants.find(x => x.id === v1.id);
  assert.equal(v1After.stock, v1.stock);
  assert.equal(v1After.images[0].id, img2.body.image.id);
  assert.equal(v1After.images[0].is_primary, 1);

  // Duplicate SKU must return sanitized 409 (no raw SQLite constraint leak)
  const dupSku = await req(`/api/plants/${mv.body.id}/variants`, {
    method: 'POST',
    body: JSON.stringify({ bagSize: '18x18', price: 650, sku: v1.sku })
  });
  assert.equal(dupSku.status, 409);
  assert.ok(!/SQLITE_CONSTRAINT|UNIQUE constraint/i.test(dupSku.body.error));
});

test('POS manual customer details, transport charges, optional GST, and split payments', async () => {
  await req('/api/auth/demo-enter', { method: 'POST', body: JSON.stringify({ role: 'owner' }) });
  const beforeClose = (await req('/api/pos/closing')).body;
  const b0 = (await req('/api/bootstrap')).body;
  const v15 = b0.plants[0].variants.find(v => v.bag_size === '15x15');

  // Mismatched split sum rejected with 400
  const badSplit = await req('/api/pos/checkout', {
    method: 'POST',
    body: JSON.stringify({
      items: [{ id: 0, variantId: v15.id, q: 2, loadingCharge: 0 }],
      transport: 150,
      gstEnabled: false,
      pay: 'Split',
      splits: [{ method: 'Cash', amount: 400 }, { method: 'UPI', amount: 100 }],
      customer: 'Walk-in customer'
    })
  });
  assert.equal(badSplit.status, 400);

  // Valid split + manual new customer + transport + No GST (total: 800 + 0 load + 150 transport = 950)
  const goodRes = await req('/api/pos/checkout', {
    method: 'POST',
    body: JSON.stringify({
      items: [{ id: 0, variantId: v15.id, q: 2, loadingCharge: 0 }],
      transport: 150,
      gstEnabled: false,
      pay: 'Split',
      splits: [{ method: 'Cash', amount: 400 }, { method: 'UPI', amount: 550 }],
      customer: 'Ramesh Landscapes',
      customerPhone: '9848055443',
      customerAddress: 'Rajahmundry'
    })
  });
  assert.equal(goodRes.status, 201);
  assert.equal(goodRes.body.invoice.transportTotal, 150);
  assert.equal(goodRes.body.invoice.gstEnabled, false);
  assert.equal(goodRes.body.invoice.tax, 0);
  assert.equal(goodRes.body.invoice.tot, 950);
  assert.equal(goodRes.body.invoice.customerPhone, '9848055443');

  // Verify customer saved in CRM & closing splits accurate
  const bAfter = (await req('/api/bootstrap')).body;
  const savedCust = bAfter.customers.find(c => c.name === 'Ramesh Landscapes');
  assert.ok(savedCust);
  assert.equal(savedCust.phone, '9848055443');

  const afterClose = (await req('/api/pos/closing')).body;
  assert.equal(afterClose.byPay.Cash, beforeClose.byPay.Cash + 400);
  assert.equal(afterClose.byPay.UPI, beforeClose.byPay.UPI + 550);
});

test('DELETE /api/quotations/:id clears draft quotations without affecting stock and blocks Won quotations', async () => {
  await req('/api/auth/demo-enter', { method: 'POST', body: JSON.stringify({ role: 'owner' }) });
  const b0 = (await req('/api/bootstrap')).body;
  const v8 = b0.plants[0].variants.find(v => v.bag_size === '8x9');

  const qRes = await req('/api/quotations', {
    method: 'POST',
    body: JSON.stringify({ cu: 'Walk-in customer', disc: 0, tr: 0, items: [{ plantId: 0, variantId: v8.id, qty: 5 }] })
  });
  assert.equal(qRes.status, 201);

  const delRes = await req(`/api/quotations/${qRes.body.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);

  const b1 = (await req('/api/bootstrap')).body;
  assert.ok(!b1.quotations.some(q => q.id === qRes.body.id));
  assert.equal(b1.plants[0].variants.find(v => v.id === v8.id).stock, v8.stock);

  const wonQ = b1.quotations.find(q => q.st === 'Won');
  if (wonQ) {
    const blocked = await req(`/api/quotations/${wonQ.id}`, { method: 'DELETE' });
    assert.equal(blocked.status, 409);
  }
});

test('Quotation image & camera import stores preview image, matches catalogue from OCR text, and handles blank fallback cleanly', async () => {
  await req('/api/auth/demo-enter', { method: 'POST', body: JSON.stringify({ role: 'owner' }) });
  const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  // Blank image (no OCR text) returns 201 with imageUrl and needsReview:true instead of corrupting binary as CSV
  const blankImg = await req('/api/quotations/import-document', {
    method: 'POST',
    body: JSON.stringify({ filename: 'camera-quotation.jpg', contentBase64: TINY_PNG, rawText: '' })
  });
  assert.equal(blankImg.status, 201);
  assert.equal(blankImg.body.fileType, 'image');
  assert.equal(blankImg.body.needsReview, true);
  assert.ok(blankImg.body.imageUrl && blankImg.body.imageUrl.startsWith('/uploads/'));

  // Image + extracted OCR text matches catalogue DB pricing cleanly
  const ocrImg = await req('/api/quotations/import-document', {
    method: 'POST',
    body: JSON.stringify({
      filename: 'captured-quote.png',
      contentBase64: TINY_PNG,
      rawText: 'Areca Palm 15x15 - 10\nHibiscus 11x11 - 5'
    })
  });
  assert.equal(ocrImg.status, 201);
  assert.equal(ocrImg.body.fileType, 'image');
  assert.equal(ocrImg.body.needsReview, false);
  assert.equal(ocrImg.body.matches.length, 2);
  assert.equal(ocrImg.body.matches[0].matchedPlantName, 'Areca Palm');
  assert.equal(ocrImg.body.matches[0].unitPrice, 400);

  // Create Draft Quotation directly from matched image import
  const draftImg = await req(`/api/quotations/import-document/${ocrImg.body.importId}/create-draft`, {
    method: 'POST',
    body: JSON.stringify({
      customer: 'Walk-in customer',
      lines: ocrImg.body.matches.map(m => ({ plantId: m.matchedPlantId, variantId: m.matchedVariantId, qty: m.qty }))
    })
  });
  assert.equal(draftImg.status, 201);
  assert.match(draftImg.body.quotationId, /^QT-/);
});

test('Invoices store date filters, custom invoices, MIS revenue/cash/upi/card/pending metrics, and due settlement', async () => {
  await req('/api/auth/demo-enter', { method: 'POST', body: JSON.stringify({ role: 'owner' }) });
  const td = new Date().toISOString().slice(0, 10);
  const tenDaysAgo = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);

  // Seeded invoices exist across today, 7d, 30d
  const rToday = await req('/api/invoices?range=today');
  assert.equal(rToday.status, 200);
  assert.ok(rToday.body.invoices.length >= 5);
  assert.ok(rToday.body.invoices.every(i => i.invoice_date === td));

  const r7 = await req('/api/invoices?range=7d');
  assert.ok(r7.body.invoices.length > rToday.body.invoices.length);

  const rAll = await req('/api/invoices?range=all');
  assert.ok(rAll.body.invoices.length >= 9);

  // Custom invoice creation with custom title & separate date (Pending Credit)
  const customInv = await req('/api/invoices', {
    method: 'POST',
    body: JSON.stringify({
      invoiceTitle: 'Botanical Courtyard Custom Bill',
      invoiceDate: tenDaysAgo,
      payMethod: 'Credit',
      customer: 'Ramesh Landscaping',
      itemLabel: 'Areca Palm (15x15)',
      qty: 5,
      amount: 2000,
      loadingTotal: 100,
      transportTotal: 150,
      gstEnabled: false
    })
  });
  assert.equal(customInv.status, 201);
  assert.equal(customInv.body.invoiceDate, tenDaysAgo);
  assert.equal(customInv.body.invoiceTitle, 'Botanical Courtyard Custom Bill');
  assert.equal(customInv.body.total, 2250);

  // Custom date filter returns our custom invoice by separate invoiceDate
  const rCustom = await req(`/api/invoices?range=custom&from=${tenDaysAgo}&to=${tenDaysAgo}`);
  assert.equal(rCustom.status, 200);
  assert.ok(rCustom.body.invoices.some(i => i.invoice_no === customInv.body.invoiceNo && i.invoice_title === 'Botanical Courtyard Custom Bill'));

  // MIS endpoint reports today + period metrics + analysis + CSV export
  const misBefore = await req('/api/mis?range=30d');
  assert.equal(misBefore.status, 200);
  assert.ok(misBefore.body.today.revenue > 0);
  assert.ok(misBefore.body.period.cash > 0);
  assert.ok(misBefore.body.period.upi > 0);
  assert.ok(misBefore.body.period.card > 0);
  assert.ok(misBefore.body.period.pendingDues >= 2250);
  assert.ok(Array.isArray(misBefore.body.analysis.insights) && misBefore.body.analysis.insights.length >= 3);
  assert.ok(Array.isArray(misBefore.body.dailySeries) && misBefore.body.dailySeries.length >= 2);

  // Settle Pending Credit due via UPI
  const settle = await req(`/api/invoices/${encodeURIComponent(customInv.body.invoiceNo)}/settle`, {
    method: 'POST',
    body: JSON.stringify({ method: 'UPI' })
  });
  assert.equal(settle.status, 200);
  assert.equal(settle.body.paidStatus, 'Paid');

  const misAfter = await req('/api/mis?range=30d');
  assert.equal(misAfter.body.period.upi, misBefore.body.period.upi + 2250);
  assert.equal(misAfter.body.period.pendingDues, misBefore.body.period.pendingDues - 2250);

  // CSV export includes custom invoice
  const csvRes = await req('/api/mis/export?range=30d');
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.body, /Botanical Courtyard Custom Bill/);
});
