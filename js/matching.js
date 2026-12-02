// Import vorbereiten und doppelte Einträge erkennen. Reine Funktionen.
//
// Doppelt ist: gleicher Anbieter + gleicher oder fast gleicher Betrag + ähnliches Datum.
// - gleicher Betrag, Datum höchstens 4 Tage auseinander  -> doppelt (auch bei anderem Namen)
// - gleicher Betrag, gleicher Anbieter, bis 14 Tage        -> doppelt (Rechnung später bezahlt)
// - gleicher Anbieter, Betrag bis 0.5 % (mind. 10 Rappen)
//   anders, bis 10 Tage                                     -> wahrscheinlich doppelt (Tippfehler)

import { suggestCategory, cleanMerchant, detectBrand } from './merchants.js';
import { daysBetween, round2 } from './format.js';

const STOP = new Set([
  'ag', 'gmbh', 'sa', 'sarl', 'ltd', 'inc', 'co', 'kg', 'schweiz', 'suisse', 'svizzera', 'switzerland',
  'und', 'the', 'der', 'die', 'das', 'bezugsort', 'filiale', 'online', 'shop', 'www', 'com', 'zahlung',
  'rechnung', 'twint', 'vergutung', 'gutschrift', 'belastung', 'dauerauftrag', 'warenbezug', 'dienstleistung',
]);

export function nameTokens(s) {
  return new Set(cleanMerchant(s)
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)));
}

// "Muster" und "Muster Services GmbH" -> gleicher Anbieter
export function namesSimilar(a, b) {
  if (!a || !b) return false;
  const ba = detectBrand(a);
  const bb = detectBrand(b);
  if (ba && bb) return ba.brand === bb.brand;
  const ta = nameTokens(a);
  const tb = nameTokens(b);
  for (const t of ta) {
    if (tb.has(t)) return true;
    for (const u of tb) {
      if (t.length >= 5 && u.length >= 5 && (t.startsWith(u) || u.startsWith(t))) return true;
    }
  }
  return false;
}

// Vergleicht einen Handeintrag mit einer Buchung aus dem Auszug
export function compareEntries(manual, imp) {
  if (!manual || !imp || !manual.date || !imp.date) return null;
  if (Math.sign(manual.amount) !== Math.sign(imp.amount)) return null;
  const a = Math.abs(manual.amount);
  const b = Math.abs(imp.amount);
  const diff = round2(Math.abs(a - b));
  const days = Math.abs(daysBetween(manual.date, imp.date));
  const similar = namesSimilar(manual.merchant || manual.text, imp.merchant || imp.text);
  if (diff < 0.005 && days <= 4) return { kind: 'exakt', score: days + (similar ? 0 : 2), similar, diff, days };
  if (similar && diff < 0.005 && days <= 14) return { kind: 'exakt', score: days, similar, diff, days };
  const tol = Math.max(0.10, b * 0.005);
  if (similar && diff <= tol && days <= 10) return { kind: 'ähnlich', score: 5 + days + diff * 10, similar, diff, days };
  return null;
}

// Vergleicht eine offene Rechnung mit einer Zahlung aus dem Auszug
export function compareInvoice(inv, imp) {
  if (!inv || !imp || imp.amount >= 0) return null;
  const b = -imp.amount;
  const diff = round2(Math.abs(inv.amount - b));
  const created = (inv.created || inv.due || '').slice(0, 10);
  if (created && daysBetween(created, imp.date) < -2) return null;
  if (inv.due && daysBetween(inv.due, imp.date) > 45) return null;
  const similar = namesSimilar(inv.name, imp.merchant || imp.text);
  const dueDist = inv.due ? Math.abs(daysBetween(inv.due, imp.date)) : 0;
  if (diff < 0.005) return { kind: 'exakt', score: dueDist / 10 + (similar ? 0 : 1), similar, diff };
  const tol = Math.max(0.10, b * 0.005);
  if (similar && diff <= tol) return { kind: 'ähnlich', score: 5 + dueDist / 10 + diff * 10, similar, diff };
  return null;
}

// Beste Paare finden (jeder Eintrag höchstens einmal)
export function pairUp(lefts, rights, cmp, keyL = (x) => x.id, keyR = (x) => x.id) {
  const cands = [];
  for (const l of lefts) for (const r of rights) {
    const m = cmp(l, r);
    if (m) cands.push({ l, r, m });
  }
  cands.sort((x, y) => x.m.score - y.m.score);
  const usedL = new Set();
  const usedR = new Set();
  const out = [];
  for (const c of cands) {
    const kl = keyL(c.l);
    const kr = keyR(c.r);
    if (usedL.has(kl) || usedR.has(kr)) continue;
    usedL.add(kl);
    usedR.add(kr);
    out.push(c);
  }
  return out;
}

export function prepareImport(parsedTxs, data, settings) {
  const catById = Object.fromEntries(data.categories.map((c) => [c.id, c]));
  const existingKeys = new Set(data.txs.filter((t) => t.importKey).map((t) => t.importKey));

  const fresh = [];
  let duplicates = 0;
  for (const p of parsedTxs) {
    if (existingKeys.has(p.importKey)) { duplicates++; continue; }
    const sug = suggestCategory(p, data.rules, settings, catById);
    // TWINT von/an Personen nicht automatisch merken (z.B. Rückzahlungen von Freunden)
    fresh.push({ ...p, categoryId: sug.categoryId, suggestSource: sug.source, learn: !/twint/i.test(p.type || '') });
  }
  fresh.forEach((f, i) => { f._i = i; });

  // Handeinträge, die schon im Auszug stehen
  const manual = data.txs.filter((t) => t.source === 'manuell');
  const mPairs = pairUp(fresh, manual,
    (f, m) => ((m.notDuplicateOf || []).includes(f.importKey) ? null : compareEntries(m, f)),
    (f) => f._i, (m) => m.id);
  for (const { l: f, r: m, m: res } of mPairs) {
    f.matchManualId = m.id;
    f.matchKind = res.kind;
    f.matchInfo = { merchant: m.merchant, amount: m.amount, date: m.date, diff: res.diff, days: res.days, similar: res.similar };
    f.merge = true;
    if (m.categoryId) { f.categoryId = m.categoryId; f.suggestSource = 'handeintrag'; }
  }

  // Offene Rechnungen, die mit dieser Zahlung bezahlt wurden
  const open = (data.invoices || []).filter((i) => i.status === 'offen');
  const iPairs = pairUp(fresh.filter((f) => !f.matchManualId), open,
    (f, inv) => compareInvoice(inv, f), (f) => f._i, (inv) => inv.id);
  for (const { l: f, r: inv, m: res } of iPairs) {
    f.matchInvoiceId = inv.id;
    f.matchInvoiceKind = res.kind;
    f.matchInvoiceName = inv.name;
    if (inv.categoryId) { f.categoryId = inv.categoryId; f.suggestSource = 'rechnung'; }
  }

  return {
    fresh,
    duplicates,
    matchedManual: fresh.filter((f) => f.matchManualId).length,
    matchedInvoices: fresh.filter((f) => f.matchInvoiceId).length,
    uncategorized: fresh.filter((f) => !f.categoryId).length,
  };
}

// Bestehende Daten: Handeinträge, die wohl schon als Buchung aus dem Auszug da sind
export function findDuplicates(txs) {
  const manual = txs.filter((t) => t.source === 'manuell');
  const imports = txs.filter((t) => t.source === 'import');
  return pairUp(manual, imports,
    (m, i) => ((m.notDuplicateOf || []).includes(i.id) || (m.notDuplicateOf || []).includes(i.importKey) ? null : compareEntries(m, i)))
    .map((c) => ({ manual: c.l, imp: c.r, ...c.m }));
}

// Für einen neuen Handeintrag: steht er schon im Auszug?
export function findImportFor(manual, txs) {
  let best = null;
  for (const t of txs) {
    if (t.source !== 'import') continue;
    const m = compareEntries(manual, t);
    if (m && (!best || m.score < best.m.score)) best = { imp: t, m };
  }
  return best;
}

// Handeintrag in die Buchung aus dem Auszug übernehmen (Bank-Betrag gilt)
export function mergeOps(manual, imp, receipts) {
  const note = [imp.note, manual.note, manual.merchant && manual.merchant !== imp.merchant ? `Eintrag: ${manual.merchant}` : '']
    .filter(Boolean).join(' · ');
  const ops = [{
    store: 'txs', type: 'put',
    value: { ...imp, categoryId: manual.categoryId || imp.categoryId || null, note, month: imp.month || manual.month || null, matchedFrom: manual.id },
  }];
  for (const r of receipts.filter((x) => x.ownerType === 'tx' && x.ownerId === manual.id)) {
    ops.push({ store: 'receipts', type: 'put', value: { ...r, ownerId: imp.id } });
  }
  ops.push({ store: 'txs', type: 'del', key: manual.id });
  return ops;
}
