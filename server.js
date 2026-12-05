'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { initDb } = require('./db/seed');
const { fetchImageForPlant, fetchImagesBatch } = require('./lib/imageFetcher');

const ROLE_ACCESS = {
  owner: null,
  manager: new Set([
    'overview','nurseries','catalog','inventory','lifecycle','production','map',
    'care','health','worker','crm','quotes','pos','orders','reservations',
    'social','bulk','leads','shop','purchases','suppliers','transfers','delivery',
    'landscaping','finance','employees','tasks','reports','alerts'
  ]),
  reception: new Set(['pos','shop','crm','quotes','orders','reservations','catalog','alerts']),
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
    const m = /[×x]\s*([\d,]+)/i.exec(String(text || ''));
    if (!m) return 10;
    const n = Number(m[1].replace(/,/g, ''));
    return n > 0 ? n : 10;
  }

  function findNurseryByText(text) {
    const clean = String(text || '').toLowerCase();
    const nurseries = db.prepare('SELECT * FROM nurseries ORDER BY id ASC').all();
    return nurseries.find(n => clean && n.name.toLowerCase().includes(clean)) || nurseries[0];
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
      ? db.prepare("SELECT COALESCE(SUM(total), 0) AS r, COUNT(*) AS c FROM invoices WHERE nursery_id = ? AND date(created_at) = date('now')").get(nurseryId)
      : db.prepare("SELECT COALESCE(SUM(total), 0) AS r, COUNT(*) AS c FROM invoices WHERE date(created_at) = date('now')").get();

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

    const plants = db.prepare('SELECT * FROM plants ORDER BY id ASC').all().map(p => {
      const nurEntry = nurseryId > 0 && pnsMap[p.id] ? pnsMap[p.id][nurseryId] : null;
      return {
        id: p.id,
        n: p.name,
        sci: p.sci,
        te: p.te,
        cat: p.cat,
        sub: p.sub,
        ty: p.ty,
        col: p.col || undefined,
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
        byNursery: pnsMap[p.id] || {}
      };
    });

    const ledger = isWorker
      ? []
      : db.prepare('SELECT plant_id AS id, when_label AS w, entry_type AS t, qty AS q, by_user AS "by", note AS n FROM stock_ledger ORDER BY stock_ledger.id DESC LIMIT 400').all();

    const leads = isWorker
      ? []
      : db.prepare('SELECT id, name AS n, detail AS d, src, val, stage AS st, followup AS fu FROM leads ORDER BY id ASC').all();

    const customers = isWorker
      ? []
      : db.prepare('SELECT id, name, ctype, location, ltv, outstanding, status, credit_limit, terms FROM customers ORDER BY id ASC').all();

    const qItems = isWorker ? [] : db.prepare('SELECT quotation_id, plant_id, qty, rate FROM quotation_items ORDER BY id ASC').all();
    const qItemsByQ = {};
    for (const it of qItems) {
      if (!qItemsByQ[it.quotation_id]) qItemsByQ[it.quotation_id] = [];
      qItemsByQ[it.quotation_id].push([it.plant_id, it.qty, it.rate]);
    }
    const quotations = isWorker
      ? []
      : db.prepare('SELECT * FROM quotations ORDER BY sort_order ASC, created_at DESC').all().map(q => ({
          id: q.id,
          cu: q.customer,
          dt: q.dt,
          va: q.valid_until,
          st: q.status,
          disc: q.disc,
          tr: q.transport,
          lo: q.loading,
          ln: qItemsByQ[q.id] || []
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
      : db.prepare("SELECT COALESCE(SUM(total), 0) AS revenue, COUNT(*) AS count FROM invoices WHERE date(created_at) = date('now')").get();

    const workerLogs = db.prepare('SELECT id, worker_name, action_type, zone_name, qty, note, plant_code, created_at FROM worker_logs ORDER BY id DESC LIMIT 30').all();
    const messagesLog = isWorker ? [] : db.prepare('SELECT id, channel, recipient, template_name, ref_code, status, created_at FROM messages_log ORDER BY id DESC LIMIT 30').all();
    const backups = validRole === 'owner' ? db.prepare('SELECT id, filename, size_bytes, created_by, created_at FROM backups_log ORDER BY id DESC LIMIT 10').all() : [];

    return {
      role: validRole,
      nurseryId,
      nurseries,
      plants,
      ledger,
      leads,
      customers,
      quotations,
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
      const price = Number(body.price);
      const stock = Math.max(0, Math.round(Number(body.stock || 0)));
      if (!name || !(price > 0)) return sendJson(res, 400, { error: 'Valid plant name and selling price are required.' });

      const maxRow = db.prepare('SELECT COALESCE(MAX(id), -1) AS m FROM plants').get();
      const id = maxRow.m + 1;
      const code = 'KDM-B-0' + (2200 + id);
      const loc = 'KDM-Z5-B1-R01';
      const sci = String(body.sci || 'Scientific name to add');
      const te = String(body.te || '');

      db.exec('BEGIN');
      try {
        db.prepare('INSERT INTO plants (id, name, sci, te, cat, sub, ty, col, price, stock, res, min_stock, sun, wat, height, pot, trk, code, loc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 50, ?, ?, ?, ?, ?, ?, ?)').run(
          id, name, sci, te, cat, cat, 'sprout', null, price, stock, 'Partial', 'Medium', '—', '—', 'Batch', code, loc
        );
        const nurseries = db.prepare('SELECT id FROM nurseries').all();
        const insPns = db.prepare('INSERT INTO plant_nursery_stock (plant_id, nursery_id, stock, res) VALUES (?, ?, ?, 0)');
        nurseries.forEach((n, idx) => insPns.run(id, n.id, idx === 0 ? stock : 0));
        if (stock > 0) {
          db.prepare('INSERT INTO stock_ledger (plant_id, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?)').run(
            id, 'Today, ' + nowLabel(), 'Stock receipt', stock, actor, 'Opening stock'
          );
        }
        db.exec('COMMIT');
        let img = null;
        if (!options.disableAutoImageFetch) {
          img = await fetchImageForPlant({ id, name, sci }, uploadsDir);
          if (img) db.prepare('UPDATE plants SET img = ? WHERE id = ?').run(img, id);
        }
        return sendJson(res, 201, { ok: true, id, img });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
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
          const code = 'KDM-B-0' + (2200 + nextId);
          insPlant.run(nextId, name, it.sci || 'Botanical name', it.te || '', cat, cat, 'sprout', null, price, stock, it.sun || 'Partial', it.wat || 'Medium', it.h || '—', it.pot || '—', 'Batch', code, 'KDM-Z5-B1-R01');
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

    if (method === 'POST' && pathname === '/api/inventory/adjust') {
      if (!canAccess(role, 'inventory')) return sendJson(res, 403, { error: 'Not allowed for this role.' });
      const body = await readBody(req);
      const plantId = Number(body.plantId);
      const qty = Math.round(Number(body.qty));
      const ty = String(body.type || 'Stock receipt');
      const why = String(body.reason || '').trim();
      const nurseryId = Number(body.nurseryId || 1) || 1;
      if (!Number.isInteger(plantId) || !(qty > 0) || !why) {
        return sendJson(res, 400, { error: 'Plant, positive quantity and reason are required.' });
      }

      const p = db.prepare('SELECT * FROM plants WHERE id = ?').get(plantId);
      if (!p) return sendJson(res, 404, { error: 'Plant not found.' });
      const sg = ty === 'Stock receipt' ? 1 : -1;
      const available = p.stock - p.res;
      if (sg < 0 && qty > available) {
        return sendJson(res, 400, { error: `Only ${available} are free. Reserved plants cannot be written off here.` });
      }

      db.exec('BEGIN');
      try {
        db.prepare('UPDATE plants SET stock = stock + ? WHERE id = ?').run(sg * qty, plantId);
        const pns = db.prepare('SELECT stock FROM plant_nursery_stock WHERE plant_id = ? AND nursery_id = ?').get(plantId, nurseryId);
        if (pns) {
          const nextN = Math.max(0, pns.stock + sg * qty);
          db.prepare('UPDATE plant_nursery_stock SET stock = ? WHERE plant_id = ? AND nursery_id = ?').run(nextN, plantId, nurseryId);
        }
        db.prepare('INSERT INTO stock_ledger (plant_id, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?)').run(
          plantId, 'Today, just now', ty, sg * qty, actor, why
        );
        if (sg < 0) checkLowStockAlert(plantId);
        db.exec('COMMIT');
        return sendJson(res, 200, { ok: true, plantId, delta: sg * qty });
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

      const pay = ['Cash', 'UPI', 'Card', 'Credit'].includes(body.pay) ? body.pay : 'UPI';
      const customer = String(body.customer || 'Walk-in customer');
      const nurseryId = Number(body.nurseryId || 1) || 1;
      const combos = Array.isArray(body.combos) ? body.combos : [];

      db.exec('BEGIN');
      try {
        let subtotal = 0;
        const resolved = [];
        const qtyMap = {};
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
          const avail = p.stock - p.res;
          if (q > avail) {
            db.exec('ROLLBACK');
            return sendJson(res, 400, { error: `Only ${avail} ${p.name} can be sold. ${p.res ? p.res + ' are reserved for other customers.' : ''}` });
          }
          qtyMap[id] = (qtyMap[id] || 0) + q;
          subtotal += p.price * q;
          resolved.push({ id: p.id, n: p.name, q, p: p.price });
        }

        const validCombos = combos.filter(k => COMBO[k] && COMBO[k][2].every(([pid, rq]) => (qtyMap[pid] || 0) >= rq));
        const off = validCombos.reduce((a, k) => a + COMBO[k][3], 0);
        const dc = (subtotal - off) * disc / 100;
        const tax = (subtotal - off - dc) * 0.05;
        const tot = subtotal - off - dc + tax;

        const nextInv = Number(getMeta('next_inv', '4471'));
        const invNo = 'INV-26-' + nextInv;
        setMeta('next_inv', nextInv + 1);

        db.prepare('INSERT INTO invoices (invoice_no, customer, pay_method, disc_pct, subtotal, offer_savings, discount_amt, tax_amt, total, nursery_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          invNo, customer, pay, disc, subtotal, off, dc, tax, tot, nurseryId, actor
        );

        const insItem = db.prepare('INSERT INTO invoice_items (invoice_no, plant_id, plant_name, qty, price) VALUES (?, ?, ?, ?, ?)');
        const updPlant = db.prepare('UPDATE plants SET stock = stock - ? WHERE id = ?');
        const updPns = db.prepare('UPDATE plant_nursery_stock SET stock = MAX(0, stock - ?) WHERE plant_id = ? AND nursery_id = ?');
        const insLed = db.prepare('INSERT INTO stock_ledger (plant_id, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?)');

        for (const x of resolved) {
          insItem.run(invNo, x.id, x.n, x.q, x.p);
          updPlant.run(x.q, x.id);
          updPns.run(x.q, x.id, nurseryId);
          insLed.run(x.id, 'Today, just now', 'Sale', -x.q, actor, invNo);
          checkLowStockAlert(x.id);
        }

        const custRow = db.prepare('SELECT * FROM customers WHERE LOWER(name) = LOWER(?)').get(customer);
        if (custRow) {
          const nextLtv = parseInr(custRow.ltv) + tot;
          const nextOut = pay === 'Credit' ? parseInr(custRow.outstanding) + tot : parseInr(custRow.outstanding);
          db.prepare('UPDATE customers SET ltv = ?, outstanding = ? WHERE id = ?').run(
            fmtCompactInr(nextLtv), fmtCompactInr(nextOut), custRow.id
          );
        }

        const nurseryName = (db.prepare('SELECT name FROM nurseries WHERE id = ?').get(nurseryId) || { name: 'Kadiyam' }).name.split(' ')[0];
        const vRow = [invNo, 'GST invoice', customer, nurseryName, inr(tot), 'Today', pay === 'Credit' ? 'Pending' : 'Paid'];
        const minOrd = db.prepare("SELECT COALESCE(MIN(sort_order), 1) AS m FROM module_records WHERE module_key = 'finance'").get().m;
        db.prepare('INSERT INTO module_records (module_key, row_json, sort_order) VALUES (?, ?, ?)').run('finance', JSON.stringify(vRow), minOrd - 1);
        addHistory('finance', invNo, `POS sale ${inr(tot)} (${pay})`, actor);

        db.exec('COMMIT');
        return sendJson(res, 201, {
          ok: true,
          invoice: { no: invNo, cu: customer, pay, disc, it: resolved, sub: subtotal, off, dc, tax, tot },
          nextInv: nextInv + 1
        });
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }

    if (method === 'GET' && pathname === '/api/pos/closing') {
      if (!canAccess(role, 'pos')) return sendJson(res, 403, { error: 'Not allowed.' });
      const rows = db.prepare("SELECT pay_method, COALESCE(SUM(total), 0) AS total, COUNT(*) AS cnt FROM invoices WHERE date(created_at) = date('now') GROUP BY pay_method").all();
      const byPay = { Cash: 0, UPI: 0, Card: 0, Credit: 0 };
      let count = 0;
      for (const r of rows) {
        byPay[r.pay_method] = Math.round(r.total);
        count += r.cnt;
      }
      const last = db.prepare('SELECT * FROM day_closings ORDER BY id DESC LIMIT 1').get() || null;
      return sendJson(res, 200, { byPay, count, last });
    }

    if (method === 'POST' && pathname === '/api/pos/closing') {
      if (!canAccess(role, 'pos')) return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const countedCash = Number(body.countedCash || 0);
      const rows = db.prepare("SELECT pay_method, COALESCE(SUM(total), 0) AS total FROM invoices WHERE date(created_at) = date('now') GROUP BY pay_method").all();
      const byPay = { Cash: 0, UPI: 0, Card: 0, Credit: 0 };
      for (const r of rows) byPay[r.pay_method] = Math.round(r.total);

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

    if (method === 'POST' && pathname === '/api/quotations') {
      if (!canAccess(role, 'quotes')) return sendJson(res, 403, { error: 'Not allowed.' });
      const body = await readBody(req);
      const lines = Array.isArray(body.ln) && body.ln.length ? body.ln : [[0, 10, 450]];
      const cu = String(body.cu || 'Walk-in customer');
      const disc = Math.max(0, Number(body.disc || 0));
      const tr = Math.max(0, Number(body.tr || 0));
      const lo = Math.max(0, Number(body.lo || 0));

      db.exec('BEGIN');
      try {
        const nextQt = Number(getMeta('next_qt', '2292'));
        const qid = 'QT-' + nextQt;
        setMeta('next_qt', nextQt + 1);
        const minOrder = db.prepare('SELECT COALESCE(MIN(sort_order), 1) AS m FROM quotations').get().m;

        db.prepare('INSERT INTO quotations (id, customer, dt, valid_until, status, disc, transport, loading, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          qid, cu, todayDateLabel(), '20 Dec 2026', 'Draft', disc, tr, lo, minOrder - 1
        );
        const insQi = db.prepare('INSERT INTO quotation_items (quotation_id, plant_id, qty, rate) VALUES (?, ?, ?, ?)');
        for (const [pid, qty, rate] of lines) {
          insQi.run(qid, Number(pid), Math.max(1, Math.round(Number(qty))), Number(rate));
        }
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
      const nextSt = String(body.status || '');
      if (!['Draft', 'Sent', 'Approved', 'Won'].includes(nextSt)) return sendJson(res, 400, { error: 'Invalid status.' });

      if (nextSt === 'Approved') {
        const limit = DISC_LIMIT[role] ?? 5;
        if (q.disc > limit) {
          return sendJson(res, 403, { error: `${q.disc}% discount exceeds your ${limit}% approval limit.` });
        }
      }
      if (q.status !== 'Won') {
        db.prepare('UPDATE quotations SET status = ? WHERE id = ?').run(nextSt, qid);
        addHistory('quotes', qid, `Status changed to ${nextSt}`, actor);
      }
      if (nextSt === 'Sent') {
        await dispatchMessage({
          channel: 'whatsapp',
          recipient: q.customer,
          templateName: 'Quotation PDF',
          body: `Namaste ${q.customer}, please find your GREENOS quotation ${qid} valid until ${q.valid_until}.`,
          refCode: qid
        });
      }
      return sendJson(res, 200, { ok: true, status: nextSt });
    }

    const qtConvMatch = /^\/api\/quotations\/([A-Za-z0-9-]+)\/convert$/.exec(pathname);
    if (method === 'POST' && qtConvMatch) {
      if (!canAccess(role, 'quotes')) return sendJson(res, 403, { error: 'Not allowed.' });
      const qid = qtConvMatch[1];
      const q = db.prepare('SELECT * FROM quotations WHERE id = ?').get(qid);
      if (!q) return sendJson(res, 404, { error: 'Quotation not found.' });
      if (q.status === 'Won') return sendJson(res, 409, { error: 'Quotation is already converted to an order.' });

      const items = db.prepare('SELECT qi.*, p.name, p.stock, p.res FROM quotation_items qi JOIN plants p ON p.id = qi.plant_id WHERE qi.quotation_id = ?').all(qid);
      db.exec('BEGIN');
      try {
        for (const it of items) {
          const avail = it.stock - it.res;
          if (it.qty > avail) {
            db.exec('ROLLBACK');
            return sendJson(res, 400, { error: `Insufficient available stock for ${it.name} (need ${it.qty}, available ${avail}).` });
          }
        }
        const sub = items.reduce((a, it) => a + it.qty * it.rate, 0);
        const total = sub - sub * q.disc / 100 + q.transport + q.loading;

        const nextSo = Number(getMeta('next_so', '10483'));
        const soNo = 'SO-' + nextSo;
        setMeta('next_so', nextSo + 1);

        db.prepare("UPDATE quotations SET status = 'Won' WHERE id = ?").run(qid);
        const updRes = db.prepare('UPDATE plants SET res = res + ? WHERE id = ?');
        const updPnsRes = db.prepare('UPDATE plant_nursery_stock SET res = res + ? WHERE plant_id = ? AND nursery_id = 1');
        for (const it of items) {
          updRes.run(it.qty, it.plant_id);
          updPnsRes.run(it.qty, it.plant_id);
          checkLowStockAlert(it.plant_id);
        }

        const summary = items.map(it => `${it.name} × ${it.qty}`).join(', ');
        const orderRow = [soNo, q.customer, summary, inr(total), 'Kadiyam', 'Pending', 'Confirmed'];
        const minOrd = db.prepare("SELECT COALESCE(MIN(sort_order), 1) AS m FROM module_records WHERE module_key = 'orders'").get().m;
        db.prepare('INSERT INTO module_records (module_key, row_json, sort_order) VALUES (?, ?, ?)').run('orders', JSON.stringify(orderRow), minOrd - 1);
        addHistory('orders', soNo, `Converted from ${qid}`, actor);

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
            db.prepare('UPDATE plants SET stock = stock + ? WHERE id = ?').run(qty, plant.id);
            db.prepare('UPDATE plant_nursery_stock SET stock = stock + ? WHERE plant_id = ? AND nursery_id = 1').run(qty, plant.id);
            db.prepare('INSERT INTO stock_ledger (plant_id, when_label, entry_type, qty, by_user, note) VALUES (?, ?, ?, ?, ?, ?)').run(
              plant.id, 'Today, just now', 'Stock receipt', qty, actor, `${rec.row[0]} (${grnCode})`
            );
            addHistory(mk, rec.row[0], `Received +${qty} ${plant.name} (${grnCode})`, actor);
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
      const status = err.status || 500;
      sendJson(res, status, { error: err.message || 'Internal server error' });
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
