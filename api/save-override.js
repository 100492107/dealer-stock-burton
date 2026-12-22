/**
 * Shared team edits — notes, service history, owners, flags, PEG, reserved, prep, sold by, SPOTiCAR, features.
 *
 * GET  → current overrides.json (read-only).
 * POST → save edits for one registration. Signed-in managers only
 *        (Authorization: Bearer <token from /api/login>).
 */
const { userFromRequest } = require('../lib/auth');
const { readJson, updateJsonFile } = require('../lib/github');

const PATH = 'overrides.json';
const CATEGORIES = ['Stock', 'New', 'Demonstrators', 'Pre-reg', 'Commercials', 'Arriving Soon', 'Sold', 'Delivered'];
const MAX_TEXT = 2000;
const MAX_SHORT = 120;
const MAX_NOTES = 200;
const MAX_LIST = 60;

const isIsoDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const num = (v) => { const n = Number(v); return v === '' || v == null || !isFinite(n) ? null : n; };
const MANUAL_VEHICLE_TEXT = ['make', 'model', 'derivative', 'transmission', 'fuel', 'body_type', 'colour', 'image_url'];
const MANUAL_VEHICLE_NUM = ['mileage', 'model_year', 'doors', 'retail_price'];
function cleanManualVehicle(mv) {
  if (!mv || typeof mv !== 'object') return null;
  const out = {};
  for (const k of MANUAL_VEHICLE_TEXT) if (mv[k] !== undefined) out[k] = str(mv[k], k === 'image_url' ? 500 : MAX_SHORT);
  for (const k of MANUAL_VEHICLE_NUM) if (mv[k] !== undefined) out[k] = num(mv[k]);
  if (out.image_url && !/^https:\/\//i.test(out.image_url)) out.image_url = '';
  if (isIsoDate(mv.bring_into_stock_date)) out.bring_into_stock_date = mv.bring_into_stock_date;
  if (!out.make || !out.model) throw { status: 400, message: 'Make and model are required' };
  return out;
}
// Manager changes to details that come from the Pentagon website. Each is stored with the
// website's value at the time ("site"); the app shows the manager's value until the website changes.
const SITE_EDIT_NUM = ['retail_price', 'mileage', 'model_year'];
const SITE_EDIT_TEXT = ['derivative', 'fuel', 'transmission', 'colour'];
function cleanSiteEdits(se) {
  if (!se || typeof se !== 'object' || Array.isArray(se)) throw { status: 400, message: 'Invalid edits' };
  const out = {};
  for (const [k, e] of Object.entries(se)) {
    const isNum = SITE_EDIT_NUM.includes(k), isText = SITE_EDIT_TEXT.includes(k), isDate = k === 'bring_into_stock_date';
    if (!isNum && !isText && !isDate) continue;
    if (e == null) { out[k] = null; continue; }            // back to the website's value
    if (typeof e !== 'object') throw { status: 400, message: 'Invalid edit for ' + k };
    let value;
    if (isNum) { value = num(e.value); if (value == null || value < 0) throw { status: 400, message: 'Enter a valid number for ' + k }; }
    else if (isDate) { if (!isIsoDate(e.value)) throw { status: 400, message: 'Enter a valid date' }; value = e.value; }
    else value = str(e.value, k === 'derivative' ? 300 : MAX_SHORT);
    const site = e.site == null ? null : (isNum ? num(e.site) : str(e.site, 300));
    out[k] = { value, site };
  }
  return out;
}
const str = (v, max) => String(v == null ? '' : v).slice(0, max);
const strList = (v, max) => (Array.isArray(v) ? v : []).slice(0, MAX_LIST).map(x => str(x, max)).filter(Boolean);
const cleanNotes = (v) => (Array.isArray(v) ? v : []).slice(0, MAX_NOTES)
  .filter(n => n && typeof n === 'object')
  .map(n => ({ date: str(n.date, MAX_SHORT), text: str(n.text, MAX_TEXT), ...(n.by ? { by: str(n.by, MAX_SHORT) } : {}) }));

/** Validate the request body into a patch. Throws { status, message } on bad input. */
function buildPatch(body, user) {
  const p = {};
  if (body.service_history !== undefined) p.service_history = str(body.service_history, MAX_SHORT);
  if (body.service_history_notes !== undefined) p.service_history_notes = str(body.service_history_notes, MAX_TEXT);
  if (body.status_flags !== undefined) p.status_flags = strList(body.status_flags, MAX_SHORT);
  if (body.special_offer !== undefined) p.special_offer = str(body.special_offer, MAX_TEXT);
  if (body.category !== undefined) {
    if (!CATEGORIES.includes(body.category)) throw { status: 400, message: 'Unknown category' };
    p.category = body.category;
  }
  if (body.peg_number !== undefined) p.peg_number = str(body.peg_number, MAX_SHORT);
  if (body.dealer_peg !== undefined) p.dealer_peg = str(body.dealer_peg, MAX_SHORT);
  if (body.prep_status !== undefined) p.prep_status = str(body.prep_status, MAX_SHORT);
  if (body.reserved_by !== undefined) p.reserved_by = str(body.reserved_by, MAX_SHORT);
  if (body.reserved_at !== undefined) p.reserved_at = str(body.reserved_at, MAX_SHORT);
  if (body.sold_by !== undefined) p.sold_by = str(body.sold_by, MAX_SHORT);
  if (body.sold_date !== undefined) p.sold_date = body.sold_date ? str(body.sold_date, MAX_SHORT) : undefined;
  if (body.site_edits !== undefined) p.site_edits = cleanSiteEdits(body.site_edits);
  // Number of owners: a whole number 0–20; blank clears it
  if (body.owners !== undefined) {
    const n = num(body.owners);
    if (n == null) p.owners = undefined;
    else if (!Number.isInteger(n) || n < 0 || n > 20) throw { status: 400, message: 'Number of owners must be a whole number from 0 to 20' };
    else p.owners = n;
  }
  // Delivered date: a valid YYYY-MM-DD sets it, anything else clears it
  if (body.delivered_date !== undefined) p.delivered_date = isIsoDate(body.delivered_date) ? body.delivered_date : undefined;
  // Remove a car completely (Sold / Delivered / added by hand); removed:false undoes it
  if (body.removed !== undefined) p.removed_at = body.removed ? new Date().toISOString() : undefined;
  if (body.manual_vehicle !== undefined) p.manual_vehicle = cleanManualVehicle(body.manual_vehicle);
  if (body.spoticar !== undefined) p.spoticar = !!body.spoticar;
  if (body.key_features !== undefined) p.key_features = strList(body.key_features, MAX_SHORT);
  if (body.notes !== undefined) p.notes = cleanNotes(body.notes);
  if (body.add_note) {
    p.add_note = {
      date: new Date().toLocaleString('en-GB', { timeZone: 'Europe/London' }),
      text: str(body.add_note, MAX_TEXT),
      by: str(body.by || user.name || user.u || 'team', MAX_SHORT),
    };
  }
  return p;
}

function applyPatch(prev, p) {
  const next = { ...prev };
  for (const [k, v] of Object.entries(p)) {
    if (k === 'add_note') continue;
    if (k === 'site_edits') {
      const merged = { ...(prev.site_edits || {}) };
      for (const [f, e] of Object.entries(v)) { if (e === null) delete merged[f]; else merged[f] = e; }
      if (Object.keys(merged).length) next.site_edits = merged; else delete next.site_edits;
      continue;
    }
    if (v === undefined || v === null) delete next[k];
    else next[k] = v;
  }
  if (p.add_note) {
    const notes = Array.isArray(next.notes) ? next.notes.slice() : [];
    notes.unshift(p.add_note);
    next.notes = notes.slice(0, MAX_NOTES);
  }
  if (p.spoticar !== undefined) {
    const flags = Array.isArray(next.status_flags) ? next.status_flags.filter(f => !/spoticar/i.test(String(f))) : [];
    if (p.spoticar) flags.push('SPOTiCAR');
    next.status_flags = flags;
  }
  next.updatedAt = new Date().toISOString();
  return next;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();

  try {
    if (req.method === 'GET') {
      const file = await readJson(PATH, {});
      return res.status(200).json(file.data && typeof file.data === 'object' ? file.data : {});
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const user = userFromRequest(req);
    if (!user) return res.status(401).json({ error: 'Please sign in again' });
    if (user.role !== 'manager') return res.status(403).json({ error: 'Only managers can make changes' });

    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { return res.status(400).json({ error: 'Invalid JSON' }); }
    }
    body = body && typeof body === 'object' ? body : {};
    const reg = String(body.registration || body.id || '').toUpperCase().replace(/\s+/g, '');
    if (!reg || !/^[A-Z0-9]{2,12}$/.test(reg)) return res.status(400).json({ error: 'registration required' });

    let patch;
    try { patch = buildPatch(body, user); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message || 'Invalid input' }); }

    let saved;
    const result = await updateJsonFile(PATH, {}, (overrides) => {
      const all = overrides && typeof overrides === 'object' && !Array.isArray(overrides) ? overrides : {};
      saved = applyPatch(all[reg] || {}, patch);
      all[reg] = saved;
      return all;
    }, `Update overrides for ${reg}`);

    if (!result.ok) {
      return res.status(502).json({ error: 'GitHub write failed', status: result.status, detail: result.detail });
    }
    return res.status(200).json({ ok: true, registration: reg, override: saved });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
};
