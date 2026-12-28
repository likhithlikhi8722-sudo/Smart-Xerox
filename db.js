'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { DEFAULT_PRICING, calculateCost } = require('./pricing');

const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'smart_xerox.db');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

function hashPin(pin) {
  const salt = 'smart_xerox_pin_salt_v1';
  return crypto.scryptSync(String(pin), salt, 32).toString('hex');
}

function verifyPin(pin, storedHash) {
  const candidate = Buffer.from(hashPin(pin), 'hex');
  const expected = Buffer.from(String(storedHash || ''), 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

/**
 * Generates a minimal valid multi-page PDF document for demo/sample orders
 * so preview and download always work cleanly out of the box.
 */
function buildSamplePdf(title, subtitle, pageCount = 1) {
  const safe = (str) => String(str).replace(/([()\\])/g, '\\$1').replace(/[^\x20-\x7E]/g, ' ');
  const objects = [];

  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  // Placeholders for Catalog (1) and Pages (2)
  addObj(''); // 1
  addObj(''); // 2
  const fontObj = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const fontBoldObj = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');

  const pageKids = [];
  const totalPages = Math.max(1, Math.min(pageCount, 20));
  for (let i = 1; i <= totalPages; i++) {
    const stream = [
      'BT',
      `/F2 22 Tf 64 740 Td (${safe(title)}) Tj`,
      `/F1 12 Tf 0 -30 Td (${safe(subtitle)}) Tj`,
      `/F1 11 Tf 0 -24 Td (SMART XEROX - Sample Academic Document) Tj`,
      `/F1 11 Tf 0 -22 Td (Page ${i} of ${totalPages}) Tj`,
      `/F1 10 Tf 0 -40 Td (This is an auto-generated sample PDF file created for demonstration.) Tj`,
      `/F1 10 Tf 0 -18 Td (Upload your own PDF from the Student Print Booking page to test live parsing.) Tj`,
      'ET'
    ].join('\n');
    const contentObj = addObj(`<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream`);
    const pageObj = addObj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontObj} 0 R /F2 ${fontBoldObj} 0 R >> >> /Contents ${contentObj} 0 R >>`
    );
    pageKids.push(`${pageObj} 0 R`);
  }

  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [ ${pageKids.join(' ')} ] /Count ${pageKids.length} >>`;

  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objects.length + 1}\n`;
  out += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'utf8');
}

function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT UNIQUE NOT NULL,
      student_name TEXT NOT NULL,
      roll_no TEXT NOT NULL,
      contact TEXT DEFAULT '',
      original_filename TEXT NOT NULL,
      stored_filename TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      pdf_total_pages INTEGER,
      page_range TEXT DEFAULT '',
      pages INTEGER NOT NULL,
      copies INTEGER NOT NULL,
      color_mode TEXT NOT NULL CHECK (color_mode IN ('bw', 'color')),
      sides TEXT NOT NULL CHECK (sides IN ('single', 'double')),
      paper_size TEXT NOT NULL CHECK (paper_size IN ('A4', 'A3', 'Letter')),
      binding TEXT NOT NULL CHECK (binding IN ('none', 'staple', 'spiral')),
      priority INTEGER NOT NULL DEFAULT 0,
      notes TEXT DEFAULT '',
      shop_note TEXT DEFAULT '',
      print_subtotal REAL NOT NULL,
      binding_fee REAL NOT NULL DEFAULT 0,
      priority_fee REAL NOT NULL DEFAULT 0,
      total_cost REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'printing', 'ready', 'collected', 'cancelled')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
    CREATE INDEX IF NOT EXISTS idx_orders_roll_no ON orders(roll_no);
    CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);
  `);

  const upsertSetting = db.prepare(
    'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
  );
  for (const [k, v] of Object.entries(DEFAULT_PRICING)) {
    upsertSetting.run(k, String(v));
  }
  const defaultPin = process.env.ADMIN_PIN || '1234';
  upsertSetting.run('admin_pin_hash', hashPin(defaultPin));

  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM orders').get();
  if (countRow.cnt === 0) {
    seedSampleOrders();
  }
}

function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const result = { ...DEFAULT_PRICING };
  const numericKeys = new Set([
    'bw_single', 'bw_double', 'color_single', 'color_double',
    'a3_multiplier', 'letter_multiplier', 'binding_staple',
    'binding_spiral', 'priority_fee'
  ]);
  for (const row of rows) {
    if (row.key === 'admin_pin_hash') continue;
    result[row.key] = numericKeys.has(row.key) ? Number(row.value) : row.value;
  }
  return result;
}

function getAdminPinHash() {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('admin_pin_hash');
  return row ? row.value : hashPin('1234');
}

function setAdminPin(newPin) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run('admin_pin_hash', hashPin(newPin));
}

function updateSettings(updates) {
  const allowed = Object.keys(DEFAULT_PRICING);
  const stmt = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  for (const key of allowed) {
    if (updates[key] !== undefined && updates[key] !== null) {
      stmt.run(key, String(updates[key]));
    }
  }
  return getSettings();
}

function seedSampleOrders() {
  const pricing = getSettings();
  const now = Date.now();
  const samples = [
    {
      student_name: 'Aarav Sharma',
      roll_no: '22CS014',
      contact: '9876501122',
      original_filename: 'DBMS_Unit3_Notes.pdf',
      pdf_total_pages: 12,
      pages: 12,
      copies: 1,
      color_mode: 'bw',
      sides: 'double',
      paper_size: 'A4',
      binding: 'staple',
      priority: 0,
      notes: 'Please staple top-left corner.',
      shop_note: 'Ready at Counter 1.',
      status: 'ready',
      minsAgo: 38
    },
    {
      student_name: 'Priya Nair',
      roll_no: '22EC041',
      contact: '9845012345',
      original_filename: 'VLSI_Mini_Project_Report.pdf',
      pdf_total_pages: 18,
      pages: 18,
      copies: 2,
      color_mode: 'color',
      sides: 'single',
      paper_size: 'A4',
      binding: 'spiral',
      priority: 1,
      notes: 'Blue transparent cover if available.',
      shop_note: 'Printing cover pages now.',
      status: 'printing',
      minsAgo: 18
    },
    {
      student_name: 'Rohan Verma',
      roll_no: '23ME027',
      contact: '9912345678',
      original_filename: 'Thermodynamics_Assignment4.pdf',
      pdf_total_pages: 6,
      pages: 6,
      copies: 1,
      color_mode: 'bw',
      sides: 'single',
      paper_size: 'A4',
      binding: 'none',
      priority: 0,
      notes: '',
      shop_note: '',
      status: 'pending',
      minsAgo: 7
    },
    {
      student_name: 'Ananya Kulkarni',
      roll_no: '21CS088',
      contact: '9700112233',
      original_filename: 'Operating_Systems_Viva_Slides.pdf',
      pdf_total_pages: 8,
      pages: 8,
      copies: 1,
      color_mode: 'color',
      sides: 'double',
      paper_size: 'A4',
      binding: 'staple',
      priority: 0,
      notes: 'Need before 2:00 PM lab.',
      shop_note: 'Collected by student.',
      status: 'collected',
      minsAgo: 95
    }
  ];

  for (const s of samples) {
    const storedName = `sample-${crypto.randomUUID()}.pdf`;
    const pdfBuf = buildSamplePdf(
      s.original_filename.replace('.pdf', '').replaceAll('_', ' '),
      `Student: ${s.student_name} (${s.roll_no}) | Mode: ${s.color_mode.toUpperCase()} | Sides: ${s.sides}`,
      s.pdf_total_pages
    );
    fs.writeFileSync(path.join(UPLOADS_DIR, storedName), pdfBuf);
    const calc = calculateCost(s, pricing);
    const createdAt = new Date(now - s.minsAgo * 60_000).toISOString();
    const updatedAt = new Date(now - Math.max(1, s.minsAgo - 5) * 60_000).toISOString();
    const tempToken = `TEMP-${crypto.randomUUID()}`;
    const info = db.prepare(`
      INSERT INTO orders (
        token, student_name, roll_no, contact,
        original_filename, stored_filename, file_size, pdf_total_pages,
        page_range, pages, copies, color_mode, sides, paper_size, binding,
        priority, notes, shop_note, print_subtotal, binding_fee, priority_fee,
        total_cost, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      tempToken, s.student_name, s.roll_no, s.contact,
      s.original_filename, storedName, pdfBuf.length, s.pdf_total_pages,
      '', calc.pages, calc.copies, calc.color_mode, calc.sides, calc.paper_size, calc.binding,
      calc.priority ? 1 : 0, s.notes, s.shop_note, calc.print_subtotal, calc.binding_fee, calc.priority_fee,
      calc.total_cost, s.status, createdAt, updatedAt
    );
    const token = `SX-${1000 + Number(info.lastInsertRowid)}`;
    db.prepare('UPDATE orders SET token = ? WHERE id = ?').run(token, info.lastInsertRowid);
  }
}

function createOrder(data) {
  const pricing = getSettings();
  const calc = calculateCost(data, pricing);
  const now = new Date().toISOString();
  const tempToken = `TEMP-${crypto.randomUUID()}`;

  const info = db.prepare(`
    INSERT INTO orders (
      token, student_name, roll_no, contact,
      original_filename, stored_filename, file_size, pdf_total_pages,
      page_range, pages, copies, color_mode, sides, paper_size, binding,
      priority, notes, shop_note, print_subtotal, binding_fee, priority_fee,
      total_cost, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, 'pending', ?, ?)
  `).run(
    tempToken,
    data.student_name,
    data.roll_no,
    data.contact || '',
    data.original_filename,
    data.stored_filename,
    data.file_size,
    data.pdf_total_pages ?? null,
    data.page_range || '',
    calc.pages,
    calc.copies,
    calc.color_mode,
    calc.sides,
    calc.paper_size,
    calc.binding,
    calc.priority ? 1 : 0,
    data.notes || '',
    calc.print_subtotal,
    calc.binding_fee,
    calc.priority_fee,
    calc.total_cost,
    now,
    now
  );

  const id = Number(info.lastInsertRowid);
  const token = `SX-${1000 + id}`;
  db.prepare('UPDATE orders SET token = ? WHERE id = ?').run(token, id);
  return getOrderByToken(token);
}

function normalizeOrder(row) {
  if (!row) return null;
  const { stored_filename, ...publicFields } = row;
  return {
    ...publicFields,
    priority: Boolean(row.priority),
    pdf_url: `/api/orders/${encodeURIComponent(row.token)}/pdf`
  };
}

function getOrderRawByToken(token) {
  return db.prepare('SELECT * FROM orders WHERE UPPER(token) = UPPER(?)').get(String(token).trim());
}

function getOrderByToken(token) {
  return normalizeOrder(getOrderRawByToken(token));
}

function getOrdersByRollNo(rollNo) {
  const rows = db
    .prepare('SELECT * FROM orders WHERE UPPER(roll_no) = UPPER(?) ORDER BY created_at DESC LIMIT 25')
    .all(String(rollNo).trim());
  return rows.map(normalizeOrder);
}

function listOrders({ status, search } = {}) {
  const clauses = [];
  const params = [];
  if (status && status !== 'all') {
    clauses.push('status = ?');
    params.push(status);
  }
  if (search && String(search).trim()) {
    const q = `%${String(search).trim()}%`;
    clauses.push('(token LIKE ? OR student_name LIKE ? OR roll_no LIKE ? OR original_filename LIKE ?)');
    params.push(q, q, q, q);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT * FROM orders ${where} ORDER BY id DESC LIMIT 500`).all(...params);
  return rows.map(normalizeOrder);
}

function getQueueStats() {
  const rows = db.prepare(`
    SELECT status, COUNT(*) AS cnt, COALESCE(SUM(total_cost), 0) AS revenue
    FROM orders
    GROUP BY status
  `).all();
  const counts = { total: 0, pending: 0, printing: 0, ready: 0, collected: 0, cancelled: 0 };
  let totalRevenue = 0;
  let activeRevenue = 0;
  for (const r of rows) {
    counts[r.status] = Number(r.cnt);
    counts.total += Number(r.cnt);
    if (r.status !== 'cancelled') {
      totalRevenue += Number(r.revenue);
    }
    if (r.status === 'ready' || r.status === 'collected') {
      activeRevenue += Number(r.revenue);
    }
  }
  const todayStr = new Date().toISOString().slice(0, 10);
  const todayRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM orders WHERE substr(created_at, 1, 10) = ?")
    .get(todayStr);

  return {
    ...counts,
    today: Number(todayRow.cnt || 0),
    estimated_revenue: Math.round(totalRevenue * 100) / 100,
    completed_revenue: Math.round(activeRevenue * 100) / 100
  };
}

function updateOrder(token, { status, shop_note }) {
  const existing = getOrderRawByToken(token);
  if (!existing) return null;

  const validStatuses = new Set(['pending', 'printing', 'ready', 'collected', 'cancelled']);
  const nextStatus = status && validStatuses.has(status) ? status : existing.status;
  const nextNote = shop_note !== undefined ? String(shop_note).slice(0, 300) : existing.shop_note;
  const now = new Date().toISOString();

  db.prepare(
    'UPDATE orders SET status = ?, shop_note = ?, updated_at = ? WHERE id = ?'
  ).run(nextStatus, nextNote, now, existing.id);

  return getOrderByToken(existing.token);
}

function deleteOrder(token) {
  const existing = getOrderRawByToken(token);
  if (!existing) return false;
  db.prepare('DELETE FROM orders WHERE id = ?').run(existing.id);
  const filePath = path.join(UPLOADS_DIR, path.basename(existing.stored_filename));
  if (fs.existsSync(filePath)) {
    try { fs.unlinkSync(filePath); } catch (_) { /* ignore */ }
  }
  return true;
}

module.exports = {
  UPLOADS_DIR,
  initDatabase,
  getSettings,
  updateSettings,
  getAdminPinHash,
  setAdminPin,
  verifyPin,
  createOrder,
  getOrderByToken,
  getOrderRawByToken,
  getOrdersByRollNo,
  listOrders,
  getQueueStats,
  updateOrder,
  deleteOrder
};
