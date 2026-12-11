// menuStore.js — menú editable (precios, platos, disponibilidad) para MU-MU GRILL y HOT SPOT.
//
// El menú se guarda en un archivo JSON. Para que sobreviva a los despliegues de Railway,
// el archivo debe estar en un Volume (montado en /data): MENU_FILE=/data/menu.json
// (si existe la carpeta /data se usa automáticamente). Sin volumen funciona igual, pero
// los cambios se pierden al desplegar una versión nueva: el panel lo avisa (persistent=false).
//
// Al cargar/guardar, los precios y alias se vuelcan sobre catalog.js (PRODUCTS, EXTRAS,
// PRODUCT_SYNONYMS), así calculateTotal / publicOrder / voz usan los mismos precios.

const fs = require('fs');
const path = require('path');
const catalog = require('./catalog');
let loyverse = null;
try { loyverse = require('./loyverseCatalog'); } catch (e) { /* sin Loyverse en pruebas */ }

const DEFAULT_FILE = path.join(__dirname, 'defaultMenu.json');
const DATA_DIR_EXISTS = (() => { try { return fs.statSync('/data').isDirectory(); } catch (e) { return false; } })();
const MENU_FILE = process.env.MENU_FILE || (DATA_DIR_EXISTS ? '/data/menu.json' : path.join(__dirname, 'menu.json'));
const PERSISTENT = !!process.env.MENU_FILE || DATA_DIR_EXISTS;
const BRANDS = ['mumu', 'hotspot'];
const LIMITS = { maxItems: 400, name: 80, text: 400, list: 30 };

let menu = null;
const baseSynonyms = new Set(); // sinónimos añadidos por nosotros (para poder retirarlos)

function clone(o) { return JSON.parse(JSON.stringify(o)); }
function norm(s) { return catalog.normalize(s); }

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function loadFromDisk() {
  try { menu = readJson(MENU_FILE); }
  catch (e) {
    if (e.code !== 'ENOENT') console.error('[menu] no se pudo leer', MENU_FILE, e.message);
    menu = readJson(DEFAULT_FILE);
    menu.updated_at = menu.updated_at || null;
  }
  if (!menu.deleted) menu.deleted = [];
  applyToCatalog();
}

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function saveToDisk() {
  menu.updated_at = new Date().toISOString();
  try {
    if (fs.existsSync(MENU_FILE)) {
      const dir = path.join(path.dirname(MENU_FILE), 'menu-backups');
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(MENU_FILE, path.join(dir, 'menu-' + Date.now() + '.json'));
      const old = fs.readdirSync(dir).sort();
      while (old.length > 20) fs.unlinkSync(path.join(dir, old.shift()));
    }
    atomicWrite(MENU_FILE, JSON.stringify(menu, null, 1));
  } catch (e) {
    console.error('[menu] no se pudo guardar:', e.message);
    throw new Error('No se pudo guardar en el servidor: ' + e.message);
  }
}

// --- Volcado sobre catalog.js / loyverseCatalog.js ---
function applyToCatalog() {
  const { PRODUCTS, EXTRAS, PRODUCT_SYNONYMS } = catalog;
  for (const s of baseSynonyms) delete PRODUCT_SYNONYMS[s];
  baseSynonyms.clear();

  for (const k of menu.deleted || []) {
    delete PRODUCTS[k];
    for (const [syn, target] of Object.entries(PRODUCT_SYNONYMS)) if (target === k) delete PRODUCT_SYNONYMS[syn];
    if (loyverse && loyverse.VARIANT_IDS) delete loyverse.VARIANT_IDS[k];
  }
  for (const b of BRANDS) {
    const brand = menu.brands[b]; if (!brand) continue;
    for (const c of brand.categories) for (const it of c.items) {
      PRODUCTS[it.key] = Number(it.price);
      const alias = norm(it.name);
      if (alias && alias !== it.key && !PRODUCT_SYNONYMS[alias] && PRODUCTS[alias] === undefined) { PRODUCT_SYNONYMS[alias] = it.key; baseSynonyms.add(alias); }
      for (const a of it.aliases || []) { const na = norm(a); if (na && na !== it.key && !PRODUCT_SYNONYMS[na] && PRODUCTS[na] === undefined) { PRODUCT_SYNONYMS[na] = it.key; baseSynonyms.add(na); } }
      if (it.loyverse_variant_id && loyverse && loyverse.VARIANT_IDS) loyverse.VARIANT_IDS[it.key] = it.loyverse_variant_id;
      for (const e of it.extras || []) {
        const ek = catalog.resolveExtraKey(e[0]) || norm(e[0]);
        EXTRAS[ek] = Number(e[1]);
      }
    }
  }
}

// --- Disponibilidad ---
function findItem(brandId, key) {
  const brand = menu.brands[brandId]; if (!brand) return null;
  for (const c of brand.categories) for (const it of c.items) if (it.key === key) return it;
  return null;
}
// ¿Está agotado este producto (clave canónica) en esta marca?
function isUnavailable(brandId, key) {
  const it = findItem(brandId, key);
  return !!(it && it.available === false);
}

function setAvailable(brandId, key, available) {
  const it = findItem(brandId, key);
  if (!it) throw new Error('Producto no encontrado');
  it.available = !!available;
  saveToDisk();
  return it;
}

// --- API pública del menú (sin datos internos) ---
function publicMenu(brandId) {
  const brand = menu.brands[brandId];
  if (!brand) return null;
  return {
    updated_at: menu.updated_at,
    categories: brand.categories.map(c => ({
      cat: c.cat,
      items: c.items.map(it => ({
        key: it.key, name: it.name, price: it.price, desc: it.desc || '', ing: it.ing || '',
        mods: it.mods || [], extras: it.extras || [], meat: !!it.meat, img: it.img || '',
        available: it.available !== false,
        name_en: it.name_en || '', desc_en: it.desc_en || '', ing_en: it.ing_en || '',
      })),
    })).filter(c => c.items.length),
  };
}

function adminMenu() {
  return { menu: clone(menu), persistent: PERSISTENT, file: MENU_FILE };
}

// --- Validación y guardado completo ---
function str(v, max, what) {
  const s = String(v == null ? '' : v).trim();
  if (s.length > max) throw new Error(what + ' demasiado largo');
  return s;
}

function sanitize(input) {
  if (!input || typeof input !== 'object' || !input.brands) throw new Error('Formato de menú no válido');
  const out = { version: 1, brands: {}, deleted: [] };
  let count = 0;
  const priceOf = new Map(); // key -> precio (misma clave = mismo precio en ambas marcas)
  const extraPrice = new Map();
  for (const b of BRANDS) {
    const src = input.brands[b];
    if (!src || !Array.isArray(src.categories)) throw new Error('Falta la marca ' + b);
    const usedKeys = new Set();
    const cats = [];
    for (const c of src.categories) {
      const cat = str(c.cat, 40, 'Categoría');
      if (!cat) throw new Error('Hay una categoría sin nombre');
      const items = [];
      for (const it of c.items || []) {
        if (++count > LIMITS.maxItems) throw new Error('Demasiados productos');
        const name = str(it.name, LIMITS.name, 'Nombre');
        if (!name) throw new Error('Hay un producto sin nombre');
        const price = Number(it.price);
        if (!isFinite(price) || price < 0 || price > 500) throw new Error('Precio no válido en "' + name + '"');
        let key = str(it.key, 80, 'Clave') || norm(name);
        if (!key) throw new Error('Nombre no válido: "' + name + '"');
        if (usedKeys.has(key)) throw new Error('Producto duplicado: "' + name + '"');
        usedKeys.add(key);
        const p2 = Math.round(price * 100) / 100;
        if (priceOf.has(key) && priceOf.get(key) !== p2) throw new Error('"' + name + '" tiene precios distintos en MU-MU y HOT SPOT; deben coincidir');
        priceOf.set(key, p2);
        const list = (arr, what) => (Array.isArray(arr) ? arr : []).slice(0, LIMITS.list).map(x => str(x, 80, what)).filter(Boolean);
        const extras = (Array.isArray(it.extras) ? it.extras : []).slice(0, LIMITS.list).map(e => {
          const en = str(e && e[0], 80, 'Extra'); const ep = Math.round(Number(e && e[1]) * 100) / 100;
          if (!en) return null;
          if (!isFinite(ep) || ep < 0 || ep > 100) throw new Error('Precio de extra no válido en "' + name + '"');
          const ek = catalog.resolveExtraKey(en) || norm(en);
          if (extraPrice.has(ek) && extraPrice.get(ek) !== ep) throw new Error('El extra "' + en + '" tiene precios distintos en distintos productos; deben coincidir');
          extraPrice.set(ek, ep);
          return [en, ep];
        }).filter(Boolean);
        const img = str(it.img, 80, 'Imagen').replace(/[^a-zA-Z0-9_\-]/g, '');
        const vid = str(it.loyverse_variant_id, 60, 'ID Loyverse');
        if (vid && !/^[0-9a-fA-F\-]{20,60}$/.test(vid)) throw new Error('ID de Loyverse no válido en "' + name + '"');
        items.push({
          key, name, price: p2,
          desc: str(it.desc, LIMITS.text, 'Descripción'), ing: str(it.ing, LIMITS.text, 'Ingredientes'),
          mods: list(it.mods, 'Modificación'), extras, meat: !!it.meat, img,
          available: it.available !== false,
          name_en: str(it.name_en, LIMITS.name, 'Nombre EN'), desc_en: str(it.desc_en, LIMITS.text, 'Descripción EN'), ing_en: str(it.ing_en, LIMITS.text, 'Ingredientes EN'),
          aliases: list(it.aliases, 'Alias'),
          loyverse_variant_id: vid || undefined,
        });
      }
      cats.push({ cat, items });
    }
    out.brands[b] = { categories: cats };
  }
  return { out, usedKeys: new Set(priceOf.keys()) };
}

// Guarda el menú completo. La disponibilidad ("agotado") NO se toma del cliente para
// productos que ya existen: solo cambia con setAvailable (evita pisar cambios hechos
// desde otro móvil con una página antigua).
function saveFull(input) {
  const { out, usedKeys } = sanitize(input);
  for (const b of BRANDS) for (const c of out.brands[b].categories) for (const it of c.items) {
    const cur = findItem(b, it.key);
    if (cur) it.available = cur.available !== false;
  }
  // productos eliminados: estaban en el menú y ya no están
  const before = new Set();
  for (const b of BRANDS) for (const c of menu.brands[b].categories) for (const it of c.items) before.add(it.key);
  const deleted = new Set(menu.deleted || []);
  for (const k of before) if (!usedKeys.has(k)) deleted.add(k);
  for (const k of usedKeys) deleted.delete(k);
  out.deleted = [...deleted];
  const prev = menu;
  menu = out;
  try { saveToDisk(); } catch (e) { menu = prev; throw e; }
  applyToCatalog();
  return menu;
}

function getBrandForOrder(body) {
  return body && (body.brand === 'hot_spot' || body.brand === 'hotspot') ? 'hotspot' : 'mumu';
}

loadFromDisk();

module.exports = {
  publicMenu, adminMenu, saveFull, setAvailable, isUnavailable, getBrandForOrder,
  MENU_FILE, PERSISTENT, BRANDS,
};
