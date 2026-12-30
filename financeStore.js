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
  db.settlements = db.settlements || [];
  db.suppliers = db.suppliers || {};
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
const vatOf = (e) => r2(e.lines ? e.lines.reduce((t, l) => t + l.amount * l.iva / (100 + l.iva), 0) : e.amount * e.iva / (100 + e.iva));
function cleanExpense(b, id) {
  let lines;
  if (Array.isArray(b.lines) && b.lines.length > 1) {
    lines = b.lines.slice(0, 6).map(l => ({ amount: r2(String(l.amount).replace(',', '.')), iva: IVA_RATES.includes(Number(l.iva)) ? Number(l.iva) : 0 })).filter(l => l.amount > 0);
    if (lines.length < 2) lines = undefined;
  }
  const amount = lines ? r2(lines.reduce((t, l) => t + l.amount, 0)) : r2(String(b.amount).replace(',', '.'));
  if (!(amount > 0) || amount > 1e7) throw new Error('Невірна сума');
  if (!validDate(b.date)) throw new Error('Невірна дата');
  const iva = lines ? lines.slice().sort((x, y) => y.amount - x.amount)[0].iva : (IVA_RATES.includes(Number(b.iva)) ? Number(b.iva) : 0);
  const cat = String(b.category || 'otros').slice(0, 40);
  return {
    id, date: b.date, category: cat, amount, iva, lines,
    desc: String(b.desc || '').slice(0, 120),
    supplier: String(b.supplier || '').slice(0, 80),
    paid: b.paid === 'card' || b.paid === 'cash' || b.paid === 'bank' ? b.paid : '',
    rec: b.rec || undefined,
    file: b.file && /^[a-z0-9]{6,30}$/.test(b.file.id || '') ? { id: b.file.id, name: String(b.file.name || '').slice(0, 80), mime: String(b.file.mime || '') } : undefined,
  };
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
function learnSupplier(e) {
  if (!e.supplier) return;
  db.suppliers[e.supplier] = { category: e.category, iva: e.iva, rates: e.lines ? e.lines.map(l => l.iva) : null };
}
function addExpense(b) { load(); const e = cleanExpense(b, newId()); db.expenses.push(e); learnSupplier(e); save(); return e; }
function updateExpense(id, b) {
  load(); const i = db.expenses.findIndex(x => x.id === id);
  if (i < 0) throw new Error('Не знайдено');
  db.expenses[i] = cleanExpense(Object.assign({}, db.expenses[i], b), id); learnSupplier(db.expenses[i]); save(); return db.expenses[i];
}
function deleteExpense(id) {
  load();
  const e = db.expenses.find(x => x.id === id);
  if (e && e.rec) { db.skipRec = db.skipRec || []; db.skipRec.push(e.rec); }
  if (e && e.file) { try { fs.unlinkSync(invoicePath(e.file.id)); } catch (x) {} }
  db.expenses = db.expenses.filter(x => x.id !== id); save();
}


// ---- фактури (файли) ----
const INV_DIR = process.env.INVOICE_DIR || path.join(DIR, 'invoices');
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
function invoicePath(id) {
  if (!/^[a-z0-9]{6,30}$/.test(id || '')) throw new Error('bad id');
  const f = fs.readdirSync(INV_DIR).find(n => n.startsWith(id + '.'));
  return path.join(INV_DIR, f || (id + '.none'));
}
function saveInvoice(buf, name, mime) {
  mime = String(mime || '').split(';')[0].trim().toLowerCase();
  if (!EXT[mime]) throw new Error('Дозволені лише JPG, PNG, WEBP, PDF');
  if (!buf || !buf.length) throw new Error('Порожній файл');
  fs.mkdirSync(INV_DIR, { recursive: true });
  const id = newId();
  fs.writeFileSync(path.join(INV_DIR, id + '.' + EXT[mime]), buf);
  return { id, name: String(name || 'factura').slice(0, 80), mime };
}
function invoiceInfo(id) {
  const p = invoicePath(id);
  if (!fs.existsSync(p)) return null;
  const ext = path.extname(p).slice(1);
  return { path: p, mime: Object.keys(EXT).find(k => EXT[k] === ext) };
}

// Автозаповнення з фото/PDF через Claude API (потрібна змінна ANTHROPIC_API_KEY; без неї — ручне заповнення)
async function scanInvoice(buf, mime) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { ai: false };
  mime = String(mime || '').split(';')[0].trim().toLowerCase();
  load();
  const keys = db.categories.map(c => c.key).join(', ');
  const block = mime === 'application/pdf'
    ? { type: 'document', source: { type: 'base64', media_type: mime, data: buf.toString('base64') } }
    : { type: 'image', source: { type: 'base64', media_type: mime, data: buf.toString('base64') } };
  const prompt = 'Esta es una factura o ticket de un restaurante en España. Devuelve SOLO un JSON (sin texto extra) con: ' +
    '{"date":"YYYY-MM-DD","supplier":"nombre del proveedor","total":número total con IVA incluido,"iva":tipo de IVA principal (0, 4, 10 o 21),' +
    '"category":una de [' + keys + '],"desc":"concepto breve (máx 60 caracteres)",' +
    '"lines":si hay VARIOS tipos de IVA, lista [{"total":importe con IVA de ese tipo,"iva":tipo}], si no, null}. Si un dato no se ve, usa null.';
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: 400, messages: [{ role: 'user', content: [block, { type: 'text', text: prompt }] }] }),
  });
  const data = await resp.json().catch(() => null);
  if (!resp.ok) throw new Error('AI ' + resp.status + ' ' + JSON.stringify(data || {}).slice(0, 160));
  const text = ((data.content || []).find(c => c.type === 'text') || {}).text || '';
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('AI: порожня відповідь');
  const j = JSON.parse(m[0]);
  const out = { ai: true };
  if (validDate(j.date)) out.date = j.date;
  if (j.supplier) out.supplier = String(j.supplier).slice(0, 80);
  if (Number(j.total) > 0) out.amount = r2(j.total);
  if (IVA_RATES.includes(Number(j.iva))) out.iva = Number(j.iva);
  if (db.categories.some(c => c.key === j.category)) out.category = j.category;
  if (Array.isArray(j.lines) && j.lines.length > 1) {
    const ls = j.lines.map(l => ({ amount: r2(l.total), iva: Number(l.iva) })).filter(l => l.amount > 0 && IVA_RATES.includes(l.iva));
    if (ls.length > 1) { out.lines = ls; out.amount = r2(ls.reduce((t, l) => t + l.amount, 0)); }
  }
  if (j.desc) out.desc = String(j.desc).slice(0, 120);
  return out;
}

// ---- ZIP (без стиснення) з фактурами за період — для gestor ----
const CRC = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b) => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
function invoicesZip(from, to) {
  load();
  const files = [];
  const used = new Set();
  const withFile = db.expenses.filter(x => x.file && x.date >= from && x.date <= to)
    .concat(db.settlements.filter(x => x.file && x.date >= from && x.date <= to).map(x => ({ date: x.date, file: x.file, supplier: x.platform, desc: x.platform, category: 'plataforma', amount: r2(gross(x.income) - gross(x.costs)) })));
  for (const e of withFile.sort((a, b) => a.date < b.date ? -1 : 1)) {
    const info = invoiceInfo(e.file.id); if (!info) continue;
    const safe = (e.supplier || e.desc || e.category).replace(/[^\w\-]+/g, '_').slice(0, 30);
    let name = `${e.date}_${safe}_${String(e.amount).replace('.', ',')}EUR.${path.extname(info.path).slice(1)}`;
    while (used.has(name)) name = '1_' + name;
    used.add(name);
    files.push({ name, data: fs.readFileSync(info.path) });
  }
  const parts = [], cen = [];
  let off = 0;
  for (const f of files) {
    const nb = Buffer.from(f.name, 'utf8'), crc = crc32(f.data);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(f.data.length, 18); h.writeUInt32LE(f.data.length, 22); h.writeUInt16LE(nb.length, 26);
    parts.push(h, nb, f.data);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(f.data.length, 20); c.writeUInt32LE(f.data.length, 24); c.writeUInt16LE(nb.length, 28); c.writeUInt32LE(off, 42);
    cen.push(c, nb);
    off += 30 + nb.length + f.data.length;
  }
  const cdir = Buffer.concat(cen);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cdir.length, 12); end.writeUInt32LE(off, 16);
  return { buf: Buffer.concat([...parts, cdir, end]), count: files.length };
}


// ---- розрахунки з платформами (Uber Eats, Just Eat, Cloudtown…): доходи + комісії/утримання в одному документі ----
const PLATFORMS = ['Uber Eats', 'Just Eat', 'Cloudtown Brands', 'Otra'];
const cleanLine = (l, withCat) => {
  const amount = r2(String(l.amount).replace(',', '.'));
  if (!(amount > 0)) return null;
  const o = { label: String(l.label || '').slice(0, 80), amount, iva: IVA_RATES.includes(Number(l.iva)) ? Number(l.iva) : 0 };
  if (withCat) o.category = String(l.category || 'comisiones').slice(0, 40);
  return o;
};
function cleanSettlement(b, id) {
  if (!validDate(b.date)) throw new Error('Невірна дата');
  const income = (Array.isArray(b.income) ? b.income : []).slice(0, 10).map(l => cleanLine(l, false)).filter(Boolean);
  const costs = (Array.isArray(b.costs) ? b.costs : []).slice(0, 10).map(l => cleanLine(l, true)).filter(Boolean);
  if (!income.length && !costs.length) throw new Error('Додайте хоча б один рядок із сумою');
  const f = b.file;
  return {
    id, date: b.date, platform: String(b.platform || 'Otra').slice(0, 40), income, costs,
    note: String(b.note || '').slice(0, 120),
    file: f && /^[a-z0-9]{6,30}$/.test(f.id || '') ? { id: f.id, name: String(f.name || '').slice(0, 80), mime: String(f.mime || '') } : undefined,
  };
}
function saveSettlement(b) {
  load();
  if (b.id) {
    const i = db.settlements.findIndex(x => x.id === b.id);
    if (i < 0) throw new Error('Не знайдено');
    db.settlements[i] = cleanSettlement(b, b.id); save(); return db.settlements[i];
  }
  const e = cleanSettlement(b, newId()); db.settlements.push(e); save(); return e;
}
function deleteSettlement(id) {
  load();
  const e = db.settlements.find(x => x.id === id);
  if (e && e.file) { try { fs.unlinkSync(invoicePath(e.file.id)); } catch (x) {} }
  db.settlements = db.settlements.filter(x => x.id !== id); save();
}
const gross = (arr) => r2(arr.reduce((t, l) => t + l.amount, 0));
const vatLine = (l) => r2(l.amount * l.iva / (100 + l.iva));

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
  const row = (k) => rows[k] || (rows[k] = { key: k, sales: 0, salesBase: 0, ivaOut: 0, orders: 0, cash: 0, card: 0, platform: 0, expenses: 0, expBase: 0, ivaIn: 0 });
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
    const vat = vatOf(e);
    const b = row(bucketOf(e.date, group));
    b.expenses += e.amount; b.ivaIn += vat; b.expBase += e.amount - vat;
    const c = byCat[e.category] || (byCat[e.category] = { amount: 0, count: 0 });
    c.amount += e.amount; c.count++;
    list.push(Object.assign({ vat }, e));
  }
  const plat = {};
  const settlements = [];
  for (const st of db.settlements) {
    if (st.date < from || st.date > to) continue;
    const b = row(bucketOf(st.date, group));
    const p = plat[st.platform] || (plat[st.platform] = { income: 0, costs: 0 });
    for (const l of st.income) { const v = vatLine(l); b.sales += l.amount; b.platform += l.amount; b.ivaOut += v; b.salesBase += l.amount - v; p.income += l.amount; }
    for (const l of st.costs) {
      const v = vatLine(l);
      b.expenses += l.amount; b.ivaIn += v; b.expBase += l.amount - v; p.costs += l.amount;
      const c = byCat[l.category] || (byCat[l.category] = { amount: 0, count: 0 });
      c.amount += l.amount; c.count++;
      list.push({ id: 's:' + st.id, settle: st.id, date: st.date, category: l.category, amount: l.amount, iva: l.iva, vat: v, desc: st.platform + ' — ' + l.label, supplier: st.platform, file: st.file });
    }
    settlements.push(Object.assign({ incomeTotal: gross(st.income), costsTotal: gross(st.costs), net: r2(gross(st.income) - gross(st.costs)) }, st));
  }
  settlements.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
  const tot = { sales: 0, salesBase: 0, ivaOut: 0, orders: 0, cash: 0, card: 0, platform: 0, expenses: 0, expBase: 0, ivaIn: 0 };
  const series = Object.values(rows).sort((a, b) => a.key < b.key ? -1 : 1);
  for (const b of series) {
    for (const k of Object.keys(tot)) { b[k] = r2(b[k]); tot[k] += b[k]; }
    b.profit = r2(b.salesBase - b.expBase);
  }
  for (const k of Object.keys(tot)) tot[k] = r2(tot[k]);
  tot.profit = r2(tot.salesBase - tot.expBase);        // прибуток до податку на прибуток/IRPF, без IVA
  tot.ivaToPay = r2(tot.ivaOut - tot.ivaIn);
  tot.avgTicket = tot.orders ? r2((tot.sales - tot.platform) / tot.orders) : 0;
  tot.margin = tot.salesBase > 0 ? r2(tot.profit / tot.salesBase * 100) : 0;
  list.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
  return {
    from, to, group, total: tot, series, byCategory: byCat, expenses: list,
    settlements, platforms: PLATFORMS, platformTotals: plat, suppliers: db.suppliers,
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
    L.push(['Fecha', 'Categoría', 'Concepto', 'Proveedor', 'Importe total', 'Tipo IVA %', 'Base imponible', 'IVA soportado', 'Pago', 'Factura adjunta'].join(';'));
    for (const e of rep.expenses.slice().reverse()) L.push([e.date, q(catName(e.category)), q(e.desc), q(e.supplier), num(e.amount), e.lines ? e.lines.map(l => l.iva).join('/') : e.iva, num(e.amount - e.vat), num(e.vat), e.paid, e.file ? 'sí' : ''].join(';'));
  } else if (type === 'plataformas') {
    L.push(['Fecha', 'Plataforma', 'Tipo', 'Concepto', 'Importe (IVA incl.)', 'Tipo IVA %', 'Base imponible', 'IVA', 'Factura adjunta'].join(';'));
    for (const st of rep.settlements.slice().reverse()) {
      for (const l of st.income) L.push([st.date, q(st.platform), 'Ingreso', q(l.label), num(l.amount), l.iva, num(l.amount - vatLine(l)), num(vatLine(l)), st.file ? 'sí' : ''].join(';'));
      for (const l of st.costs) L.push([st.date, q(st.platform), 'Gasto', q(l.label), num(l.amount), l.iva, num(l.amount - vatLine(l)), num(vatLine(l)), st.file ? 'sí' : ''].join(';'));
    }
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

module.exports = { saveSettlement, deleteSettlement, saveInvoice, invoiceInfo, scanInvoice, invoicesZip, setSalesIva, load, ensureSales, report, addExpense, updateExpense, deleteExpense, addCategory, saveRecurring, materializeRecurring, toCsv, today, addDays, validDate, weekStart, PERSISTENT, aggregate, FILE };
