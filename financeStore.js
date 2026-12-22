// financeStore.js — фінансовий облік: продажі з Loyverse + витрати (JSON на Volume /data)
const fs = require('fs');
const path = require('path');

const DIR = fs.existsSync('/data') ? '/data' : __dirname;
const FILE = process.env.FINANCE_FILE || path.join(DIR, 'finance.json');
const PERSISTENT = FILE.startsWith('/data');
const TZ = 'Europe/Madrid';
const LOYVERSE_RECEIPTS = 'https://api.loyverse.com/v1.0/receipts';
const CASH_ID = 'c9c886d5-319f-4c0f-a0da-72de7ddcc79d';
const CARD_ID = 'ee5125b2-ecdc-4c89-9f1d-7eedad687c25';

const DEFAULT_CATEGORIES = [
  { key: 'ingredientes', uk: 'Продукти / інгредієнти', es: 'Ingredientes' },
  { key: 'bebidas', uk: 'Напої', es: 'Bebidas' },
  { key: 'envases', uk: 'Упаковка', es: 'Envases y embalaje' },
  { key: 'alquiler', uk: 'Оренда', es: 'Alquiler' },
  { key: 'nominas', uk: 'Зарплати', es: 'Nóminas' },
  { key: 'seguridad_social', uk: 'Seguridad Social / autónomo', es: 'Seguridad Social / autónomo' },
  { key: 'suministros', uk: 'Світло, вода, газ, інтернет', es: 'Suministros' },
  { key: 'marketing', uk: 'Реклама / флаєри', es: 'Marketing' },
  { key: 'comisiones', uk: 'Комісії (Glovo, TPV…)', es: 'Comisiones' },
  { key: 'mantenimiento', uk: 'Ремонт / обладнання', es: 'Mantenimiento' },
  { key: 'impuestos', uk: 'Податки (IVA, IRPF…)', es: 'Impuestos' },
  { key: 'gestoria', uk: 'Gestoría / послуги', es: 'Gestoría y servicios' },
  { key: 'otros', uk: 'Інше', es: 'Otros' },
];

let db = null;
function load() {
  if (db) return db;
  try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { db = null; }
  if (!db || typeof db !== 'object') db = {};
  db.expenses = db.expenses || [];
  db.recurring = db.recurring || [];
  db.categories = db.categories || DEFAULT_CATEGORIES.slice();
  db.sales = db.sales || {};            // 'YYYY-MM-DD' -> агрегати
  db.settings = Object.assign({ salesIva: 10 }, db.settings || {});
  db.lastSync = db.lastSync || null;
  return db;
}
function save() {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
  fs.renameSync(tmp, FILE);
}

// ---- дати (Мадрид) ----
const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const madridDate = (ms) => fmt.format(new Date(ms));
const today = () => madridDate(Date.now());
const addDays = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const validDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(new Date(s + 'T12:00:00Z'));
const eachDay = (from, to) => { const r = []; for (let d = from; d <= to && r.length < 800; d = addDays(d, 1)) r.push(d); return r; };
const weekStart = (d) => { const t = new Date(d + 'T12:00:00Z'); const wd = (t.getUTCDay() + 6) % 7; return addDays(d, -wd); };
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// ---- Loyverse ----
async function fetchReceipts(from, to, token) {
  const min = new Date(addDays(from, -1) + 'T00:00:00Z').toISOString();
  const max = new Date(addDays(to, 2) + 'T00:00:00Z').toISOString();
  const out = [];
  let cursor = null;
  for (let i = 0; i < 60; i++) {
    const u = new URL(LOYVERSE_RECEIPTS);
    u.searchParams.set('created_at_min', min);
    u.searchParams.set('created_at_max', max);
    u.searchParams.set('limit', '250');
    if (cursor) u.searchParams.set('cursor', cursor);
    const resp = await fetch(u, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } });
    const data = await resp.json().catch(() => null);
    if (!resp.ok) throw new Error('Loyverse ' + resp.status + ' ' + JSON.stringify(data || {}).slice(0, 200));
    out.push(...(data.receipts || []));
    cursor = data.cursor;
    if (!cursor) break;
  }
  return out;
}

function aggregate(receipts, from, to) {
  const days = {};
  for (const d of eachDay(from, to)) days[d] = { gross: 0, tax: 0, count: 0, refunds: 0, cash: 0, card: 0, other: 0 };
  for (const r of receipts) {
    if (r.cancelled_at) continue;
    const d = madridDate(Date.parse(r.created_at || r.receipt_date));
    const a = days[d];
    if (!a) continue;
    const refund = r.receipt_type === 'REFUND';
    const sign = refund ? -1 : 1;
    const total = Math.abs(Number(r.total_money) || 0) * sign;
    const tax = Math.abs(Number(r.total_tax) || 0) * sign;
    a.gross += total; a.tax += tax;
    if (refund) a.refunds += Math.abs(total); else a.count++;
    for (const p of r.payments || []) {
      const m = Math.abs(Number(p.money_amount) || 0) * sign;
      if (p.payment_type_id === CASH_ID || p.type === 'CASH') a.cash += m;
      else if (p.payment_type_id === CARD_ID || p.type === 'NONCASH') a.card += m;
      else a.other += m;
    }
  }
  for (const d of Object.keys(days)) for (const k of Object.keys(days[d])) days[d][k] = k === 'count' ? days[d][k] : r2(days[d][k]);
  return days;
}

let syncing = null;
async function syncSales(from, to, token) {
  if (!token) throw new Error('Falta LOYVERSE_ACCESS_TOKEN');
  load();
  const receipts = await fetchReceipts(from, to, token);
  Object.assign(db.sales, aggregate(receipts, from, to));
  db.lastSync = new Date().toISOString();
  save();
  return receipts.length;
}

// гарантує актуальні продажі за період (кеш для минулих днів, останні 2 дні — завжди свіжі)
async function ensureSales(from, to, token, force) {
  load();
  const t = today();
  const fresh = force || !db.lastSync || Date.now() - Date.parse(db.lastSync) > 5 * 60 * 1000;
  let need = null;
  for (const d of eachDay(from, to)) {
    if (d > t) break;
    const missing = !db.sales[d];
    const recent = d >= addDays(t, -2) && fresh;
    if (force || missing || recent) { need = need || { from: d, to: d }; need.to = d; }
  }
  if (!need) return { synced: false };
  if (syncing) { await syncing.catch(() => {}); return { synced: false }; }
  syncing = syncSales(need.from, need.to, token);
  try { const n = await syncing; return { synced: true, receipts: n }; }
  finally { syncing = null; }
}

// ---- витрати ----
const IVA_RATES = [0, 4, 10, 21];
function cleanExpense(b, id) {
  const amount = r2(String(b.amount).replace(',', '.'));
  if (!(amount > 0) || amount > 1e7) throw new Error('Невірна сума');
  if (!validDate(b.date)) throw new Error('Невірна дата');
  const iva = IVA_RATES.includes(Number(b.iva)) ? Number(b.iva) : 0;
  const cat = String(b.category || 'otros').slice(0, 40);
  return {
    id, date: b.date, category: cat, amount, iva,
    desc: String(b.desc || '').slice(0, 120),
    supplier: String(b.supplier || '').slice(0, 80),
    paid: b.paid === 'card' || b.paid === 'cash' || b.paid === 'bank' ? b.paid : '',
    rec: b.rec || undefined,
  };
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
function addExpense(b) { load(); const e = cleanExpense(b, newId()); db.expenses.push(e); save(); return e; }
function updateExpense(id, b) {
  load(); const i = db.expenses.findIndex(x => x.id === id);
  if (i < 0) throw new Error('Не знайдено');
  db.expenses[i] = cleanExpense(Object.assign({}, db.expenses[i], b), id); save(); return db.expenses[i];
}
function deleteExpense(id) {
  load();
  const e = db.expenses.find(x => x.id === id);
  if (e && e.rec) { db.skipRec = db.skipRec || []; db.skipRec.push(e.rec); }
  db.expenses = db.expenses.filter(x => x.id !== id); save(); }

function addCategory(uk) {
  load();
  const name = String(uk || '').trim().slice(0, 40);
  if (!name) throw new Error('Порожня назва');
  const key = 'c_' + name.toLowerCase().replace(/[^a-z0-9а-яіїєґ]+/gi, '_').slice(0, 30);
  if (!db.categories.find(c => c.key === key)) db.categories.push({ key, uk: name, es: name });
  save(); return key;
}

// постійні щомісячні витрати
function saveRecurring(list) {
  load();
  db.recurring = (Array.isArray(list) ? list : []).slice(0, 40).map(r => ({
    id: r.id || newId(), category: String(r.category || 'otros'), desc: String(r.desc || '').slice(0, 120),
    amount: r2(String(r.amount).replace(',', '.')) || 0, iva: IVA_RATES.includes(Number(r.iva)) ? Number(r.iva) : 0,
    day: Math.min(28, Math.max(1, parseInt(r.day) || 1)), from: validDate(r.from) ? r.from : today(),
  })).filter(r => r.amount > 0);
  save();
}
function materializeRecurring() {
  load();
  const t = today();
  let changed = false;
  for (const r of db.recurring) {
    let ym = r.from.slice(0, 7);
    for (let guard = 0; guard < 60 && ym <= t.slice(0, 7); guard++) {
      const date = ym + '-' + String(r.day).padStart(2, '0');
      const tag = r.id + ':' + ym;
      if (date >= r.from && date <= t && !db.expenses.some(e => e.rec === tag) && !(db.skipRec || []).includes(tag)) {
        db.expenses.push({ id: newId(), date, category: r.category, amount: r.amount, iva: r.iva, desc: r.desc, supplier: '', paid: '', rec: tag });
        changed = true;
      }
      const [y, m] = ym.split('-').map(Number);
      ym = m === 12 ? (y + 1) + '-01' : y + '-' + String(m + 1).padStart(2, '0');
    }
  }
  if (changed) save();
}

// ---- звіт ----
const bucketOf = (d, group) => group === 'month' ? d.slice(0, 7) : group === 'week' ? weekStart(d) : d;
function report(from, to, group) {
  load();
  const rate = Number(db.settings.salesIva) || 0;
  const rows = {};
  const row = (k) => rows[k] || (rows[k] = { key: k, sales: 0, salesBase: 0, ivaOut: 0, orders: 0, cash: 0, card: 0, expenses: 0, expBase: 0, ivaIn: 0 });
  for (const d of eachDay(from, to)) {
    const s = db.sales[d]; if (!s) continue;
    const b = row(bucketOf(d, group));
    const tax = s.tax > 0 ? s.tax : r2(s.gross * rate / (100 + rate));
    b.sales += s.gross; b.ivaOut += tax; b.salesBase += s.gross - tax;
    b.orders += s.count; b.cash += s.cash; b.card += s.card;
  }
  const byCat = {};
  const list = [];
  for (const e of db.expenses) {
    if (e.date < from || e.date > to) continue;
    const vat = r2(e.amount * e.iva / (100 + e.iva));
    const b = row(bucketOf(e.date, group));
    b.expenses += e.amount; b.ivaIn += vat; b.expBase += e.amount - vat;
    const c = byCat[e.category] || (byCat[e.category] = { amount: 0, count: 0 });
    c.amount += e.amount; c.count++;
    list.push(Object.assign({ vat }, e));
  }
  const tot = { sales: 0, salesBase: 0, ivaOut: 0, orders: 0, cash: 0, card: 0, expenses: 0, expBase: 0, ivaIn: 0 };
  const series = Object.values(rows).sort((a, b) => a.key < b.key ? -1 : 1);
  for (const b of series) {
    for (const k of Object.keys(tot)) { b[k] = r2(b[k]); tot[k] += b[k]; }
    b.profit = r2(b.salesBase - b.expBase);
  }
  for (const k of Object.keys(tot)) tot[k] = r2(tot[k]);
  tot.profit = r2(tot.salesBase - tot.expBase);        // прибуток до податку на прибуток/IRPF, без IVA
  tot.ivaToPay = r2(tot.ivaOut - tot.ivaIn);
  tot.avgTicket = tot.orders ? r2(tot.sales / tot.orders) : 0;
  tot.margin = tot.salesBase > 0 ? r2(tot.profit / tot.salesBase * 100) : 0;
  list.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
  return {
    from, to, group, total: tot, series, byCategory: byCat, expenses: list,
    categories: db.categories, recurring: db.recurring, settings: db.settings,
    lastSync: db.lastSync, persistent: PERSISTENT,
  };
}

// ---- CSV (; та BOM — Excel в Іспанії) ----
const q = (v) => { const s = String(v == null ? '' : v); return /[;"\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const num = (n) => String(r2(n)).replace('.', ',');
function toCsv(type, from, to, group) {
  const rep = report(from, to, group || 'day');
  const catName = (k) => { const c = db.categories.find(c => c.key === k); return c ? c.es : k; };
  const L = [];
  if (type === 'gastos') {
    L.push(['Fecha', 'Categoría', 'Concepto', 'Proveedor', 'Importe total', 'Tipo IVA %', 'Base imponible', 'IVA soportado', 'Pago'].join(';'));
    for (const e of rep.expenses.slice().reverse()) L.push([e.date, q(catName(e.category)), q(e.desc), q(e.supplier), num(e.amount), e.iva, num(e.amount - e.vat), num(e.vat), e.paid].join(';'));
  } else if (type === 'ventas') {
    L.push(['Fecha', 'Pedidos', 'Ventas (IVA incl.)', 'IVA repercutido', 'Base imponible', 'Efectivo', 'Tarjeta', 'Otros', 'Devoluciones'].join(';'));
    const rate = Number(db.settings.salesIva) || 0;
    for (const d of eachDay(from, to)) {
      const s = db.sales[d]; if (!s) continue;
      const tax = s.tax > 0 ? s.tax : r2(s.gross * rate / (100 + rate));
      L.push([d, s.count, num(s.gross), num(tax), num(s.gross - tax), num(s.cash), num(s.card), num(s.other), num(s.refunds)].join(';'));
    }
  } else {
    L.push(['Periodo', 'Pedidos', 'Ventas (IVA incl.)', 'Base ventas', 'IVA repercutido', 'Gastos (IVA incl.)', 'Base gastos', 'IVA soportado', 'Beneficio (base)', 'IVA a ingresar'].join(';'));
    for (const b of rep.series) L.push([b.key, b.orders, num(b.sales), num(b.salesBase), num(b.ivaOut), num(b.expenses), num(b.expBase), num(b.ivaIn), num(b.profit), num(b.ivaOut - b.ivaIn)].join(';'));
    const t = rep.total;
    L.push(['TOTAL', t.orders, num(t.sales), num(t.salesBase), num(t.ivaOut), num(t.expenses), num(t.expBase), num(t.ivaIn), num(t.profit), num(t.ivaToPay)].join(';'));
  }
  return '\uFEFF' + L.join('\r\n') + '\r\n';
}

function setSalesIva(v) { load(); v = Number(v); if (![0, 4, 10, 21].includes(v)) throw new Error('IVA'); db.settings.salesIva = v; save(); return db.settings; }

module.exports = { setSalesIva, load, ensureSales, report, addExpense, updateExpense, deleteExpense, addCategory, saveRecurring, materializeRecurring, toCsv, today, addDays, validDate, weekStart, PERSISTENT, aggregate, FILE };
