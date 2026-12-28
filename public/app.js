(() => {
  'use strict';

  const RECENT_TOKENS_KEY = 'smart_xerox_recent_tokens_v1';
  const ADMIN_TOKEN_KEY = 'smart_xerox_admin_token_v1';

  const state = {
    view: 'book',
    adminTab: 'queue',
    pricing: {
      bw_single: 2,
      bw_double: 3,
      color_single: 10,
      color_double: 18,
      a3_multiplier: 2,
      letter_multiplier: 1,
      binding_staple: 5,
      binding_spiral: 35,
      priority_fee: 15,
      shop_name: 'SMART XEROX Campus Print Hub',
      shop_location: 'Ground Floor, Academic Block B',
      shop_hours: 'Mon–Sat, 8:30 AM – 6:30 PM',
      shop_phone: '+91 98765 43210',
      shop_status: 'open',
      currency: '₹'
    },
    queue: { pending: 0, printing: 0, ready: 0, today: 0 },
    selectedFile: null,
    localObjectUrl: null,
    detectedPages: null,
    trackedToken: null,
    adminToken: sessionStorage.getItem(ADMIN_TOKEN_KEY) || null,
    adminFilter: 'all',
    adminSearch: '',
    adminOrders: [],
    adminStats: null,
    searchTimer: null,
    eventSource: null
  };

  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function money(n, cur = state.pricing.currency || '₹') {
    const num = Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
    return `${cur}${num.toFixed(2)}`;
  }

  function moneyShort(n, cur = state.pricing.currency || '₹') {
    const num = Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
    return `${cur}${Number.isInteger(num) ? num : num.toFixed(2)}`;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
    });
  }

  function statusLabel(status) {
    switch (status) {
      case 'pending': return 'Order Received';
      case 'printing': return 'Printing';
      case 'ready': return 'Ready for Collection';
      case 'collected': return 'Collected';
      case 'cancelled': return 'Cancelled';
      default: return status;
    }
  }

  function bindingLabel(b) {
    if (b === 'spiral') return 'Spiral Binding';
    if (b === 'staple') return 'Stapled';
    return 'None';
  }

  function showToast(msg, type = 'default') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    $('toastStack').appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 3400);
  }

  function showAlert(id, msg) {
    const el = $(id);
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
    } else {
      el.textContent = msg;
      el.classList.remove('hidden');
    }
  }

  // ---- Navigation ----
  function switchView(view, updateHash = true) {
    state.view = view;
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      const active = btn.dataset.view === view;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.view').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `view-${view}`);
    });
    if (updateHash) {
      if (view === 'track' && state.trackedToken) {
        history.replaceState(null, '', `#track=${encodeURIComponent(state.trackedToken)}`);
      } else {
        history.replaceState(null, '', `#${view}`);
      }
    }
    if (view === 'track') {
      renderRecentTokens();
    } else if (view === 'admin') {
      checkAdminState();
    }
  }

  function handleInitialHash() {
    const h = (window.location.hash || '#book').slice(1);
    if (h.startsWith('track=')) {
      const token = decodeURIComponent(h.slice(6));
      switchView('track', false);
      $('trackQuery').value = token;
      lookupOrder(token);
    } else if (h === 'track' || h === 'admin' || h === 'book') {
      switchView(h, false);
    } else {
      switchView('book', false);
    }
  }

  // ---- Shop Config & Queue ----
  async function loadConfig() {
    try {
      const res = await fetch('/api/config');
      if (!res.ok) return;
      const data = await res.json();
      if (data.pricing) applyPricingUI(data.pricing);
      if (data.queue) applyQueueUI(data.queue);
    } catch (_) { /* ignore transient error */ }
  }

  function applyPricingUI(p) {
    state.pricing = { ...state.pricing, ...p };
    const cur = state.pricing.currency || '₹';

    $('headerShopSubtitle').textContent = state.pricing.shop_name.replace(/^SMART XEROX\s*[–-]?\s*/i, '') || 'Campus Print Hub';
    $('heroShopInfo').textContent = `${state.pricing.shop_location} • ${state.pricing.shop_hours} • ${state.pricing.shop_phone}`;
    $('footerInfo').textContent = `${state.pricing.shop_location} • ${state.pricing.shop_hours}`;

    const pill = $('shopStatusPill');
    pill.classList.remove('busy', 'closed');
    if (state.pricing.shop_status === 'busy') {
      pill.classList.add('busy');
      $('shopStatusText').textContent = 'Busy Queue';
      showAlert('shopClosedBanner', 'High print volume right now. Orders are still accepted — expect slightly longer turnaround.');
    } else if (state.pricing.shop_status === 'closed') {
      pill.classList.add('closed');
      $('shopStatusText').textContent = 'Closed';
      showAlert('shopClosedBanner', 'The print shop is currently closed and paused for new orders. You can still track existing tokens.');
    } else {
      $('shopStatusText').textContent = 'Open';
      showAlert('shopClosedBanner', '');
    }

    $('submitOrderBtn').disabled = state.pricing.shop_status === 'closed';

    $('rateLabelBw').textContent = `${moneyShort(p.bw_single, cur)}/page single • ${moneyShort(p.bw_double, cur)}/sheet duplex`;
    $('rateLabelColor').textContent = `${moneyShort(p.color_single, cur)}/page single • ${moneyShort(p.color_double, cur)}/sheet duplex`;
    $('rateLabelStaple').textContent = `+${moneyShort(p.binding_staple, cur)} / copy`;
    $('rateLabelSpiral').textContent = `+${moneyShort(p.binding_spiral, cur)} / copy`;
    $('rateLabelPriority').textContent = `Move to front of queue (+${moneyShort(p.priority_fee, cur)} flat fee)`;

    $('miniRateTable').innerHTML = `
      <span>B&amp;W Single / Duplex</span><strong>${esc(moneyShort(p.bw_single, cur))} / ${esc(moneyShort(p.bw_double, cur))}</strong>
      <span>Colour Single / Duplex</span><strong>${esc(moneyShort(p.color_single, cur))} / ${esc(moneyShort(p.color_double, cur))}</strong>
      <span>Staple / Spiral Binding</span><strong>${esc(moneyShort(p.binding_staple, cur))} / ${esc(moneyShort(p.binding_spiral, cur))}</strong>
      <span>A3 Multiplier</span><strong>${esc(p.a3_multiplier)}×</strong>
      <span>Priority Express</span><strong>+${esc(moneyShort(p.priority_fee, cur))}</strong>
    `;

    updateCostSummary();
    populateSettingsForm();
  }

  function applyQueueUI(q) {
    state.queue = q;
    $('qcPending').textContent = q.pending ?? 0;
    $('qcPrinting').textContent = q.printing ?? 0;
    $('qcReady').textContent = q.ready ?? 0;
  }

  // ---- Page Range Parsing (Client Mirror) ----
  function parsePageRange(rangeStr, maxPages) {
    if (!rangeStr || !rangeStr.trim()) return null;
    const pages = new Set();
    const parts = rangeStr.trim().split(',');
    for (const raw of parts) {
      const part = raw.trim();
      if (!part) return { error: 'Invalid empty segment in page range.' };
      if (/^\d+$/.test(part)) {
        const n = Number(part);
        if (n < 1) return { error: 'Pages must start at 1.' };
        if (maxPages && n > maxPages) return { error: `Page ${n} exceeds ${maxPages} pages.` };
        pages.add(n);
      } else if (/^\d+\s*-\s*\d+$/.test(part)) {
        const [a, b] = part.split('-').map((x) => Number(x.trim()));
        if (a < 1 || b < 1 || b < a) return { error: `Invalid range "${part}".` };
        if (maxPages && b > maxPages) return { error: `Range "${part}" exceeds ${maxPages} pages.` };
        if (b - a > 5000) return { error: 'Range is too large.' };
        for (let i = a; i <= b; i++) pages.add(i);
      } else {
        return { error: `Invalid token "${part}". Example: 1-5, 8.` };
      }
    }
    return { count: pages.size };
  }

  // ---- Live Cost Calculator (Matches pricing.js) ----
  function updateCostSummary() {
    const p = state.pricing;
    const cur = p.currency || '₹';

    const rangeRaw = $('pageRangeInput').value.trim();
    const rangeHelp = $('pageRangeHelp');
    let pages = Math.max(1, Math.min(5000, Math.floor(Number($('pagesInput').value) || 1)));

    if (rangeRaw) {
      const parsed = parsePageRange(rangeRaw, state.detectedPages || null);
      if (parsed && parsed.error) {
        rangeHelp.textContent = parsed.error;
        rangeHelp.style.color = 'var(--danger)';
      } else if (parsed && parsed.count) {
        pages = parsed.count;
        rangeHelp.textContent = `${parsed.count} page(s) selected from range`;
        rangeHelp.style.color = 'var(--success)';
      }
    } else {
      rangeHelp.textContent = 'Leave blank to print all pages above';
      rangeHelp.style.color = '';
    }

    const copies = Math.max(1, Math.min(500, Math.floor(Number($('copiesInput').value) || 1)));
    const colorMode = document.querySelector('input[name="color_mode"]:checked')?.value || 'bw';
    const sides = document.querySelector('input[name="sides"]:checked')?.value || 'single';
    const paperSize = $('paperSizeSelect').value || 'A4';
    const binding = document.querySelector('input[name="binding"]:checked')?.value || 'none';
    const priority = $('priorityInput').checked;

    const mult = paperSize === 'A3' ? Number(p.a3_multiplier) || 2 : paperSize === 'Letter' ? Number(p.letter_multiplier) || 1 : 1;
    let sheetsPerCopy;
    let printPerCopy;
    let rateLabel;

    if (sides === 'double') {
      const dbl = Math.floor(pages / 2);
      const odd = pages % 2;
      sheetsPerCopy = dbl + odd;
      const dblRate = Number(colorMode === 'color' ? p.color_double : p.bw_double) * mult;
      const sglRate = Number(colorMode === 'color' ? p.color_single : p.bw_single) * mult;
      printPerCopy = dbl * dblRate + odd * sglRate;
      rateLabel = `${moneyShort(dblRate, cur)}/sheet (duplex)`;
    } else {
      sheetsPerCopy = pages;
      const sglRate = Number(colorMode === 'color' ? p.color_single : p.bw_single) * mult;
      printPerCopy = pages * sglRate;
      rateLabel = `${moneyShort(sglRate, cur)}/page`;
    }

    const printSubtotal = printPerCopy * copies;
    const bindingFee = (binding === 'spiral' ? Number(p.binding_spiral) : binding === 'staple' ? Number(p.binding_staple) : 0) * copies;
    const priorityFee = priority ? Number(p.priority_fee) : 0;
    const total = printSubtotal + bindingFee + priorityFee;
    const totalSheets = sheetsPerCopy * copies;

    $('sumFile').textContent = state.selectedFile ? state.selectedFile.name : 'No PDF selected';
    $('sumPagesCopies').textContent = `${pages} × ${copies}`;
    $('sumSheets').textContent = `${totalSheets} ${totalSheets === 1 ? 'sheet' : 'sheets'}`;
    $('sumMode').textContent = `${colorMode === 'color' ? 'Colour' : 'B&W'} • ${sides === 'double' ? 'Duplex' : 'Single'}`;
    $('sumFinish').textContent = `${paperSize} • ${bindingLabel(binding)}`;
    $('sumRate').textContent = rateLabel;
    $('sumPrintSubtotal').textContent = money(printSubtotal, cur);

    $('sumBindingRow').classList.toggle('hidden', bindingFee <= 0);
    $('sumBindingFee').textContent = money(bindingFee, cur);
    $('sumPriorityRow').classList.toggle('hidden', priorityFee <= 0);
    $('sumPriorityFee').textContent = money(priorityFee, cur);
    $('sumTotal').textContent = money(total, cur);
  }

  // ---- PDF Selection & Page Auto-Detection ----
  async function detectClientPdfPages(file) {
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const header = String.fromCharCode(...buf.subarray(0, 5));
      if (header !== '%PDF-') return { valid: false, pages: null };

      // Decode as latin1 efficiently in chunks
      const decoder = new TextDecoder('latin1');
      const text = decoder.decode(buf);
      const pagesObjRegex = /\/Type\s*\/Pages\b[\s\S]{0,600}?\/Count\s+(\d+)/g;
      let maxCount = 0;
      let m;
      while ((m = pagesObjRegex.exec(text)) !== null) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > maxCount && n <= 10000) maxCount = n;
      }
      if (maxCount > 0) return { valid: true, pages: maxCount };

      const matches = text.match(/\/Type\s*\/Page(?![sA-Za-z])/g);
      return { valid: true, pages: matches && matches.length ? matches.length : null };
    } catch (_) {
      return { valid: true, pages: null };
    }
  }

  async function handleSelectedFile(file) {
    showAlert('bookingError', '');
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.pdf')) {
      showAlert('bookingError', 'Please choose a PDF (.pdf) file.');
      return;
    }
    if (file.size > 25 * 1024 * 1024) {
      showAlert('bookingError', 'PDF file must be 25 MB or smaller.');
      return;
    }

    const check = await detectClientPdfPages(file);
    if (!check.valid) {
      showAlert('bookingError', 'This file does not appear to be a valid PDF document.');
      return;
    }

    if (state.localObjectUrl) URL.revokeObjectURL(state.localObjectUrl);
    state.selectedFile = file;
    state.localObjectUrl = URL.createObjectURL(file);
    state.detectedPages = check.pages;

    $('dropzone').classList.add('has-file');
    $('dropzoneEmpty').classList.add('hidden');
    $('dropzoneFile').classList.remove('hidden');
    $('selectedFileName').textContent = file.name;
    $('selectedFileMeta').textContent = `${formatBytes(file.size)}${check.pages ? ` • ${check.pages} page(s) detected` : ''}`;

    const note = $('pdfDetectNote');
    if (check.pages) {
      $('pagesInput').value = check.pages;
      note.textContent = `✓ Detected ${check.pages} page(s) in your PDF. You can adjust this or enter a specific range below.`;
      note.style.color = 'var(--success)';
      note.classList.remove('hidden');
    } else {
      note.textContent = 'PDF uploaded. Please confirm the number of pages below.';
      note.style.color = 'var(--warning)';
      note.classList.remove('hidden');
    }

    updateCostSummary();
  }

  function clearSelectedFile() {
    if (state.localObjectUrl) {
      URL.revokeObjectURL(state.localObjectUrl);
      state.localObjectUrl = null;
    }
    state.selectedFile = null;
    state.detectedPages = null;
    $('pdfInput').value = '';
    $('dropzone').classList.remove('has-file');
    $('dropzoneEmpty').classList.remove('hidden');
    $('dropzoneFile').classList.add('hidden');
    $('pdfDetectNote').classList.add('hidden');
    updateCostSummary();
  }

  // ---- Pseudo-Barcode SVG (pure visual receipt stamp) ----
  function renderBarcodeSvg(svgEl, text) {
    let seed = 0;
    for (let i = 0; i < text.length; i++) {
      seed = ((seed << 5) - seed + text.charCodeAt(i)) | 0;
    }
    const bars = [];
    let x = 6;
    for (let i = 0; i < 48; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const w = (seed % 3) + 1.5;
      const gap = ((seed >> 4) % 3) + 1.5;
      if (x + w > 254) break;
      bars.push(`<rect x="${x.toFixed(1)}" y="2" width="${w.toFixed(1)}" height="38" fill="currentColor" />`);
      x += w + gap;
    }
    svgEl.innerHTML = bars.join('');
  }

  // ---- Recent Tokens (localStorage) ----
  function getRecentTokens() {
    try {
      const raw = JSON.parse(localStorage.getItem(RECENT_TOKENS_KEY) || '[]');
      return Array.isArray(raw) ? raw : [];
    } catch (_) {
      return [];
    }
  }

  function saveRecentToken(token) {
    const list = [token, ...getRecentTokens().filter((t) => t !== token)].slice(0, 8);
    localStorage.setItem(RECENT_TOKENS_KEY, JSON.stringify(list));
  }

  function renderRecentTokens() {
    const tokens = getRecentTokens();
    const wrap = $('recentTokensWrap');
    if (!tokens.length) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    $('recentTokensList').innerHTML = tokens
      .map((t) => `<button type="button" class="token-chip" data-token="${esc(t)}">${esc(t)}</button>`)
      .join('');
  }

  // ---- Submit Order ----
  async function handleOrderSubmit(e) {
    e.preventDefault();
    showAlert('bookingError', '');

    const studentName = $('studentName').value.trim();
    const rollNo = $('rollNo').value.trim();
    if (!studentName || studentName.length < 2) {
      return showAlert('bookingError', 'Please enter your full name.');
    }
    if (!rollNo || rollNo.length < 2) {
      return showAlert('bookingError', 'Please enter your Roll Number / Student ID.');
    }
    if (!state.selectedFile) {
      return showAlert('bookingError', 'Please upload a PDF document to print.');
    }

    const rangeRaw = $('pageRangeInput').value.trim();
    if (rangeRaw) {
      const parsed = parsePageRange(rangeRaw, state.detectedPages || null);
      if (parsed && parsed.error) {
        return showAlert('bookingError', parsed.error);
      }
    }

    const fd = new FormData();
    fd.append('student_name', studentName);
    fd.append('roll_no', rollNo);
    fd.append('contact', $('contact').value.trim());
    fd.append('pages', $('pagesInput').value);
    fd.append('page_range', rangeRaw);
    fd.append('copies', $('copiesInput').value);
    fd.append('color_mode', document.querySelector('input[name="color_mode"]:checked')?.value || 'bw');
    fd.append('sides', document.querySelector('input[name="sides"]:checked')?.value || 'single');
    fd.append('paper_size', $('paperSizeSelect').value);
    fd.append('binding', document.querySelector('input[name="binding"]:checked')?.value || 'none');
    fd.append('priority', $('priorityInput').checked ? '1' : '0');
    fd.append('notes', $('notesInput').value.trim());
    fd.append('pdf', state.selectedFile, state.selectedFile.name);

    const btn = $('submitOrderBtn');
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Uploading & Creating Token...';

    try {
      const res = await fetch('/api/orders', { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok) {
        showAlert('bookingError', data.error || 'Could not place order.');
        return;
      }
      const order = data.order;
      saveRecentToken(order.token);
      renderOrderConfirmation(order);
      showToast(`Order placed! Token: ${order.token}`, 'success');
    } catch (_) {
      showAlert('bookingError', 'Network error while submitting your order. Please try again.');
    } finally {
      btn.disabled = state.pricing.shop_status === 'closed';
      btn.textContent = originalText;
    }
  }

  function renderOrderConfirmation(order) {
    $('confirmToken').textContent = order.token;
    $('confirmBarcodeText').textContent = order.token;
    renderBarcodeSvg($('confirmBarcode'), order.token);

    $('confirmDetails').innerHTML = `
      <div class="tk-item"><span>Student</span><strong>${esc(order.student_name)} (${esc(order.roll_no)})</strong></div>
      <div class="tk-item"><span>Document</span><strong>${esc(order.original_filename)}</strong></div>
      <div class="tk-item"><span>Status</span><strong><span class="status-badge st-${esc(order.status)}">${esc(statusLabel(order.status))}</span></strong></div>
      <div class="tk-item"><span>Pages × Copies</span><strong class="mono">${order.pages} × ${order.copies}${order.page_range ? ` (${esc(order.page_range)})` : ''}</strong></div>
      <div class="tk-item"><span>Specifications</span><strong>${order.color_mode === 'color' ? 'Colour' : 'B&amp;W'} • ${order.sides === 'double' ? 'Duplex' : 'Single'} • ${esc(order.paper_size)}</strong></div>
      <div class="tk-item"><span>Binding</span><strong>${esc(bindingLabel(order.binding))}${order.priority ? ' • Priority' : ''}</strong></div>
      <div class="tk-item"><span>Total Payable</span><strong class="mono">${esc(money(order.total_cost))}</strong></div>
      <div class="tk-item"><span>Booked At</span><strong>${esc(formatTime(order.created_at))}</strong></div>
      <div class="tk-item"><span>Pickup Point</span><strong>${esc(state.pricing.shop_location)}</strong></div>
    `;

    $('btnTrackConfirmed').onclick = () => {
      $('trackQuery').value = order.token;
      switchView('track');
      lookupOrder(order.token);
    };
    $('btnCopyToken').onclick = async () => {
      try {
        await navigator.clipboard.writeText(order.token);
        showToast(`Copied ${order.token} to clipboard`, 'success');
      } catch (_) {
        showToast(`Token: ${order.token}`);
      }
    };

    $('bookingForm').classList.add('hidden');
    $('orderConfirmation').classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function resetBookingForm() {
    $('orderConfirmation').classList.add('hidden');
    $('bookingForm').classList.remove('hidden');
    clearSelectedFile();
    $('pageRangeInput').value = '';
    $('pagesInput').value = '1';
    $('copiesInput').value = '1';
    $('notesInput').value = '';
    $('priorityInput').checked = false;
    updateCostSummary();
  }

  // ---- Tracking View ----
  async function lookupOrder(rawQuery) {
    const query = String(rawQuery || '').trim();
    showAlert('trackError', '');
    $('trackResult').classList.add('hidden');
    $('trackRollResults').classList.add('hidden');
    if (!query) return;

    const looksLikeToken = /^sx-\d+$/i.test(query);
    if (looksLikeToken) {
      await fetchAndRenderSingleOrder(query.toUpperCase());
      return;
    }

    // Try exact token first, otherwise roll number search
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(query)}`);
      if (res.ok) {
        const data = await res.json();
        state.trackedToken = data.order.token;
        saveRecentToken(data.order.token);
        history.replaceState(null, '', `#track=${encodeURIComponent(data.order.token)}`);
        renderTrackedOrderCard(data.order);
        return;
      }
    } catch (_) { /* continue to roll no */ }

    try {
      const res = await fetch(`/api/orders?roll_no=${encodeURIComponent(query)}`);
      const data = await res.json();
      if (!res.ok) {
        return showAlert('trackError', data.error || 'Could not look up orders.');
      }
      if (!data.orders || !data.orders.length) {
        return showAlert('trackError', `No orders found matching "${query}". Check your token (e.g., SX-1001) or Roll Number.`);
      }
      if (data.orders.length === 1) {
        state.trackedToken = data.orders[0].token;
        renderTrackedOrderCard(data.orders[0]);
      } else {
        renderRollOrdersList(query, data.orders);
      }
    } catch (_) {
      showAlert('trackError', 'Network error while fetching order status.');
    }
  }

  async function fetchAndRenderSingleOrder(token) {
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(token)}`);
      const data = await res.json();
      if (!res.ok) {
        return showAlert('trackError', data.error || `Order "${token}" not found.`);
      }
      state.trackedToken = data.order.token;
      saveRecentToken(data.order.token);
      renderRecentTokens();
      history.replaceState(null, '', `#track=${encodeURIComponent(data.order.token)}`);
      renderTrackedOrderCard(data.order);
    } catch (_) {
      showAlert('trackError', 'Network error while checking order status.');
    }
  }

  function renderRollOrdersList(rollNo, orders) {
    const container = $('trackRollResults');
    container.innerHTML = `<h3 style="margin:0 0 6px;">Orders for <span class="mono">${esc(rollNo.toUpperCase())}</span> (${orders.length})</h3>` +
      orders.map((o) => `
        <div class="card roll-row" data-pick-token="${esc(o.token)}">
          <div>
            <strong class="mono">${esc(o.token)}</strong>
            <span style="margin-left:10px;font-weight:600;">${esc(o.original_filename)}</span>
            <div class="muted-sm">${o.pages} pg × ${o.copies} • ${o.color_mode === 'color' ? 'Colour' : 'B&amp;W'} • ${esc(formatTime(o.created_at))}</div>
          </div>
          <div style="display:flex;align-items:center;gap:12px;">
            <strong class="mono">${esc(money(o.total_cost))}</strong>
            <span class="status-badge st-${esc(o.status)}">${esc(statusLabel(o.status))}</span>
          </div>
        </div>
      `).join('');
    container.classList.remove('hidden');
  }

  function renderTrackedOrderCard(order) {
    const stages = ['pending', 'printing', 'ready', 'collected'];
    const stageTitles = ['Received', 'Printing', 'Ready', 'Collected'];
    const idx = stages.indexOf(order.status);

    const stepsHtml = order.status === 'cancelled'
      ? `<div class="alert alert-error" style="margin-bottom:18px;">This order has been cancelled.</div>`
      : `<div class="progress-steps">
          ${stages.map((st, i) => {
            const cls = idx > i ? 'done' : idx === i ? (st === 'collected' ? 'done' : 'current') : '';
            return `<div class="p-step ${cls}">
              <span class="p-dot">${idx > i || (idx === i && st === 'collected') ? '✓' : i + 1}</span>
              <strong>${stageTitles[i]}</strong>
            </div>`;
          }).join('')}
        </div>`;

    const readyBanner = order.status === 'ready'
      ? `<div class="alert alert-success" style="margin-bottom:16px;">Your printout is ready! Please show token <strong class="mono">${esc(order.token)}</strong> at ${esc(state.pricing.shop_location)}.</div>`
      : '';

    const noteBanner = order.shop_note
      ? `<div class="shop-note-banner"><strong>Message from Shop:</strong> ${esc(order.shop_note)}</div>`
      : '';

    const el = $('trackResult');
    el.innerHTML = `
      <div class="card">
        <div class="tracker-card-head">
          <div>
            <span class="muted-sm">PRINT TOKEN</span>
            <div class="tracker-token mono">${esc(order.token)} ${order.priority ? '<span class="tag-priority" style="vertical-align:middle;margin-left:6px;">Priority</span>' : ''}</div>
            <div class="muted-sm">Booked ${esc(formatTime(order.created_at))} • Updated ${esc(formatTime(order.updated_at))}</div>
          </div>
          <span class="status-badge st-${esc(order.status)}" style="font-size:0.86rem;padding:7px 14px;">${esc(statusLabel(order.status))}</span>
        </div>

        ${readyBanner}
        ${stepsHtml}
        ${noteBanner}

        <div class="ticket-grid" style="margin-top:8px;">
          <div class="tk-item"><span>Student</span><strong>${esc(order.student_name)} (${esc(order.roll_no)})</strong></div>
          <div class="tk-item"><span>PDF Document</span><strong>${esc(order.original_filename)}</strong></div>
          <div class="tk-item"><span>Total Payable</span><strong class="mono">${esc(money(order.total_cost))}</strong></div>
          <div class="tk-item"><span>Pages × Copies</span><strong class="mono">${order.pages} × ${order.copies}${order.page_range ? ` (${esc(order.page_range)})` : ''}</strong></div>
          <div class="tk-item"><span>Print Mode</span><strong>${order.color_mode === 'color' ? 'Colour' : 'Black &amp; White'} • ${order.sides === 'double' ? 'Double-Sided' : 'Single-Sided'}</strong></div>
          <div class="tk-item"><span>Paper &amp; Binding</span><strong>${esc(order.paper_size)} • ${esc(bindingLabel(order.binding))}</strong></div>
        </div>

        <div class="ticket-actions" style="margin-top:20px;">
          <button type="button" class="btn btn-secondary btn-sm" id="trackPreviewPdf">Preview PDF</button>
          <a href="${esc(order.pdf_url)}?download=1" class="btn btn-secondary btn-sm" download>Download PDF</a>
          <button type="button" class="btn btn-ghost btn-sm" id="trackRefreshBtn">Refresh Status</button>
          ${order.status === 'pending' ? `<button type="button" class="btn btn-danger-ghost btn-sm" id="trackCancelBtn">Cancel Order</button>` : ''}
        </div>
      </div>
    `;

    el.classList.remove('hidden');

    $('trackPreviewPdf').onclick = () => openPdfModal(order.pdf_url, order.original_filename, `${order.token} • ${order.student_name}`);
    $('trackRefreshBtn').onclick = () => fetchAndRenderSingleOrder(order.token);
    if ($('trackCancelBtn')) {
      $('trackCancelBtn').onclick = async () => {
        if (!confirm(`Cancel order ${order.token}?`)) return;
        try {
          const res = await fetch(`/api/orders/${encodeURIComponent(order.token)}/cancel`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ roll_no: order.roll_no })
          });
          const data = await res.json();
          if (!res.ok) return showToast(data.error || 'Could not cancel order.', 'error');
          renderTrackedOrderCard(data.order);
          showToast(`Order ${order.token} cancelled.`);
        } catch (_) {
          showToast('Network error while cancelling.', 'error');
        }
      };
    }
  }

  // ---- PDF Preview Modal ----
  function openPdfModal(url, title, subtitle = '') {
    $('pdfModalTitle').textContent = title || 'Document Preview';
    $('pdfModalSub').textContent = subtitle;
    $('pdfModalFrame').src = url;
    $('pdfModalDownload').href = url.startsWith('blob:') ? url : `${url}?download=1`;
    $('pdfModalDownload').download = title || 'document.pdf';
    $('pdfModalNewTab').href = url;
    $('pdfModal').classList.remove('hidden');
  }

  function closePdfModal() {
    $('pdfModal').classList.add('hidden');
    $('pdfModalFrame').src = 'about:blank';
  }

  // ---- Admin Auth & Dashboard ----
  function adminHeaders(extra = {}) {
    return {
      ...extra,
      Authorization: `Bearer ${state.adminToken || ''}`
    };
  }

  async function checkAdminState() {
    if (!state.adminToken) {
      $('adminLoginWrap').classList.remove('hidden');
      $('adminDashboardWrap').classList.add('hidden');
      return;
    }
    try {
      const res = await fetch('/api/admin/me', { headers: adminHeaders() });
      const data = await res.json();
      if (data.authenticated) {
        $('adminLoginWrap').classList.add('hidden');
        $('adminDashboardWrap').classList.remove('hidden');
        loadAdminOrders();
        populateSettingsForm();
      } else {
        logoutAdminLocal();
      }
    } catch (_) {
      /* keep current view */
    }
  }

  function logoutAdminLocal() {
    state.adminToken = null;
    sessionStorage.removeItem(ADMIN_TOKEN_KEY);
    $('adminLoginWrap').classList.remove('hidden');
    $('adminDashboardWrap').classList.add('hidden');
  }

  async function handleAdminLogin(e) {
    e.preventDefault();
    showAlert('adminLoginError', '');
    const pin = $('adminPinInput').value.trim();
    if (!pin) return;
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin })
      });
      const data = await res.json();
      if (!res.ok) {
        return showAlert('adminLoginError', data.error || 'Login failed.');
      }
      state.adminToken = data.token;
      sessionStorage.setItem(ADMIN_TOKEN_KEY, data.token);
      $('adminPinInput').value = '';
      $('adminLoginWrap').classList.add('hidden');
      $('adminDashboardWrap').classList.remove('hidden');
      loadAdminOrders();
      populateSettingsForm();
      showToast('Shop Owner Dashboard unlocked', 'success');
    } catch (_) {
      showAlert('adminLoginError', 'Network error. Please try again.');
    }
  }

  async function loadAdminOrders() {
    if (!state.adminToken) return;
    const params = new URLSearchParams({
      status: state.adminFilter,
      search: state.adminSearch
    });
    try {
      const res = await fetch(`/api/admin/orders?${params}`, { headers: adminHeaders() });
      if (res.status === 401) return logoutAdminLocal();
      const data = await res.json();
      state.adminOrders = data.orders || [];
      state.adminStats = data.stats || null;
      renderAdminStats();
      renderAdminOrders();
    } catch (_) {
      showToast('Failed to load orders', 'error');
    }
  }

  function renderAdminStats() {
    const s = state.adminStats;
    if (!s) return;
    $('kpiToday').textContent = s.today ?? 0;
    $('kpiPending').textContent = s.pending ?? 0;
    $('kpiPrinting').textContent = s.printing ?? 0;
    $('kpiReady').textContent = s.ready ?? 0;
    $('kpiRevenue').textContent = moneyShort(s.estimated_revenue ?? 0);

    $('cntAll').textContent = s.total ?? 0;
    $('cntPending').textContent = s.pending ?? 0;
    $('cntPrinting').textContent = s.printing ?? 0;
    $('cntReady').textContent = s.ready ?? 0;
    $('cntCollected').textContent = s.collected ?? 0;
    $('cntCancelled').textContent = s.cancelled ?? 0;
  }

  function nextActionButton(order) {
    if (order.status === 'pending') {
      return `<button type="button" class="btn btn-primary btn-sm" data-quick-status="printing" data-token="${esc(order.token)}">Start Printing</button>`;
    }
    if (order.status === 'printing') {
      return `<button type="button" class="btn btn-success btn-sm" data-quick-status="ready" data-token="${esc(order.token)}">Mark Ready</button>`;
    }
    if (order.status === 'ready') {
      return `<button type="button" class="btn btn-secondary btn-sm" data-quick-status="collected" data-token="${esc(order.token)}">Mark Collected</button>`;
    }
    return '';
  }

  function renderAdminOrders() {
    const list = $('adminOrdersList');
    const empty = $('adminEmptyState');
    if (!state.adminOrders.length) {
      list.innerHTML = '';
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');
    list.innerHTML = state.adminOrders.map((o) => `
      <article class="card order-card oc-${esc(o.status)}">
        <div class="oc-top">
          <div>
            <div class="oc-id-block">
              <span class="oc-token mono">${esc(o.token)}</span>
              <span class="status-badge st-${esc(o.status)}">${esc(statusLabel(o.status))}</span>
              ${o.priority ? '<span class="tag-priority">Priority</span>' : ''}
            </div>
            <div class="oc-student">${esc(o.student_name)} <span class="muted mono" style="font-weight:500;">(${esc(o.roll_no)})</span></div>
            <div class="oc-meta">
              ${o.contact ? `${esc(o.contact)} • ` : ''}Ordered ${esc(formatTime(o.created_at))} • Updated ${esc(formatTime(o.updated_at))}
            </div>
          </div>
          <div class="oc-cost mono">
            ${esc(money(o.total_cost))}
            <div class="muted-sm" style="font-family:Inter,sans-serif;font-weight:500;">${formatBytes(o.file_size)}</div>
          </div>
        </div>

        <div class="oc-specs">
          <span class="spec-pill file-pill" title="${esc(o.original_filename)}">PDF: ${esc(o.original_filename)}</span>
          <span class="spec-pill">${o.pages} pg${o.page_range ? ` (${esc(o.page_range)})` : ''} × ${o.copies} ${o.copies === 1 ? 'copy' : 'copies'}</span>
          <span class="spec-pill ${o.color_mode === 'color' ? 'color-pill' : ''}">${o.color_mode === 'color' ? 'Colour' : 'Black &amp; White'}</span>
          <span class="spec-pill">${o.sides === 'double' ? 'Double-Sided' : 'Single-Sided'}</span>
          <span class="spec-pill">${esc(o.paper_size)}</span>
          <span class="spec-pill">${esc(bindingLabel(o.binding))}</span>
        </div>

        ${o.notes ? `<div class="oc-notes"><strong>Student note:</strong> ${esc(o.notes)}</div>` : ''}

        <div class="oc-controls">
          <div class="oc-note-editor">
            <input type="text" placeholder="Add pickup note (e.g. Counter 2)..." value="${esc(o.shop_note || '')}" data-note-input="${esc(o.token)}" maxlength="300" />
            <button type="button" class="btn btn-secondary btn-sm" data-save-note="${esc(o.token)}">Save Note</button>
          </div>
          <div class="oc-action-btns">
            <button type="button" class="btn btn-secondary btn-sm" data-preview-pdf="${esc(o.pdf_url)}" data-pdf-name="${esc(o.original_filename)}" data-pdf-sub="${esc(o.token)} • ${esc(o.student_name)}">View PDF</button>
            <a href="${esc(o.pdf_url)}?download=1" class="btn btn-ghost btn-sm" download>Download</a>
            ${nextActionButton(o)}
            <select class="oc-status-select" aria-label="Change status for ${esc(o.token)}" data-status-select="${esc(o.token)}">
              <option value="pending" ${o.status === 'pending' ? 'selected' : ''}>Pending</option>
              <option value="printing" ${o.status === 'printing' ? 'selected' : ''}>Printing</option>
              <option value="ready" ${o.status === 'ready' ? 'selected' : ''}>Ready</option>
              <option value="collected" ${o.status === 'collected' ? 'selected' : ''}>Collected</option>
              <option value="cancelled" ${o.status === 'cancelled' ? 'selected' : ''}>Cancelled</option>
            </select>
            <button type="button" class="btn btn-danger-ghost btn-sm" data-delete-order="${esc(o.token)}" title="Delete order">Delete</button>
          </div>
        </div>
      </article>
    `).join('');
  }

  async function patchAdminOrder(token, payload) {
    try {
      const res = await fetch(`/api/admin/orders/${encodeURIComponent(token)}`, {
        method: 'PATCH',
        headers: adminHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      });
      if (res.status === 401) return logoutAdminLocal();
      const data = await res.json();
      if (!res.ok) return showToast(data.error || 'Update failed.', 'error');
      showToast(`${token} updated → ${statusLabel(data.order.status)}`, 'success');
      loadAdminOrders();
    } catch (_) {
      showToast('Network error while updating order.', 'error');
    }
  }

  async function removeAdminOrder(token) {
    if (!confirm(`Permanently delete order ${token} and its uploaded PDF?`)) return;
    try {
      const res = await fetch(`/api/admin/orders/${encodeURIComponent(token)}`, {
        method: 'DELETE',
        headers: adminHeaders()
      });
      if (res.status === 401) return logoutAdminLocal();
      const data = await res.json();
      if (!res.ok) return showToast(data.error || 'Delete failed.', 'error');
      showToast(`Deleted order ${token}`);
      loadAdminOrders();
    } catch (_) {
      showToast('Network error while deleting order.', 'error');
    }
  }

  // ---- Admin Settings ----
  function populateSettingsForm() {
    const p = state.pricing;
    if (!$('setShopName')) return;
    $('setShopName').value = p.shop_name || '';
    $('setShopStatus').value = p.shop_status || 'open';
    $('setShopLocation').value = p.shop_location || '';
    $('setShopHours').value = p.shop_hours || '';
    $('setShopPhone').value = p.shop_phone || '';
    $('setCurrency').value = p.currency || '₹';
    $('setBwSingle').value = p.bw_single;
    $('setBwDouble').value = p.bw_double;
    $('setColorSingle').value = p.color_single;
    $('setColorDouble').value = p.color_double;
    $('setBindingStaple').value = p.binding_staple;
    $('setBindingSpiral').value = p.binding_spiral;
    $('setPriorityFee').value = p.priority_fee;
    $('setA3Mult').value = p.a3_multiplier;
    $('setLetterMult').value = p.letter_multiplier;
  }

  async function handleSaveSettings(e) {
    e.preventDefault();
    showAlert('settingsError', '');
    showAlert('settingsSuccess', '');
    const payload = {
      shop_name: $('setShopName').value.trim(),
      shop_status: $('setShopStatus').value,
      shop_location: $('setShopLocation').value.trim(),
      shop_hours: $('setShopHours').value.trim(),
      shop_phone: $('setShopPhone').value.trim(),
      currency: $('setCurrency').value.trim() || '₹',
      bw_single: Number($('setBwSingle').value),
      bw_double: Number($('setBwDouble').value),
      color_single: Number($('setColorSingle').value),
      color_double: Number($('setColorDouble').value),
      binding_staple: Number($('setBindingStaple').value),
      binding_spiral: Number($('setBindingSpiral').value),
      priority_fee: Number($('setPriorityFee').value),
      a3_multiplier: Number($('setA3Mult').value),
      letter_multiplier: Number($('setLetterMult').value)
    };
    try {
      const res = await fetch('/api/admin/settings', {
        method: 'PUT',
        headers: adminHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      });
      if (res.status === 401) return logoutAdminLocal();
      const data = await res.json();
      if (!res.ok) return showAlert('settingsError', data.error || 'Failed to save settings.');
      applyPricingUI(data.pricing);
      showAlert('settingsSuccess', 'Settings saved! Student cost calculator updated immediately.');
      showToast('Shop settings saved', 'success');
    } catch (_) {
      showAlert('settingsError', 'Network error while saving settings.');
    }
  }

  async function handleChangePin(e) {
    e.preventDefault();
    showAlert('pinError', '');
    showAlert('pinSuccess', '');
    try {
      const res = await fetch('/api/admin/pin', {
        method: 'POST',
        headers: adminHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          current_pin: $('currentPin').value,
          new_pin: $('newPin').value
        })
      });
      if (res.status === 401 && !$('currentPin').value) return logoutAdminLocal();
      const data = await res.json();
      if (!res.ok) return showAlert('pinError', data.error || 'Could not update PIN.');
      $('currentPin').value = '';
      $('newPin').value = '';
      showAlert('pinSuccess', 'Owner PIN updated successfully.');
      showToast('PIN updated', 'success');
    } catch (_) {
      showAlert('pinError', 'Network error while changing PIN.');
    }
  }

  // ---- Real-Time Server-Sent Events ----
  function connectEvents() {
    if (!window.EventSource) return;
    if (state.eventSource) state.eventSource.close();
    const es = new EventSource('/api/events');
    state.eventSource = es;

    es.addEventListener('order_created', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.queue) applyQueueUI(data.queue);
        if (state.adminToken && state.view === 'admin') {
          showToast(`New print order: ${data.order.token} (${data.order.student_name})`, 'success');
          loadAdminOrders();
        }
      } catch (_) { /* ignore */ }
    });

    es.addEventListener('order_updated', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.queue) applyQueueUI(data.queue);
        if (state.view === 'track' && state.trackedToken && data.order.token === state.trackedToken) {
          renderTrackedOrderCard(data.order);
          showToast(`${data.order.token} is now ${statusLabel(data.order.status)}`, data.order.status === 'ready' ? 'success' : 'default');
        }
        if (state.adminToken && state.view === 'admin') {
          loadAdminOrders();
        }
      } catch (_) { /* ignore */ }
    });

    es.addEventListener('order_deleted', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.queue) applyQueueUI(data.queue);
        if (state.adminToken && state.view === 'admin') {
          loadAdminOrders();
        }
      } catch (_) { /* ignore */ }
    });

    es.addEventListener('settings_updated', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.pricing) applyPricingUI(data.pricing);
      } catch (_) { /* ignore */ }
    });
  }

  // ---- Event Wiring ----
  function bindEvents() {
    $('brandLink').addEventListener('click', (e) => {
      e.preventDefault();
      switchView('book');
    });

    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    // Dropzone
    const dz = $('dropzone');
    dz.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      $('pdfInput').click();
    });
    dz.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('button')) {
        e.preventDefault();
        $('pdfInput').click();
      }
    });
    dz.addEventListener('dragover', (e) => {
      e.preventDefault();
      dz.classList.add('dragover');
    });
    dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) handleSelectedFile(file);
    });
    $('pdfInput').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) handleSelectedFile(file);
    });
    $('btnRemoveFile').addEventListener('click', (e) => {
      e.stopPropagation();
      clearSelectedFile();
    });
    $('btnPreviewLocalPdf').addEventListener('click', (e) => {
      e.stopPropagation();
      if (state.localObjectUrl && state.selectedFile) {
        openPdfModal(state.localObjectUrl, state.selectedFile.name, 'Local preview (not uploaded yet)');
      }
    });

    // Cost inputs
    ['pagesInput', 'pageRangeInput', 'copiesInput', 'paperSizeSelect', 'priorityInput'].forEach((id) => {
      $(id).addEventListener('input', updateCostSummary);
      $(id).addEventListener('change', updateCostSummary);
    });
    document.querySelectorAll('input[name="color_mode"], input[name="sides"], input[name="binding"]').forEach((r) => {
      r.addEventListener('change', updateCostSummary);
    });
    $('copiesDec').addEventListener('click', () => {
      $('copiesInput').value = Math.max(1, Number($('copiesInput').value || 1) - 1);
      updateCostSummary();
    });
    $('copiesInc').addEventListener('click', () => {
      $('copiesInput').value = Math.min(500, Number($('copiesInput').value || 1) + 1);
      updateCostSummary();
    });

    // Booking form & confirmation
    $('bookingForm').addEventListener('submit', handleOrderSubmit);
    $('btnNewOrder').addEventListener('click', resetBookingForm);
    $('btnPrintSlip').addEventListener('click', () => window.print());

    // Track view
    $('trackForm').addEventListener('submit', (e) => {
      e.preventDefault();
      lookupOrder($('trackQuery').value);
    });
    $('recentTokensList').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-token]');
      if (!btn) return;
      $('trackQuery').value = btn.dataset.token;
      lookupOrder(btn.dataset.token);
    });
    $('trackRollResults').addEventListener('click', (e) => {
      const row = e.target.closest('[data-pick-token]');
      if (!row) return;
      $('trackRollResults').classList.add('hidden');
      $('trackQuery').value = row.dataset.pickToken;
      fetchAndRenderSingleOrder(row.dataset.pickToken);
    });

    // Admin login & controls
    $('adminLoginForm').addEventListener('submit', handleAdminLogin);
    $('btnAdminLogout').addEventListener('click', async () => {
      try {
        await fetch('/api/admin/logout', { method: 'POST', headers: adminHeaders() });
      } catch (_) { /* ignore */ }
      logoutAdminLocal();
      showToast('Dashboard locked');
    });
    $('btnRefreshAdmin').addEventListener('click', loadAdminOrders);

    document.querySelectorAll('.subtab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.adminTab = btn.dataset.admintab;
        document.querySelectorAll('.subtab').forEach((b) => b.classList.toggle('active', b === btn));
        $('adminTabQueue').classList.toggle('hidden', state.adminTab !== 'queue');
        $('adminTabSettings').classList.toggle('hidden', state.adminTab !== 'settings');
      });
    });

    $('adminFilterPills').addEventListener('click', (e) => {
      const pill = e.target.closest('.filter-pill');
      if (!pill) return;
      state.adminFilter = pill.dataset.status;
      document.querySelectorAll('.filter-pill').forEach((p) => p.classList.toggle('active', p === pill));
      loadAdminOrders();
    });

    $('adminSearchInput').addEventListener('input', (e) => {
      state.adminSearch = e.target.value;
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(loadAdminOrders, 220);
    });

    $('adminOrdersList').addEventListener('click', (e) => {
      const quick = e.target.closest('[data-quick-status]');
      if (quick) {
        return patchAdminOrder(quick.dataset.token, { status: quick.dataset.quickStatus });
      }
      const saveNote = e.target.closest('[data-save-note]');
      if (saveNote) {
        const token = saveNote.dataset.saveNote;
        const input = document.querySelector(`[data-note-input="${CSS.escape(token)}"]`);
        return patchAdminOrder(token, { shop_note: input ? input.value.trim() : '' });
      }
      const prev = e.target.closest('[data-preview-pdf]');
      if (prev) {
        return openPdfModal(prev.dataset.previewPdf, prev.dataset.pdfName, prev.dataset.pdfSub);
      }
      const del = e.target.closest('[data-delete-order]');
      if (del) {
        return removeAdminOrder(del.dataset.deleteOrder);
      }
    });

    $('adminOrdersList').addEventListener('change', (e) => {
      const sel = e.target.closest('[data-status-select]');
      if (!sel) return;
      patchAdminOrder(sel.dataset.statusSelect, { status: sel.value });
    });

    $('settingsForm').addEventListener('submit', handleSaveSettings);
    $('pinForm').addEventListener('submit', handleChangePin);

    // PDF modal close
    $('pdfModalClose').addEventListener('click', closePdfModal);
    $('pdfModalBackdrop').addEventListener('click', closePdfModal);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('pdfModal').classList.contains('hidden')) closePdfModal();
    });
  }

  // ---- Init ----
  bindEvents();
  handleInitialHash();
  loadConfig();
  updateCostSummary();
  connectEvents();
})();
