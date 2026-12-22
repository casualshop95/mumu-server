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

router.get('/finance-export', guard, async (req, res) => {
  const { from, to, group } = range(req);
  const type = ['gastos', 'ventas', 'resumen'].includes(req.query.type) ? req.query.type : 'resumen';
  try { await fin.ensureSales(from, to, process.env.LOYVERSE_ACCESS_TOKEN); } catch (e) { console.error('finance export sync:', e.message); }
  fin.materializeRecurring();
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="mumu-${type}-${from}_${to}.csv"`);
  res.send(fin.toCsv(type, from, to, group));
});

module.exports = router;
