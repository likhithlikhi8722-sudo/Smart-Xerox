'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const {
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
} = require('./db');

const { parsePageRange, calculateCost } = require('./pricing');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

// In-memory admin sessions: token -> expiresAtMs
const adminSessions = new Map();
// Connected SSE clients
const sseClients = new Set();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp'
};

initDatabase();

function broadcast(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch (_) {
      sseClients.delete(res);
    }
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let finished = false;

    req.on('data', (chunk) => {
      if (finished) return;
      total += chunk.length;
      if (total > maxBytes) {
        finished = true;
        reject(Object.assign(new Error(`Payload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (!finished) resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (!finished) reject(err);
    });
  });
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const buf = await readRawBody(req, maxBytes);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (_) {
    throw Object.assign(new Error('Invalid JSON body.'), { status: 400 });
  }
}

/**
 * Clean, zero-dependency multipart/form-data parser for PDF uploads.
 */
function parseMultipart(buffer, contentType) {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch) {
    throw Object.assign(new Error('Missing multipart boundary.'), { status: 400 });
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const boundaryBuf = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from('\r\n\r\n');

  const fields = {};
  const files = {};

  let pos = buffer.indexOf(boundaryBuf);
  if (pos === -1) return { fields, files };

  while (pos !== -1) {
    pos += boundaryBuf.length;
    // End boundary "--"
    if (buffer[pos] === 45 && buffer[pos + 1] === 45) break;
    // Skip CRLF after boundary
    if (buffer[pos] === 13 && buffer[pos + 1] === 10) pos += 2;

    const nextBoundary = buffer.indexOf(boundaryBuf, pos);
    if (nextBoundary === -1) break;

    let part = buffer.subarray(pos, nextBoundary);
    // Strip trailing CRLF before next boundary
    if (part.length >= 2 && part[part.length - 2] === 13 && part[part.length - 1] === 10) {
      part = part.subarray(0, part.length - 2);
    }

    const headerEnd = part.indexOf(headerSep);
    if (headerEnd === -1) {
      pos = nextBoundary;
      continue;
    }

    const headerText = part.subarray(0, headerEnd).toString('utf8');
    const body = part.subarray(headerEnd + 4);

    const dispMatch = headerText.match(/content-disposition:\s*form-data;\s*([^\r\n]+)/i);
    if (dispMatch) {
      const attrs = dispMatch[1];
      const nameMatch = attrs.match(/name="([^"]+)"/i);
      const filenameMatch = attrs.match(/filename="([^"]*)"/i);
      const fieldName = nameMatch ? nameMatch[1] : null;
      if (fieldName) {
        if (filenameMatch) {
          const typeMatch = headerText.match(/content-type:\s*([^\r\n]+)/i);
          files[fieldName] = {
            filename: filenameMatch[1],
            contentType: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
            data: body
          };
        } else {
          fields[fieldName] = body.toString('utf8');
        }
      }
    }

    pos = nextBoundary;
  }

  return { fields, files };
}

/**
 * Best-effort PDF page count detector without external libraries.
 */
function detectPdfPages(buffer) {
  if (!buffer || buffer.length < 8) return null;
  if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') return null;

  const text = buffer.toString('latin1');
  // Strategy 1: Root /Type /Pages dictionary contains /Count N
  const pagesObjRegex = /\/Type\s*\/Pages\b[\s\S]{0,600}?\/Count\s+(\d+)/g;
  let maxCount = 0;
  let m;
  while ((m = pagesObjRegex.exec(text)) !== null) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > maxCount && n <= 10000) {
      maxCount = n;
    }
  }
  if (maxCount > 0) return maxCount;

  // Strategy 2: Count individual /Type /Page objects (not /Pages)
  const pageMatches = text.match(/\/Type\s*\/Page(?![sA-Za-z])/g);
  if (pageMatches && pageMatches.length > 0 && pageMatches.length <= 10000) {
    return pageMatches.length;
  }
  return null;
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'document.pdf'))
    .replace(/[\r\n\t\0"]/g, '')
    .replace(/[<>:|?*\\/]/g, '_')
    .trim();
  if (!base) return 'document.pdf';
  return base.length > 140 ? base.slice(0, 136) + '.pdf' : base;
}

function getAdminToken(req) {
  const auth = req.headers['authorization'];
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  if (req.headers['x-admin-token']) {
    return String(req.headers['x-admin-token']).trim();
  }
  return null;
}

function isAdminAuthenticated(req) {
  const token = getAdminToken(req);
  if (!token) return false;
  const expiresAt = adminSessions.get(token);
  if (!expiresAt) return false;
  if (Date.now() > expiresAt) {
    adminSessions.delete(token);
    return false;
  }
  return true;
}

function createAdminSession() {
  // Clean expired sessions opportunistically
  const now = Date.now();
  for (const [t, exp] of adminSessions.entries()) {
    if (now > exp) adminSessions.delete(t);
  }
  const token = crypto.randomBytes(24).toString('hex');
  adminSessions.set(token, now + SESSION_TTL_MS);
  return token;
}

function serveStatic(req, res, pathname) {
  let relPath = pathname === '/' ? '/index.html' : pathname;
  try {
    relPath = decodeURIComponent(relPath);
  } catch (_) {
    return sendError(res, 400, 'Bad URL encoding.');
  }
  const resolved = path.normalize(path.join(PUBLIC_DIR, relPath));
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
    return sendError(res, 403, 'Forbidden.');
  }
  let filePath = resolved;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA fallback for non-API routes without file extension
    if (!path.extname(relPath)) {
      filePath = path.join(PUBLIC_DIR, 'index.html');
    } else {
      return sendError(res, 404, 'Not found.');
    }
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300'
  });
  fs.createReadStream(filePath).pipe(res);
}

function publicQueueSummary() {
  const s = getQueueStats();
  return {
    pending: s.pending,
    printing: s.printing,
    ready: s.ready,
    today: s.today
  };
}

async function handleApi(req, res, url) {
  const { pathname, searchParams } = url;
  const method = req.method;

  // Server-Sent Events for live updates
  if (method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, time: new Date().toISOString() })}\n\n`);
    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch (_) {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 25000);
    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
    return;
  }

  // Public shop settings + pricing + queue counts
  if (method === 'GET' && pathname === '/api/config') {
    return sendJson(res, 200, {
      pricing: getSettings(),
      queue: publicQueueSummary()
    });
  }

  // Cost calculation preview endpoint
  if (method === 'POST' && pathname === '/api/calculate') {
    const body = await readJsonBody(req);
    const pricing = getSettings();
    let pages = Number(body.pages) || 1;
    if (body.page_range && String(body.page_range).trim()) {
      const parsed = parsePageRange(String(body.page_range), body.pdf_total_pages ? Number(body.pdf_total_pages) : null);
      if (parsed && parsed.error) return sendError(res, 400, parsed.error);
      if (parsed && parsed.count) pages = parsed.count;
    }
    const cost = calculateCost({ ...body, pages }, pricing);
    return sendJson(res, 200, cost);
  }

  // Student orders lookup by roll number
  if (method === 'GET' && pathname === '/api/orders') {
    const rollNo = searchParams.get('roll_no');
    if (!rollNo || !rollNo.trim()) {
      return sendError(res, 400, 'Please provide a roll_no query parameter.');
    }
    return sendJson(res, 200, { orders: getOrdersByRollNo(rollNo) });
  }

  // Create new print order (multipart/form-data with PDF upload)
  if (method === 'POST' && pathname === '/api/orders') {
    const contentType = req.headers['content-type'] || '';
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      return sendError(res, 400, 'Expected multipart/form-data with a PDF file upload.');
    }

    const raw = await readRawBody(req, MAX_UPLOAD_BYTES + 2 * 1024 * 1024);
    const { fields, files } = parseMultipart(raw, contentType);

    const studentName = String(fields.student_name || '').trim().slice(0, 100);
    const rollNo = String(fields.roll_no || '').trim().toUpperCase().slice(0, 40);
    const contact = String(fields.contact || '').trim().slice(0, 80);
    const notes = String(fields.notes || '').trim().slice(0, 300);

    if (!studentName || studentName.length < 2) {
      return sendError(res, 400, 'Please enter your full name.');
    }
    if (!rollNo || rollNo.length < 2) {
      return sendError(res, 400, 'Please enter your Roll Number / Student ID.');
    }

    const pdfFile = files.pdf;
    if (!pdfFile || !pdfFile.data || pdfFile.data.length === 0) {
      return sendError(res, 400, 'Please upload a PDF document.');
    }
    if (pdfFile.data.length > MAX_UPLOAD_BYTES) {
      return sendError(res, 413, 'PDF file must be 25 MB or smaller.');
    }
    const cleanFilename = sanitizeFilename(pdfFile.filename);
    if (!cleanFilename.toLowerCase().endsWith('.pdf')) {
      return sendError(res, 400, 'Only PDF (.pdf) documents are accepted.');
    }
    const magic = pdfFile.data.subarray(0, 5).toString('ascii');
    if (magic !== '%PDF-') {
      return sendError(res, 400, 'The uploaded file is not a valid PDF document.');
    }

    const settings = getSettings();
    if (settings.shop_status === 'closed') {
      return sendError(res, 409, 'The print shop is currently closed for new orders. Please check back later.');
    }

    const detectedPages = detectPdfPages(pdfFile.data);
    const pageRangeRaw = String(fields.page_range || '').trim();
    let pages = Math.floor(Number(fields.pages) || 0);
    let normalizedRange = '';

    if (pageRangeRaw) {
      const parsed = parsePageRange(pageRangeRaw, detectedPages || null);
      if (parsed && parsed.error) return sendError(res, 400, parsed.error);
      if (parsed && parsed.count) {
        pages = parsed.count;
        normalizedRange = parsed.normalized;
      }
    }
    if (!pages || pages < 1 || pages > 5000) {
      pages = detectedPages || 0;
    }
    if (!pages || pages < 1 || pages > 5000) {
      return sendError(res, 400, 'Please specify a valid number of pages (1 to 5000).');
    }

    const copies = Math.floor(Number(fields.copies) || 1);
    if (copies < 1 || copies > 500) {
      return sendError(res, 400, 'Copies must be between 1 and 500.');
    }

    const colorMode = fields.color_mode === 'color' ? 'color' : 'bw';
    const sides = fields.sides === 'double' ? 'double' : 'single';
    const paperSize = ['A4', 'A3', 'Letter'].includes(fields.paper_size) ? fields.paper_size : 'A4';
    const binding = ['none', 'staple', 'spiral'].includes(fields.binding) ? fields.binding : 'none';
    const priority = fields.priority === '1' || fields.priority === 'true' || fields.priority === 'on';

    const storedFilename = `${crypto.randomUUID()}.pdf`;
    fs.writeFileSync(path.join(UPLOADS_DIR, storedFilename), pdfFile.data);

    const order = createOrder({
      student_name: studentName,
      roll_no: rollNo,
      contact,
      original_filename: cleanFilename,
      stored_filename: storedFilename,
      file_size: pdfFile.data.length,
      pdf_total_pages: detectedPages,
      page_range: normalizedRange,
      pages,
      copies,
      color_mode: colorMode,
      sides,
      paper_size: paperSize,
      binding,
      priority,
      notes
    });

    broadcast('order_created', { order, queue: publicQueueSummary() });
    return sendJson(res, 201, { order });
  }

  // Order PDF preview/download
  const pdfMatch = pathname.match(/^\/api\/orders\/([^/]+)\/pdf$/);
  if (method === 'GET' && pdfMatch) {
    const token = decodeURIComponent(pdfMatch[1]);
    const rawOrder = getOrderRawByToken(token);
    if (!rawOrder) return sendError(res, 404, 'Order not found.');
    const safeName = path.basename(rawOrder.stored_filename);
    const fullPath = path.join(UPLOADS_DIR, safeName);
    if (!fullPath.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(fullPath)) {
      return sendError(res, 404, 'PDF file not found on server.');
    }
    const stat = fs.statSync(fullPath);
    const disposition = searchParams.get('download') === '1' ? 'attachment' : 'inline';
    const downloadName = sanitizeFilename(rawOrder.original_filename);
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Length': stat.size,
      'Content-Disposition': `${disposition}; filename="${downloadName}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=60'
    });
    fs.createReadStream(fullPath).pipe(res);
    return;
  }

  // Student cancel own pending order
  const cancelMatch = pathname.match(/^\/api\/orders\/([^/]+)\/cancel$/);
  if (method === 'POST' && cancelMatch) {
    const token = decodeURIComponent(cancelMatch[1]);
    const body = await readJsonBody(req);
    const existing = getOrderRawByToken(token);
    if (!existing) return sendError(res, 404, 'Order not found.');
    if (existing.status !== 'pending') {
      return sendError(res, 409, 'Only pending orders can be cancelled by students.');
    }
    const rollCheck = String(body.roll_no || '').trim().toUpperCase();
    if (!rollCheck || rollCheck !== existing.roll_no.toUpperCase()) {
      return sendError(res, 403, 'Roll Number does not match this order.');
    }
    const updated = updateOrder(existing.token, {
      status: 'cancelled',
      shop_note: existing.shop_note || 'Cancelled by student.'
    });
    broadcast('order_updated', { order: updated, queue: publicQueueSummary() });
    return sendJson(res, 200, { order: updated });
  }

  // Single order public tracking lookup
  const orderMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
  if (method === 'GET' && orderMatch) {
    const token = decodeURIComponent(orderMatch[1]);
    const order = getOrderByToken(token);
    if (!order) return sendError(res, 404, `No order found with token "${token}".`);
    return sendJson(res, 200, { order });
  }

  // --- ADMIN AUTH ---
  if (method === 'POST' && pathname === '/api/admin/login') {
    const body = await readJsonBody(req);
    const pin = String(body.pin || '').trim();
    if (!pin) return sendError(res, 400, 'Please enter the shop owner PIN.');
    if (!verifyPin(pin, getAdminPinHash())) {
      return sendError(res, 401, 'Incorrect PIN. Please try again.');
    }
    const sessionToken = createAdminSession();
    return sendJson(res, 200, { token: sessionToken });
  }

  if (method === 'POST' && pathname === '/api/admin/logout') {
    const token = getAdminToken(req);
    if (token) adminSessions.delete(token);
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'GET' && pathname === '/api/admin/me') {
    return sendJson(res, 200, { authenticated: isAdminAuthenticated(req) });
  }

  // Protected admin endpoints below
  if (pathname.startsWith('/api/admin/')) {
    if (!isAdminAuthenticated(req)) {
      return sendError(res, 401, 'Admin authentication required.');
    }

    if (method === 'GET' && pathname === '/api/admin/orders') {
      const status = searchParams.get('status') || 'all';
      const search = searchParams.get('search') || '';
      return sendJson(res, 200, {
        orders: listOrders({ status, search }),
        stats: getQueueStats()
      });
    }

    const adminOrderMatch = pathname.match(/^\/api\/admin\/orders\/([^/]+)$/);
    if (adminOrderMatch) {
      const token = decodeURIComponent(adminOrderMatch[1]);
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        const validStatuses = ['pending', 'printing', 'ready', 'collected', 'cancelled'];
        if (body.status && !validStatuses.includes(body.status)) {
          return sendError(res, 400, 'Invalid order status.');
        }
        const updated = updateOrder(token, {
          status: body.status,
          shop_note: body.shop_note
        });
        if (!updated) return sendError(res, 404, 'Order not found.');
        broadcast('order_updated', { order: updated, queue: publicQueueSummary() });
        return sendJson(res, 200, { order: updated, stats: getQueueStats() });
      }

      if (method === 'DELETE') {
        const deleted = deleteOrder(token);
        if (!deleted) return sendError(res, 404, 'Order not found.');
        broadcast('order_deleted', { token, queue: publicQueueSummary() });
        return sendJson(res, 200, { ok: true, stats: getQueueStats() });
      }
    }

    if (method === 'PUT' && pathname === '/api/admin/settings') {
      const body = await readJsonBody(req);
      const numericKeys = [
        'bw_single', 'bw_double', 'color_single', 'color_double',
        'a3_multiplier', 'letter_multiplier', 'binding_staple',
        'binding_spiral', 'priority_fee'
      ];
      const updates = {};
      for (const k of numericKeys) {
        if (body[k] !== undefined) {
          const val = Number(body[k]);
          if (!Number.isFinite(val) || val < 0 || val > 5000) {
            return sendError(res, 400, `Invalid value for ${k}.`);
          }
          updates[k] = val;
        }
      }
      if (body.shop_status !== undefined) {
        if (!['open', 'busy', 'closed'].includes(body.shop_status)) {
          return sendError(res, 400, 'Invalid shop status.');
        }
        updates.shop_status = body.shop_status;
      }
      for (const textKey of ['shop_name', 'shop_location', 'shop_hours', 'shop_phone', 'currency']) {
        if (body[textKey] !== undefined) {
          updates[textKey] = String(body[textKey]).trim().slice(0, 120);
        }
      }
      const next = updateSettings(updates);
      broadcast('settings_updated', { pricing: next });
      return sendJson(res, 200, { pricing: next });
    }

    if (method === 'POST' && pathname === '/api/admin/pin') {
      const body = await readJsonBody(req);
      const currentPin = String(body.current_pin || '').trim();
      const newPin = String(body.new_pin || '').trim();
      if (!verifyPin(currentPin, getAdminPinHash())) {
        return sendError(res, 401, 'Current PIN is incorrect.');
      }
      if (newPin.length < 4 || newPin.length > 16) {
        return sendError(res, 400, 'New PIN must be between 4 and 16 characters.');
      }
      setAdminPin(newPin);
      return sendJson(res, 200, { ok: true });
    }
  }

  return sendError(res, 404, 'API endpoint not found.');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res, url.pathname);
    } else {
      sendError(res, 405, 'Method not allowed.');
    }
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    const message = status >= 500 ? 'Internal server error.' : err.message;
    if (status >= 500) console.error('[server error]', err);
    if (!res.headersSent) {
      sendError(res, status, message);
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n  SMART XEROX - Online Print Booking System`);
  console.log(`  Server running at: http://${HOST}:${PORT}`);
  console.log(`  Default Shop Owner PIN: ${process.env.ADMIN_PIN || '1234'}\n`);
});
