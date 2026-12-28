'use strict';

const DEFAULT_PRICING = {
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
  shop_status: 'open', // open | busy | closed
  currency: '₹'
};

/**
 * Parses a page range string like "1-5, 8, 10-12" into a unique sorted list
 * of page numbers and returns its count. Returns null if empty/invalid.
 */
function parsePageRange(rangeStr, maxPages) {
  if (!rangeStr || typeof rangeStr !== 'string') return null;
  const cleaned = rangeStr.trim();
  if (!cleaned) return null;

  const pages = new Set();
  const parts = cleaned.split(',');
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) return { error: 'Invalid empty segment in page range.' };
    if (/^\d+$/.test(part)) {
      const n = Number(part);
      if (n < 1) return { error: 'Page numbers must start at 1.' };
      if (maxPages && n > maxPages) return { error: `Page ${n} exceeds document page count (${maxPages}).` };
      pages.add(n);
    } else if (/^\d+\s*-\s*\d+$/.test(part)) {
      const [aStr, bStr] = part.split('-');
      const a = Number(aStr.trim());
      const b = Number(bStr.trim());
      if (a < 1 || b < 1 || b < a) return { error: `Invalid range "${part}".` };
      if (maxPages && b > maxPages) return { error: `Range "${part}" exceeds document page count (${maxPages}).` };
      if (b - a > 5000) return { error: 'Page range is too large.' };
      for (let i = a; i <= b; i++) pages.add(i);
    } else {
      return { error: `Invalid token "${part}" in page range. Use e.g. 1-5, 8.` };
    }
  }
  if (pages.size === 0) return { error: 'No pages selected.' };
  return { count: pages.size, normalized: cleaned.replace(/\s+/g, '') };
}

/**
 * Calculates the itemized print cost using shop pricing settings.
 */
function calculateCost(input, pricing = DEFAULT_PRICING) {
  const pages = Math.max(1, Math.min(5000, Math.floor(Number(input.pages) || 1)));
  const copies = Math.max(1, Math.min(500, Math.floor(Number(input.copies) || 1)));
  const colorMode = input.color_mode === 'color' ? 'color' : 'bw';
  const sides = input.sides === 'double' ? 'double' : 'single';
  const paperSize = ['A4', 'A3', 'Letter'].includes(input.paper_size) ? input.paper_size : 'A4';
  const binding = ['none', 'staple', 'spiral'].includes(input.binding) ? input.binding : 'none';
  const priority = Boolean(input.priority);

  const p = { ...DEFAULT_PRICING, ...pricing };

  const sizeMultiplier =
    paperSize === 'A3' ? Number(p.a3_multiplier) || 2 :
    paperSize === 'Letter' ? Number(p.letter_multiplier) || 1 : 1;

  let sheetsPerCopy;
  let rateLabel;
  let unitRate;
  let printSubtotalPerCopy;

  if (sides === 'double') {
    const doubleSheets = Math.floor(pages / 2);
    const oddSingle = pages % 2;
    sheetsPerCopy = doubleSheets + oddSingle;
    const sheetRate = Number(colorMode === 'color' ? p.color_double : p.bw_double) * sizeMultiplier;
    const singleRate = Number(colorMode === 'color' ? p.color_single : p.bw_single) * sizeMultiplier;
    unitRate = sheetRate;
    rateLabel = `${p.currency}${formatMoney(sheetRate)}/sheet (duplex)`;
    printSubtotalPerCopy = doubleSheets * sheetRate + oddSingle * singleRate;
  } else {
    sheetsPerCopy = pages;
    unitRate = Number(colorMode === 'color' ? p.color_single : p.bw_single) * sizeMultiplier;
    rateLabel = `${p.currency}${formatMoney(unitRate)}/page`;
    printSubtotalPerCopy = pages * unitRate;
  }

  const printSubtotal = round2(printSubtotalPerCopy * copies);
  const bindingUnit =
    binding === 'spiral' ? Number(p.binding_spiral) :
    binding === 'staple' ? Number(p.binding_staple) : 0;
  const bindingTotal = round2(bindingUnit * copies);
  const priorityFee = priority ? round2(Number(p.priority_fee)) : 0;
  const totalCost = round2(printSubtotal + bindingTotal + priorityFee);

  return {
    pages,
    copies,
    sheets_per_copy: sheetsPerCopy,
    total_sheets: sheetsPerCopy * copies,
    color_mode: colorMode,
    sides,
    paper_size: paperSize,
    binding,
    priority,
    unit_rate: round2(unitRate),
    rate_label: rateLabel,
    print_subtotal: printSubtotal,
    binding_fee: bindingTotal,
    priority_fee: priorityFee,
    total_cost: totalCost,
    currency: p.currency
  };
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function formatMoney(n) {
  const r = round2(n);
  return Number.isInteger(r) ? String(r) : r.toFixed(2);
}

module.exports = {
  DEFAULT_PRICING,
  parsePageRange,
  calculateCost,
  round2
};
