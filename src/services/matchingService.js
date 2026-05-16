const Document = require('../models/Document');
const MatchResult = require('../models/MatchResult');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeCode(code) {
  if (!code) return '';
  return String(code).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizeDescription(desc) {
  if (!desc) return '';
  return desc.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
}

// Jaccard word-overlap similarity — used as fallback when item codes differ
// between vendor (Invoice) and buyer (PO/GRN) coding systems.
function jaccardSimilarity(desc1, desc2) {
  const words = d =>
    new Set(
      normalizeDescription(d)
        .split(/\s+/)
        .filter(w => w.length > 2)
    );
  const a = words(desc1);
  const b = words(desc2);
  if (a.size === 0 || b.size === 0) return 0;
  const intersection = [...a].filter(w => b.has(w)).length;
  const union = new Set([...a, ...b]).size;
  return intersection / union;
}

// Attempt to find the matching PO item for a given itemCode + description.
// Primary:  exact normalized code match.
// Fallback: description similarity ≥ 0.35 (Jaccard).
function findPoItem(itemCode, description, poItemMap) {
  const key = normalizeCode(itemCode);
  if (key && poItemMap[key]) return { poKey: key, item: poItemMap[key], matchType: 'exact' };

  let bestKey = null;
  let bestScore = 0;
  for (const [k, poItem] of Object.entries(poItemMap)) {
    const score = jaccardSimilarity(description, poItem.description);
    if (score > bestScore && score >= 0.35) {
      bestScore = score;
      bestKey = k;
    }
  }

  if (bestKey) return { poKey: bestKey, item: poItemMap[bestKey], matchType: 'description' };
  return null;
}

// ---------------------------------------------------------------------------
// Core match computation
// ---------------------------------------------------------------------------

async function runMatch(poNumber) {
  const docs = await Document.find({ poNumber, parsingStatus: 'success' });

  const pos = docs.filter(d => d.documentType === 'po');
  const grns = docs.filter(d => d.documentType === 'grn');
  const invoices = docs.filter(d => d.documentType === 'invoice');

  // --- Insufficient documents ---
  const missing = [];
  if (pos.length === 0) missing.push('missing_po');
  if (grns.length === 0) missing.push('missing_grn');
  if (invoices.length === 0) missing.push('missing_invoice');

  if (missing.length > 0) {
    const result = {
      poNumber,
      status: 'insufficient_documents',
      reasons: missing.map(code => ({
        code,
        detail: `No ${code.replace('missing_', '').toUpperCase()} document found for PO ${poNumber}`,
      })),
      itemResults: [],
      documentSummary: buildSummary(pos, grns, invoices),
      lastUpdated: new Date(),
    };
    await MatchResult.findOneAndUpdate({ poNumber }, result, { upsert: true, new: true });
    return result;
  }

  const reasons = [];
  const po = pos[0];
  const poData = po.parsedData;

  // --- Duplicate PO check ---
  if (pos.length > 1) {
    reasons.push({
      code: 'duplicate_po',
      detail: `${pos.length} PO documents found for PO number ${poNumber}`,
    });
  }

  // --- Build PO item map keyed by normalized itemCode ---
  const poItemMap = {};
  for (const item of poData.items || []) {
    const key = normalizeCode(item.itemCode);
    if (key) {
      poItemMap[key] = {
        itemCode: String(item.itemCode),
        description: item.description || '',
        quantity: Number(item.quantity) || 0,
      };
    }
  }

  // --- Aggregate GRN quantities (may have multiple GRNs) ---
  // We resolve each GRN item to a PO item key so quantities aggregate correctly
  // even when the GRN uses slightly different codes.
  const grnAgg = {}; // poKey -> { itemCode, description, totalReceivedQty }
  for (const grn of grns) {
    for (const item of grn.parsedData.items || []) {
      const match = findPoItem(item.itemCode, item.description, poItemMap);
      const key = match ? match.poKey : normalizeCode(item.itemCode);
      if (!grnAgg[key]) {
        grnAgg[key] = {
          itemCode: match ? match.item.itemCode : String(item.itemCode),
          description: match ? match.item.description : item.description || '',
          totalReceivedQty: 0,
        };
      }
      grnAgg[key].totalReceivedQty += Number(item.receivedQuantity) || 0;
    }
  }

  // --- Aggregate Invoice quantities (may have multiple invoices) ---
  const invoiceAgg = {}; // poKey -> { itemCode, description, totalQty }
  for (const invoice of invoices) {
    for (const item of invoice.parsedData.items || []) {
      const match = findPoItem(item.itemCode, item.description, poItemMap);
      const key = match ? match.poKey : normalizeCode(item.itemCode);
      if (!invoiceAgg[key]) {
        invoiceAgg[key] = {
          itemCode: match ? match.item.itemCode : String(item.itemCode),
          description: match ? match.item.description : item.description || '',
          totalQty: 0,
        };
      }
      invoiceAgg[key].totalQty += Number(item.quantity) || 0;
    }
  }

  // --- Rule: Invoice date must not be after PO date ---
  const poDate = new Date(poData.poDate);
  for (const invoice of invoices) {
    const invoiceDate = new Date(invoice.parsedData.invoiceDate);
    if (!isNaN(invoiceDate) && !isNaN(poDate) && invoiceDate > poDate) {
      reasons.push({
        code: 'invoice_date_after_po_date',
        detail: `Invoice ${invoice.parsedData.invoiceNumber} date (${invoice.parsedData.invoiceDate}) is after PO date (${poData.poDate})`,
      });
    }
  }

  // --- Item-level validation ---
  const itemResults = [];
  let allFullyMatched = true;

  for (const [poKey, poItem] of Object.entries(poItemMap)) {
    const grnEntry = grnAgg[poKey];
    const invEntry = invoiceAgg[poKey];
    const grnQty = grnEntry ? grnEntry.totalReceivedQty : 0;
    const invQty = invEntry ? invEntry.totalQty : 0;
    const issues = [];

    if (grnQty > poItem.quantity) {
      issues.push('grn_qty_exceeds_po_qty');
      reasons.push({
        code: 'grn_qty_exceeds_po_qty',
        detail: `Item ${poItem.itemCode} "${poItem.description}": GRN qty (${grnQty}) > PO qty (${poItem.quantity})`,
      });
    }

    if (invQty > poItem.quantity) {
      issues.push('invoice_qty_exceeds_po_qty');
      reasons.push({
        code: 'invoice_qty_exceeds_po_qty',
        detail: `Item ${poItem.itemCode} "${poItem.description}": Invoice qty (${invQty}) > PO qty (${poItem.quantity})`,
      });
    }

    if (invQty > grnQty) {
      issues.push('invoice_qty_exceeds_grn_qty');
      reasons.push({
        code: 'invoice_qty_exceeds_grn_qty',
        detail: `Item ${poItem.itemCode} "${poItem.description}": Invoice qty (${invQty}) > GRN qty (${grnQty})`,
      });
    }

    if (grnQty < poItem.quantity || invQty < poItem.quantity) {
      allFullyMatched = false;
    }

    const itemStatus =
      issues.length > 0
        ? 'mismatch'
        : grnQty < poItem.quantity || invQty < poItem.quantity
        ? 'partially_matched'
        : 'matched';

    itemResults.push({
      itemCode: poItem.itemCode,
      description: poItem.description,
      poQty: poItem.quantity,
      totalGrnQty: grnQty,
      totalInvoiceQty: invQty,
      status: itemStatus,
      issues,
    });
  }

  // --- GRN items not present in PO ---
  for (const [key, entry] of Object.entries(grnAgg)) {
    if (!poItemMap[key]) {
      reasons.push({
        code: 'item_missing_in_po',
        detail: `GRN item "${entry.itemCode}" (${entry.description}) not found in PO`,
      });
      itemResults.push({
        itemCode: entry.itemCode,
        description: entry.description,
        poQty: 0,
        totalGrnQty: entry.totalReceivedQty,
        totalInvoiceQty: 0,
        status: 'item_missing_in_po',
        issues: ['item_missing_in_po'],
      });
    }
  }

  // --- Invoice items not present in PO ---
  for (const [key, entry] of Object.entries(invoiceAgg)) {
    if (!poItemMap[key] && !itemResults.some(r => normalizeCode(r.itemCode) === key)) {
      reasons.push({
        code: 'item_missing_in_po',
        detail: `Invoice item "${entry.itemCode}" (${entry.description}) not found in PO`,
      });
      itemResults.push({
        itemCode: entry.itemCode,
        description: entry.description,
        poQty: 0,
        totalGrnQty: 0,
        totalInvoiceQty: entry.totalQty,
        status: 'item_missing_in_po',
        issues: ['item_missing_in_po'],
      });
    }
  }

  // --- Overall status ---
  const violationCodes = new Set([
    'grn_qty_exceeds_po_qty',
    'invoice_qty_exceeds_po_qty',
    'invoice_qty_exceeds_grn_qty',
    'invoice_date_after_po_date',
    'item_missing_in_po',
    'duplicate_po',
  ]);
  const hasViolation = reasons.some(r => violationCodes.has(r.code));

  const status = hasViolation
    ? 'mismatch'
    : allFullyMatched
    ? 'matched'
    : 'partially_matched';

  const matchResult = {
    poNumber,
    status,
    reasons,
    itemResults,
    documentSummary: buildSummary(pos, grns, invoices),
    lastUpdated: new Date(),
  };

  await MatchResult.findOneAndUpdate({ poNumber }, matchResult, { upsert: true, new: true });
  return matchResult;
}

function buildSummary(pos, grns, invoices) {
  const po = pos[0];
  return {
    po: po
      ? {
          id: po._id,
          poNumber: po.parsedData.poNumber,
          poDate: po.parsedData.poDate,
          vendorName: po.parsedData.vendorName,
        }
      : null,
    grnCount: grns.length,
    grnNumbers: grns.map(g => g.parsedData.grnNumber).filter(Boolean),
    invoiceCount: invoices.length,
    invoiceNumbers: invoices.map(i => i.parsedData.invoiceNumber).filter(Boolean),
  };
}

module.exports = { runMatch };
