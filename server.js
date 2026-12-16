'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { initDb } = require('./db/seed');
const { fetchImageForPlant, fetchImagesBatch } = require('./lib/imageFetcher');
const {
  normalizeBagSize,
  formatBagSize,
  getStockStatus,
  calculateLinePricing,
  searchCatalogue,
  matchImportedRequirements
} = require('./lib/catalogueEngine');
const { parseDocumentRequirements } = require('./lib/docParser');

const ROLE_ACCESS = {
  owner: null,
  manager: new Set([
    'overview','mis','nurseries','catalog','inventory','lifecycle','production','map',
    'care','health','worker','crm','quotes','pos','invoices','orders','reservations',
    'social','bulk','leads','shop','purchases','suppliers','transfers','delivery',
    'landscaping','finance','employees','tasks','reports','alerts'
  ]),
  reception: new Set(['pos','invoices','shop','crm','quotes','orders','reservations','catalog','alerts']),
  worker: new Set(['worker'])
};

const DISC_LIMIT = { owner: 25, manager: 15, reception: 5, worker: 0 };

const COMBO = [
  ['Festival pooja pack', 'marigold', [[7, 10], [5, 2], [15, 1]], 71, 'Marigold × 10, Jasmine × 2, Tulsi × 1'],
  ['Balcony starter', 'pothos', [[22, 1], [3, 1], [17, 1]], 71, 'Money plant, Snake plant, Peace lily'],
  ['Fruit garden trio', 'mango', [[8, 1], [9, 1], [25, 1]], 51, 'Mango, Guava, Lemon']
];

const NURSERY_COORDS = {
  0: { name: 'Kadiyam', lat: 16.917, lon: 81.825 },
  1: { name: 'Kadiyam', lat: 16.917, lon: 81.825 },
  2: { name: 'Visakhapatnam', lat: 17.781, lon: 83.385 },
  3: { name: 'Hyderabad', lat: 17.460, lon: 78.366 }
};

const SESSION_SECRET = process.env.SESSION_SECRET || 'greenos-dev-secret-2026';
const hashPin = pin => crypto.createHash('sha256').update('greenos:' + String(pin)).digest('hex');

function signSid(sid) {
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(sid).digest('hex');
  return `${sid}.${sig}`;
}

function verifySid(token) {
  if (!token || !token.includes('.')) return null;
  const idx = token.lastIndexOf('.');
  const sid = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(sid).digest('hex');
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  return sid;
}

function parseCookies(req) {
  const hdr = req.headers.cookie || '';
  const out = {};
  for (const part of hdr.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return out;
}

function canAccess(role, moduleKey) {
  if (!ROLE_ACCESS[role]) return true;
  return ROLE_ACCESS[role].has(moduleKey);
}

function inr(n) {
  return '₹' + Math.round(n).toLocaleString('en-IN');
}

function parseInr(s) {
  if (typeof s === 'number') return s;
  const str = String(s || '').trim();
  if (!str || str === '—') return 0;
  const num = parseFloat(str.replace(/[₹,\sA-Za-z]/g, ''));
  if (!Number.isFinite(num)) return 0;
  if (/Cr/i.test(str)) return Math.round(num * 1e7);
  if (/L\b/i.test(str)) return Math.round(num * 1e5);
  if (/K\b/i.test(str)) return Math.round(num * 1e3);
  return Math.round(num);
}

function fmtCompactInr(val) {
  const n = Math.max(0, Math.round(val));
  if (n === 0) return '—';
  if (n >= 1e7) return '₹' + (n / 1e7).toFixed(2) + ' Cr';
  if (n >= 1e5) return '₹' + (n / 1e5).toFixed(1) + ' L';
  return '₹' + n.toLocaleString('en-IN');
}

function nowLabel() {
  const d = new Date();
  return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
}

function todayDateLabel() {
  return new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

function saveDataUrlImage(uploadsDir, fileBase, dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return null;
  const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i.exec(dataUrl);
  if (!match) return null;
  const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
  const buf = Buffer.from(match[2], 'base64');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const fname = `${fileBase}.${ext}`;
  fs.writeFileSync(path.join(uploadsDir, fname), buf);
  return `/uploads/${fname}?v=${Date.now()}`;
}

function createApp(options = {}) {
  const isVercel = !!process.env.VERCEL;
  const bundledDb = path.join(__dirname, 'data', 'greenos.db');
  const bundledUploadsDir = path.join(__dirname, 'uploads');
  let resolvedDbPath = options.dbPath;
  if (!resolvedDbPath && isVercel) {
    resolvedDbPath = '/tmp/greenos.db';
    if (!fs.existsSync(resolvedDbPath) && fs.existsSync(bundledDb)) {
      fs.copyFileSync(bundledDb, resolvedDbPath);
    }
  }
  const db = initDb({ dbPath: resolvedDbPath });
  const publicDir = options.publicDir || path.join(__dirname, 'public');
  const uploadsDir = options.uploadsDir || (isVercel ? '/tmp/uploads' : bundledUploadsDir);
  const backupsDir = options.backupsDir || (isVercel ? '/tmp/backups' : path.join(path.dirname(resolvedDbPath || bundledDb), 'backups'));
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(backupsDir, { recursive: true });

  const weatherCache = new Map();

  function getMeta(key, fallback) {
    const row = db.prepare('SELECT meta_value FROM app_meta WHERE meta_key = ?').get(key);
    return row ? row.meta_value : fallback;
  }

  function setMeta(key, val) {
    db.prepare('INSERT INTO app_meta (meta_key, meta_value) VALUES (?, ?) ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value').run(key, String(val));
  }

  function addHistory(moduleKey, recordRef, actionLabel, actor) {
    db.prepare('INSERT INTO record_history (module_key, record_ref, action_label, actor, when_label) VALUES (?, ?, ?, ?, ?)').run(
      moduleKey, String(recordRef), actionLabel, actor || 'System', 'Today, ' + nowLabel()
    );
  }

  function getModuleRows(moduleKey) {
    return db.prepare('SELECT id, row_json FROM module_records WHERE module_key = ? ORDER BY sort_order ASC, id ASC').all(moduleKey).map(r => ({
      dbId: r.id,
      row: JSON.parse(r.row_json)
    }));
  }

  function matchPlantByText(text) {
    const clean = String(text || '').toLowerCase();
    const plants = db.prepare('SELECT * FROM plants').all();
    const byName = plants
      .filter(p => clean.includes(p.name.toLowerCase()))
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (byName) return byName;

    const words = clean.split(/[^a-z0-9]+/).filter(w => w.length >= 4);
    for (const w of words) {
      const hit = plants.find(p => p.name.toLowerCase().includes(w));
      if (hit) return hit;
    }
    return null;
  }

  function extractQty(text) {
    const cleaned = String(text || '').replace(/\(\s*\d{1,2}\s*[×x*]\s*\d{1,2}\s*\)/gi, ' ');
    const m = /[×x]\s*([\d,]+)/i.exec(cleaned);
    if (!m) return 10;
    const n = Number(m[1].replace(/,/g, ''));
    return n > 0 ? n : 10;
  }

  function findNurseryByText(text) {
    const clean = String(text || '').toLowerCase();
    const nurseries = db.prepare('SELECT * FROM nurseries ORDER BY id ASC').all();
    return nurseries.find(n => clean && n.name.toLowerCase().includes(clean)) || nurseries[0];
  }

  /** Generate a guaranteed unique catalog code above the seeded range. */
  function nextPlantCode(seedId = 0) {
    let seq = Math.max(6001, 6001 + Number(seedId || 0));
    let code = 'KDM-B-' + String(seq).padStart(5, '0');
    while (db.prepare('SELECT 1 FROM plants WHERE code = ?').get(code)) {
      seq++;
      code = 'KDM-B-' + String(seq).padStart(5, '0');
    }
    return code;
  }

  /** Generate a guaranteed unique quotation ID (QT-xxxx). */
  function nextQuotationId() {
    let n = Number(getMeta('next_qt', '2292'));
    let qid = 'QT-' + n;
    while (db.prepare('SELECT 1 FROM quotations WHERE id = ?').get(qid)) {
      n++;
      qid = 'QT-' + n;
    }
    setMeta('next_qt', n + 1);
    return qid;
  }

  /** Generate a guaranteed unique invoice number (INV-26-xxxx). */
  function nextInvoiceNo() {
    let n = Number(getMeta('next_inv', '4471'));
    let invNo = 'INV-26-' + n;
    while (db.prepare('SELECT 1 FROM invoices WHERE invoice_no = ?').get(invNo)) {
      n++;
      invNo = 'INV-26-' + n;
    }
    setMeta('next_inv', n + 1);
    return { invNo, nextInv: n + 1 };
  }

  function syncPlantFromVariants(plantId) {
    const agg = db.prepare('SELECT COALESCE(SUM(stock), 0) AS s, COALESCE(SUM(res), 0) AS r, COUNT(*) AS c FROM plant_variants WHERE plant_id = ?').get(plantId);
    if (agg && agg.c > 0) {
      db.prepare('UPDATE plants SET stock = ?, res = ? WHERE id = ?').run(agg.s, agg.r, plantId);
    }
  }

  function checkVariantLowStockAlert(variantId) {
    const v = db.prepare('SELECT v.*, p.name AS plant_name FROM plant_variants v JOIN plants p ON p.id = v.plant_id WHERE v.id = ?').get(variantId);
    if (!v || !v.active) return;
    const avail = v.stock - v.res;
    if (avail > v.min_stock) return;
    const label = `${v.plant_name} (${formatBagSize(v.bag_size)})`;
    const existing = getModuleRows('alerts').find(a => a.row[4] === 'New' && a.row[0].includes(label));
    if (existing) return;
    const msg = avail <= 0
      ? `${label} is OUT OF STOCK · suggested reorder ${v.reorder_qty} from ${v.preferred_supplier}`
      : `${label} stock low (${avail} left, min ${v.min_stock}) · reorder ${v.reorder_qty}`;
    pushAlert(msg, 'Inventory', 'Urgent');
  }

  function checkLowStockAlert(plantId) {
    const p = db.prepare('SELECT * FROM plants WHERE id = ?').get(plantId);
    if (!p) return;
    const avail = p.stock - p.res;
    if (avail >= p.min_stock) return;
    const existing = getModuleRows('alerts').find(a => a.row[4] === 'New' && a.row[0].includes(p.name));
    if (existing) return;
    const minOrd = db.prepare("SELECT COALESCE(MIN(sort_order), 1) AS m FROM module_records WHERE module_key = 'alerts'").get().m;
    const alertRow = [`${p.name} stock below minimum (${avail} left, min ${p.min_stock})`, 'Inventory', 'Just now', 'Urgent', 'New'];
    db.prepare('INSERT INTO module_records (module_key, row_json, sort_order) VALUES (?, ?, ?)').run('alerts', JSON.stringify(alertRow), minOrd - 1);
  }

  function pushAlert(text, mod, prio = 'Normal') {
    const minOrd = db.prepare("SELECT COALESCE(MIN(sort_order), 1) AS m FROM module_records WHERE module_key = 'alerts'").get().m;
    const row = [text, mod, 'Just now', prio, 'New'];
    db.prepare('INSERT INTO module_records (module_key, row_json, sort_order) VALUES (?, ?, ?)').run('alerts', JSON.stringify(row), minOrd - 1);
  }

  async function dispatchMessage({ channel, recipient, templateName, body, refCode }) {
    let status = 'Sent (Sandbox)';
    let externalId = 'msg_' + crypto.randomBytes(6).toString('hex');

    if (channel === 'whatsapp' && process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID) {
      try {
        const resp = await fetch(`https://graph.facebook.com/v20.0/${process.env.WHATSAPP_PHONE_ID}/messages`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${process.env.WHATSAPP_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to: recipient,
            type: 'text',
            text: { body }
          })
        });
        const j = await resp.json();
        if (resp.ok && j.messages && j.messages[0]) {
          status = 'Sent (WhatsApp API)';
          externalId = j.messages[0].id;
        } else {
          status = 'Failed (WhatsApp API)';
        }
      } catch {
        status = 'Queued (Offline)';
      }
    }

    const info = db.prepare('INSERT INTO messages_log (channel, recipient, template_name, body, ref_code, status, external_id) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      channel, String(recipient || ''), String(templateName || 'Custom'), String(body || ''), String(refCode || ''), status, externalId
    );
    return { id: Number(info.lastInsertRowid), status, externalId };
  }

  function runBackup(createdBy = 'System') {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const fname = `greenos-backup-${ts}.db`;
    const target = path.join(backupsDir, fname);
    const escaped = target.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
    const size = fs.statSync(target).size;
    db.prepare('INSERT INTO backups_log (filename, size_bytes, created_by) VALUES (?, ?, ?)').run(fname, size, createdBy);
    return { filename: fname, sizeBytes: size };
  }

  function getSession(req) {
    const cookies = parseCookies(req);
    const raw = cookies.greenos_sid;
    if (!raw) return null;
    const sid = verifySid(raw);
    if (!sid) return null;
    const row = db.prepare("SELECT s.*, u.name, u.mobile FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.sid = ? AND s.expires_at > datetime('now')").get(sid);
    return row || null;
  }

  function resolveRole(req, urlObj) {
    const sess = getSession(req);
    const hdrRole = (req.headers['x-greenos-role'] || urlObj.searchParams.get('role') || '').toLowerCase();
    if (sess && !sess.is_demo && sess.role !== 'owner') {
      return { role: sess.role, session: sess };
    }
    const chosen = hdrRole || (sess && sess.role) || 'owner';
    return { role: ['owner', 'manager', 'reception', 'worker'].includes(chosen) ? chosen : 'owner', session: sess };
  }

  function computeAnalytics(nurseryId, isWorker) {
    if (isWorker) return null;

    const plants = db.prepare('SELECT * FROM plants ORDER BY id ASC').all();
    const pnsRows = nurseryId > 0
      ? db.prepare('SELECT * FROM plant_nursery_stock WHERE nursery_id = ?').all(nurseryId)
      : db.prepare('SELECT plant_id, SUM(stock) AS stock, SUM(res) AS res FROM plant_nursery_stock GROUP BY plant_id').all();
    const pnsByPlant = {};
    for (const r of pnsRows) pnsByPlant[r.plant_id] = r;

    let totalStock = 0;
    let totalReserved = 0;
    let inventoryValue = 0;
    const catTotals = {};

    for (const p of plants) {
      const s = pnsByPlant[p.id] ? pnsByPlant[p.id].stock : (nurseryId > 0 ? 0 : p.stock);
      const r = pnsByPlant[p.id] ? pnsByPlant[p.id].res : (nurseryId > 0 ? 0 : p.res);
      totalStock += s;
      totalReserved += r;
      inventoryValue += s * p.price;

      const bucket =
        (p.cat === 'Palms' || p.cat === 'Large trees') ? 'Palms & large trees' :
        p.cat === 'Flowering' ? 'Flowering' :
        p.cat === 'Indoor' ? 'Indoor' :
        p.cat === 'Fruit' ? 'Fruit' :
        (p.cat === 'Succulents' || p.cat === 'Bonsai') ? 'Succulents & bonsai' : 'Others';
      catTotals[bucket] = (catTotals[bucket] || 0) + s;
    }

    const catSum = Object.values(catTotals).reduce((a, b) => a + b, 0) || 1;
    const bucketColors = [
      ['Palms & large trees', '#14432f'],
      ['Flowering', '#3fa56b'],
      ['Indoor', '#a9c4ad'],
      ['Fruit', '#e2a72e'],
      ['Succulents & bonsai', '#b0683f'],
      ['Others', '#cfd8cf']
    ];
    const categoryShare = bucketColors.map(([name, color]) => [
      name,
      Math.round((catTotals[name] || 0) / catSum * 100),
      color
    ]);

    const fastRows = db.prepare(`
      SELECT p.id, p.name, p.te, SUM(ABS(sl.qty)) AS sold
      FROM stock_ledger sl
      JOIN plants p ON p.id = sl.plant_id
      WHERE sl.entry_type = 'Sale'
      GROUP BY p.id
      ORDER BY sold DESC
      LIMIT 5
    `).all();

    const slowCount = db.prepare(`
      SELECT COUNT(*) AS c FROM plants p
      WHERE p.stock > 0 AND (SELECT COUNT(*) FROM stock_ledger sl WHERE sl.plant_id = p.id AND sl.entry_type = 'Sale') <= 1
    `).get().c;

    const liveRev = nurseryId > 0
      ? db.prepare('SELECT COALESCE(SUM(total), 0) AS r FROM invoices WHERE nursery_id = ?').get(nurseryId).r
      : db.prepare('SELECT COALESCE(SUM(total), 0) AS r FROM invoices').get().r;

    const liveToday = nurseryId > 0
      ? db.prepare("SELECT COALESCE(SUM(total), 0) AS r, COUNT(*) AS c FROM invoices WHERE nursery_id = ? AND COALESCE(NULLIF(invoice_date, ''), date(created_at)) = date('now')").get(nurseryId)
      : db.prepare("SELECT COALESCE(SUM(total), 0) AS r, COUNT(*) AS c FROM invoices WHERE COALESCE(NULLIF(invoice_date, ''), date(created_at)) = date('now')").get();

    const nurseries = db.prepare('SELECT * FROM nurseries ORDER BY id ASC').all();
    const invByNur = db.prepare('SELECT nursery_id, COALESCE(SUM(total), 0) AS r FROM invoices GROUP BY nursery_id').all();
    const invNurMap = {};
    for (const row of invByNur) invNurMap[row.nursery_id] = row.r;

    const nurseryPerf = nurseries.map(n => ({
      id: n.id,
      name: n.name,
      art_type: n.art_type,
      health_pct: n.health_pct,
      revenue_month: +(n.revenue_month + (invNurMap[n.id] || 0) / 1e5).toFixed(2)
    }));

    const addK = +(liveRev / 1000).toFixed(1);
    const addL = +(liveRev / 100000).toFixed(2);

    return {
      totalStock,
      totalReserved,
      totalAvailable: Math.max(0, totalStock - totalReserved),
      inventoryValue,
      categoryShare,
      fastMoving: fastRows,
      slowBatches: Math.max(3, slowCount),
      todayRevenue: liveToday.r,
      todayCount: liveToday.c,
      nurseryPerf,
      revenueTrend: {
        Week: { data: [312, 455, 298, 341, 366, 402, +(386 + addK).toFixed(1)], labels: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], unit: 'K' },
        Month: { data: [19.8, 22.4, 24.1, +(26.1 + addL).toFixed(2)], labels: ['Wk 1', 'Wk 2', 'Wk 3', 'Wk 4'], unit: 'L' },
        Year: { data: [58, 61, 66, 62, 49, 46, 78, 96, 92, 81, 84, +(92 + addL).toFixed(1)], labels: ['Dec', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov'], unit: 'L' }
      }
    };
  }

  function invSplitAmounts(inv, splits) {
    let cash = 0, upi = 0, card = 0, pending = 0;
    const tot = Number(inv.total || 0);
    const status = inv.paid_status || (inv.pay_method === 'Credit' ? 'Pending' : 'Paid');
    if (inv.pay_method === 'Split' && Array.isArray(splits) && splits.length) {
      for (const s of splits) {
        const amt = Number(s.amount || 0);
        if (s.method === 'Cash') cash += amt;
        else if (s.method === 'UPI') upi += amt;
        else if (s.method === 'Card') card += amt;
        else if (s.method === 'Credit') {
          if (status === 'Paid') cash += amt;
          else pending += amt;
        }
      }
    } else if (inv.pay_method === 'Credit' && status !== 'Paid') {
      pending = tot;
    } else if (inv.pay_method === 'UPI') {
      upi = tot;
    } else if (inv.pay_method === 'Card') {
      card = tot;
    } else {
      cash = tot;
    }
    return { cash, upi, card, pending };
  }

  function summarizeInvGroup(list) {
    let revenue = 0, cash = 0, upi = 0, card = 0, pendingDues = 0, pendingCount = 0;
    let plantRev = 0, potRev = 0, loadingRev = 0, transportRev = 0, gstTotal = 0, discountTotal = 0;
    let gstBills = 0, nonGstBills = 0;
    for (const inv of list) {
      const t = Number(inv.total || 0);
      revenue += t;
      const b = invSplitAmounts(inv, inv.splits);
      cash += b.cash;
      upi += b.upi;
      card += b.card;
      if (b.pending > 0) {
        pendingDues += b.pending;
        pendingCount += 1;
      }
      potRev += Number(inv.pot_total || 0);
      loadingRev += Number(inv.loading_total || 0);
      transportRev += Number(inv.transport_total || 0);
      gstTotal += Number(inv.tax_amt || 0);
      discountTotal += Number(inv.discount_amt || 0) + Number(inv.offer_savings || 0);
      const linePlant = Math.max(0, Number(inv.subtotal || 0) - Number(inv.pot_total || 0) - Number(inv.loading_total || 0) - Number(inv.transport_total || 0));
      plantRev += linePlant;
      if (Number(inv.gst_pct || 0) > 0) gstBills += 1;
      else nonGstBills += 1;
    }
    const collected = cash + upi + card;
    return {
      revenue: Math.round(revenue),
      collected: Math.round(collected),
      avgBill: list.length ? Math.round(revenue / list.length) : 0,
      count: list.length,
      cash: Math.round(cash),
      upi: Math.round(upi),
      card: Math.round(card),
      pendingDues: Math.round(pendingDues),
      pendingCount,
      plantRev: Math.round(plantRev),
      potRev: Math.round(potRev),
      loadingRev: Math.round(loadingRev),
      transportRev: Math.round(transportRev),
      gstTotal: Math.round(gstTotal),
      discountTotal: Math.round(discountTotal),
      gstBills,
      nonGstBills
    };
  }

  function filterInvoicesAndComputeMis({ range = 'all', from = '', to = '', q = '', nurseryId = 0 } = {}) {
    const todayIso = new Date().toISOString().slice(0, 10);
    const isoAgo = days => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const nurSql = nurseryId > 0 ? 'WHERE nursery_id = ?' : '';
    const rawInvs = nurseryId > 0
      ? db.prepare(`SELECT * FROM invoices ${nurSql} ORDER BY COALESCE(NULLIF(invoice_date, ''), date(created_at)) DESC, created_at DESC, invoice_no DESC`).all(nurseryId)
      : db.prepare('SELECT * FROM invoices ORDER BY COALESCE(NULLIF(invoice_date, \'\'), date(created_at)) DESC, created_at DESC, invoice_no DESC').all();

    const nurNames = {};
    for (const n of db.prepare('SELECT id, name FROM nurseries').all()) nurNames[n.id] = n.name;
    const plantCatMap = {};
    for (const p of db.prepare('SELECT id, cat FROM plants').all()) plantCatMap[p.id] = p.cat;

    const allEnriched = rawInvs.map(inv => {
      const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_no = ? ORDER BY id ASC').all(inv.invoice_no);
      let splits = [];
      try { splits = JSON.parse(inv.split_payments_json || '[]'); } catch { splits = []; }
      const invDate = inv.invoice_date && /^\d{4}-\d{2}-\d{2}$/.test(inv.invoice_date)
        ? inv.invoice_date
        : String(inv.created_at || todayIso).slice(0, 10);
      const paidStatus = inv.paid_status || (inv.pay_method === 'Credit' ? 'Pending' : 'Paid');
      const title = inv.invoice_title || (items[0] ? `${items[0].plant_name}${items.length > 1 ? ` + ${items.length - 1} more` : ''}` : 'Nursery Sale');
      return {
        ...inv,
        invoice_date: invDate,
        invoice_title: title,
        paid_status: paidStatus,
        nursery_name: nurNames[inv.nursery_id] || 'Kadiyam Mega Nursery',
        splits,
        items
      };
    });

    const min7 = isoAgo(6);
    const min30 = isoAgo(29);
    const qLower = String(q || '').trim().toLowerCase();

    const filtered = allEnriched.filter(inv => {
      if (range === 'today' && inv.invoice_date !== todayIso) return false;
      if (range === '7d' && inv.invoice_date < min7) return false;
      if (range === '30d' && inv.invoice_date < min30) return false;
      if (range === 'custom') {
        if (from && inv.invoice_date < from) return false;
        if (to && inv.invoice_date > to) return false;
      }
      if (qLower) {
        const hay = `${inv.invoice_no} ${inv.invoice_title} ${inv.customer} ${inv.customer_phone} ${inv.pay_method} ${inv.paid_status} ${inv.invoice_date} ${inv.items.map(i => `${i.plant_name} ${i.bag_size}`).join(' ')}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });

    const todayList = allEnriched.filter(inv => inv.invoice_date === todayIso);
    const today = summarizeInvGroup(todayList);
    const period = summarizeInvGroup(filtered);

    // Daily trend series for chart
    const byDate = {};
    for (const inv of filtered) {
      const k = inv.invoice_date;
      if (!byDate[k]) byDate[k] = { date: k, revenue: 0, cash: 0, upi: 0, card: 0, pending: 0, count: 0 };
      const b = invSplitAmounts(inv, inv.splits);
      byDate[k].revenue += Number(inv.total || 0);
      byDate[k].cash += b.cash;
      byDate[k].upi += b.upi;
      byDate[k].card += b.card;
      byDate[k].pending += b.pending;
      byDate[k].count += 1;
    }
    const dailySeries = Object.values(byDate)
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-14)
      .map(d => ({
        date: d.date,
        label: d.date.slice(5),
        revenue: Math.round(d.revenue),
        cash: Math.round(d.cash),
        upi: Math.round(d.upi),
        card: Math.round(d.card),
        pending: Math.round(d.pending),
        count: d.count
      }));

    // Category & top plants breakdown in period
    const catTotals = {};
    const plantTotals = {};
    for (const inv of filtered) {
      for (const it of inv.items) {
        const lineAmt = Number(it.price || 0) * Number(it.qty || 0);
        const cat = plantCatMap[it.plant_id] || 'Nursery';
        catTotals[cat] = (catTotals[cat] || 0) + lineAmt;
        const pKey = it.plant_name || 'Plant item';
        if (!plantTotals[pKey]) plantTotals[pKey] = { name: pKey, qty: 0, amount: 0 };
        plantTotals[pKey].qty += Number(it.qty || 0);
        plantTotals[pKey].amount += lineAmt;
      }
    }
    const categoryRevenue = Object.entries(catTotals)
      .map(([name, amount]) => ({ name, amount: Math.round(amount) }))
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 6);
    const topPlants = Object.values(plantTotals)
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 6)
      .map(x => ({ ...x, amount: Math.round(x.amount) }));

    // Branch breakdown
    const branchMap = {};
    for (const n of Object.values(nurNames)) {
      branchMap[n] = { name: n, count: 0, revenue: 0, collected: 0, pending: 0 };
    }
    for (const inv of filtered) {
      const bn = inv.nursery_name || 'Kadiyam Mega Nursery';
      if (!branchMap[bn]) branchMap[bn] = { name: bn, count: 0, revenue: 0, collected: 0, pending: 0 };
      const b = invSplitAmounts(inv, inv.splits);
      branchMap[bn].count += 1;
      branchMap[bn].revenue += Number(inv.total || 0);
      branchMap[bn].collected += b.cash + b.upi + b.card;
      branchMap[bn].pending += b.pending;
    }
    const branchBreakdown = Object.values(branchMap)
      .filter(b => b.count > 0 || nurseryId === 0)
      .map(b => ({
        name: b.name,
        count: b.count,
        revenue: Math.round(b.revenue),
        collected: Math.round(b.collected),
        pending: Math.round(b.pending)
      }))
      .sort((a, b) => b.revenue - a.revenue);

    const pendingInvoices = allEnriched
      .filter(inv => inv.paid_status === 'Pending' || (inv.pay_method === 'Credit' && inv.paid_status !== 'Paid'))
      .map(inv => ({
        invoice_no: inv.invoice_no,
        invoice_title: inv.invoice_title,
        invoice_date: inv.invoice_date,
        customer: inv.customer,
        customer_phone: inv.customer_phone,
        total: Math.round(Number(inv.total || 0)),
        nursery_name: inv.nursery_name
      }));

    const collectionRatePct = period.revenue > 0 ? Math.round((period.collected / period.revenue) * 100) : 100;
    const digitalTotal = period.upi + period.card;
    const digitalSharePct = period.collected > 0 ? Math.round((digitalTotal / period.collected) * 100) : 0;
    const cashSharePct = period.collected > 0 ? Math.round((period.cash / period.collected) * 100) : 0;
    const topMode = [
      ['UPI', period.upi],
      ['Cash', period.cash],
      ['Card', period.card],
      ['Credit Pending', period.pendingDues]
    ].sort((a, b) => b[1] - a[1])[0];

    const insights = [];
    if (today.count > 0) {
      insights.push(`Today generated ${inr(today.revenue)} across ${today.count} invoice(s): Cash ${inr(today.cash)}, UPI ${inr(today.upi)}, Card ${inr(today.card)}.`);
    } else {
      insights.push('No invoices billed yet for today — switch to Last 7 days or record a sale at Sales & POS.');
    }
    if (period.pendingDues > 0) {
      insights.push(`${period.pendingCount} unpaid credit invoice(s) total ${inr(period.pendingDues)} (${100 - collectionRatePct}% uncollected) — use Collect below to reconcile dues.`);
    } else {
      insights.push(`100% of billed revenue (${inr(period.revenue)}) has been collected with zero pending dues in this range.`);
    }
    if (period.collected > 0) {
      insights.push(`Digital payments (UPI + Card) make up ${digitalSharePct}% (${inr(digitalTotal)}) of collected funds vs ${cashSharePct}% Cash (${inr(period.cash)}).`);
    }
    if (topPlants[0]) {
      insights.push(`Top seller in range: ${topPlants[0].name} (${topPlants[0].qty} units · ${inr(topPlants[0].amount)}).`);
    }
    if (branchBreakdown[0] && branchBreakdown[0].revenue > 0) {
      insights.push(`Leading branch: ${branchBreakdown[0].name} contributing ${inr(branchBreakdown[0].revenue)} across ${branchBreakdown[0].count} invoice(s).`);
    }

    return {
      invoices: filtered,
      mis: {
        range,
        from,
        to,
        todayDate: todayIso,
        counts: {
          today: allEnriched.filter(i => i.invoice_date === todayIso).length,
          d7: allEnriched.filter(i => i.invoice_date >= min7).length,
          d30: allEnriched.filter(i => i.invoice_date >= min30).length,
          all: allEnriched.length
        },
        today,
        period,
        dailySeries,
        categoryRevenue,
        topPlants,
        branchBreakdown,
        pendingInvoices,
        analysis: {
          collectionRatePct,
          digitalSharePct,
          cashSharePct,
          topMode: topMode ? topMode[0] : 'UPI',
          topBranch: branchBreakdown[0] ? branchBreakdown[0].name : 'Kadiyam Mega Nursery',
          topPlant: topPlants[0] ? topPlants[0].name : '—',
          insights
        }
      }
    };
  }

  function getBootstrap(role, nurseryId = 0) {
    const validRole = ['owner', 'manager', 'reception', 'worker'].includes(role) ? role : 'owner';
    const isWorker = validRole === 'worker';

    const nurseries = db.prepare('SELECT * FROM nurseries ORDER BY id ASC').all();
    const pnsRows = db.prepare('SELECT * FROM plant_nursery_stock').all();
    const pnsMap = {};
    for (const r of pnsRows) {
      if (!pnsMap[r.plant_id]) pnsMap[r.plant_id] = {};
      pnsMap[r.plant_id][r.nursery_id] = { stock: r.stock, res: r.res };
    }

    const vImgRows = db.prepare('SELECT * FROM variant_images ORDER BY is_primary DESC, id DESC').all();
    const vImgMap = {};
    for (const im of vImgRows) {
      if (!vImgMap[im.variant_id]) vImgMap[im.variant_id] = [];
      vImgMap[im.variant_id].push(im);
    }

    const varRows = db.prepare('SELECT * FROM plant_variants ORDER BY plant_id ASC, id ASC').all();
    const varMap = {};
    for (const v of varRows) {
      if (!varMap[v.plant_id]) varMap[v.plant_id] = [];
      const avail = Math.max(0, v.stock - v.res);
      const st = getStockStatus(avail, v.min_stock, v.replenishment_days);
      varMap[v.plant_id].push({
        id: v.id,
        plant_id: v.plant_id,
        bag_size: v.bag_size,
        sku: v.sku,
        price: isWorker ? null : v.price,
        loading_charge: isWorker ? null : v.loading_charge,
        stock: v.stock,
        res: v.res,
        avail,
        min_stock: v.min_stock,
        max_stock: v.max_stock,
        reorder_qty: v.reorder_qty,
        preferred_supplier: v.preferred_supplier,
        replenishment_days: v.replenishment_days,
        updated_at: v.updated_at || v.created_at || '',
        active: !!v.active,
        stockStatus: st.status,
        expectedRestockDate: st.expectedRestockDate,
        images: vImgMap[v.id] || []
      });
    }

    const plants = db.prepare('SELECT * FROM plants ORDER BY id ASC').all().map(p => {
      const nurEntry = nurseryId > 0 && pnsMap[p.id] ? pnsMap[p.id][nurseryId] : null;
      const pVars = varMap[p.id] || [];
      return {
        id: p.id,
        n: p.name,
        sci: p.sci,
        te: p.te,
        cat: p.cat,
        sub: p.sub,
        ty: p.ty,
        col: p.col || undefined,
        descr: p.descr || '',
        price: isWorker ? null : p.price,
        stock: nurEntry ? nurEntry.stock : p.stock,
        res: nurEntry ? nurEntry.res : p.res,
        min: nurEntry ? Math.max(1, Math.round(p.min_stock * (nurseries.find(n => n.id === nurseryId)?.share || 0.25))) : p.min_stock,
        sun: p.sun,
        wat: p.wat,
        h: p.height,
        pot: p.pot,
        trk: p.trk,
        code: p.code,
        loc: p.loc,
        img: p.img || undefined,
        byNursery: pnsMap[p.id] || {},
        variants: pVars
      };
    });

    const pots = db.prepare('SELECT * FROM pots WHERE active = 1 ORDER BY id ASC').all().map(pt => ({
      ...pt,
      price: isWorker ? null : pt.price,
      loading_charge: isWorker ? null : pt.loading_charge
    }));
    const loadingRules = isWorker ? [] : db.prepare('SELECT * FROM loading_charge_rules ORDER BY bag_size ASC').all();
    const imageShareHistory = isWorker ? [] : db.prepare('SELECT * FROM image_share_history ORDER BY id DESC LIMIT 50').all();

    const ledger = isWorker
      ? []
      : db.prepare('SELECT plant_id AS id, variant_id, bag_size, when_label AS w, entry_type AS t, qty AS q, by_user AS "by", note AS n FROM stock_ledger ORDER BY stock_ledger.id DESC LIMIT 400').all();

    const leads = isWorker
      ? []
      : db.prepare('SELECT id, name AS n, detail AS d, src, val, stage AS st, followup AS fu FROM leads ORDER BY id ASC').all();

    const customers = isWorker
      ? []
      : db.prepare('SELECT id, name, ctype, location, phone, email, address, ltv, outstanding, status, credit_limit, terms FROM customers ORDER BY id ASC').all();

    const qItems = isWorker ? [] : db.prepare('SELECT * FROM quotation_items ORDER BY id ASC').all();
    const qItemsByQ = {};
    const qRichItemsByQ = {};
    for (const it of qItems) {
      if (!qItemsByQ[it.quotation_id]) qItemsByQ[it.quotation_id] = [];
      if (!qRichItemsByQ[it.quotation_id]) qRichItemsByQ[it.quotation_id] = [];
      const unitAll = Number(it.plant_rate || it.rate || 0) + Number(it.pot_price || 0) + Number(it.loading_charge || 0);
      qItemsByQ[it.quotation_id].push([it.plant_id, it.qty, unitAll || it.rate]);
      qRichItemsByQ[it.quotation_id].push({
        id: it.id,
        plantId: it.plant_id,
        variantId: it.variant_id || null,
        bagSize: it.bag_size || '',
        potId: it.pot_id || null,
        potName: it.pot_name || '',
        potPrice: Number(it.pot_price || 0),
        loadingCharge: Number(it.loading_charge || 0),
        plantRate: Number(it.plant_rate || it.rate || 0),
        qty: it.qty
      });
    }
    const quotations = isWorker
      ? []
      : db.prepare('SELECT * FROM quotations ORDER BY sort_order ASC, created_at DESC').all().map(q => ({
          id: q.id,
          cu: q.customer,
          customerId: q.customer_id || null,
          dt: q.dt,
          va: q.valid_until,
          st: q.status,
          disc: q.disc,
          tr: q.transport,
          lo: q.loading,
          notes: q.notes || '',
          showStockPublic: !!q.show_stock_public,
          pricingLocked: !!q.pricing_locked,
          ln: qItemsByQ[q.id] || [],
          items: qRichItemsByQ[q.id] || []
        }));

    const tasks = db.prepare('SELECT id, task_type AS ty, title AS wh, zone AS z, worker AS who, due, done AS dn FROM care_tasks ORDER BY id ASC').all().map(t => ({
      ...t,
      dn: !!t.dn
    }));

    const zones = db.prepare('SELECT nursery_id, zone_key AS id, code, name AS n, descr AS d, plants_count AS pl, capacity AS cap, health_pct AS he, tasks_count AS tk, kind AS k FROM nursery_zones ORDER BY nursery_zones.id ASC').all();

    const posts = isWorker
      ? []
      : db.prepare('SELECT id, day_idx AS d, time_label AS t, platforms_json, plant_id AS pid, post_type AS ty, status AS st, caption AS cap FROM social_posts ORDER BY id ASC').all().map(p => ({
          id: p.id,
          d: p.day_idx,
          t: p.t,
          pl: JSON.parse(p.platforms_json),
          pid: p.pid,
          ty: p.ty,
          st: p.st,
          cap: p.cap || undefined
        }));

    const campaigns = isWorker
      ? []
      : db.prepare('SELECT title, audience, messages_count, delivered, read_count, replies, status FROM whatsapp_campaigns ORDER BY id DESC').all().map(c => [
          c.title, c.audience, c.messages_count, c.delivered, c.read_count, c.replies, c.status
        ]);

    const leadForms = isWorker
      ? []
      : db.prepare('SELECT name, channel, leads_count, status FROM lead_forms ORDER BY id DESC').all().map(f => [
          f.name, f.channel, f.leads_count, f.status
        ]);

    const allModuleKeys = [
      'lifecycle','production','health','orders','reservations','purchases','suppliers',
      'transfers','delivery','landscaping','export','finance','employees','tasks',
      'reports','alerts','integrations','setup'
    ];
    const nurShort = nurseryId > 0 && nurseries.find(n => n.id === nurseryId)
      ? nurseries.find(n => n.id === nurseryId).name.split(' ')[0].toLowerCase()
      : null;

    const modules = {};
    for (const mk of allModuleKeys) {
      if (canAccess(validRole, mk)) {
        let rows = getModuleRows(mk).map(x => x.row);
        if (nurShort && ['orders', 'finance', 'employees'].includes(mk)) {
          const nurColIdx = mk === 'orders' ? 4 : mk === 'finance' ? 3 : 2;
          rows = rows.filter(r => String(r[nurColIdx] || '').toLowerCase().includes(nurShort));
        }
        modules[mk] = rows;
      } else {
        modules[mk] = [];
      }
    }

    const posStats = isWorker
      ? { revenue: 0, count: 0 }
      : db.prepare("SELECT COALESCE(SUM(total), 0) AS revenue, COUNT(*) AS count FROM invoices WHERE COALESCE(NULLIF(invoice_date, ''), date(created_at)) = date('now')").get();

    const invMis = isWorker ? { invoices: [], mis: null } : filterInvoicesAndComputeMis({ range: 'today', nurseryId });
    const allInvs = isWorker ? [] : filterInvoicesAndComputeMis({ range: 'all', nurseryId }).invoices.slice(0, 100);

    const workerLogs = db.prepare('SELECT id, worker_name, action_type, zone_name, qty, note, plant_code, created_at FROM worker_logs ORDER BY id DESC LIMIT 30').all();
    const messagesLog = isWorker ? [] : db.prepare('SELECT id, channel, recipient, template_name, ref_code, status, created_at FROM messages_log ORDER BY id DESC LIMIT 30').all();
    const backups = validRole === 'owner' ? db.prepare('SELECT id, filename, size_bytes, created_by, created_at FROM backups_log ORDER BY id DESC LIMIT 10').all() : [];

    return {
      role: validRole,
      nurseryId,
      nurseries,
      plants,
      pots,
      loadingRules,
      imageShareHistory,
      ledger,
      leads,
      customers,
      quotations,
      invoices: allInvs,
      mis: invMis.mis,
      tasks,
      zones,
      posts,
      campaigns,
      leadForms,
      modules,
      workerLogs,
      messagesLog,
      backups,
      analytics: computeAnalytics(nurseryId, isWorker),
      todayPos: posStats,
      upiConfig: {
        vpa: process.env.UPI_VPA || 'srivanamnurseries@upi',
        name: process.env.UPI_NAME || 'Sri Vanam Nurseries'
      },
      meta: {
        nextInv: Number(getMeta('next_inv', '4471')),
        nextQt: Number(getMeta('next_qt', '2292')),
        nextSo: Number(getMeta('next_so', '10483'))
      }
    };
  }

  function sendJson(res, status, data, extraHeaders = {}) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    });
    res.end(body);
  }

  function readBody(req, maxBytes = 12 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) {
          reject(Object.assign(new Error('Payload too large'), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  function actorForRole(role, session) {
    if (session && !session.is_demo) return `${session.name} (${session.role})`;
    return ({ owner: 'Ravi Teja (Owner)', manager: 'Padmaja D. (Manager)', reception: 'Divya S. (Reception)', worker: 'Lakshmi K. (Worker)' })[role] || 'Ravi Teja';
  }

  async function handleApi(req, res, urlObj) {
    const method = req.method;
    const pathname = urlObj.pathname;
    const { role, session } = resolveRole(req, urlObj);
    const actor = actorForRole(role, session);
    const nurParam = Number(urlObj.searchParams.get('nur') || 0) || 0;

    if (method === 'GET' && pathname === '/api/health') {
      const c = db.prepare('SELECT COUNT(*) AS c FROM plants').get().c;
      return sendJson(res, 200, { ok: true, db: 'sqlite', plants: c });
    }

    if (method === 'GET' && pathname === '/api/auth/me') {
      return sendJson(res, 200, {
        user: session ? { id: session.user_id, name: session.name, mobile: session.mobile, role: session.role, nurseryId: session.nursery_id, isDemo: !!session.is_demo } : null
      });
    }

    if (method === 'POST' && pathname === '/api/auth/request-otp') {
      const body = await readBody(req);
      const mobile = String(body.mobile || '').replace(/\D/g, '').slice(-10);
      const user = db.prepare('SELECT * FROM users WHERE mobile = ? AND active = 1').get(mobile);
      if (!user) return sendJson(res, 404, { error: 'Mobile number not registered in staff directory.' });
      const otp = String(Math.floor(1000 + Math.random() * 9000));
      db.prepare("INSERT INTO auth_otps (mobile, otp_code, expires_at) VALUES (?, ?, datetime('now', '+10 minutes')) ON CONFLICT(mobile) DO UPDATE SET otp_code = excluded.otp_code, expires_at = excluded.expires_at").run(mobile, otp);
      await dispatchMessage({
        channel: 'whatsapp',
        recipient: mobile,
        templateName: 'Login OTP',
        body: `Your GREENOS login code is ${otp}. Valid for 10 minutes.`,
        refCode: 'AUTH'
      });
      return sendJson(res, 200, { ok: true, demoOtp: otp, name: user.name, role: user.role });
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await readBody(req);
      const mobile = String(body.mobile || '').replace(/\D/g, '').slice(-10);
      const user = db.prepare('SELECT * FROM users WHERE mobile = ? AND active = 1').get(mobile);
      if (!user) return sendJson(res, 401, { error: 'Invalid mobile number or credentials.' });

      let ok = false;
      if (body.otp) {
        const row = db.prepare("SELECT * FROM auth_otps WHERE mobile = ? AND expires_at > datetime('now')").get(mobile);
        if (row && row.otp_code === String(body.otp).trim()) {
          ok = true;
          db.prepare('DELETE FROM auth_otps WHERE mobile = ?').run(mobile);
        }
      }
      if (!ok && body.pin) {
        ok = hashPin(body.pin) === user.pin_hash;
      }
      if (!ok) return sendJson(res, 401, { error: 'Incorrect OTP or PIN.' });

      const sid = crypto.randomBytes(24).toString('hex');
      db.prepare("INSERT INTO sessions (sid, user_id, role, nursery_id, is_demo, expires_at) VALUES (?, ?, ?, ?, 0, datetime('now', '+7 days'))").run(
        sid, user.id, user.role, user.nursery_id
      );
      return sendJson(res, 200, {
        ok: true,
        user: { id: user.id, name: user.name, mobile: user.mobile, role: user.role, nurseryId: user.nursery_id, isDemo: false }
      }, {
        'Set-Cookie': `greenos_sid=${encodeURIComponent(signSid(sid))}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800`
      });
    }

    if (method === 'POST' && pathname === '/api/auth/demo-enter') {
      const body = await readBody(req);
      const r = ['owner', 'manager', 'reception', 'worker'].includes(body.role) ? body.role : 'owner';
      const user = db.prepare('SELECT * FROM users WHERE role = ? LIMIT 1').get(r) || db.prepare('SELECT * FROM users LIMIT 1').get();
      const sid = crypto.randomBytes(24).toString('hex');
      db.prepare("INSERT INTO sessions (sid, user_id, role, nursery_id, is_demo, expires_at) VALUES (?, ?, ?, ?, 1, datetime('now', '+7 days'))").run(
        sid, user.id, r, user.nursery_id
      );
      return sendJson(res, 200, {
        ok: true,
        user: { id: user.id, name: user.name, role: r, nurseryId: user.nursery_id, isDemo: true }
      }, {
        'Set-Cookie': `greenos_sid=${encodeURIComponent(signSid(sid))}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800`
      });
    }

    if (method === 'POST' && pathname === '/api/auth/switch-role') {
      const body = await readBody(req);
      const nextRole = ['owner', 'manager', 'reception', 'worker'].includes(body.role) ? body.role : null;
      if (!nextRole) return sendJson(res, 400, { error: 'Invalid role.' });
      if (session && !session.is_demo && session.role !== 'owner') {
        return sendJson(res, 403, { error: 'Authenticated staff cannot switch to another role.' });
      }
      if (session) {
        db.prepare('UPDATE sessions SET role = ? WHERE sid = ?').run(nextRole, session.sid);
      }
      return sendJson(res, 200, { ok: true, role: nextRole });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      if (session) db.prepare('DELETE FROM sessions WHERE sid = ?').run(session.sid);
      return sendJson(res, 200, { ok: true }, {
        'Set-Cookie': 'greenos_sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0'
      });
    }

    if (method === 'GET' && pathname === '/api/weather') {
      const coord = NURSERY_COORDS[nurParam] || NURSERY_COORDS[1];
      const cached = weatherCache.get(coord.name);
      if (cached && Date.now() - cached.ts < 30 * 60 * 1000) {
        return sendJson(res, 200, cached.data);
      }
      let result = { city: coord.name, tempC: 29, rainLikely: true, summary: `29°C in ${coord.name} · rain likely after 6 pm`, live: false };
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2500);
        const wr = await fetch(
          `https://api.open-meteo.com/v1/forecast?latitude=${coord.lat}&longitude=${coord.lon}&current=temperature_2m&hourly=precipitation_probability&forecast_days=1`,
          { signal: controller.signal }
        );
        clearTimeout(timer);
        if (wr.ok) {
          const wj = await wr.json();
          const temp = Math.round(wj.current?.temperature_2m ?? 29);
          const probs = Array.isArray(wj.hourly?.precipitation_probability) ? wj.hourly.precipitation_probability : [];
          const maxProb = Math.max(0, ...probs.slice(0, 24));
          const rainLikely = maxProb >= 50;
          const adv = rainLikely ? `rain likely (${maxProb}%)` : (temp >= 34 ? 'warm · check evening drip' : 'clear sky');
          result = { city: coord.name, tempC: temp, rainProb: maxProb, rainLikely, summary: `${temp}°C in ${coord.name} · ${adv}`, live: true };
        }
      } catch {
        // Offline / sandbox fallback preserved cleanly
      }
      weatherCache.set(coord.name, { ts: Date.now(), data: result });
      return sendJson(res, 200, result);
    }

    if (method === 'GET' && pathname === '/api/bootstrap') {
      return sendJson(res, 200, getBootstrap(role, nurParam));
    }

    if (method === 'POST' && pathname === '/api/nurseries') {
      if (role !== 'owner') return sendJson(res, 403, { error: 'Only the business owner can add a nursery.' });
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      const city = String(body.city || '').trim();
      if (!name || !city) return sendJson(res, 400, { error: 'Nursery name and city are required.' });
      const scale = String(body.scale || 'Small · retail');
      const hours = String(body.hours || '8 am – 7 pm');
      const manager = String(body.manager || 'Assigned manager');
      const artType = String(body.artType || 'leafy');

      db.exec('BEGIN');
      try {
        const info = db.prepare('INSERT INTO nurseries (name, city, scale, art_type, revenue_month, employees_count, hours, manager_name, share, health_pct) VALUES (?, ?, ?, ?, 0, 8, ?, ?, 0.05, 98)').run(
          name, city, scale, artType, hours, manager
        );
        const nid = Number(info.lastInsertRowid);
        const allPlants = db.prepare('SELECT id FROM plants').all();
        const insPns = db.prepare('INSERT INTO plant_nursery_stock (plant_id, nursery_id, stock, res) VALUES (?, ?, 0, 0)');
        for (const p of allPlants) insPns.run(p.id, nid);

        const prefix = name.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'NUR';
        const insZone = db.prepare('INSERT INTO nursery_zones (nursery_id, zone_key, code, name, descr, plants_count, capacity, health_pct, tasks_count, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        [
          ['gh', `${prefix}-Z1`, 'Greenhouse A', 'Indoor & foliage', 0, 5000, 98, 0, ''],
          ['sh', `${prefix}-Z2`, 'Shade house B', 'Flowering & ornamentals', 0, 8000, 98, 0, 'k2'],
          ['fc', `${prefix}-Z3`, 'Open field C', 'Palms & saplings', 0, 10000, 98, 0, ''],
          ['pr', `${prefix}-Z5`, 'Propagation E', 'Cuttings & seedlings', 0, 4000, 98, 0, 'k2'],
          ['lt', `${prefix}-Z4`, 'Large trees D', 'Specimen & palms', 0, 400, 99, 0, 'k3'],
          ['st', `${prefix}-ST`, 'Storage & quarantine', 'Pots, soil & quarantine', 0, 300, 100, 0, 'k4'],
          ['rt', `${prefix}-RT`, 'Retail front', 'Display & POS counter', 0, 2000, 99, 0, ''],
          ['ld', `${prefix}-LD`, 'Loading bay', 'Dispatch & pickup', 0, 500, 100, 0, 'k5']
        ].forEach(z => insZone.run(nid, ...z));

        db.exec('COMMIT');
        return sendJson(res, 201, { ok: true, id: nid });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    if (method === 'POST' && pathname === '/api/plants') {
      if (!canAccess(role, 'catalog') || role === 'worker') return sendJson(res, 403, { error: 'Not allowed for this role.' });
      const body = await readBody(req);
      const name = String(body.n || body.name || '').trim();
      const cat = String(body.cat || 'Indoor').trim();
      const basePrice = Number(body.price);
      const baseStock = Math.max(0, Math.round(Number(body.stock || 0)));
      if (!name || !(basePrice > 0)) return sendJson(res, 400, { error: 'Valid plant name and selling price are required.' });

      const bagDefault = normalizeBagSize(body.bagSize || '11x11') || '11x11';
      const loadDefault = Math.max(0, Number(body.loadingCharge ?? 10));
      const rawExtra = Array.isArray(body.variants) ? body.variants : [];
      const varSpecs = [];
      const seenBags = new Set();
      const pushSpec = (bagRaw, pr, ld, sk) => {
        const b = normalizeBagSize(bagRaw || '11x11') || '11x11';
        if (seenBags.has(b) || !(Number(pr) > 0)) return;
        seenBags.add(b);
        varSpecs.push({ bag: b, price: Number(pr), loading: Math.max(0, Number(ld || 0)), stock: Math.max(0, Math.round(Number(sk || 0))) });
      };
      pushSpec(bagDefault, basePrice, loadDefault, baseStock);
      for (const rv of rawExtra) pushSpec(rv.bagSize, rv.price, rv.loadingCharge, rv.stock);
      const totalStock = varSpecs.reduce((a, v) => a + v.stock, 0);

      const maxRow = db.prepare('SELECT COALESCE(MAX(id), -1) AS m FROM plants').get();
      const id = maxRow.m + 1;
      const code = nextPlantCode(id);
      const loc = 'KDM-Z5-B1-R01';
      const sci = String(body.sci || 'Botanical name pending').trim();
      const descr = String(body.descr || '').trim();
      const te = String(body.te || '');

      let imgUrl = null;
      if (body.photoDataUrl) {
        imgUrl = saveDataUrlImage(uploadsDir, `plant-${id}-${Date.now()}`, body.photoDataUrl);
      }

      db.exec('BEGIN');
      let firstVarId = null;
      try {
        db.prepare('INSERT INTO plants (id, name, sci, te, cat, sub, ty, col, price, stock, res, min_stock, sun, wat, height, pot, trk, code, loc, descr, img) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 50, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          id, name, sci, te, cat, cat, 'sprout', null, varSpecs[0].price, totalStock, 'Partial', 'Medium', '—', varSpecs[0].bag, 'Batch', code, loc, descr, imgUrl
        );
        const insVar = db.prepare(`INSERT INTO plant_variants (plant_id, bag_size, sku, price, loading_charge, stock, res, min_stock, max_stock, reorder_qty, preferred_supplier, replenishment_days, active, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 0, 50, ?, 100, 'Konaseema Seedlings', 7, 1, datetime('now'))`);
        const insHist = db.prepare(`INSERT INTO variant_pricing_history (variant_id, plant_id, bag_size, old_price, new_price, old_loading, new_loading, changed_by, reason)
          VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, 'Initial plant creation')`);
        for (const sp of varSpecs) {
          const sku = `${code.replace(/[^A-Z0-9]/gi, '')}-${sp.bag.toUpperCase()}`;
          const vInfo = insVar.run(id, sp.bag, sku, sp.price, sp.loading, sp.stock, Math.max(200, sp.stock * 2));
          const vid = Number(vInfo.lastInsertRowid);
          if (!firstVarId) firstVarId = vid;
          insHist.run(vid, id, sp.bag, sp.price, sp.loading, actor);
        }
        if (imgUrl && firstVarId) {
          db.prepare('INSERT INTO variant_images (plant_id, variant_id, bag_size, image_url, caption, is_primary, uploaded_by) VALUES (?, ?, ?, ?, ?, 1, ?)').run(
            id, firstVarId, varSpecs[0].bag, imgUrl, `${name} (${formatBagSize(varSpecs[0].bag)})`, actor
          );
        }
        const nurseries = db.prepare('SELECT id FROM nurseries').all();
        const insPns = db.prepare('INSERT INTO plant_nursery_stock (plant_id, nursery_id, stock, res) VALUES (?, ?, ?, 0)');
        nurseries.forEach((n, idx) => insPns.run(id, n.id, idx === 0 ? totalStock : 0));
        if (totalStock > 0) {
          db.prepare('INSERT INTO stock_ledger (plant_id, variant_id, bag_size, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            id, firstVarId, varSpecs[0].bag, 'Today, ' + nowLabel(), 'Stock receipt', totalStock, actor, 'Opening stock'
          );
        }
        db.exec('COMMIT');
        let img = imgUrl;
        if (!img && !options.disableAutoImageFetch) {
          img = await fetchImageForPlant({ id, name, sci }, uploadsDir);
          if (img) db.prepare('UPDATE plants SET img = ? WHERE id = ?').run(img, id);
        }
        return sendJson(res, 201, { ok: true, id, code, img });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    const plantPatchMatch = /^\/api\/plants\/(\d+)$/.exec(pathname);
    if (method === 'PATCH' && plantPatchMatch) {
      if (!canAccess(role, 'catalog') || role === 'worker' || role === 'reception') {
        return sendJson(res, 403, { error: 'Only owners or managers can edit plant details.' });
      }
      const plantId = Number(plantPatchMatch[1]);
      const p = db.prepare('SELECT * FROM plants WHERE id = ?').get(plantId);
      if (!p) return sendJson(res, 404, { error: 'Plant not found.' });
      const body = await readBody(req);
      const nextName = String(body.name ?? body.n ?? p.name).trim() || p.name;
      const nextSci = String(body.sci ?? p.sci).trim();
      const nextCat = String(body.cat ?? p.cat).trim() || p.cat;
      const nextDescr = String(body.descr ?? p.descr ?? '').trim();
      const nextSun = String(body.sun ?? p.sun).trim() || p.sun;
      const nextWat = String(body.wat ?? p.wat).trim() || p.wat;
      db.prepare('UPDATE plants SET name = ?, sci = ?, cat = ?, sub = ?, descr = ?, sun = ?, wat = ? WHERE id = ?').run(
        nextName, nextSci, nextCat, nextCat, nextDescr, nextSun, nextWat, plantId
      );
      addHistory('catalog', p.code, `Updated details for ${nextName}`, actor);
      return sendJson(res, 200, { ok: true, id: plantId });
    }

    if (method === 'POST' && pathname === '/api/plants/import') {
      if (!canAccess(role, 'catalog') || role === 'worker') return sendJson(res, 403, { error: 'Not allowed for this role.' });
      const body = await readBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) return sendJson(res, 400, { error: 'No rows provided for import.' });
      let added = 0;
      const nurseries = db.prepare('SELECT id FROM nurseries').all();
      const insPlant = db.prepare('INSERT INTO plants (id, name, sci, te, cat, sub, ty, col, price, stock, res, min_stock, sun, wat, height, pot, trk, code, loc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 50, ?, ?, ?, ?, ?, ?, ?)');
      const insPns = db.prepare('INSERT INTO plant_nursery_stock (plant_id, nursery_id, stock, res) VALUES (?, ?, ?, 0)');
      const insLed = db.prepare('INSERT INTO stock_ledger (plant_id, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?)');

      db.exec('BEGIN');
      try {
        let nextId = db.prepare('SELECT COALESCE(MAX(id), -1) AS m FROM plants').get().m + 1;
        for (const it of items) {
          const name = String(it.name || '').trim();
          const price = Number(it.price || 0);
          const stock = Math.max(0, Math.round(Number(it.stock || 0)));
          if (!name || !(price > 0)) continue;
          const cat = String(it.cat || 'Indoor').trim();
          const code = nextPlantCode(nextId);
          insPlant.run(nextId, name, it.sci || 'Botanical name', it.te || '', cat, cat, 'sprout', null, price, stock, it.sun || 'Partial', it.wat || 'Medium', it.h || '—', it.pot || '—', 'Batch', code, 'KDM-Z5-B1-R01');
          const bag = normalizeBagSize(it.bagSize || '11x11') || '11x11';
          const sku = `${code.replace(/[^A-Z0-9]/gi, '')}-${bag.toUpperCase()}`;
          db.prepare(`INSERT INTO plant_variants (plant_id, bag_size, sku, price, loading_charge, stock, res, min_stock, max_stock, reorder_qty, preferred_supplier, replenishment_days, active)
            VALUES (?, ?, ?, ?, 10, ?, 0, 50, 500, 100, 'Konaseema Seedlings', 7, 1)`).run(nextId, bag, sku, price, stock);
          nurseries.forEach((n, idx) => insPns.run(nextId, n.id, idx === 0 ? stock : 0));
          if (stock > 0) insLed.run(nextId, 'Today, ' + nowLabel(), 'Stock receipt', stock, actor, 'CSV/Excel bulk import');
          nextId++;
          added++;
        }
        db.exec('COMMIT');
        return sendJson(res, 201, { ok: true, added });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    const photoMatch = /^\/api\/plants\/(\d+)\/photo$/.exec(pathname);
    if (method === 'POST' && photoMatch) {
      if (!canAccess(role, 'catalog')) return sendJson(res, 403, { error: 'Not allowed for this role.' });
      const plantId = Number(photoMatch[1]);
      const p = db.prepare('SELECT id, name FROM plants WHERE id = ?').get(plantId);
      if (!p) return sendJson(res, 404, { error: 'Plant not found.' });
      const body = await readBody(req);
      const url = saveDataUrlImage(uploadsDir, `plant-${plantId}`, body.dataUrl);
      if (!url) return sendJson(res, 400, { error: 'Invalid image data.' });
      db.prepare('UPDATE plants SET img = ? WHERE id = ?').run(url, plantId);
      return sendJson(res, 200, { ok: true, img: url, name: p.name });
    }

    if (method === 'POST' && pathname === '/api/plants/photos') {
      if (!canAccess(role, 'catalog')) return sendJson(res, 403, { error: 'Not allowed for this role.' });
      const body = await readBody(req);
      const files = Array.isArray(body.files) ? body.files : [];
      const allPlants = db.prepare('SELECT id, name FROM plants').all();
      const norm = x => x.toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9]+/g, ' ').trim();
      let matched = 0;
      const missed = [];
      const upd = db.prepare('UPDATE plants SET img = ? WHERE id = ?');
      for (const f of files) {
        const n = norm(String(f.name || ''));
        const m = allPlants.filter(p => {
          const q = norm(p.name);
          return q === n || n.includes(q) || q.includes(n);
        }).sort((a, b) => b.name.length - a.name.length)[0];
        if (!m) {
          missed.push(f.name);
          continue;
        }
        const url = saveDataUrlImage(uploadsDir, `plant-${m.id}`, f.dataUrl);
        if (url) {
          upd.run(url, m.id);
          matched++;
        }
      }
      return sendJson(res, 200, { ok: true, matched, missed });
    }

    if (method === 'POST' && pathname === '/api/plants/fetch-images') {
      if (!canAccess(role, 'catalog')) return sendJson(res, 403, { error: 'Not allowed for this role.' });
      const body = await readBody(req);
      const force = !!body.force;
      const targets = force
        ? db.prepare('SELECT id, name, sci FROM plants ORDER BY id ASC').all()
        : db.prepare('SELECT id, name, sci FROM plants WHERE img IS NULL ORDER BY id ASC').all();
      const upd = db.prepare('UPDATE plants SET img = ? WHERE id = ?');
      const result = await fetchImagesBatch(targets, uploadsDir, 5, (pid, imgUrl) => {
        upd.run(imgUrl, pid);
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    const fetchImgMatch = /^\/api\/plants\/(\d+)\/fetch-image$/.exec(pathname);
    if (method === 'POST' && fetchImgMatch) {
      if (!canAccess(role, 'catalog')) return sendJson(res, 403, { error: 'Not allowed for this role.' });
      const plantId = Number(fetchImgMatch[1]);
      const p = db.prepare('SELECT id, name, sci FROM plants WHERE id = ?').get(plantId);
      if (!p) return sendJson(res, 404, { error: 'Plant not found.' });
      const body = await readBody(req);
      const imgUrl = await fetchImageForPlant(p, uploadsDir, {
        query: String(body.query || '').trim(),
        pickIndex: Number(body.pickIndex || 0)
      });
      if (!imgUrl) return sendJson(res, 404, { error: `No internet photo found for ${p.name}.` });
      db.prepare('UPDATE plants SET img = ? WHERE id = ?').run(imgUrl, plantId);
      return sendJson(res, 200, { ok: true, img: imgUrl, name: p.name });
    }

    const ledMatch = /^\/api\/plants\/(\d+)\/ledger$/.exec(pathname);
    if (method === 'GET' && ledMatch) {
      if (role === 'worker') return sendJson(res, 403, { error: 'Not allowed for worker role.' });
      const plantId = Number(ledMatch[1]);
      const p = db.prepare('SELECT * FROM plants WHERE id = ?').get(plantId);
      if (!p) return sendJson(res, 404, { error: 'Plant not found.' });
      const entries = db.prepare('SELECT plant_id AS id, when_label AS w, entry_type AS t, qty AS q, by_user AS "by", note AS n FROM stock_ledger WHERE plant_id = ? ORDER BY stock_ledger.id DESC').all(plantId);
      const byNursery = db.prepare('SELECT n.id, n.name, s.stock, s.res FROM plant_nursery_stock s JOIN nurseries n ON n.id = s.nursery_id WHERE s.plant_id = ? ORDER BY n.id ASC').all(plantId);
      return sendJson(res, 200, { plant: p, entries, byNursery });
    }

    // ---- Shared Catalogue & Voice Search Service ----
    if (method === 'GET' && pathname === '/api/catalogue/search') {
      const q = String(urlObj.searchParams.get('q') || '');
      const cat = String(urlObj.searchParams.get('cat') || 'All');
      const inStockOnly = urlObj.searchParams.get('inStock') === '1';
      const nurParam = Number(urlObj.searchParams.get('nur') || 0);
      const boot = getBootstrap(role, nurParam);
      const out = searchCatalogue(boot.plants, q, { cat, inStockOnly });
      return sendJson(res, 200, out);
    }

    // ---- Bag-Size Variants, Pricing History, Pots & Loading Rules ----
    const varListMatch = /^\/api\/plants\/(\d+)\/variants$/.exec(pathname);
    if (method === 'GET' && varListMatch) {
      const plantId = Number(varListMatch[1]);
      const p = db.prepare('SELECT * FROM plants WHERE id = ?').get(plantId);
      if (!p) return sendJson(res, 404, { error: 'Plant not found.' });
      const isW = role === 'worker';
      const variants = db.prepare('SELECT * FROM plant_variants WHERE plant_id = ? ORDER BY id ASC').all(plantId).map(v => ({
        ...v,
        active: !!v.active,
        price: isW ? null : v.price,
        loading_charge: isW ? null : v.loading_charge,
        images: db.prepare('SELECT * FROM variant_images WHERE variant_id = ? ORDER BY id DESC').all(v.id)
      }));
      const pricingHistory = isW ? [] : db.prepare('SELECT * FROM variant_pricing_history WHERE plant_id = ? ORDER BY id DESC LIMIT 40').all(plantId);
      const pots = db.prepare('SELECT * FROM pots WHERE active = 1 ORDER BY id ASC').all().map(pt => ({ ...pt, price: isW ? null : pt.price }));
      return sendJson(res, 200, { plant: p, variants, pricingHistory, pots });
    }

    if (method === 'POST' && varListMatch) {
      if (!canAccess(role, 'catalog') || role === 'worker' || role === 'reception') {
        return sendJson(res, 403, { error: 'Only owners or managers can add bag-size variants.' });
      }
      const plantId = Number(varListMatch[1]);
      const p = db.prepare('SELECT * FROM plants WHERE id = ?').get(plantId);
      if (!p) return sendJson(res, 404, { error: 'Plant not found.' });
      const body = await readBody(req);
      const bagSize = normalizeBagSize(body.bagSize);
      const price = Number(body.price);
      const loadingCharge = Math.max(0, Number(body.loadingCharge ?? 10));
      const stock = Math.max(0, Math.round(Number(body.stock || 0)));
      const minStock = Math.max(0, Math.round(Number(body.minStock ?? 25)));
      const maxStock = Math.max(minStock, Math.round(Number(body.maxStock ?? Math.max(200, stock * 2))));
      const reorderQty = Math.max(1, Math.round(Number(body.reorderQty ?? 100)));
      const preferredSupplier = String(body.preferredSupplier || 'Konaseema Seedlings').trim();
      const replenishmentDays = Math.max(1, Math.round(Number(body.replenishmentDays ?? 7)));
      if (!bagSize || !(price > 0)) return sendJson(res, 400, { error: 'Bag size and valid price are required.' });
      const dup = db.prepare('SELECT id FROM plant_variants WHERE plant_id = ? AND bag_size = ?').get(plantId, bagSize);
      if (dup) return sendJson(res, 409, { error: `Bag size ${bagSize} already exists for ${p.name}.` });

      const sku = String(body.sku || `${p.code.replace(/[^A-Z0-9]/gi, '')}-${bagSize.toUpperCase()}`);
      db.exec('BEGIN');
      try {
        const info = db.prepare(`INSERT INTO plant_variants
          (plant_id, bag_size, sku, price, loading_charge, stock, res, min_stock, max_stock, reorder_qty, preferred_supplier, replenishment_days, active)
          VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 1)`).run(
          plantId, bagSize, sku, price, loadingCharge, stock, minStock, maxStock, reorderQty, preferredSupplier, replenishmentDays
        );
        const variantId = Number(info.lastInsertRowid);
        db.prepare(`INSERT INTO variant_pricing_history
          (variant_id, plant_id, bag_size, old_price, new_price, old_loading, new_loading, changed_by, reason)
          VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, ?)`).run(
          variantId, plantId, bagSize, price, loadingCharge, actor, 'New bag-size variant added'
        );
        syncPlantFromVariants(plantId);
        if (stock > 0) {
          db.prepare('INSERT INTO plant_nursery_stock (plant_id, nursery_id, stock, res) VALUES (?, 1, ?, 0) ON CONFLICT(plant_id, nursery_id) DO UPDATE SET stock = stock + excluded.stock').run(plantId, stock);
          db.prepare('INSERT INTO stock_ledger (plant_id, variant_id, bag_size, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            plantId, variantId, bagSize, 'Today, just now', 'Stock receipt', stock, actor, `Added ${formatBagSize(bagSize)} variant (${sku})`
          );
        }
        addHistory('catalog', sku, `Added variant ${formatBagSize(bagSize)} @ ${inr(price)}`, actor);
        db.exec('COMMIT');
        return sendJson(res, 201, { ok: true, id: variantId, sku, bagSize });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    const varPatchMatch = /^\/api\/variants\/(\d+)$/.exec(pathname);
    if (method === 'PATCH' && varPatchMatch) {
      if (!canAccess(role, 'catalog') || role === 'worker' || role === 'reception') {
        return sendJson(res, 403, { error: 'Only owners or managers can update variant pricing or reorder rules.' });
      }
      const variantId = Number(varPatchMatch[1]);
      const v = db.prepare('SELECT * FROM plant_variants WHERE id = ?').get(variantId);
      if (!v) return sendJson(res, 404, { error: 'Variant not found.' });
      const body = await readBody(req);

      const nextPrice = body.price !== undefined ? Number(body.price) : v.price;
      const nextLoading = body.loadingCharge !== undefined ? Math.max(0, Number(body.loadingCharge)) : v.loading_charge;
      const nextActive = body.active !== undefined ? (body.active ? 1 : 0) : v.active;
      const nextMin = body.minStock !== undefined ? Math.max(0, Math.round(Number(body.minStock))) : v.min_stock;
      const nextMax = body.maxStock !== undefined ? Math.max(nextMin, Math.round(Number(body.maxStock))) : v.max_stock;
      const nextReorder = body.reorderQty !== undefined ? Math.max(1, Math.round(Number(body.reorderQty))) : v.reorder_qty;
      const nextSup = body.preferredSupplier !== undefined ? String(body.preferredSupplier).trim() : v.preferred_supplier;
      const nextDays = body.replenishmentDays !== undefined ? Math.max(1, Math.round(Number(body.replenishmentDays))) : v.replenishment_days;
      if (!(nextPrice > 0)) return sendJson(res, 400, { error: 'Valid price is required.' });

      db.exec('BEGIN');
      try {
        db.prepare(`UPDATE plant_variants SET price = ?, loading_charge = ?, active = ?, min_stock = ?, max_stock = ?, reorder_qty = ?, preferred_supplier = ?, replenishment_days = ?, updated_at = datetime('now') WHERE id = ?`).run(
          nextPrice, nextLoading, nextActive, nextMin, nextMax, nextReorder, nextSup, nextDays, variantId
        );
        if (nextPrice !== v.price || nextLoading !== v.loading_charge) {
          db.prepare(`INSERT INTO variant_pricing_history
            (variant_id, plant_id, bag_size, old_price, new_price, old_loading, new_loading, changed_by, reason)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            variantId, v.plant_id, v.bag_size, v.price, nextPrice, v.loading_charge, nextLoading, actor, String(body.reason || 'Variant pricing updated')
          );
          addHistory('catalog', v.sku, `Price ${inr(v.price)} → ${inr(nextPrice)} (Load ${inr(nextLoading)})`, actor);
        }
        checkVariantLowStockAlert(variantId);
        db.exec('COMMIT');
        return sendJson(res, 200, { ok: true, id: variantId, price: nextPrice, loadingCharge: nextLoading, active: !!nextActive });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    if (method === 'GET' && pathname === '/api/pots') {
      const isW = role === 'worker';
      const pots = db.prepare('SELECT * FROM pots ORDER BY id ASC').all().map(pt => ({ ...pt, price: isW ? null : pt.price }));
      return sendJson(res, 200, { pots });
    }

    if (method === 'POST' && pathname === '/api/pots') {
      if (!canAccess(role, 'catalog') || role === 'worker') return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      const price = Number(body.price);
      const stock = Math.max(0, Math.round(Number(body.stock || 0)));
      if (!name || !(price > 0)) return sendJson(res, 400, { error: 'Pot name and price are required.' });
      const sku = String(body.sku || ('POT-' + Math.floor(1000 + Math.random() * 8999)));
      const info = db.prepare('INSERT INTO pots (name, sku, size_label, material, price, loading_charge, stock, res, min_stock, compatible_bags, active) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1)').run(
        name, sku, String(body.sizeLabel || '11-15 in'), String(body.material || 'Ceramic'), price, Math.max(0, Number(body.loadingCharge || 0)), stock, Math.max(10, Number(body.minStock || 50)), String(body.compatibleBags || '8x9,9x10,11x11,13x13,15x15')
      );
      return sendJson(res, 201, { ok: true, id: Number(info.lastInsertRowid), sku });
    }

    const potPatchMatch = /^\/api\/pots\/(\d+)$/.exec(pathname);
    if (method === 'PATCH' && potPatchMatch) {
      if (!canAccess(role, 'inventory') && !canAccess(role, 'catalog')) return sendJson(res, 403, { error: 'Not allowed.' });
      const pid = Number(potPatchMatch[1]);
      const pt = db.prepare('SELECT * FROM pots WHERE id = ?').get(pid);
      if (!pt) return sendJson(res, 404, { error: 'Pot not found.' });
      const body = await readBody(req);
      const nextStock = body.delta !== undefined ? Math.max(pt.res, pt.stock + Math.round(Number(body.delta))) : (body.stock !== undefined ? Math.max(pt.res, Math.round(Number(body.stock))) : pt.stock);
      const nextPrice = body.price !== undefined && Number(body.price) > 0 ? Number(body.price) : pt.price;
      db.prepare('UPDATE pots SET stock = ?, price = ? WHERE id = ?').run(nextStock, nextPrice, pid);
      return sendJson(res, 200, { ok: true, id: pid, stock: nextStock, price: nextPrice });
    }

    if (method === 'GET' && pathname === '/api/loading-rules') {
      const rules = db.prepare('SELECT * FROM loading_charge_rules ORDER BY bag_size ASC').all();
      return sendJson(res, 200, { rules });
    }

    if (method === 'POST' && pathname === '/api/loading-rules') {
      if (role !== 'owner' && role !== 'manager') return sendJson(res, 403, { error: 'Only owners or managers can configure loading rules.' });
      const body = await readBody(req);
      const bagSize = normalizeBagSize(body.bagSize);
      const charge = Math.max(0, Number(body.charge || 0));
      if (!bagSize) return sendJson(res, 400, { error: 'Bag size required.' });
      db.prepare('INSERT INTO loading_charge_rules (bag_size, default_loading_charge, descr) VALUES (?, ?, ?) ON CONFLICT(bag_size) DO UPDATE SET default_loading_charge = excluded.default_loading_charge, descr = excluded.descr').run(
        bagSize, charge, String(body.descr || '')
      );
      if (body.applyToExisting) {
        db.prepare('UPDATE plant_variants SET loading_charge = ? WHERE bag_size = ?').run(charge, bagSize);
      }
      return sendJson(res, 200, { ok: true, bagSize, charge });
    }

    // ---- Variant-Specific Plant Image Gallery & Customer Sharing ----
    const varImgMatch = /^\/api\/variants\/(\d+)\/images$/.exec(pathname);
    if (method === 'POST' && varImgMatch) {
      if (!canAccess(role, 'catalog')) return sendJson(res, 403, { error: 'Not allowed.' });
      const variantId = Number(varImgMatch[1]);
      const v = db.prepare('SELECT * FROM plant_variants WHERE id = ?').get(variantId);
      if (!v) return sendJson(res, 404, { error: 'Variant not found.' });
      const body = await readBody(req);
      const suffix = `${Date.now()}-${Math.floor(Math.random() * 999)}`;
      const url = saveDataUrlImage(uploadsDir, `var-${v.plant_id}-${v.bag_size.replace(/[^a-z0-9]/gi, '')}-${suffix}`, body.dataUrl);
      if (!url) return sendJson(res, 400, { error: 'Invalid image data.' });
      const hasAny = db.prepare('SELECT 1 FROM variant_images WHERE variant_id = ? LIMIT 1').get(variantId);
      const isPrim = body.isPrimary || !hasAny ? 1 : 0;
      if (isPrim) {
        db.prepare('UPDATE variant_images SET is_primary = 0 WHERE variant_id = ?').run(variantId);
      }
      const info = db.prepare('INSERT INTO variant_images (plant_id, variant_id, bag_size, image_url, caption, is_primary, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        v.plant_id, variantId, v.bag_size, url, String(body.caption || `${formatBagSize(v.bag_size)} reference`), isPrim, actor
      );
      return sendJson(res, 201, {
        ok: true,
        image: { id: Number(info.lastInsertRowid), plant_id: v.plant_id, variant_id: variantId, bag_size: v.bag_size, image_url: url, is_primary: isPrim, caption: String(body.caption || '') }
      });
    }

    const varImgPrimMatch = /^\/api\/variant-images\/(\d+)\/primary$/.exec(pathname);
    if (method === 'POST' && varImgPrimMatch) {
      if (!canAccess(role, 'catalog')) return sendJson(res, 403, { error: 'Not allowed.' });
      const imgId = Number(varImgPrimMatch[1]);
      const im = db.prepare('SELECT * FROM variant_images WHERE id = ?').get(imgId);
      if (!im) return sendJson(res, 404, { error: 'Photo not found.' });
      db.prepare('UPDATE variant_images SET is_primary = 0 WHERE variant_id = ?').run(im.variant_id);
      db.prepare('UPDATE variant_images SET is_primary = 1 WHERE id = ?').run(imgId);
      return sendJson(res, 200, { ok: true, id: imgId, variantId: im.variant_id });
    }

    const varImgReplMatch = /^\/api\/variant-images\/(\d+)\/replace$/.exec(pathname);
    if (method === 'POST' && varImgReplMatch) {
      if (!canAccess(role, 'catalog')) return sendJson(res, 403, { error: 'Not allowed.' });
      const imgId = Number(varImgReplMatch[1]);
      const im = db.prepare('SELECT * FROM variant_images WHERE id = ?').get(imgId);
      if (!im) return sendJson(res, 404, { error: 'Photo not found.' });
      const body = await readBody(req);
      const url = saveDataUrlImage(uploadsDir, `var-${im.plant_id}-${im.bag_size.replace(/[^a-z0-9]/gi, '')}-${Date.now()}`, body.dataUrl);
      if (!url) return sendJson(res, 400, { error: 'Invalid image data.' });
      db.prepare('UPDATE variant_images SET image_url = ?, caption = ? WHERE id = ?').run(url, String(body.caption || im.caption), imgId);
      return sendJson(res, 200, { ok: true, id: imgId, image_url: url });
    }

    const varImgDelMatch = /^\/api\/variant-images\/(\d+)$/.exec(pathname);
    if (method === 'DELETE' && varImgDelMatch) {
      if (!canAccess(role, 'catalog') || role === 'worker') return sendJson(res, 403, { error: 'Not allowed.' });
      const imgId = Number(varImgDelMatch[1]);
      db.prepare('DELETE FROM variant_images WHERE id = ?').run(imgId);
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/images/share') {
      if (!canAccess(role, 'catalog') && !canAccess(role, 'quotes') && !canAccess(role, 'crm')) {
        return sendJson(res, 403, { error: 'Not allowed.' });
      }
      const body = await readBody(req);
      const variantId = Number(body.variantId);
      const v = db.prepare('SELECT v.*, p.name AS plant_name FROM plant_variants v JOIN plants p ON p.id = v.plant_id WHERE v.id = ?').get(variantId);
      if (!v) return sendJson(res, 404, { error: 'Variant not found.' });
      const imageIds = Array.isArray(body.imageIds) ? body.imageIds.map(Number).filter(Number.isInteger) : [];
      if (!imageIds.length) return sendJson(res, 400, { error: 'Select at least one image to share.' });

      // Enforce strict variant mapping: all selected images MUST belong to this exact variantId
      const matchedImgs = db.prepare(`SELECT * FROM variant_images WHERE variant_id = ? AND id IN (${imageIds.map(() => '?').join(',')})`).all(variantId, ...imageIds);
      if (matchedImgs.length !== imageIds.length) {
        return sendJson(res, 400, { error: 'Selected images must belong strictly to the chosen bag-size variant.' });
      }
      const channel = body.channel === 'email' ? 'email' : 'whatsapp';
      const customerName = String(body.customerName || 'Walk-in customer').trim();
      const cust = db.prepare('SELECT id, phone, email FROM customers WHERE LOWER(name) = LOWER(?)').get(customerName);
      const recipient = String(body.recipient || (channel === 'email' ? cust?.email : cust?.phone) || customerName);
      const msgBody = `${v.plant_name} (${formatBagSize(v.bag_size)} · ${v.sku}) — ${inr(v.price)} + loading ${inr(v.loading_charge)}. Sharing ${matchedImgs.length} reference photo(s).`;
      const disp = await dispatchMessage({
        channel,
        recipient,
        templateName: `Plant Reference · ${v.plant_name} ${formatBagSize(v.bag_size)}`,
        body: msgBody,
        refCode: v.sku
      });
      const shInfo = db.prepare(`INSERT INTO image_share_history (customer_id, customer_name, plant_id, variant_id, bag_size, channel, recipient, image_ids_json, shared_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        cust ? cust.id : null, customerName, v.plant_id, variantId, v.bag_size, channel, recipient, JSON.stringify(imageIds), actor
      );
      return sendJson(res, 201, { ok: true, id: Number(shInfo.lastInsertRowid), status: disp.status, sharedCount: matchedImgs.length });
    }

    // ---- Customer Creation & Search (Integrated with Quotations & Image Sharing) ----
    if (method === 'GET' && pathname === '/api/customers') {
      if (role === 'worker') return sendJson(res, 403, { error: 'Not allowed.' });
      const q = String(urlObj.searchParams.get('q') || '').trim().toLowerCase();
      const rows = db.prepare('SELECT * FROM customers ORDER BY id DESC').all()
        .filter(c => !q || `${c.name} ${c.phone} ${c.email} ${c.location}`.toLowerCase().includes(q));
      return sendJson(res, 200, { customers: rows });
    }

    if (method === 'POST' && pathname === '/api/customers') {
      if (!canAccess(role, 'quotes') && !canAccess(role, 'crm') && !canAccess(role, 'pos')) {
        return sendJson(res, 403, { error: 'Not allowed.' });
      }
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      const phone = String(body.phone || '').trim();
      const email = String(body.email || '').trim();
      const address = String(body.address || '').trim();
      const ctype = String(body.ctype || 'Individual').trim();
      if (!name) return sendJson(res, 400, { error: 'Customer name is required.' });
      const existing = db.prepare('SELECT * FROM customers WHERE LOWER(name) = LOWER(?)').get(name);
      if (existing) {
        db.prepare('UPDATE customers SET phone = COALESCE(NULLIF(?, ""), phone), email = COALESCE(NULLIF(?, ""), email), address = COALESCE(NULLIF(?, ""), address) WHERE id = ?').run(
          phone, email, address, existing.id
        );
        return sendJson(res, 200, { ok: true, customer: db.prepare('SELECT * FROM customers WHERE id = ?').get(existing.id) });
      }
      const info = db.prepare('INSERT INTO customers (name, ctype, location, phone, email, address, status) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        name, ctype, address || String(body.location || 'Kadiyam'), phone, email, address, 'Active'
      );
      return sendJson(res, 201, { ok: true, customer: db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(info.lastInsertRowid)) });
    }

    // ---- Smart Reorder PO Automation ----
    if (method === 'POST' && pathname === '/api/inventory/reorder-po') {
      if (!canAccess(role, 'purchases') && !canAccess(role, 'inventory')) return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const variantId = Number(body.variantId);
      const v = db.prepare('SELECT v.*, p.name AS plant_name FROM plant_variants v JOIN plants p ON p.id = v.plant_id WHERE v.id = ?').get(variantId);
      if (!v) return sendJson(res, 404, { error: 'Variant not found.' });
      const qty = Math.max(1, Math.round(Number(body.qty || v.reorder_qty || 100)));
      const supplier = String(body.supplier || v.preferred_supplier || 'Konaseema Seedlings');
      const estCost = Math.round(qty * v.price * 0.55);
      const nextPo = Number(getMeta('next_po', '613'));
      const poNo = 'PO-0' + nextPo;
      setMeta('next_po', nextPo + 1);
      const etaDt = new Date(Date.now() + Math.max(1, v.replenishment_days || 7) * 86400000).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
      const row = [poNo, supplier, `${v.plant_name} (${formatBagSize(v.bag_size)}) × ${qty}`, inr(estCost), etaDt, '—', 'Approved'];
      const minOrd = db.prepare("SELECT COALESCE(MIN(sort_order), 1) AS m FROM module_records WHERE module_key = 'purchases'").get().m;
      db.prepare('INSERT INTO module_records (module_key, row_json, sort_order) VALUES (?, ?, ?)').run('purchases', JSON.stringify(row), minOrd - 1);
      addHistory('purchases', poNo, `Auto-reorder created for ${v.plant_name} ${formatBagSize(v.bag_size)} × ${qty}`, actor);
      return sendJson(res, 201, { ok: true, poNo, row });
    }

    // ---- AI PDF / Excel / CSV / Image & Camera Quotation Import Automation ----
    if (method === 'POST' && pathname === '/api/quotations/import-document') {
      if (!canAccess(role, 'quotes')) return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const filename = String(body.filename || 'customer-requirements.txt');
      let rawText = String(body.rawText || '');
      let imageUrl = null;

      if (typeof body.contentBase64 === 'string' && /^data:image\//i.test(body.contentBase64)) {
        imageUrl = saveDataUrlImage(uploadsDir, `qimp-${Date.now()}-${Math.floor(Math.random() * 999)}`, body.contentBase64);
        // Optional Gemini Vision extraction when GEMINI_API_KEY is configured and OCR text is empty
        if (!rawText.trim() && process.env.GEMINI_API_KEY) {
          try {
            const m = /^data:(image\/[a-z0-9+.-]+);base64,(.+)$/i.exec(body.contentBase64);
            if (m && typeof fetch === 'function') {
              const gRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  contents: [{
                    parts: [
                      { text: 'Extract the plant requirement lines from this nursery quotation image. Output ONLY CSV lines formatted as: Plant Name, Bag Size, Quantity (for example: Areca Palm, 15x15, 100). If a bag size is missing, leave it blank between commas.' },
                      { inline_data: { mime_type: m[1], data: m[2] } }
                    ]
                  }]
                })
              });
              if (gRes.ok) {
                const gJson = await gRes.json();
                rawText = gJson?.candidates?.[0]?.content?.parts?.[0]?.text || '';
              }
            }
          } catch {}
        }
      }

      const parsed = parseDocumentRequirements({
        filename,
        contentBase64: body.contentBase64 || '',
        rawText
      });
      if (!parsed.rows.length && parsed.fileType !== 'image') {
        return sendJson(res, 400, { error: 'No plant requirements could be extracted from that document. Check column headers or formatting.' });
      }
      const boot = getBootstrap(role, Number(body.nurseryId || 0));
      const matches = parsed.rows.length ? matchImportedRequirements(parsed.rows, boot.plants) : [];

      db.exec('BEGIN');
      try {
        const impInfo = db.prepare('INSERT INTO document_imports (filename, file_type, raw_text, status, created_by) VALUES (?, ?, ?, ?, ?)').run(
          filename, parsed.fileType, parsed.extractedText.slice(0, 12000), matches.length ? 'Parsed' : 'Needs Review', actor
        );
        const importId = Number(impInfo.lastInsertRowid);
        const insMatch = db.prepare(`INSERT INTO import_match_results
          (import_id, raw_plant, raw_bag_size, qty, matched_plant_id, matched_variant_id, confidence, status, note)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        const saved = matches.map(m => {
          const rInfo = insMatch.run(importId, m.rawPlant, m.rawBagSize, m.qty, m.matchedPlantId, m.matchedVariantId, m.confidence, m.status, m.note);
          return { id: Number(rInfo.lastInsertRowid), ...m };
        });
        db.exec('COMMIT');
        return sendJson(res, 201, {
          ok: true,
          importId,
          filename,
          fileType: parsed.fileType,
          imageUrl,
          extractedText: parsed.extractedText,
          needsReview: !saved.length,
          matches: saved
        });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    const impDraftMatch = /^\/api\/quotations\/import-document\/(\d+)\/create-draft$/.exec(pathname);
    if (method === 'POST' && impDraftMatch) {
      if (!canAccess(role, 'quotes')) return sendJson(res, 403, { error: 'Not allowed.' });
      const importId = Number(impDraftMatch[1]);
      const imp = db.prepare('SELECT * FROM document_imports WHERE id = ?').get(importId);
      if (!imp) return sendJson(res, 404, { error: 'Import record not found.' });
      const body = await readBody(req);
      const approvedLines = Array.isArray(body.lines) ? body.lines : [];
      if (!approvedLines.length) return sendJson(res, 400, { error: 'At least one validated line is required to create a draft quotation.' });

      db.exec('BEGIN');
      try {
        const qid = nextQuotationId();
        const cu = String(body.customer || 'Walk-in customer').trim();
        const cust = db.prepare('SELECT id FROM customers WHERE LOWER(name) = LOWER(?)').get(cu);
        const minOrder = db.prepare('SELECT COALESCE(MIN(sort_order), 1) AS m FROM quotations').get().m;

        let totalLoading = 0;
        const resolvedLines = [];
        for (const l of approvedLines) {
          const pid = Number(l.plantId);
          const p = db.prepare('SELECT * FROM plants WHERE id = ?').get(pid);
          if (!p) {
            db.exec('ROLLBACK');
            return sendJson(res, 400, { error: `Matched plant ${pid} does not exist in catalogue.` });
          }
          const v = l.variantId
            ? db.prepare('SELECT * FROM plant_variants WHERE id = ? AND plant_id = ?').get(Number(l.variantId), pid)
            : db.prepare('SELECT * FROM plant_variants WHERE plant_id = ? AND active = 1 ORDER BY id ASC LIMIT 1').get(pid);
          const pot = l.potId ? db.prepare('SELECT * FROM pots WHERE id = ?').get(Number(l.potId)) : null;
          // Strictly use DB price (never invent prices!)
          const calc = calculateLinePricing({ plant: p, variant: v, pot, qty: l.qty });
          totalLoading += calc.loadingSubtotal;
          resolvedLines.push({ p, v, pot, calc });
        }

        db.prepare('INSERT INTO quotations (id, customer, customer_id, dt, valid_until, status, disc, transport, loading, notes, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          qid, cu, cust ? cust.id : null, todayDateLabel(), '20 Dec 2026', 'Draft', Math.max(0, Number(body.disc || 0)), Math.max(0, Number(body.transport || 0)), totalLoading, `Imported from ${imp.filename}`, minOrder - 1
        );
        const insQi = db.prepare('INSERT INTO quotation_items (quotation_id, plant_id, variant_id, bag_size, pot_id, pot_name, pot_price, loading_charge, plant_rate, qty, rate) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        for (const r of resolvedLines) {
          insQi.run(
            qid, r.p.id, r.v ? r.v.id : null, r.v ? r.v.bag_size : '',
            r.pot ? r.pot.id : null, r.pot ? r.pot.name : '', r.calc.potPrice,
            r.calc.loadingCharge, r.calc.plantRate, r.calc.qty, r.calc.plantRate + r.calc.potPrice + r.calc.loadingCharge
          );
        }
        db.prepare('UPDATE document_imports SET status = ?, quotation_id = ? WHERE id = ?').run('Draft Created', qid, importId);
        addHistory('quotes', qid, `Draft quotation generated from ${imp.filename} (${resolvedLines.length} lines)`, actor);
        db.exec('COMMIT');
        return sendJson(res, 201, { ok: true, quotationId: qid });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    if (method === 'POST' && pathname === '/api/inventory/adjust') {
      if (!canAccess(role, 'inventory')) return sendJson(res, 403, { error: 'Not allowed for this role.' });
      const body = await readBody(req);
      const plantId = Number(body.plantId);
      const variantIdParam = body.variantId ? Number(body.variantId) : null;
      const bagParam = body.bagSize ? normalizeBagSize(body.bagSize) : '';
      const qty = Math.round(Number(body.qty));
      const ty = String(body.type || 'Stock receipt');
      const why = String(body.reason || '').trim();
      const nurseryId = Number(body.nurseryId || 1) || 1;
      if (!Number.isInteger(plantId) || !(qty > 0) || !why) {
        return sendJson(res, 400, { error: 'Plant, positive quantity and reason are required.' });
      }

      const p = db.prepare('SELECT * FROM plants WHERE id = ?').get(plantId);
      if (!p) return sendJson(res, 404, { error: 'Plant not found.' });

      let targetVariant = null;
      if (variantIdParam) {
        targetVariant = db.prepare('SELECT * FROM plant_variants WHERE id = ? AND plant_id = ?').get(variantIdParam, plantId);
        if (!targetVariant) return sendJson(res, 404, { error: 'Bag-size variant not found for this plant.' });
      } else if (bagParam) {
        targetVariant = db.prepare('SELECT * FROM plant_variants WHERE plant_id = ? AND bag_size = ?').get(plantId, bagParam);
        if (!targetVariant) return sendJson(res, 404, { error: `Bag size ${bagParam} not found for ${p.name}.` });
      }

      const sg = ty === 'Stock receipt' ? 1 : -1;
      if (targetVariant) {
        const vAvail = targetVariant.stock - targetVariant.res;
        if (sg < 0 && qty > vAvail) {
          return sendJson(res, 400, { error: `Only ${vAvail} are free in ${formatBagSize(targetVariant.bag_size)}. Reserved stock cannot be written off here.` });
        }
      } else {
        const available = p.stock - p.res;
        if (sg < 0 && qty > available) {
          return sendJson(res, 400, { error: `Only ${available} are free. Reserved plants cannot be written off here.` });
        }
      }

      db.exec('BEGIN');
      try {
        if (targetVariant) {
          db.prepare("UPDATE plant_variants SET stock = stock + ?, updated_at = datetime('now') WHERE id = ?").run(sg * qty, targetVariant.id);
          syncPlantFromVariants(plantId);
          checkVariantLowStockAlert(targetVariant.id);
        } else {
          const vars = db.prepare('SELECT * FROM plant_variants WHERE plant_id = ? ORDER BY id ASC').all(plantId);
          if (vars.length) {
            if (sg > 0) {
              db.prepare("UPDATE plant_variants SET stock = stock + ?, updated_at = datetime('now') WHERE id = ?").run(qty, vars[0].id);
            } else {
              let rem = qty;
              for (const v of vars) {
                if (rem <= 0) break;
                const free = Math.max(0, v.stock - v.res);
                const take = Math.min(rem, free);
                if (take > 0) {
                  db.prepare('UPDATE plant_variants SET stock = stock - ? WHERE id = ?').run(take, v.id);
                  rem -= take;
                }
              }
            }
            syncPlantFromVariants(plantId);
            vars.forEach(v => checkVariantLowStockAlert(v.id));
          } else {
            db.prepare('UPDATE plants SET stock = stock + ? WHERE id = ?').run(sg * qty, plantId);
          }
        }
        const pns = db.prepare('SELECT stock FROM plant_nursery_stock WHERE plant_id = ? AND nursery_id = ?').get(plantId, nurseryId);
        if (pns) {
          const nextN = Math.max(0, pns.stock + sg * qty);
          db.prepare('UPDATE plant_nursery_stock SET stock = ? WHERE plant_id = ? AND nursery_id = ?').run(nextN, plantId, nurseryId);
        }
        db.prepare('INSERT INTO stock_ledger (plant_id, variant_id, bag_size, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
          plantId, targetVariant ? targetVariant.id : null, targetVariant ? targetVariant.bag_size : '', 'Today, just now', ty, sg * qty, actor, why
        );
        if (sg < 0) checkLowStockAlert(plantId);
        db.exec('COMMIT');
        return sendJson(res, 200, { ok: true, plantId, variantId: targetVariant ? targetVariant.id : null, delta: sg * qty });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    if (method === 'POST' && pathname === '/api/inventory/audit') {
      if (!canAccess(role, 'inventory')) return sendJson(res, 403, { error: 'Not allowed for this role.' });
      const body = await readBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) return sendJson(res, 400, { error: 'No audit lines submitted.' });

      db.exec('BEGIN');
      try {
        let adjusted = 0;
        for (const it of items) {
          const p = db.prepare('SELECT * FROM plants WHERE id = ?').get(Number(it.plantId));
          if (!p) continue;
          const counted = Math.max(0, Math.round(Number(it.counted)));
          if (counted < p.res) {
            db.exec('ROLLBACK');
            return sendJson(res, 400, { error: `${p.name}: counted stock (${counted}) cannot be below reserved (${p.res}).` });
          }
          const delta = counted - p.stock;
          if (delta !== 0) {
            db.prepare('UPDATE plants SET stock = ? WHERE id = ?').run(counted, p.id);
            db.prepare('INSERT INTO stock_ledger (plant_id, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?)').run(
              p.id, 'Today, just now', 'Count correction', delta, actor, String(body.note || 'Stock audit')
            );
            if (delta < 0) checkLowStockAlert(p.id);
            adjusted++;
          }
        }
        db.exec('COMMIT');
        return sendJson(res, 200, { ok: true, adjusted });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    if (method === 'POST' && pathname === '/api/pos/checkout') {
      if (!canAccess(role, 'pos')) return sendJson(res, 403, { error: 'POS access is not permitted for this role.' });
      const body = await readBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) return sendJson(res, 400, { error: 'Add at least one plant to the bill first.' });

      const disc = Math.max(0, Number(body.disc || 0));
      const limit = DISC_LIMIT[role] ?? 5;
      if (disc > limit) {
        return sendJson(res, 403, { error: `Discounts above ${limit}% require higher approval for ${role} role.` });
      }

      const pay = ['Cash', 'UPI', 'Card', 'Credit', 'Split'].includes(body.pay) ? body.pay : 'UPI';
      const customer = String(body.customer || 'Walk-in customer').trim() || 'Walk-in customer';
      const customerPhone = String(body.customerPhone || '').trim();
      const customerAddress = String(body.customerAddress || '').trim();
      const nurseryId = Number(body.nurseryId || 1) || 1;
      const combos = Array.isArray(body.combos) ? body.combos : [];
      const transportTotal = Number.isFinite(Number(body.transport)) ? Math.max(0, Number(body.transport)) : 0;
      const gstEnabled = body.gstEnabled !== false;
      const gstPct = gstEnabled ? (body.gstPct !== undefined && Number.isFinite(Number(body.gstPct)) ? Math.max(0, Number(body.gstPct)) : 5) : 0;

      db.exec('BEGIN');
      try {
        let plantSub = 0;
        let potTotal = 0;
        let loadingTotal = 0;
        const resolved = [];
        const qtyMap = {};
        const potQtyMap = {};
        const varQtyMap = {};

        for (const it of items) {
          const id = Number(it.id);
          const q = Math.round(Number(it.q));
          if (!(q > 0)) {
            db.exec('ROLLBACK');
            return sendJson(res, 400, { error: 'Invalid item quantity.' });
          }
          const p = db.prepare('SELECT * FROM plants WHERE id = ?').get(id);
          if (!p) {
            db.exec('ROLLBACK');
            return sendJson(res, 404, { error: `Plant ${id} not found.` });
          }

          let variant = null;
          if (it.variantId) {
            variant = db.prepare('SELECT * FROM plant_variants WHERE id = ? AND plant_id = ?').get(Number(it.variantId), id);
            if (!variant) {
              db.exec('ROLLBACK');
              return sendJson(res, 404, { error: `Variant not found for ${p.name}.` });
            }
          } else if (it.bagSize) {
            variant = db.prepare('SELECT * FROM plant_variants WHERE plant_id = ? AND bag_size = ?').get(id, normalizeBagSize(it.bagSize));
          }

          if (variant) {
            const usedQty = (varQtyMap[variant.id] || 0) + q;
            const vAvail = variant.stock - variant.res;
            if (usedQty > vAvail) {
              db.exec('ROLLBACK');
              return sendJson(res, 400, { error: `Only ${vAvail} of ${p.name} (${formatBagSize(variant.bag_size)}) can be sold.` });
            }
            varQtyMap[variant.id] = usedQty;
          } else {
            const avail = p.stock - p.res;
            if ((qtyMap[id] || 0) + q > avail) {
              db.exec('ROLLBACK');
              return sendJson(res, 400, { error: `Only ${avail} ${p.name} can be sold. ${p.res ? p.res + ' are reserved for other customers.' : ''}` });
            }
          }

          let pot = null;
          if (it.potId) {
            pot = db.prepare('SELECT * FROM pots WHERE id = ?').get(Number(it.potId));
            if (!pot) {
              db.exec('ROLLBACK');
              return sendJson(res, 404, { error: 'Selected pot not found.' });
            }
            const nextPotQ = (potQtyMap[pot.id] || 0) + q;
            if (nextPotQ > pot.stock - pot.res) {
              db.exec('ROLLBACK');
              return sendJson(res, 400, { error: `Only ${pot.stock - pot.res} of ${pot.name} pots available.` });
            }
            potQtyMap[pot.id] = nextPotQ;
          }

          // Respect manual cashier loading charge override whenever provided, otherwise use variant default.
          const hasManualLoad = it.loadingCharge !== undefined && it.loadingCharge !== null && it.loadingCharge !== '' && Number.isFinite(Number(it.loadingCharge));
          const customLoad = hasManualLoad ? Math.max(0, Number(it.loadingCharge)) : (variant ? null : 0);
          const calc = calculateLinePricing({ plant: p, variant, pot, qty: q, customLoading: customLoad });

          qtyMap[id] = (qtyMap[id] || 0) + q;
          plantSub += calc.plantSubtotal;
          potTotal += calc.potSubtotal;
          loadingTotal += calc.loadingSubtotal;
          resolved.push({
            id: p.id,
            n: p.name + (variant ? ` (${formatBagSize(variant.bag_size)})` : ''),
            rawName: p.name,
            variantId: variant ? variant.id : null,
            bagSize: variant ? variant.bag_size : '',
            sku: variant ? variant.sku : p.code,
            potId: pot ? pot.id : null,
            potName: pot ? pot.name : '',
            potPrice: calc.potPrice,
            loadingCharge: calc.loadingCharge,
            q,
            p: calc.plantRate,
            unitTotal: calc.unitTotal
          });
        }

        const hasBillManualLoad = body.manualLoading !== undefined && body.manualLoading !== null && body.manualLoading !== '' && Number.isFinite(Number(body.manualLoading));
        if (hasBillManualLoad) {
          loadingTotal = Math.max(0, Number(body.manualLoading));
        }

        const subtotal = plantSub + potTotal + loadingTotal + transportTotal;
        const validCombos = combos.filter(k => COMBO[k] && COMBO[k][2].every(([pid, rq]) => (qtyMap[pid] || 0) >= rq));
        const off = validCombos.reduce((a, k) => a + COMBO[k][3], 0);
        const dc = (subtotal - off) * disc / 100;
        const tax = (subtotal - off - dc) * (gstPct / 100);
        const tot = subtotal - off - dc + tax;

        let splits = [];
        if (pay === 'Split') {
          const rawSplits = Array.isArray(body.splits) ? body.splits : [];
          splits = rawSplits
            .filter(s => ['Cash', 'UPI', 'Card', 'Credit'].includes(s && s.method) && Number(s.amount) > 0)
            .map(s => ({ method: s.method, amount: Math.round(Number(s.amount) * 100) / 100 }));
          const splitSum = splits.reduce((a, s) => a + s.amount, 0);
          if (splits.length < 2) {
            db.exec('ROLLBACK');
            return sendJson(res, 400, { error: 'Split payment requires at least two payment modes with amounts > 0.' });
          }
          if (Math.abs(splitSum - tot) > 1.5) {
            db.exec('ROLLBACK');
            return sendJson(res, 400, { error: `Split total (${inr(splitSum)}) must match bill total (${inr(tot)}).` });
          }
        }

        const { invNo, nextInv: nextInvNum } = nextInvoiceNo();
        const todayIso = new Date().toISOString().slice(0, 10);
        const invDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.invoiceDate || '')) ? String(body.invoiceDate) : todayIso;
        const invTitle = String(body.invoiceTitle || '').trim() || (resolved[0] ? `${resolved[0].n}${resolved.length > 1 ? ` + ${resolved.length - 1} more` : ''}` : 'POS Counter Sale');
        const hasPendingCredit = pay === 'Credit' || splits.some(s => s.method === 'Credit' && Number(s.amount) > 0);
        const paidStatus = hasPendingCredit ? 'Pending' : 'Paid';

        db.prepare('INSERT INTO invoices (invoice_no, invoice_title, invoice_date, customer, customer_phone, customer_address, pay_method, paid_status, disc_pct, gst_pct, subtotal, offer_savings, discount_amt, tax_amt, total, loading_total, pot_total, transport_total, split_payments_json, nursery_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          invNo, invTitle, invDate, customer, customerPhone, customerAddress, pay, paidStatus, disc, gstPct, subtotal, off, dc, tax, tot, loadingTotal, potTotal, transportTotal, JSON.stringify(splits), nurseryId, actor
        );

        const insItem = db.prepare('INSERT INTO invoice_items (invoice_no, plant_id, plant_name, qty, price, variant_id, bag_size, sku, pot_id, pot_name, pot_price, loading_charge) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        const updPns = db.prepare('UPDATE plant_nursery_stock SET stock = MAX(0, stock - ?) WHERE plant_id = ? AND nursery_id = ?');
        const insLed = db.prepare('INSERT INTO stock_ledger (plant_id, variant_id, bag_size, pot_id, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');

        for (const x of resolved) {
          insItem.run(invNo, x.id, x.n, x.q, x.p, x.variantId, x.bagSize, x.sku, x.potId, x.potName, x.potPrice, x.loadingCharge);
          if (x.variantId) {
            db.prepare('UPDATE plant_variants SET stock = stock - ? WHERE id = ?').run(x.q, x.variantId);
            syncPlantFromVariants(x.id);
            checkVariantLowStockAlert(x.variantId);
          } else {
            const pVars = db.prepare('SELECT * FROM plant_variants WHERE plant_id = ? ORDER BY id ASC').all(x.id);
            if (pVars.length) {
              let rem = x.q;
              for (const v of pVars) {
                if (rem <= 0) break;
                const free = Math.max(0, v.stock - v.res);
                const take = Math.min(rem, free);
                if (take > 0) {
                  db.prepare('UPDATE plant_variants SET stock = stock - ? WHERE id = ?').run(take, v.id);
                  rem -= take;
                }
              }
              syncPlantFromVariants(x.id);
            } else {
              db.prepare('UPDATE plants SET stock = stock - ? WHERE id = ?').run(x.q, x.id);
            }
          }
          if (x.potId) {
            db.prepare('UPDATE pots SET stock = MAX(0, stock - ?) WHERE id = ?').run(x.q, x.potId);
          }
          updPns.run(x.q, x.id, nurseryId);
          insLed.run(x.id, x.variantId, x.bagSize, x.potId, 'Today, just now', 'Sale', -x.q, actor, invNo);
          checkLowStockAlert(x.id);
        }

        const creditAmt = pay === 'Credit'
          ? tot
          : splits.filter(s => s.method === 'Credit').reduce((a, s) => a + s.amount, 0);

        const custRow = db.prepare('SELECT * FROM customers WHERE LOWER(name) = LOWER(?)').get(customer);
        if (custRow) {
          const nextLtv = parseInr(custRow.ltv) + tot;
          const nextOut = parseInr(custRow.outstanding) + creditAmt;
          db.prepare('UPDATE customers SET ltv = ?, outstanding = ?, phone = COALESCE(NULLIF(?, ""), phone), address = COALESCE(NULLIF(?, ""), address) WHERE id = ?').run(
            fmtCompactInr(nextLtv), fmtCompactInr(nextOut), customerPhone, customerAddress, custRow.id
          );
        } else if (customer.toLowerCase() !== 'walk-in customer') {
          db.prepare('INSERT INTO customers (name, ctype, location, phone, address, ltv, outstanding, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            customer, 'Individual', customerAddress || 'Kadiyam', customerPhone, customerAddress, fmtCompactInr(tot), fmtCompactInr(creditAmt), 'Active'
          );
        }

        const paySummary = pay === 'Split' ? splits.map(s => `${s.method} ${inr(s.amount)}`).join(' + ') : pay;
        const invLabel = gstEnabled ? 'GST invoice' : 'Bill (No GST)';
        const nurseryName = (db.prepare('SELECT name FROM nurseries WHERE id = ?').get(nurseryId) || { name: 'Kadiyam' }).name.split(' ')[0];
        const vRow = [invNo, invLabel, customer, nurseryName, inr(tot), 'Today', creditAmt > 0 ? 'Pending' : 'Paid'];
        const minOrd = db.prepare("SELECT COALESCE(MIN(sort_order), 1) AS m FROM module_records WHERE module_key = 'finance'").get().m;
        db.prepare('INSERT INTO module_records (module_key, row_json, sort_order) VALUES (?, ?, ?)').run('finance', JSON.stringify(vRow), minOrd - 1);
        addHistory('finance', invNo, `POS sale ${inr(tot)} (${paySummary})`, actor);

        db.exec('COMMIT');
        return sendJson(res, 201, {
          ok: true,
          invoice: { no: invNo, cu: customer, customerPhone, customerAddress, pay, splits, disc, gstEnabled, gstPct, it: resolved, sub: subtotal, plantSub, potTotal, loadingTotal, transportTotal, off, dc, tax, tot },
          nextInv: nextInvNum
        });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    const computeClosingByPay = () => {
      const invs = db.prepare("SELECT pay_method, total, split_payments_json FROM invoices WHERE date(created_at) = date('now')").all();
      const byPay = { Cash: 0, UPI: 0, Card: 0, Credit: 0 };
      for (const inv of invs) {
        if (inv.pay_method === 'Split') {
          let sp = [];
          try { sp = JSON.parse(inv.split_payments_json || '[]'); } catch {}
          for (const s of sp) {
            if (byPay[s.method] !== undefined) byPay[s.method] += Number(s.amount || 0);
          }
        } else if (byPay[inv.pay_method] !== undefined) {
          byPay[inv.pay_method] += Number(inv.total || 0);
        }
      }
      for (const k of Object.keys(byPay)) byPay[k] = Math.round(byPay[k]);
      return { byPay, count: invs.length };
    };

    if (method === 'GET' && pathname === '/api/pos/closing') {
      if (!canAccess(role, 'pos')) return sendJson(res, 403, { error: 'Not allowed.' });
      const { byPay, count } = computeClosingByPay();
      const last = db.prepare('SELECT * FROM day_closings ORDER BY id DESC LIMIT 1').get() || null;
      return sendJson(res, 200, { byPay, count, last });
    }

    if (method === 'POST' && pathname === '/api/pos/closing') {
      if (!canAccess(role, 'pos')) return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const countedCash = Number(body.countedCash || 0);
      const { byPay } = computeClosingByPay();

      db.prepare('INSERT INTO day_closings (nursery_id, closed_by, expected_cash, counted_cash, upi_total, card_total, credit_total, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        Number(body.nurseryId || 1), actor, byPay.Cash, countedCash, byPay.UPI, byPay.Card, byPay.Credit, String(body.note || '')
      );
      return sendJson(res, 201, { ok: true, diff: countedCash - byPay.Cash });
    }

    if (method === 'POST' && pathname === '/api/leads') {
      if (!canAccess(role, 'crm')) return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const name = String(body.n || body.name || '').trim();
      const detail = String(body.d || body.detail || '').trim();
      if (!name) return sendJson(res, 400, { error: 'Lead name is required.' });
      const src = String(body.src || 'Walk-in');
      const val = Math.max(0, Number(body.val || 0));
      const info = db.prepare("INSERT INTO leads (name, detail, src, val, stage, followup) VALUES (?, ?, ?, ?, 'New', 'Today')").run(
        name, detail || 'General enquiry', src, val
      );
      return sendJson(res, 201, { ok: true, id: Number(info.lastInsertRowid) });
    }

    const leadMatch = /^\/api\/leads\/(\d+)$/.exec(pathname);
    if (method === 'PATCH' && leadMatch) {
      if (!canAccess(role, 'crm')) return sendJson(res, 403, { error: 'Not allowed.' });
      const id = Number(leadMatch[1]);
      const body = await readBody(req);
      const stages = ['New', 'Contacted', 'Quotation sent', 'Negotiation', 'Won'];
      if (body.stage && !stages.includes(body.stage)) return sendJson(res, 400, { error: 'Invalid stage.' });
      const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
      if (!lead) return sendJson(res, 404, { error: 'Lead not found.' });
      db.prepare('UPDATE leads SET stage = COALESCE(?, stage), followup = COALESCE(?, followup) WHERE id = ?').run(
        body.stage || null, body.followup || null, id
      );
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'GET' && pathname === '/api/invoices') {
      if (role === 'worker' || !canAccess(role, 'invoices')) return sendJson(res, 403, { error: 'Not allowed.' });
      const range = urlObj.searchParams.get('range') || 'all';
      const from = urlObj.searchParams.get('from') || '';
      const to = urlObj.searchParams.get('to') || '';
      const q = urlObj.searchParams.get('q') || '';
      const nId = Number(urlObj.searchParams.get('nurseryId') || 0);
      const data = filterInvoicesAndComputeMis({ range, from, to, q, nurseryId: role === 'manager' ? 2 : nId });
      return sendJson(res, 200, data);
    }

    if (method === 'POST' && pathname === '/api/invoices') {
      if (role === 'worker' || !canAccess(role, 'invoices')) return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const customer = String(body.customer || '').trim() || 'Walk-in customer';
      const invoiceTitle = String(body.invoiceTitle || '').trim();
      if (!invoiceTitle) return sendJson(res, 400, { error: 'Custom invoice name / title is required.' });
      const todayIso = new Date().toISOString().slice(0, 10);
      const invoiceDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.invoiceDate || '')) ? String(body.invoiceDate) : todayIso;
      const pay = ['Cash', 'UPI', 'Card', 'Credit'].includes(body.payMethod) ? body.payMethod : 'UPI';
      const paidStatus = pay === 'Credit' ? 'Pending' : (body.paidStatus === 'Pending' ? 'Pending' : 'Paid');
      const nurseryId = role === 'manager' ? 2 : Math.max(1, Number(body.nurseryId || 1));
      const phone = String(body.customerPhone || '').trim();
      const addr = String(body.customerAddress || '').trim();
      const gstPct = body.gstEnabled === false ? 0 : Math.max(0, Number(body.gstPct ?? 5));
      const loadingTotal = Math.max(0, Number(body.loadingTotal || 0));
      const transportTotal = Math.max(0, Number(body.transportTotal || 0));
      const potTotal = Math.max(0, Number(body.potTotal || 0));
      const discPct = Math.max(0, Math.min(50, Number(body.discPct || 0)));
      const plantAmt = Math.max(0, Number(body.amount || 0));
      const plantId = body.plantId !== undefined && body.plantId !== '' ? Number(body.plantId) : null;
      const plantRow = plantId !== null && !Number.isNaN(plantId) ? db.prepare('SELECT id, name, code, price FROM plants WHERE id = ?').get(plantId) : null;
      const qty = Math.max(1, Number(body.qty || 1));
      const unitRate = plantAmt > 0 ? +(plantAmt / qty).toFixed(2) : (plantRow ? Number(plantRow.price || 0) : 0);
      const lineTotal = unitRate * qty;
      const subtotal = lineTotal + potTotal + loadingTotal + transportTotal;
      if (subtotal <= 0) return sendJson(res, 400, { error: 'Invoice total amount must be greater than zero.' });
      const discAmt = subtotal * (discPct / 100);
      const taxAmt = (subtotal - discAmt) * (gstPct / 100);
      const total = subtotal - discAmt + taxAmt;

      db.exec('BEGIN');
      try {
        const { invNo } = nextInvoiceNo();
        db.prepare('INSERT INTO invoices (invoice_no, invoice_title, invoice_date, customer, customer_phone, customer_address, pay_method, paid_status, disc_pct, gst_pct, subtotal, offer_savings, discount_amt, tax_amt, total, loading_total, pot_total, transport_total, split_payments_json, nursery_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          invNo, invoiceTitle, invoiceDate, customer, phone, addr, pay, paidStatus, discPct, gstPct,
          subtotal, discAmt, taxAmt, total, loadingTotal, potTotal, transportTotal, '[]', nurseryId, actor, `${invoiceDate} 12:00:00`
        );
        db.prepare('INSERT INTO invoice_items (invoice_no, plant_id, plant_name, qty, price, bag_size, sku, pot_price, loading_charge) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          invNo, plantRow ? plantRow.id : 0, String(body.itemLabel || (plantRow ? plantRow.name : invoiceTitle)),
          qty, unitRate, String(body.bagSize || ''), plantRow ? plantRow.code : 'CUSTOM', potTotal ? +(potTotal / qty).toFixed(2) : 0, loadingTotal ? +(loadingTotal / qty).toFixed(2) : 0
        );
        const vRow = [invNo, gstPct > 0 ? 'GST invoice' : 'Custom invoice', customer, (db.prepare('SELECT name FROM nurseries WHERE id = ?').get(nurseryId) || { name: 'Kadiyam' }).name.split(' ')[0], inr(total), invoiceDate, paidStatus];
        const minOrd = db.prepare("SELECT COALESCE(MIN(sort_order), 1) AS m FROM module_records WHERE module_key = 'finance'").get().m;
        db.prepare('INSERT INTO module_records (module_key, row_json, sort_order) VALUES (?, ?, ?)').run('finance', JSON.stringify(vRow), minOrd - 1);
        if (paidStatus === 'Pending') {
          const cRow = db.prepare('SELECT id, outstanding FROM customers WHERE LOWER(name) = LOWER(?)').get(customer);
          if (cRow) {
            db.prepare('UPDATE customers SET outstanding = ? WHERE id = ?').run(fmtCompactInr(parseInr(cRow.outstanding) + total), cRow.id);
          }
        }
        addHistory('finance', invNo, `Custom invoice "${invoiceTitle}" (${invoiceDate}) · ${inr(total)}`, actor);
        db.exec('COMMIT');
        return sendJson(res, 201, { ok: true, invoiceNo: invNo, invoiceDate, invoiceTitle, total });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    const invSettleMatch = /^\/api\/invoices\/([^/]+)\/settle$/.exec(pathname);
    if (method === 'POST' && invSettleMatch) {
      if (role === 'worker' || !canAccess(role, 'invoices')) return sendJson(res, 403, { error: 'Not allowed.' });
      const invNo = decodeURIComponent(invSettleMatch[1]);
      const body = await readBody(req);
      const settleMethod = ['Cash', 'UPI', 'Card'].includes(body.method) ? body.method : 'UPI';
      const inv = db.prepare('SELECT * FROM invoices WHERE invoice_no = ?').get(invNo);
      if (!inv) return sendJson(res, 404, { error: 'Invoice not found.' });
      if (inv.paid_status === 'Paid' && inv.pay_method !== 'Credit') {
        return sendJson(res, 400, { error: 'Invoice is already marked Paid.' });
      }
      db.exec('BEGIN');
      try {
        let updatedSplits = [];
        try { updatedSplits = JSON.parse(inv.split_payments_json || '[]'); } catch { updatedSplits = []; }
        let settledCreditAmt = 0;
        if (inv.pay_method === 'Split' && updatedSplits.length) {
          updatedSplits = updatedSplits.map(s => {
            if (s.method === 'Credit') {
              settledCreditAmt += Number(s.amount || 0);
              return { ...s, method: settleMethod };
            }
            return s;
          });
          db.prepare("UPDATE invoices SET paid_status = 'Paid', split_payments_json = ? WHERE invoice_no = ?").run(JSON.stringify(updatedSplits), invNo);
        } else {
          settledCreditAmt = Number(inv.total || 0);
          db.prepare("UPDATE invoices SET paid_status = 'Paid', pay_method = ? WHERE invoice_no = ?").run(settleMethod, invNo);
        }
        const cRow = db.prepare('SELECT id, outstanding FROM customers WHERE LOWER(name) = LOWER(?)').get(inv.customer);
        if (cRow && settledCreditAmt > 0) {
          db.prepare('UPDATE customers SET outstanding = ? WHERE id = ?').run(fmtCompactInr(Math.max(0, parseInr(cRow.outstanding) - settledCreditAmt)), cRow.id);
        }
        const finRows = getModuleRows('finance');
        for (const r of finRows) {
          if (r.row[0] === invNo) {
            r.row[6] = 'Paid';
            db.prepare('UPDATE module_records SET row_json = ? WHERE id = ?').run(JSON.stringify(r.row), r.dbId);
          }
        }
        addHistory('finance', invNo, `Pending due ${inr(settledCreditAmt)} collected via ${settleMethod}`, actor);
        db.exec('COMMIT');
        return sendJson(res, 200, { ok: true, invoiceNo: invNo, paidStatus: 'Paid', method: settleMethod });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    if (method === 'GET' && pathname === '/api/mis') {
      if (!canAccess(role, 'mis')) return sendJson(res, 403, { error: 'Not allowed.' });
      const range = urlObj.searchParams.get('range') || 'today';
      const from = urlObj.searchParams.get('from') || '';
      const to = urlObj.searchParams.get('to') || '';
      const nId = Number(urlObj.searchParams.get('nurseryId') || 0);
      const data = filterInvoicesAndComputeMis({ range, from, to, nurseryId: role === 'manager' ? 2 : nId });
      return sendJson(res, 200, data.mis);
    }

    if (method === 'GET' && pathname === '/api/mis/export') {
      if (!canAccess(role, 'mis')) return sendJson(res, 403, { error: 'Not allowed.' });
      const range = urlObj.searchParams.get('range') || '30d';
      const from = urlObj.searchParams.get('from') || '';
      const to = urlObj.searchParams.get('to') || '';
      const nId = Number(urlObj.searchParams.get('nurseryId') || 0);
      const { invoices } = filterInvoicesAndComputeMis({ range, from, to, nurseryId: role === 'manager' ? 2 : nId });
      const escCsv = s => `"${String(s ?? '').replace(/"/g, '""')}"`;
      const lines = [
        ['Invoice No', 'Invoice Name', 'Invoice Date', 'Customer', 'Branch', 'Payment Mode', 'Status', 'Subtotal', 'Discount', 'Tax', 'Total'].map(escCsv).join(','),
        ...invoices.map(i => [i.invoice_no, i.invoice_title, i.invoice_date, i.customer, i.nursery_name, i.pay_method, i.paid_status, i.subtotal, i.discount_amt, i.tax_amt, i.total].map(escCsv).join(','))
      ];
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="greenos-mis-${range}.csv"`,
        'Cache-Control': 'no-store'
      });
      res.end(lines.join('\n'));
      return;
    }

    if (method === 'POST' && pathname === '/api/quotations') {
      if (!canAccess(role, 'quotes')) return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const richItems = Array.isArray(body.items) && body.items.length ? body.items : null;
      const legacyLines = Array.isArray(body.ln) && body.ln.length ? body.ln : [[0, 10, 450]];
      const cu = String(body.cu || 'Walk-in customer').trim();
      const disc = Math.max(0, Number(body.disc || 0));
      const tr = Math.max(0, Number(body.tr || 0));
      const notes = String(body.notes || '');
      const showStockPublic = body.showStockPublic ? 1 : 0;

      db.exec('BEGIN');
      try {
        const cust = db.prepare('SELECT id FROM customers WHERE LOWER(name) = LOWER(?)').get(cu);
        const qid = nextQuotationId();
        const minOrder = db.prepare('SELECT COALESCE(MIN(sort_order), 1) AS m FROM quotations').get().m;

        const prepared = [];
        let totalLoading = 0;

        if (richItems) {
          for (const it of richItems) {
            const pid = Number(it.plantId ?? it.id);
            const p = db.prepare('SELECT * FROM plants WHERE id = ?').get(pid);
            if (!p) { db.exec('ROLLBACK'); return sendJson(res, 404, { error: `Plant ${pid} not found.` }); }
            const v = it.variantId
              ? db.prepare('SELECT * FROM plant_variants WHERE id = ? AND plant_id = ?').get(Number(it.variantId), pid)
              : (it.bagSize ? db.prepare('SELECT * FROM plant_variants WHERE plant_id = ? AND bag_size = ?').get(pid, normalizeBagSize(it.bagSize)) : db.prepare('SELECT * FROM plant_variants WHERE plant_id = ? AND active = 1 ORDER BY id ASC LIMIT 1').get(pid));
            const pot = it.potId ? db.prepare('SELECT * FROM pots WHERE id = ?').get(Number(it.potId)) : null;
            // Only owners/managers may pass manual customRate override
            const canOverride = role === 'owner' || role === 'manager';
            const customRate = canOverride && it.customRate !== undefined && it.customRate !== null ? Number(it.customRate) : null;
            const calc = calculateLinePricing({ plant: p, variant: v, pot, qty: it.qty || it.q || 1, customRate });
            totalLoading += calc.loadingSubtotal;
            if (customRate !== null && v && customRate !== v.price) {
              addHistory('quotes', qid, `Manual rate on ${p.name} (${formatBagSize(v.bag_size)}): ${inr(v.price)} → ${inr(customRate)}`, actor);
            }
            prepared.push({ pid, v, pot, calc });
          }
        } else {
          for (const [pid, qty, rate] of legacyLines) {
            const p = db.prepare('SELECT * FROM plants WHERE id = ?').get(Number(pid));
            const v = p ? db.prepare('SELECT * FROM plant_variants WHERE plant_id = ? ORDER BY id ASC LIMIT 1').get(p.id) : null;
            const qNum = Math.max(1, Math.round(Number(qty)));
            const rateNum = Number(rate ?? (v ? v.price : (p ? p.price : 450)));
            prepared.push({
              pid: Number(pid),
              v,
              pot: null,
              calc: { qty: qNum, plantRate: rateNum, potPrice: 0, loadingCharge: 0, loadingSubtotal: 0, unitTotal: rateNum }
            });
          }
        }

        const headerLoading = body.lo !== undefined ? Math.max(0, Number(body.lo)) : totalLoading;
        db.prepare('INSERT INTO quotations (id, customer, customer_id, dt, valid_until, status, disc, transport, loading, notes, show_stock_public, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          qid, cu, cust ? cust.id : null, todayDateLabel(), '20 Dec 2026', 'Draft', disc, tr, headerLoading, notes, showStockPublic, minOrder - 1
        );
        const insQi = db.prepare('INSERT INTO quotation_items (quotation_id, plant_id, variant_id, bag_size, pot_id, pot_name, pot_price, loading_charge, plant_rate, qty, rate) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        for (const r of prepared) {
          insQi.run(
            qid, r.pid, r.v ? r.v.id : null, r.v ? r.v.bag_size : '',
            r.pot ? r.pot.id : null, r.pot ? r.pot.name : '', r.calc.potPrice,
            r.calc.loadingCharge, r.calc.plantRate, r.calc.qty,
            r.calc.plantRate + r.calc.potPrice + r.calc.loadingCharge
          );
        }
        addHistory('quotes', qid, `Quotation created (${prepared.length} items · no stock deducted)`, actor);
        if (disc > 5) {
          pushAlert(`${qid} needs your approval · ${disc}% discount`, 'Quotations', 'Urgent');
        }
        db.exec('COMMIT');
        return sendJson(res, 201, { ok: true, id: qid });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    const qtMatch = /^\/api\/quotations\/([A-Za-z0-9-]+)$/.exec(pathname);
    if (method === 'PATCH' && qtMatch) {
      if (!canAccess(role, 'quotes')) return sendJson(res, 403, { error: 'Not allowed.' });
      const qid = qtMatch[1];
      const q = db.prepare('SELECT * FROM quotations WHERE id = ?').get(qid);
      if (!q) return sendJson(res, 404, { error: 'Quotation not found.' });
      const body = await readBody(req);

      if (body.showStockPublic !== undefined && role !== 'owner' && role !== 'manager') {
        return sendJson(res, 403, { error: 'Only administrators/managers can toggle public stock visibility.' });
      }
      if (body.showStockPublic !== undefined) {
        db.prepare('UPDATE quotations SET show_stock_public = ? WHERE id = ?').run(body.showStockPublic ? 1 : 0, qid);
      }

      // Manual rate or discount adjustments on non-won quotations
      if ((body.disc !== undefined || Array.isArray(body.items)) && q.status !== 'Won') {
        if (role !== 'owner' && role !== 'manager') {
          return sendJson(res, 403, { error: 'Only authorized managers or owners can adjust quotation pricing.' });
        }
        if (q.pricing_locked && !body.overrideLocked) {
          return sendJson(res, 409, { error: 'Approved quotation pricing is locked. Pass override flag to revise.' });
        }
        if (body.disc !== undefined) {
          const nextDisc = Math.max(0, Number(body.disc));
          db.prepare('UPDATE quotations SET disc = ? WHERE id = ?').run(nextDisc, qid);
          addHistory('quotes', qid, `Discount manually adjusted ${q.disc}% → ${nextDisc}%`, actor);
        }
        if (Array.isArray(body.items)) {
          for (const adj of body.items) {
            const qi = db.prepare('SELECT * FROM quotation_items WHERE id = ? AND quotation_id = ?').get(Number(adj.id), qid);
            if (!qi) continue;
            const nextRate = Number(adj.plantRate);
            const nextQty = adj.qty !== undefined ? Math.max(1, Math.round(Number(adj.qty))) : qi.qty;
            if (Number.isFinite(nextRate) && nextRate > 0) {
              const oldRate = qi.plant_rate || qi.rate;
              const newCombined = nextRate + (qi.pot_price || 0) + (qi.loading_charge || 0);
              db.prepare('UPDATE quotation_items SET plant_rate = ?, qty = ?, rate = ? WHERE id = ?').run(nextRate, nextQty, newCombined, qi.id);
              if (nextRate !== oldRate) {
                addHistory('quotes', qid, `Manual rate on ${qi.bag_size || 'item'}: ${inr(oldRate)} → ${inr(nextRate)}`, actor);
              }
            }
          }
        }
      }

      const nextSt = body.status ? String(body.status) : q.status;
      if (!['Draft', 'Sent', 'Approved', 'Won'].includes(nextSt)) return sendJson(res, 400, { error: 'Invalid status.' });

      if (body.status && nextSt === 'Approved') {
        const curQ = db.prepare('SELECT * FROM quotations WHERE id = ?').get(qid);
        const limit = DISC_LIMIT[role] ?? 5;
        if (curQ.disc > limit) {
          return sendJson(res, 403, { error: `${curQ.disc}% discount exceeds your ${limit}% approval limit.` });
        }
        db.prepare('UPDATE quotations SET pricing_locked = 1 WHERE id = ?').run(qid);
      }
      if (body.status && q.status !== 'Won') {
        db.prepare('UPDATE quotations SET status = ? WHERE id = ?').run(nextSt, qid);
        addHistory('quotes', qid, `Status changed to ${nextSt}${nextSt === 'Approved' ? ' (pricing snapshot locked)' : ''}`, actor);
      }
      if (body.status === 'Sent') {
        const cust = db.prepare('SELECT phone, email FROM customers WHERE LOWER(name) = LOWER(?)').get(q.customer);
        await dispatchMessage({
          channel: body.channel === 'email' ? 'email' : 'whatsapp',
          recipient: (body.channel === 'email' ? cust?.email : cust?.phone) || q.customer,
          templateName: 'Quotation PDF',
          body: `Namaste ${q.customer}, please find your GREENOS quotation ${qid} valid until ${q.valid_until}.`,
          refCode: qid
        });
      }
      return sendJson(res, 200, { ok: true, status: nextSt });
    }

    if (method === 'DELETE' && qtMatch) {
      if (!canAccess(role, 'quotes')) return sendJson(res, 403, { error: 'Not allowed.' });
      const qid = qtMatch[1];
      const q = db.prepare('SELECT * FROM quotations WHERE id = ?').get(qid);
      if (!q) return sendJson(res, 404, { error: 'Quotation not found.' });
      if (q.status === 'Won') return sendJson(res, 409, { error: 'Converted quotations cannot be cleared.' });
      db.prepare('DELETE FROM quotations WHERE id = ?').run(qid);
      addHistory('quotes', qid, 'Quotation cleared', actor);
      return sendJson(res, 200, { ok: true, id: qid });
    }

    const qtConvMatch = /^\/api\/quotations\/([A-Za-z0-9-]+)\/convert$/.exec(pathname);
    if (method === 'POST' && qtConvMatch) {
      if (!canAccess(role, 'quotes')) return sendJson(res, 403, { error: 'Not allowed.' });
      const qid = qtConvMatch[1];
      const q = db.prepare('SELECT * FROM quotations WHERE id = ?').get(qid);
      if (!q) return sendJson(res, 404, { error: 'Quotation not found.' });
      if (q.status === 'Won') return sendJson(res, 409, { error: 'Quotation is already converted.' });

      let body = {};
      try { body = await readBody(req); } catch {}
      const mode = body.mode === 'invoice' ? 'invoice' : 'order';
      const pay = ['Cash', 'UPI', 'Card', 'Credit'].includes(body.pay) ? body.pay : 'Credit';

      const items = db.prepare('SELECT qi.*, p.name, p.stock AS p_stock, p.res AS p_res FROM quotation_items qi JOIN plants p ON p.id = qi.plant_id WHERE qi.quotation_id = ?').all(qid);
      db.exec('BEGIN');
      try {
        for (const it of items) {
          if (it.variant_id) {
            const v = db.prepare('SELECT * FROM plant_variants WHERE id = ?').get(it.variant_id);
            const vAvail = v ? v.stock - v.res : 0;
            if (it.qty > vAvail) {
              db.exec('ROLLBACK');
              return sendJson(res, 400, { error: `Insufficient available stock for ${it.name} (${formatBagSize(it.bag_size)}) (need ${it.qty}, available ${vAvail}).` });
            }
          } else {
            const avail = it.p_stock - it.p_res;
            if (it.qty > avail) {
              db.exec('ROLLBACK');
              return sendJson(res, 400, { error: `Insufficient available stock for ${it.name} (need ${it.qty}, available ${avail}).` });
            }
          }
          if (it.pot_id) {
            const pot = db.prepare('SELECT * FROM pots WHERE id = ?').get(it.pot_id);
            if (!pot || it.qty > pot.stock - pot.res) {
              db.exec('ROLLBACK');
              return sendJson(res, 400, { error: `Insufficient pot stock for ${it.pot_name}.` });
            }
          }
        }

        // Preserve quotation snapshot pricing on conversion
        let plantSub = 0;
        let potTotal = 0;
        let loadingFromLines = 0;
        for (const it of items) {
          const pRate = Number(it.plant_rate || it.rate || 0);
          plantSub += pRate * it.qty;
          potTotal += Number(it.pot_price || 0) * it.qty;
          loadingFromLines += Number(it.loading_charge || 0) * it.qty;
        }
        const effectiveLoading = loadingFromLines > 0 ? loadingFromLines : Number(q.loading || 0);
        const subtotal = plantSub + potTotal + effectiveLoading;
        const dc = subtotal * q.disc / 100;

        if (mode === 'invoice') {
          const tax = (subtotal - dc) * 0.05;
          const total = subtotal - dc + q.transport + tax;
          const { invNo } = nextInvoiceNo();
          const todayIso = new Date().toISOString().slice(0, 10);
          const qTitle = `Quotation ${qid} · ${q.customer}`;
          const qPaidStatus = pay === 'Credit' ? 'Pending' : 'Paid';

          db.prepare("UPDATE quotations SET status = 'Won', pricing_locked = 1 WHERE id = ?").run(qid);
          db.prepare('INSERT INTO invoices (invoice_no, invoice_title, invoice_date, customer, pay_method, paid_status, disc_pct, subtotal, offer_savings, discount_amt, tax_amt, total, loading_total, pot_total, transport_total, quotation_id, nursery_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 1, ?)').run(
            invNo, qTitle, todayIso, q.customer, pay, qPaidStatus, q.disc, subtotal, dc, tax, total, effectiveLoading, potTotal, q.transport || 0, qid, actor
          );
          const insItem = db.prepare('INSERT INTO invoice_items (invoice_no, plant_id, plant_name, qty, price, variant_id, bag_size, pot_id, pot_name, pot_price, loading_charge) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
          const updPns = db.prepare('UPDATE plant_nursery_stock SET stock = MAX(0, stock - ?) WHERE plant_id = ? AND nursery_id = 1');
          const insLed = db.prepare('INSERT INTO stock_ledger (plant_id, variant_id, bag_size, pot_id, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');

          for (const it of items) {
            const pRate = Number(it.plant_rate || it.rate || 0);
            insItem.run(invNo, it.plant_id, it.name + (it.bag_size ? ` (${formatBagSize(it.bag_size)})` : ''), it.qty, pRate, it.variant_id || null, it.bag_size || '', it.pot_id || null, it.pot_name || '', it.pot_price || 0, it.loading_charge || 0);
            if (it.variant_id) {
              db.prepare('UPDATE plant_variants SET stock = stock - ? WHERE id = ?').run(it.qty, it.variant_id);
              syncPlantFromVariants(it.plant_id);
              checkVariantLowStockAlert(it.variant_id);
            } else {
              db.prepare('UPDATE plants SET stock = stock - ? WHERE id = ?').run(it.qty, it.plant_id);
            }
            if (it.pot_id) {
              db.prepare('UPDATE pots SET stock = MAX(0, stock - ?) WHERE id = ?').run(it.qty, it.pot_id);
            }
            updPns.run(it.qty, it.plant_id);
            insLed.run(it.plant_id, it.variant_id || null, it.bag_size || '', it.pot_id || null, 'Today, just now', 'Sale', -it.qty, actor, `${invNo} (from ${qid})`);
            checkLowStockAlert(it.plant_id);
          }
          const vRow = [invNo, 'GST invoice', q.customer, 'Kadiyam', inr(total), 'Today', pay === 'Credit' ? 'Pending' : 'Paid'];
          const minFinOrd = db.prepare("SELECT COALESCE(MIN(sort_order), 1) AS m FROM module_records WHERE module_key = 'finance'").get().m;
          db.prepare('INSERT INTO module_records (module_key, row_json, sort_order) VALUES (?, ?, ?)').run('finance', JSON.stringify(vRow), minFinOrd - 1);
          addHistory('quotes', qid, `Converted to invoice ${invNo}`, actor);
          db.exec('COMMIT');
          return sendJson(res, 200, { ok: true, invoiceNo: invNo, total });
        }

        // Default mode === 'order' (reserves stock atomically without deducting)
        const total = subtotal - dc + q.transport;
        const nextSo = Number(getMeta('next_so', '10483'));
        const soNo = 'SO-' + nextSo;
        setMeta('next_so', nextSo + 1);

        db.prepare("UPDATE quotations SET status = 'Won', pricing_locked = 1 WHERE id = ?").run(qid);
        const updPnsRes = db.prepare('UPDATE plant_nursery_stock SET res = res + ? WHERE plant_id = ? AND nursery_id = 1');
        for (const it of items) {
          if (it.variant_id) {
            db.prepare('UPDATE plant_variants SET res = res + ? WHERE id = ?').run(it.qty, it.variant_id);
            syncPlantFromVariants(it.plant_id);
            checkVariantLowStockAlert(it.variant_id);
          } else {
            db.prepare('UPDATE plants SET res = res + ? WHERE id = ?').run(it.qty, it.plant_id);
          }
          if (it.pot_id) {
            db.prepare('UPDATE pots SET res = res + ? WHERE id = ?').run(it.qty, it.pot_id);
          }
          updPnsRes.run(it.qty, it.plant_id);
          checkLowStockAlert(it.plant_id);
        }

        const summary = items.map(it => `${it.name}${it.bag_size ? ' (' + formatBagSize(it.bag_size) + ')' : ''} × ${it.qty}`).join(', ');
        const orderRow = [soNo, q.customer, summary, inr(total), 'Kadiyam', 'Pending', 'Confirmed'];
        const minOrd = db.prepare("SELECT COALESCE(MIN(sort_order), 1) AS m FROM module_records WHERE module_key = 'orders'").get().m;
        db.prepare('INSERT INTO module_records (module_key, row_json, sort_order) VALUES (?, ?, ?)').run('orders', JSON.stringify(orderRow), minOrd - 1);
        addHistory('orders', soNo, `Converted from ${qid}`, actor);
        addHistory('quotes', qid, `Converted to order ${soNo} (stock reserved)`, actor);

        db.exec('COMMIT');
        return sendJson(res, 200, { ok: true, orderNo: soNo });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    if (method === 'POST' && pathname === '/api/care-tasks') {
      if (!canAccess(role, 'care') && !canAccess(role, 'worker')) return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const wh = String(body.wh || '').trim();
      if (!wh) return sendJson(res, 400, { error: 'Task description is required.' });
      const info = db.prepare('INSERT INTO care_tasks (task_type, title, zone, worker, due, done) VALUES (?, ?, ?, ?, ?, 0)').run(
        String(body.ty || 'Watering'), wh, String(body.z || 'Shade house B'), String(body.who || 'Lakshmi K.'), String(body.due || 'Today')
      );
      return sendJson(res, 201, { ok: true, id: Number(info.lastInsertRowid) });
    }

    const taskMatch = /^\/api\/care-tasks\/(\d+)$/.exec(pathname);
    if (method === 'PATCH' && taskMatch) {
      if (!canAccess(role, 'care') && !canAccess(role, 'worker')) return sendJson(res, 403, { error: 'Not allowed.' });
      const id = Number(taskMatch[1]);
      const t = db.prepare('SELECT * FROM care_tasks WHERE id = ?').get(id);
      if (!t) return sendJson(res, 404, { error: 'Task not found.' });
      const body = await readBody(req);
      const done = body.done ? 1 : 0;
      db.prepare('UPDATE care_tasks SET done = ? WHERE id = ?').run(done, id);
      return sendJson(res, 200, { ok: true, done: !!done });
    }

    if (method === 'POST' && pathname === '/api/worker/logs') {
      const body = await readBody(req);
      const actionType = String(body.actionType || 'water');
      const zoneName = String(body.zoneName || 'Shade house B');
      const qty = Math.max(0, Math.round(Number(body.qty || 0)));
      const note = String(body.note || '');
      const plantCode = body.plantCode ? String(body.plantCode).trim() : null;

      db.exec('BEGIN');
      try {
        const info = db.prepare('INSERT INTO worker_logs (worker_name, action_type, zone_name, qty, note, plant_code) VALUES (?, ?, ?, ?, ?, ?)').run(
          'Lakshmi K.', actionType, zoneName, qty, note, plantCode
        );
        if (actionType === 'prob' || actionType === 'dead') {
          const hrNo = 'HR-' + (885 + Number(info.lastInsertRowid));
          const row = [hrNo, plantCode || zoneName, zoneName, actionType === 'dead' ? 'Reported dead (worker app)' : 'Field problem (worker app)', 'Lakshmi K.', '—', actionType === 'dead' ? 'Dead' : 'Under treatment'];
          const minOrd = db.prepare("SELECT COALESCE(MIN(sort_order), 1) AS m FROM module_records WHERE module_key = 'health'").get().m;
          db.prepare('INSERT INTO module_records (module_key, row_json, sort_order) VALUES (?, ?, ?)').run('health', JSON.stringify(row), minOrd - 1);
          pushAlert(`${hrNo}: ${actionType === 'dead' ? 'Dead plant' : 'Problem'} reported in ${zoneName}`, 'Plant health', 'Urgent');
        }
        let matchedPlant = null;
        if (plantCode) {
          matchedPlant = db.prepare('SELECT id, name, code, loc FROM plants WHERE UPPER(code) = UPPER(?)').get(plantCode) || null;
        }
        db.exec('COMMIT');
        return sendJson(res, 201, { ok: true, id: Number(info.lastInsertRowid), matchedPlant });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    if (method === 'GET' && pathname === '/api/messages') {
      if (role === 'worker') return sendJson(res, 403, { error: 'Not allowed.' });
      const rows = db.prepare('SELECT * FROM messages_log ORDER BY id DESC LIMIT 50').all();
      return sendJson(res, 200, { messages: rows });
    }

    if (method === 'POST' && pathname === '/api/messages/send') {
      if (role === 'worker') return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const resMsg = await dispatchMessage({
        channel: body.channel || 'whatsapp',
        recipient: body.recipient || 'Customer',
        templateName: body.templateName || 'Notification',
        body: body.body || '',
        refCode: body.refCode || ''
      });
      return sendJson(res, 201, { ok: true, ...resMsg });
    }

    if (method === 'POST' && pathname === '/api/webhooks/whatsapp') {
      const body = await readBody(req);
      if (body.externalId && body.status) {
        db.prepare('UPDATE messages_log SET status = ? WHERE external_id = ?').run(String(body.status), String(body.externalId));
      }
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/social-posts') {
      if (!canAccess(role, 'social')) return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const pl = Array.isArray(body.pl) ? body.pl : [];
      if (!pl.length) return sendJson(res, 400, { error: 'Choose at least one place to post.' });
      const info = db.prepare("INSERT INTO social_posts (day_idx, time_label, platforms_json, plant_id, post_type, status, caption) VALUES (?, '6:00 pm', ?, ?, ?, 'Scheduled', ?)").run(
        Number(body.day || 0), JSON.stringify(pl), Number(body.pid || 0), String(body.ty || 'New arrival'), String(body.cap || '')
      );
      return sendJson(res, 201, { ok: true, id: Number(info.lastInsertRowid) });
    }

    if (method === 'POST' && pathname === '/api/campaigns') {
      if (!canAccess(role, 'bulk')) return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const n = Math.max(1, Number(body.count || 0));
      const fmt = x => Math.round(x).toLocaleString('en-IN');
      db.prepare("INSERT INTO whatsapp_campaigns (title, audience, messages_count, delivered, read_count, replies, status) VALUES (?, ?, ?, ?, ?, ?, 'Completed')").run(
        String(body.title || 'Campaign'), String(body.audience || 'All opted-in customers'),
        fmt(n), fmt(n * 0.97), fmt(n * 0.7), fmt(n * 0.05)
      );
      await dispatchMessage({
        channel: 'whatsapp',
        recipient: `${body.audience} (${fmt(n)})`,
        templateName: String(body.title || 'Campaign'),
        body: String(body.preview || 'WhatsApp bulk campaign'),
        refCode: 'BULK'
      });
      return sendJson(res, 201, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/lead-forms') {
      if (!canAccess(role, 'leads')) return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const name = String(body.n || '').trim();
      if (!name) return sendJson(res, 400, { error: 'Form name is required.' });
      db.prepare("INSERT INTO lead_forms (name, channel, leads_count, status) VALUES (?, ?, '0', 'Active')").run(
        name, String(body.w || 'Customer website')
      );
      return sendJson(res, 201, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/shop/enquiry') {
      const body = await readBody(req);
      const name = String(body.n || 'Shop enquiry').trim();
      const detail = String(body.d || 'Website enquiry').trim();
      const src = String(body.src || 'Website');
      const val = Math.max(0, Number(body.val || 5000));
      const info = db.prepare("INSERT INTO leads (name, detail, src, val, stage, followup) VALUES (?, ?, ?, ?, 'New', 'Today')").run(
        name, detail, src, val
      );
      pushAlert(`New ${src} enquiry from ${name}`, 'CRM', 'Normal');
      return sendJson(res, 201, { ok: true, id: Number(info.lastInsertRowid) });
    }

    const modHistMatch = /^\/api\/modules\/([a-z]+)\/(\d+)\/history$/.exec(pathname);
    if (method === 'GET' && modHistMatch) {
      const mk = modHistMatch[1];
      const idx = Number(modHistMatch[2]);
      if (!canAccess(role, mk)) return sendJson(res, 403, { error: 'Not allowed for this role.' });
      const rows = getModuleRows(mk);
      const rec = rows[idx];
      if (!rec) return sendJson(res, 404, { error: 'Record not found.' });
      const hist = db.prepare('SELECT action_label, actor, when_label FROM record_history WHERE module_key = ? AND record_ref = ? ORDER BY id DESC').all(mk, String(rec.row[0]));
      return sendJson(res, 200, { history: hist });
    }

    const modPatchMatch = /^\/api\/modules\/([a-z]+)\/(\d+)$/.exec(pathname);
    if (method === 'PATCH' && modPatchMatch) {
      const mk = modPatchMatch[1];
      const idx = Number(modPatchMatch[2]);
      if (!canAccess(role, mk)) return sendJson(res, 403, { error: 'Not allowed for this role.' });
      const rows = getModuleRows(mk);
      const rec = rows[idx];
      if (!rec) return sendJson(res, 404, { error: 'Record not found.' });
      const body = await readBody(req);
      const statusIdx = Number(body.statusIdx);
      const nextStatus = String(body.status || '');
      if (!Number.isInteger(statusIdx) || !nextStatus) return sendJson(res, 400, { error: 'Invalid status update.' });

      const prevStatus = rec.row[statusIdx];
      rec.row[statusIdx] = nextStatus;

      db.exec('BEGIN');
      try {
        if (mk === 'purchases' && ['Received', 'Completed'].includes(nextStatus) && !['Received', 'Completed'].includes(prevStatus)) {
          const plant = matchPlantByText(rec.row[2]);
          const qty = extractQty(rec.row[2]);
          if (plant) {
            const nextGrn = Number(getMeta('next_grn', '332'));
            const grnCode = rec.row[5] && rec.row[5] !== '—' ? rec.row[5] : 'GRN-0' + nextGrn;
            if (!rec.row[5] || rec.row[5] === '—') {
              rec.row[5] = grnCode;
              setMeta('next_grn', nextGrn + 1);
            }
            const bagM = /(\d{1,2}\s*[x×*]\s*\d{1,2})/i.exec(String(rec.row[2] || ''));
            const normBag = bagM ? normalizeBagSize(bagM[1]) : '';
            const vTarget = (normBag && db.prepare('SELECT * FROM plant_variants WHERE plant_id = ? AND bag_size = ?').get(plant.id, normBag))
              || db.prepare('SELECT * FROM plant_variants WHERE plant_id = ? ORDER BY id ASC LIMIT 1').get(plant.id);
            if (vTarget) {
              db.prepare('UPDATE plant_variants SET stock = stock + ? WHERE id = ?').run(qty, vTarget.id);
              syncPlantFromVariants(plant.id);
            } else {
              db.prepare('UPDATE plants SET stock = stock + ? WHERE id = ?').run(qty, plant.id);
            }
            db.prepare('UPDATE plant_nursery_stock SET stock = stock + ? WHERE plant_id = ? AND nursery_id = 1').run(qty, plant.id);
            db.prepare('INSERT INTO stock_ledger (plant_id, variant_id, bag_size, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
              plant.id, vTarget ? vTarget.id : null, vTarget ? vTarget.bag_size : '', 'Today, just now', 'Stock receipt', qty, actor, `${rec.row[0]} (${grnCode})`
            );
            addHistory(mk, rec.row[0], `Received +${qty} ${plant.name}${vTarget ? ' (' + formatBagSize(vTarget.bag_size) + ')' : ''} (${grnCode})`, actor);
          }
        }

        if (mk === 'transfers' && nextStatus === 'Received' && prevStatus !== 'Received') {
          const fromN = findNurseryByText(rec.row[1]);
          const toN = findNurseryByText(rec.row[2]);
          const plant = matchPlantByText(rec.row[3]);
          const qty = extractQty(rec.row[3]);
          if (plant && fromN && toN && fromN.id !== toN.id) {
            db.prepare('UPDATE plant_nursery_stock SET stock = MAX(0, stock - ?) WHERE plant_id = ? AND nursery_id = ?').run(qty, plant.id, fromN.id);
            db.prepare('UPDATE plant_nursery_stock SET stock = stock + ? WHERE plant_id = ? AND nursery_id = ?').run(qty, plant.id, toN.id);
            db.prepare('INSERT INTO stock_ledger (plant_id, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?)').run(
              plant.id, 'Today, just now', 'Transfer', 0, actor, `${rec.row[0]}: ${fromN.name.split(' ')[0]} → ${toN.name.split(' ')[0]} (${qty})`
            );
            addHistory(mk, rec.row[0], `Moved ${qty} ${plant.name} to ${toN.name.split(' ')[0]}`, actor);
          }
        }

        if (mk === 'finance' && ['Cleared', 'Paid'].includes(nextStatus) && !['Cleared', 'Paid'].includes(prevStatus) && /receipt/i.test(rec.row[1])) {
          const cust = db.prepare('SELECT * FROM customers WHERE LOWER(name) = LOWER(?)').get(String(rec.row[2] || ''));
          const amt = parseInr(rec.row[4]);
          if (cust && amt > 0) {
            const nextOut = Math.max(0, parseInr(cust.outstanding) - amt);
            db.prepare('UPDATE customers SET outstanding = ? WHERE id = ?').run(fmtCompactInr(nextOut), cust.id);
            addHistory(mk, rec.row[0], `Customer balance reduced by ${inr(amt)}`, actor);
          }
        }

        db.prepare('UPDATE module_records SET row_json = ? WHERE id = ?').run(JSON.stringify(rec.row), rec.dbId);
        addHistory(mk, rec.row[0], `Status changed to ${nextStatus}`, actor);
        db.exec('COMMIT');
        return sendJson(res, 200, { ok: true, row: rec.row });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    const modPostMatch = /^\/api\/modules\/([a-z]+)$/.exec(pathname);
    if (method === 'POST' && modPostMatch) {
      const mk = modPostMatch[1];
      if (!canAccess(role, mk)) return sendJson(res, 403, { error: 'Not allowed for this role.' });
      const body = await readBody(req);
      const row = Array.isArray(body.row) ? body.row.map(x => String(x ?? '—')) : null;
      if (!row || !row.length) return sendJson(res, 400, { error: 'Invalid record payload.' });

      db.exec('BEGIN');
      try {
        const minOrd = db.prepare('SELECT COALESCE(MIN(sort_order), 1) AS m FROM module_records WHERE module_key = ?').get(mk).m;
        db.prepare('INSERT INTO module_records (module_key, row_json, sort_order) VALUES (?, ?, ?)').run(mk, JSON.stringify(row), minOrd - 1);
        addHistory(mk, row[0], 'Record created', actor);

        if (mk === 'finance' && /receipt/i.test(row[1]) && ['Cleared', 'Paid'].includes(row[6])) {
          const cust = db.prepare('SELECT * FROM customers WHERE LOWER(name) = LOWER(?)').get(String(row[2] || ''));
          const amt = parseInr(row[4]);
          if (cust && amt > 0) {
            const nextOut = Math.max(0, parseInr(cust.outstanding) - amt);
            db.prepare('UPDATE customers SET outstanding = ? WHERE id = ?').run(fmtCompactInr(nextOut), cust.id);
          }
        }
        db.exec('COMMIT');
        return sendJson(res, 201, { ok: true, row });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    if (method === 'GET' && pathname === '/api/finance/export') {
      if (!canAccess(role, 'finance')) return sendJson(res, 403, { error: 'Not allowed.' });
      const fmt = (urlObj.searchParams.get('format') || 'gstr1').toLowerCase();
      const invoices = db.prepare('SELECT * FROM invoices ORDER BY created_at DESC').all();
      const csvEsc = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';

      if (fmt === 'tally') {
        const xmlRows = invoices.map(inv => `
      <TALLYMESSAGE xmlns:UDF="TallyUDF">
        <VOUCHER VCHTYPE="Sales" ACTION="Create">
          <DATE>${inv.created_at.slice(0, 10).replace(/-/g, '')}</DATE>
          <VOUCHERNUMBER>${inv.invoice_no}</VOUCHERNUMBER>
          <PARTYLEDGERNAME>${inv.customer.replace(/&/g, '&amp;')}</PARTYLEDGERNAME>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${inv.pay_method === 'Cash' ? 'Cash' : 'Bank / UPI'}</LEDGERNAME>
            <AMOUNT>-${inv.total.toFixed(2)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>Nursery Sales</LEDGERNAME>
            <AMOUNT>${(inv.total - inv.tax_amt).toFixed(2)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>Output GST 5%</LEDGERNAME>
            <AMOUNT>${inv.tax_amt.toFixed(2)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>
        </VOUCHER>
      </TALLYMESSAGE>`).join('');
        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<ENVELOPE>\n  <HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>\n  <BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME></REQUESTDESC><REQUESTDATA>${xmlRows}\n  </REQUESTDATA></IMPORTDATA></BODY>\n</ENVELOPE>`;
        res.writeHead(200, {
          'Content-Type': 'application/xml; charset=utf-8',
          'Content-Disposition': 'attachment; filename="greenos-tally-vouchers.xml"'
        });
        res.end(xml);
        return;
      }

      const header = ['Invoice No', 'Date', 'Customer', 'Place of Supply', 'Taxable Value', 'CGST 2.5%', 'SGST 2.5%', 'Total Tax', 'Invoice Value', 'Payment Mode'];
      const lines = invoices.map(inv => {
        const taxable = +(inv.total - inv.tax_amt).toFixed(2);
        const halfTax = +(inv.tax_amt / 2).toFixed(2);
        return [inv.invoice_no, inv.created_at.slice(0, 10), inv.customer, '37-Andhra Pradesh', taxable, halfTax, halfTax, +inv.tax_amt.toFixed(2), +inv.total.toFixed(2), inv.pay_method];
      });
      const csv = [header.map(csvEsc).join(','), ...lines.map(r => r.map(csvEsc).join(','))].join('\n');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="greenos-gstr1.csv"'
      });
      res.end(csv);
      return;
    }

    const repExportMatch = /^\/api\/reports\/(\d+)\/export$/.exec(pathname);
    if (method === 'GET' && repExportMatch) {
      if (!canAccess(role, 'reports')) return sendJson(res, 403, { error: 'Not allowed for this role.' });
      const idx = Number(repExportMatch[1]);
      const csvEsc = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
      let header = [];
      let lines = [];
      let fname = 'greenos-report.csv';

      if (idx === 0 || idx === 1) {
        fname = idx === 0 ? 'plant-inventory-valuation.csv' : 'stock-ageing.csv';
        header = ['Code', 'Plant', 'Category', 'Location', 'Stock', 'Reserved', 'Available', 'Price', 'Value'];
        lines = db.prepare('SELECT * FROM plants ORDER BY id ASC').all().map(p => [
          p.code, p.name, p.cat, p.loc, p.stock, p.res, p.stock - p.res, p.price, p.stock * p.price
        ]);
      } else if (idx === 2) {
        fname = 'branch-comparison.csv';
        header = ['Nursery', 'City', 'Manager', 'Revenue (L)', 'Employees', 'Health %'];
        lines = db.prepare('SELECT * FROM nurseries ORDER BY id ASC').all().map(n => [
          n.name, n.city, n.manager_name, n.revenue_month, n.employees_count, n.health_pct
        ]);
      } else if (idx === 4) {
        fname = 'lead-conversion.csv';
        header = ['Lead', 'Detail', 'Source', 'Value', 'Stage', 'Follow up'];
        lines = db.prepare('SELECT * FROM leads ORDER BY id ASC').all().map(l => [
          l.name, l.detail, l.src, l.val, l.stage, l.followup
        ]);
      } else {
        fname = 'greenos-summary.csv';
        header = ['Module', 'Columns...'];
        const mk = idx === 3 ? 'health' : idx === 5 ? 'finance' : 'employees';
        lines = getModuleRows(mk).map(r => [mk, ...r.row]);
      }

      const csv = [header.map(csvEsc).join(','), ...lines.map(r => r.map(csvEsc).join(','))].join('\n');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${fname}"`
      });
      res.end(csv);
      return;
    }

    if (method === 'GET' && pathname === '/api/system/backups') {
      if (role !== 'owner') return sendJson(res, 403, { error: 'Owner access required.' });
      const rows = db.prepare('SELECT * FROM backups_log ORDER BY id DESC LIMIT 20').all();
      return sendJson(res, 200, { backups: rows });
    }

    if (method === 'POST' && pathname === '/api/system/backup') {
      if (role !== 'owner') return sendJson(res, 403, { error: 'Owner access required.' });
      const b = runBackup(actor);
      return sendJson(res, 201, { ok: true, ...b });
    }

    return sendJson(res, 404, { error: 'Unknown API endpoint.' });
  }

  function serveStatic(res, filePath, contentType, extraHeaders = {}) {
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': contentType, ...extraHeaders });
      res.end(data);
    });
  }

  const handler = async (req, res) => {
    try {
      const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = urlObj.pathname;

      if (pathname.startsWith('/api/')) {
        await handleApi(req, res, urlObj);
        return;
      }

      if (pathname.startsWith('/uploads/')) {
        const safeName = path.basename(pathname);
        const primary = path.join(uploadsDir, safeName);
        const fallback = path.join(bundledUploadsDir, safeName);
        const target = fs.existsSync(primary) ? primary : fallback;
        const ext = path.extname(safeName).toLowerCase();
        const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
        return serveStatic(res, target, mime, { 'Cache-Control': 'public, max-age=86400' });
      }

      if (pathname === '/' || pathname === '/index.html') {
        const htmlFile = options.publicDir ? path.join(publicDir, 'index.html') : path.join(__dirname, 'public', 'index.html');
        return serveStatic(res, htmlFile, 'text/html; charset=utf-8');
      }

      if (pathname === '/manifest.webmanifest') {
        return serveStatic(res, path.join(publicDir, 'manifest.webmanifest'), 'application/manifest+json; charset=utf-8');
      }

      if (pathname === '/sw.js') {
        return serveStatic(res, path.join(publicDir, 'sw.js'), 'application/javascript; charset=utf-8', {
          'Cache-Control': 'no-cache',
          'Service-Worker-Allowed': '/'
        });
      }

      if (pathname === '/apple-touch-icon.png' || pathname === '/favicon.ico' || pathname === '/favicon.png') {
        return serveStatic(res, path.join(publicDir, 'icons', 'apple-touch-icon.png'), 'image/png', {
          'Cache-Control': 'public, max-age=604800'
        });
      }

      if (pathname.startsWith('/icons/')) {
        const safeName = path.basename(pathname);
        return serveStatic(res, path.join(publicDir, 'icons', safeName), 'image/png', {
          'Cache-Control': 'public, max-age=604800'
        });
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (err) {
      const rawMsg = String(err && err.message ? err.message : '');
      if (/UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(rawMsg)) {
        return sendJson(res, 409, { error: 'A duplicate plant code, SKU, or record already exists. Please use a unique value.' });
      }
      const status = err.status || 500;
      sendJson(res, status, { error: status >= 500 ? 'Something went wrong while saving. Please try again.' : (rawMsg || 'Request failed.') });
    }
  };

  const server = http.createServer(handler);

  if (!options.disableAutoBackup && !isVercel) {
    const timer = setInterval(() => {
      try { runBackup('Daily schedule'); } catch {}
    }, 24 * 60 * 60 * 1000);
    if (timer.unref) timer.unref();
  }

  if (!options.disableAutoImageFetch && !isVercel) {
    setTimeout(() => {
      const missing = db.prepare('SELECT id, name, sci FROM plants WHERE img IS NULL ORDER BY id ASC').all();
      if (!missing.length) return;
      const upd = db.prepare('UPDATE plants SET img = ? WHERE id = ?');
      fetchImagesBatch(missing, uploadsDir, 5, (pid, imgUrl) => {
        try { upd.run(imgUrl, pid); } catch {}
      }).then(r => {
        console.log(`Fetched real-time internet photos: ${r.fetched}/${r.total}`);
      }).catch(() => {});
    }, 100).unref?.();
  }

  return { server, handler, db, runBackup };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  const { server } = createApp();
  server.listen(port, host, () => {
    console.log(`GREENOS Nursery ERP running at http://${host}:${port}`);
  });
}

if (process.env.VERCEL) {
  const { handler } = createApp({ disableAutoBackup: true, disableAutoImageFetch: true });
  handler.createApp = createApp;
  module.exports = handler;
} else {
  module.exports = { createApp };
}
