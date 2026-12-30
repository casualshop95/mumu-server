// financeRoutes.js — /admin/finance*  (захист ?key=ADMIN_SECRET)
const express = require('express');
const fs = require('fs');
const path = require('path');
const fin = require('./financeStore');
const router = express.Router();

const ok = (req) => req.query.key && req.query.key === process.env.ADMIN_SECRET;
const guard = (req, res, next) => ok(req) ? next() : res.status(403).send('Clave incorrecta.');
const range = (req) => {
  let from = req.query.from, to = req.query.to;
  if (!fin.validDate(to)) to = fin.today();
  if (!fin.validDate(from)) from = fin.addDays(to, -29);
  if (from > to) from = to;
  const g = ['day', 'week', 'month'].includes(req.query.group) ? req.query.group : 'day';
  return { from, to, group: g };
};

router.get('/finance', guard, (req, res) => {
  res.type('html').send(fs.readFileSync(path.join(__dirname, 'adminFinance.html'), 'utf8'));
});

router.get('/finance-data', guard, async (req, res) => {
  const { from, to, group } = range(req);
  let syncError = null;
  try { await fin.ensureSales(from, to, process.env.LOYVERSE_ACCESS_TOKEN, req.query.force === '1'); }
  catch (e) { syncError = String(e.message || e); console.error('finance sync:', syncError); }
  try {
    fin.materializeRecurring();
    res.json(Object.assign(fin.report(from, to, group), { syncError }));
  } catch (e) { res.status(500).json({ error: String(e.message) }); }
});

router.post('/finance-expense', guard, (req, res) => {
  try {
    const b = req.body || {};
    if (b.action === 'delete') { fin.deleteExpense(String(b.id)); return res.json({ ok: true }); }
    if (b.action === 'update') return res.json({ ok: true, expense: fin.updateExpense(String(b.id), b) });
    return res.json({ ok: true, expense: fin.addExpense(b) });
  } catch (e) { res.status(400).json({ error: String(e.message) }); }
});

router.post('/finance-settlement', guard, (req, res) => {
  try {
    const b = req.body || {};
    if (b.action === 'delete') { fin.deleteSettlement(String(b.id)); return res.json({ ok: true }); }
    return res.json({ ok: true, settlement: fin.saveSettlement(b) });
  } catch (e) { res.status(400).json({ error: String(e.message) }); }
});

router.post('/finance-category', guard, (req, res) => {
  try { res.json({ ok: true, key: fin.addCategory((req.body || {}).name) }); }
  catch (e) { res.status(400).json({ error: String(e.message) }); }
});

router.post('/finance-recurring', guard, (req, res) => {
  try { fin.saveRecurring((req.body || {}).list); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: String(e.message) }); }
});

router.post('/finance-settings', guard, (req, res) => {
  try { res.json({ ok: true, settings: fin.setSalesIva((req.body || {}).salesIva) }); }
  catch (e) { res.status(400).json({ error: String(e.message) }); }
});


// --- фактури: тіло запиту = сам файл (Content-Type: image/jpeg | application/pdf), ім'я в ?name=
const rawFile = express.raw({ type: () => true, limit: '15mb' });
router.post('/finance-invoice', guard, rawFile, (req, res) => {
  try { res.json({ ok: true, file: fin.saveInvoice(req.body, req.query.name, req.headers['content-type']) }); }
  catch (e) { res.status(400).json({ error: String(e.message) }); }
});
router.post('/finance-scan', guard, rawFile, async (req, res) => {
  try { res.json(await fin.scanInvoice(req.body, req.headers['content-type'])); }
  catch (e) { console.error('scan:', e.message); res.json({ ai: false, error: String(e.message) }); }
});
router.get('/finance-file', guard, (req, res) => {
  try {
    const info = fin.invoiceInfo(String(req.query.id));
    if (!info) return res.status(404).send('No encontrado');
    res.set('Content-Type', info.mime); res.set('Cache-Control', 'private, no-store');
    res.send(fs.readFileSync(info.path));
  } catch (e) { res.status(400).send('bad'); }
});
router.get('/finance-invoices-zip', guard, (req, res) => {
  const { from, to } = range(req);
  const z = fin.invoicesZip(from, to);
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', `attachment; filename="facturas-${from}_${to}.zip"`);
  res.send(z.buf);
});

router.get('/finance-export', guard, async (req, res) => {
  const { from, to, group } = range(req);
  const type = ['gastos', 'ventas', 'plataformas', 'resumen'].includes(req.query.type) ? req.query.type : 'resumen';
  try { await fin.ensureSales(from, to, process.env.LOYVERSE_ACCESS_TOKEN); } catch (e) { console.error('finance export sync:', e.message); }
  fin.materializeRecurring();
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="mumu-${type}-${from}_${to}.csv"`);
  res.send(fin.toCsv(type, from, to, group));
});

module.exports = router;
