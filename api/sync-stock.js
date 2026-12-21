/**
 * Stock sync — Pentagon BURTON only. Features kept once scraped; stock/sold from live listing.
 *
 * Who can run it:
 *   - Vercel's scheduled runs (vercel.json "crons", 09:00 and 18:00 UTC). If CRON_SECRET is set in
 *     Vercel, the scheduled request must carry it (Vercel adds it automatically).
 *   - A signed-in manager (Authorization: Bearer <token from /api/login>), via the "Sync stock" button.
 *
 * All data files are written in a single commit, so each sync triggers at most one redeploy
 * (none if nothing changed).
 */
const { verifyToken, bearer, safeEqual } = require('../lib/auth');
const { readJson, commitFiles, headSha, ConflictError } = require('../lib/github');
const BASE = 'https://www.pentagon-group.co.uk/inc-ajax-vehicle-results.php';
const FETCH_TIMEOUT_MS = 10000;

const QUERIES = [
  { params: 'filter=1&franchise=Group&stockType=physical&vehType=car&payType=cash&make=any&model=any&grade=any&vehCond=used&budgetType=cash&minPrice=0&maxPrice=150000&location=BURTON&sort=price%20asc&limit=300', category: 'Stock', label: 'Used cars', limit: 300 },
  { params: 'filter=1&franchise=Group&stockType=physical&vehType=car&payType=cash&make=any&model=any&grade=any&vehCond=new&budgetType=cash&minPrice=0&maxPrice=150000&location=BURTON&sort=price%20asc&limit=100', category: 'New', label: 'New cars', limit: 100 },
  { params: 'filter=1&franchise=Group&stockType=physical&vehType=van&payType=cash&make=any&model=any&grade=any&vehCond=used&budgetType=cash&minPrice=0&maxPrice=150000&location=BURTON&sort=price%20asc&limit=100', category: 'Commercials', label: 'Vans', limit: 100 },
];

function fixMake(m) {
  m = (m || '').replace(/-/g, ' ').trim();
  const map = { ds: 'DS', byd: 'BYD', bmw: 'BMW', seat: 'SEAT', cupra: 'CUPRA', 'mercedes benz': 'Mercedes-Benz', 'mercedes-benz': 'Mercedes-Benz' };
  return map[m.toLowerCase()] || m.replace(/\b\w/g, c => c.toUpperCase());
}
function isValidUkReg(reg) {
  if (!reg) return false;
  const r = reg.replace(/\s+/g, '').toUpperCase();
  return /^[A-Z]{2}\d{2}[A-Z]{3}$/.test(r) || /^[A-Z]\d{1,3}[A-Z]{3}$/.test(r) || /^[A-Z]{3}\d{1,3}[A-Z]$/.test(r);
}
function extractReg(body) {
  const candidates = [];
  let m = body.match(/data-reg=["']([A-Z0-9 ]+)["']/i);
  if (m) candidates.push(m[1].replace(/\s+/g, '').toUpperCase());
  m = body.match(/used-vehicle-photos\/\d+\/([A-Z0-9]+)-/);
  if (m) candidates.push(m[1].toUpperCase());
  const plain = body.replace(/<[^>]+>/g, ' ').toUpperCase();
  let x; const re = /\b([A-Z]{2}\d{2}\s*[A-Z]{3})\b/g;
  while ((x = re.exec(plain))) candidates.push(x[1].replace(/\s+/g, ''));
  for (const c of candidates) if (isValidUkReg(c)) return c;
  return null;
}
function tidyTitle(title) {
  if (!title) return '';
  return title.replace(/\s+/g, ' ').trim();
}

const DESIRABLE_RE = [
  /heated\s*(front\s*)?seat/i, /heated\s*steering/i, /ventilated\s*seat/i, /cooled\s*seat/i, /massage\s*seat/i,
  /electric\s*(front\s*)?seat/i, /memory\s*seat/i,
  /(?:full|part|partial)\s*leather|nappa|alcantara|dakota|vernasca|sensatec|leatherette|technoleather/i,
  /ambient\s*light/i, /panoramic/i, /sunroof/i, /glass\s*roof/i, /fixed\s*glass/i,
  /matrix\s*led/i, /\bled\s*head/i, /adaptive\s*cruise/i,
  /blind\s*spot/i, /lane\s*(?:keep|assist|depart)/i,
  /parking\s*camera/i, /revers(?:e|ing)\s*camera/i, /360|surround\s*camera/i, /parking\s*sensor/i,
  /keyless/i, /power\s*tailgate/i, /electric\s*(?:tailgate|boot)/i,
  /wireless\s*charg/i, /apple\s*carplay/i, /android\s*auto/i, /carplay/i,
  /sat\s*nav|navigation/i, /heads?\s*up|\bHUD\b/i,
  /bose|harman|meridian|premium\s*sound/i, /climate\s*control/i, /sport\s*seat/i,
];
function isDesirableFeature(name) {
  const n = (name || '').trim();
  if (!n || n.length < 3 || n.length > 120) return false;
  if (/styling/i.test(n)) return false;
  if (/leather/i.test(n) && /steering\s*wheel|gear\s*(knob|lever)|handbrake/i.test(n) && !/seat/i.test(n)) return false;
  if (/vernasca|dakota|nappa|merino|alcantara|sensatec|technoleather|full\s*leather|part\s*leather|glass\s*roof|fixed\s*glass/i.test(n)) return true;
  if (/^leather\s*[-–—]/i.test(n)) return true;
  return DESIRABLE_RE.some(re => re.test(n));
}
function mergeFeatures(scraped, inferred) {
  const seen = new Set();
  const out = [];
  for (const list of [scraped || [], inferred || []]) {
    for (const f of list) {
      let label = String(f).trim();
      if (!label) continue;
      if (/leather/i.test(label) && /steering\s*wheel|gear\s*(knob|lever)|handbrake/i.test(label) && !/seat/i.test(label)) continue;
      if (/nappa/i.test(label)) label = 'Nappa Leather';
      else if (/dakota/i.test(label)) label = 'Dakota Leather';
      else if (/vernasca/i.test(label)) label = 'Vernasca Leather';
      else if (/alcantara/i.test(label)) label = 'Alcantara';
      else if (/part[\s-]*leather|technoleather|leather\s*bolster/i.test(label)) label = 'Part Leather';
      else if (/sensatec|leatherette|faux\s*leather/i.test(label)) label = 'Leatherette';
      else if (/full[\s-]*leather|leather\s*upholstery/i.test(label)) label = 'Full Leather';
      else if (/^leather\s*[-–—]/i.test(label)) label = 'Full Leather';
      else if (/^leather\s*seats?$/i.test(label) || /^leather$/i.test(label)) continue;
      else if (/heated\s*(front\s*)?seats?/i.test(label)) label = 'Heated Seats';
      else if (/ventilated|cooled\s*seats?/i.test(label)) label = 'Ventilated Seats';
      else if (/apple\s*carplay|carplay/i.test(label)) label = 'Apple CarPlay';
      else if (/android\s*auto/i.test(label)) label = 'Android Auto';
      else if (/wireless\s*charg/i.test(label)) label = 'Wireless Charging';
      else if (/panoramic/i.test(label)) label = 'Panoramic Roof';
      else if (/glass\s*roof|fixed\s*glass/i.test(label)) label = 'Glass Roof';
      else if (/sun\s*roof|sunroof/i.test(label)) label = 'Sunroof';
      const k = label.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(label);
    }
  }
  return out.slice(0, 24);
}
function extractFeaturesFromDetail(html) {
  const found = [];
  const seen = new Set();
  const push = (name) => {
    name = (name || '').replace(/\s+/g, ' ').trim();
    if (!name || seen.has(name.toLowerCase())) return;
    if (!isDesirableFeature(name)) return;
    seen.add(name.toLowerCase());
    found.push(name);
  };
  let m;
  const labelRe = /<label[^>]*class="[^"]*bold[^"]*"[^>]*>([^<]{3,60})<\/label>/gi;
  while ((m = labelRe.exec(html))) push(m[1]);
  const titleRe = /<i[^>]*title="([^"]{3,60})"[^>]*>/gi;
  while ((m = titleRe.exec(html))) push(m[1]);
  const dtRe = /<dt>([^<]{3,120})<\/dt>/gi;
  while ((m = dtRe.exec(html))) push(m[1]);
  return found.slice(0, 24);
}
async function fetchKeyFeatures(detailUrl) {
  if (!detailUrl) return [];
  try {
    const html = await fetchWithRetry(detailUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; DealerStockBurton/1.0)' },
    }, 0);
    return extractFeaturesFromDetail(html);
  } catch (_) {
    return [];
  }
}
async function enrichNewFeatures(liveList, prevByReg, timeBudgetMs, forceAll) {
  const start = Date.now();
  if (!forceAll) {
    for (const v of liveList) {
      const prev = prevByReg[v.registration];
      if (prev && Array.isArray(prev.key_features) && prev.key_features.length) {
        v.key_features = prev.key_features.slice();
      }
    }
  } else {
    for (const v of liveList) v.key_features = [];
  }
  const need = liveList.filter(v => !!v.detail_url && (forceAll || !v.key_features || !v.key_features.length));
  let i = 0;
  const concurrency = 10;
  async function worker() {
    while (i < need.length) {
      if (Date.now() - start > timeBudgetMs) break;
      const idx = i++;
      const v = need[idx];
      try {
        const feats = await fetchKeyFeatures(v.detail_url);
        v.key_features = mergeFeatures(feats || [], []);
      } catch (_) {
        if (!forceAll) {
          const prev = prevByReg[v.registration];
          if (prev && prev.key_features) v.key_features = prev.key_features;
        }
      }
    }
  }
  if (need.length) {
    await Promise.all(Array.from({ length: Math.min(concurrency, need.length) }, () => worker()));
  }
  for (const v of liveList) {
    v.key_features = mergeFeatures(v.key_features || [], []);
  }
  return { list: liveList, scrapedNew: need.length, remainingEmpty: liveList.filter(v => !(v.key_features || []).length).length };
}

function cleanModel(make, model) {
  let m = (model || '').trim();
  const mk = (make || '').trim();
  if (mk && m.toLowerCase().startsWith(mk.toLowerCase() + ' ')) m = m.slice(mk.length).trim();
  const out = [];
  m.split(/\s+/).forEach(p => { if (!out.length || out[out.length-1].toLowerCase() !== p.toLowerCase()) out.push(p); });
  return out.join(' ') || 'Unknown';
}
function parseBlocks(html, defaultCategory, stats) {
  const vehicles = [];
  stats = stats || {};
  stats.blocks = 0; stats.skipped = 0;
  const re = /<li data-id="(\d+)"([^>]*)>([\s\S]*?)<\/li>/g;
  let match;
  while ((match = re.exec(html))) {
    const [, vid, attrs, body] = match;
    stats.blocks++;
    const colourM = attrs.match(/data-colour="([^"]*)"/);
    const colour = colourM ? colourM[1].replace(/\b\w/g, c => c.toUpperCase()) : '';
    const hrefM = body.match(/href="(\/(?:used-cars|used-vans|new-cars-in-stock)\/[^"]+)"/);
    const href = hrefM ? hrefM[1].replace(/\/print$/, '') : '';
    const isNewCar = /\/new-cars-in-stock\//.test(href) || defaultCategory === 'New';
    let reg = extractReg(body);
    if (!reg && isNewCar) {
      let m = body.match(/used-vehicle-photos\/\d+\/([A-Z0-9]{6,})-/i);
      reg = m ? m[1].toUpperCase() : 'NEW' + vid;
    }
    if (!reg) { stats.skipped++; continue; }
    const parts = href.replace(/^\/+|\/+$/g, '').split('/');
    let make = fixMake(parts[1] || '');
    let model = (parts[2] || '').replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    if ((make || '').toLowerCase().includes('cupra')) make = 'CUPRA';
    if (!make) make = 'Unknown';
    model = cleanModel(make, model || 'Unknown');
    const titleM = body.match(/<h[34][^>]*>([\s\S]*?)<\/h[34]>/);
    const derivative = tidyTitle(titleM ? titleM[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : '');
    let image_url = '';
    const imgM = body.match(/src="(https:\/\/pentagon-v4\.imgix\.net\/used-vehicle-photos\/\d+\/[^"]+)"/);
    if (imgM) { image_url = imgM[1].split('&dpr=')[0]; }
    const text = body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    let price = null;
    let priceAttr = body.match(/data-price=["']([0-9,.]+)["']/i) || attrs.match(/data-price=["']([0-9,.]+)["']/i);
    if (priceAttr) { const n = parseFloat(String(priceAttr[1]).replace(/,/g, '')); if (!isNaN(n) && n > 0) price = n; }
    if (price == null) {
      // Fallback: the labelled cash price in the card text (vans often have no data-price)
      const pm = text.match(/(?:Our Price|Cash Price|Sale Price|Price)\s*:?\s*(?:£|&pound;|&#163;)\s*([0-9][0-9,]*)/i);
      if (pm) { const n = parseFloat(pm[1].replace(/,/g, '')); if (!isNaN(n) && n >= 100) price = n; }
    }
    let miles = null;
    let milesAttr = body.match(/data-mileage=["']([0-9,]+)["']/i) || attrs.match(/data-mileage=["']([0-9,]+)["']/i);
    if (milesAttr && /^[0-9,]+$/.test(milesAttr[1])) miles = parseInt(milesAttr[1].replace(/,/g, ''), 10);
    const yearM = text.match(/\|\s*(20\d{2})\b/) || text.match(/\b(20\d{2})\b/);
    const year = yearM ? parseInt(yearM[1], 10) : null;
    let fuel = '';
    if (/plug.?in\s+hybrid/i.test(text)) fuel = 'Plug-in Hybrid';
    else if (/\bhybrid\b/i.test(text)) fuel = 'Hybrid';
    else { const ft = text.match(/\b(Petrol|Diesel|Electric)\b/i); if (ft) fuel = ft[1].replace(/\b\w/g, c => c.toUpperCase()); }
    let trans = '';
    if (/\b(Automatic|CVT|S tronic|EAT|DSG|Auto)\b/i.test(text)) trans = 'Automatic';
    else if (/\bManual\b/i.test(text)) trans = 'Manual';
    const flags = /photos available soon/i.test(text) ? ['Awaiting Prep'] : [];
    const is_reserved = /\breserved\b|under\s*offer|deposit\s*taken|sale\s*agreed|sold\s*subject|s\.s\.o\.?\b|customer\s*order/i.test(text);
    if (is_reserved) flags.push('Reserved');
    if (/spoticar/i.test(text) || /spoticar/i.test(body)) flags.push('SPOTiCAR');
    if (isNewCar) flags.push('New');
    vehicles.push({
      id: reg, registration: reg, make, model, derivative, mileage: miles, transmission: trans, fuel,
      model_year: year, colour, category: isNewCar ? 'New' : defaultCategory, retail_price: price,
      bring_into_stock_date: new Date().toISOString().slice(0, 10), service_history: '', service_history_notes: '',
      status_flags: flags, notes: [], special_offer: '', image_url,
      detail_url: href ? 'https://www.pentagon-group.co.uk' + href : '', peg_number: '', source_id: vid,
      source: 'pentagon-burton', key_features: [], is_reserved: !!is_reserved,
      spoticar: flags.includes('SPOTiCAR'),
    });
  }
  return vehicles;
}
function withTimeout(ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, clear: () => clearTimeout(t) };
}
async function fetchWithRetry(url, opts = {}, retries = 1) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const to = withTimeout(FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...opts, signal: to.signal });
      to.clear();
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.text();
    } catch (e) {
      to.clear();
      lastErr = e;
      if (attempt < retries) await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
    }
  }
  throw lastErr;
}
async function fetchLive() {
  const byReg = {};
  const errors = [];
  const results = await Promise.all(QUERIES.map(async (q) => {
    try {
      const html = await fetchWithRetry(BASE + '?' + q.params, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; DealerStockBurton/1.0)',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: 'https://www.pentagon-group.co.uk/used-cars-in-burton',
        },
      }, 1);
      return { q, html, ok: true };
    } catch (e) {
      errors.push(q.label + ': ' + String(e.message || e));
      return { q, html: '', ok: false };
    }
  }));
  const stats = [];
  for (const r of results) {
    const st = { label: r.q.label, category: r.q.category, limit: r.q.limit, ok: r.ok, blocks: 0, skipped: 0, parsed: 0 };
    stats.push(st);
    if (!r.ok) continue;
    const parsed = parseBlocks(r.html || '', r.q.category, st);
    st.parsed = parsed.length;
    for (const v of parsed) {
      const prev = byReg[v.registration];
      if (!prev || (v.image_url && !prev.image_url)) byReg[v.registration] = v;
    }
  }
  const list = Object.values(byReg);
  if (!list.length && errors.length) throw new Error('All Pentagon fetches failed: ' + errors.join('; '));
  return { list, scrapeErrors: errors, stats };
}
/* —— Sold → Delivered → removed ——
   Sold for 7 days → Delivered (delivered_date = sold_date + 7).
   Delivered for 7 days → removed from vehicles.json / sold_cars.json.
   A manager can remove a Sold/Delivered (or manually added) car at any time: overrides[reg].removed_at. */
const LIFECYCLE_DAYS = 7;
// Start date for the lifecycle: cars already overdue when this went live move to Delivered on this
// date, so the 7 days before removal count from here rather than from their old sold date.
const LIFECYCLE_START = '2026-12-21';
const isIsoDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
function addDays(iso, n) {
  const t = Date.parse(iso + 'T00:00:00Z');
  return isNaN(t) ? null : new Date(t + n * 86400000).toISOString().slice(0, 10);
}
/** Mutates v for the Sold → Delivered step; returns true if the car should now be removed. */
function applyLifecycle(v, today) {
  if (v.category === 'Sold') {
    if (!isIsoDate(v.sold_date)) v.sold_date = today;
    const due = addDays(v.sold_date, LIFECYCLE_DAYS);
    if (due && due <= today) { v.category = 'Delivered'; v.delivered_date = due < LIFECYCLE_START ? LIFECYCLE_START : due; }
  }
  if (v.category === 'Delivered') {
    // Delivered date unknown (marked before this was tracked): start the 7-day clock now.
    if (!isIsoDate(v.delivered_date)) v.delivered_date = today;
    const gone = addDays(v.delivered_date, LIFECYCLE_DAYS);
    if (gone && gone <= today) return true;
  }
  return false;
}
/** Manager removed this car (and it hasn't been back on the website since). */
function isRemoved(v, o) {
  if (!o || !o.removed_at) return false;
  return !v.last_seen || String(o.removed_at).slice(0, 10) >= v.last_seen;
}
const MANUAL_VEHICLE_FIELDS = ['make', 'model', 'derivative', 'mileage', 'model_year', 'doors', 'transmission', 'fuel', 'body_type', 'colour', 'image_url', 'retail_price', 'bring_into_stock_date'];
function manualVehicleRow(reg, o, prev) {
  const mv = o.manual_vehicle || {};
  const row = Object.assign({}, prev || {}, { id: reg, registration: reg, source: 'manual' });
  for (const k of MANUAL_VEHICLE_FIELDS) if (mv[k] !== undefined) row[k] = mv[k];
  if (!row.bring_into_stock_date) row.bring_into_stock_date = new Date().toISOString().slice(0, 10);
  row.category = o.category || row.category || 'Stock';
  return row;
}

const MANUAL = ['notes', 'service_history', 'service_history_notes', 'status_flags', 'special_offer', 'dealer_peg', 'peg_number', 'prep_status', 'reserved_by', 'reserved_at', 'sold_by', 'sold_date', 'previous_price', 'spoticar', 'key_features'];
function applyManual(vehicle, prev, overrides, isLive) {
  prev = prev || {};
  const o = overrides[vehicle.registration] || overrides[vehicle.id] || {};
  for (const key of MANUAL) {
    if (o[key] != null) vehicle[key] = o[key];
    else if (prev[key] != null && (key === 'dealer_peg' || key === 'peg_number' || key === 'prep_status' || key === 'reserved_by' || key === 'reserved_at' || key === 'sold_by' || key === 'sold_date' || key === 'previous_price' || key === 'spoticar' || key === 'key_features')) vehicle[key] = prev[key];
    else if (prev[key]) vehicle[key] = prev[key];
  }
  if (prev.bring_into_stock_date) vehicle.bring_into_stock_date = prev.bring_into_stock_date;
  if (isIsoDate(o.delivered_date)) vehicle.delivered_date = o.delivered_date;
  else if (isIsoDate(prev.delivered_date)) vehicle.delivered_date = prev.delivered_date;
  else delete vehicle.delivered_date;
  if ((!vehicle.status_flags || !vehicle.status_flags.length) && prev.status_flags) vehicle.status_flags = prev.status_flags;
  if (prev.key_features && (!vehicle.key_features || !vehicle.key_features.length)) vehicle.key_features = prev.key_features;
  if (isLive) {
    delete vehicle.sold_date;
    const manual = o.category;
    if (manual && manual !== 'Sold' && manual !== 'Delivered') {
      vehicle.category = manual;
    } else if (['Demonstrators','Pre-reg','Commercials','Arriving Soon','New'].includes(prev.category) && (!manual || manual === 'Sold' || manual === 'Delivered')) {
      if (vehicle.category === 'Stock' || vehicle.category === 'Sold' || vehicle.category === 'Delivered') {
        vehicle.category = prev.category === 'Sold' || prev.category === 'Delivered' ? 'Stock' : prev.category;
      }
    } else if (vehicle.category === 'Sold' || vehicle.category === 'Delivered') {
      vehicle.category = 'Stock';
    }
  } else {
    if (o.category === 'Delivered' || prev.category === 'Delivered') vehicle.category = 'Delivered';
    else vehicle.category = 'Sold';
    if (o.sold_date) vehicle.sold_date = o.sold_date;
    else if (!vehicle.sold_date && prev.sold_date) vehicle.sold_date = prev.sold_date;
  }
  return vehicle;
}
function naturalModelKey(model) {
  const m = model || '';
  const nums = m.match(/\d+/);
  return nums ? [0, parseInt(nums[0], 10), m.toLowerCase()] : [1, 0, m.toLowerCase()];
}

/** Scheduled Vercel run or signed-in manager; anything else is refused. */
function authorise(req) {
  const token = bearer(req);
  const cronSecret = process.env.CRON_SECRET || '';
  if (cronSecret) {
    if (token && safeEqual(token, cronSecret)) return { via: 'schedule' };
  } else if (/^vercel-cron\//i.test(String((req.headers && req.headers['user-agent']) || ''))) {
    // No CRON_SECRET configured yet: accept Vercel's scheduler by its user agent.
    // Set CRON_SECRET in Vercel to lock this down fully.
    return { via: 'schedule' };
  }
  const user = verifyToken(token);
  if (user && user.role === 'manager') return { via: 'manager', user };
  return null;
}

/* A car's id can change between syncs (temporary NEW<id> → photo stock number → real reg).
   Link the old row to the new id by Pentagon listing id, so the old id is never marked Sold
   and its notes, peg, history and manager settings move with the car. */
function idRank(reg) {
  if (isValidUkReg(reg)) return 3;
  if (/^NEW\d+$/.test(reg)) return 1;
  return 2; // stock number from the photo
}
function relinkListings(live, previous, archivedSold, prevByReg, overrides, removedReg, relinked) {
  let touched = false;
  const liveRegs = new Set(live.map(v => v.registration));
  const bySource = {};
  const seen = new Set();
  for (const v of previous.concat(archivedSold)) {
    if (!v || !v.registration || v.source_id == null || v.source === 'manual' || seen.has(v.registration)) continue;
    seen.add(v.registration);
    (bySource[String(v.source_id)] = bySource[String(v.source_id)] || []).push(v);
  }
  const sameCar = (a, b) => (a.make || '').toLowerCase() === (b.make || '').toLowerCase();
  const dropReg = (reg) => {
    delete prevByReg[reg];
    for (let i = archivedSold.length - 1; i >= 0; i--) if (archivedSold[i] && archivedSold[i].registration === reg) archivedSold.splice(i, 1);
    for (let i = previous.length - 1; i >= 0; i--) if (previous[i] && previous[i].registration === reg) previous.splice(i, 1);
  };
  for (const v of live) {
    const olds = (bySource[String(v.source_id)] || []).filter(o => o.registration !== v.registration && !liveRegs.has(o.registration) && sameCar(o, v));
    if (!olds.length) continue;
    // Prefer the row that was on the website most recently
    olds.sort((a, b) => (['Sold', 'Delivered'].includes(a.category) ? 1 : 0) - (['Sold', 'Delivered'].includes(b.category) ? 1 : 0));
    const old = olds[0];
    const oldReg = old.registration;
    let keep = v.registration;
    if (!prevByReg[v.registration] && idRank(oldReg) > idRank(v.registration)) keep = oldReg;
    if (keep === oldReg) {
      // Keep the existing id; the other old ids for this listing are duplicates
      v.registration = v.id = oldReg;
      liveRegs.add(oldReg);
      for (const o of olds.slice(1)) { dropReg(o.registration); relinked.push({ from: o.registration, to: oldReg }); }
      continue;
    }
    const carry = prevByReg[v.registration] || Object.assign({}, prevByReg[oldReg] || old, { registration: v.registration, id: v.registration });
    for (const o of olds) {
      dropReg(o.registration);
      relinked.push({ from: o.registration, to: v.registration });
      if (overrides[o.registration]) {
        if (!overrides[v.registration]) overrides[v.registration] = overrides[o.registration];
        delete overrides[o.registration];
        touched = true;
      }
      delete removedReg[o.registration];
    }
    prevByReg[v.registration] = carry;
  }
  return touched;
}
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  const started = Date.now();
  const who = authorise(req);
  if (!who) return res.status(401).json({ ok: false, error: 'Sign in as a manager to sync stock' });
  try {
    if (!process.env.GITHUB_TOKEN) {
      return res.status(500).json({ ok: false, error: 'GITHUB_TOKEN not set on Vercel' });
    }
    const { list: liveRaw, scrapeErrors, stats } = await fetchLive();
    const force = who.via === 'manager' && String((req.query && req.query.force) || '') === '1';
    // Read every data file from the same commit. Any failed read aborts the sync
    // (a failed read must never be treated as an empty file and written back).
    const ref = await headSha();
    const [vehFile, ovFile, soldFile, imgFile, remFile] = await Promise.all([
      readJson('vehicles.json', [], ref),
      readJson('overrides.json', {}, ref),
      readJson('sold_cars.json', [], ref),
      readJson('images_map.json', {}, ref),
      readJson('removed.json', {}, ref),
    ]);
    // Registry of removed cars: { REG: { removed: ISO time } } — stops them being re-added from the archive or overrides.
    const removedReg = remFile.data && typeof remFile.data === 'object' && !Array.isArray(remFile.data) ? { ...remFile.data } : {};
    const nowIso = new Date().toISOString();
    const wasRemoved = (reg, o) => {
      const r = removedReg[reg];
      if (!r) return false;
      // Re-added by a manager after it was removed → allowed back.
      return !(o && o.manual_vehicle && o.updatedAt && !o.removed_at && o.updatedAt > r.removed);
    };
    const previous = Array.isArray(vehFile.data) ? vehFile.data : (vehFile.data && vehFile.data.vehicles) || [];
    const overrides = ovFile.data && typeof ovFile.data === 'object' ? ovFile.data : {};
    const archivedSold = Array.isArray(soldFile.data) ? soldFile.data : [];
    const prevByReg = Object.fromEntries(previous.filter(v => v.registration).map(v => [v.registration, v]));

    // —— Safety checks: never mark cars sold from a broken or partial Pentagon listing ——
    const hardProblems = [];   // can't be overridden
    const softProblems = [];   // a manager can choose "sync anyway"
    if (scrapeErrors.length) hardProblems.push('Could not load part of the Pentagon listing (' + scrapeErrors.join('; ') + ')');
    for (const st of stats) {
      if (st.ok && st.blocks >= st.limit) hardProblems.push(`${st.label} list hit its ${st.limit}-car limit, so some cars may be missing`);
    }
    const usedStats = stats.find(st => st.category === 'Stock');
    if (usedStats && usedStats.ok && usedStats.parsed === 0) softProblems.push('Pentagon returned no used cars');
    const prevOnSite = previous.filter(v => v.source === 'pentagon-burton' && !['Sold', 'Delivered'].includes(v.category)).length;
    if (prevOnSite >= 20 && liveRaw.length < prevOnSite * 0.5) {
      softProblems.push(`Only ${liveRaw.length} cars found on Pentagon (was ${prevOnSite})`);
    }
    if (hardProblems.length || (softProblems.length && !force)) {
      return res.status(409).json({
        ok: false, guard: true, canForce: !hardProblems.length && who.via === 'manager',
        error: 'Sync skipped, nothing changed: ' + hardProblems.concat(softProblems).join(' · '),
        stats, ms: Date.now() - started, at: new Date().toISOString(),
      });
    }
    // Listings we couldn't read a reg from: don't mark anything sold this run (the missing car may be one of them).
    const skippedListings = stats.reduce((n, st) => n + st.skipped, 0);

    // —— Same car, new id ——
    // New cars have no reg on Pentagon, so their id comes from the photo's stock number, or NEW<listing id>
    // until a photo appears. A car can also gain a proper reg later. Match on Pentagon's listing id so the
    // old id is carried over to the new one instead of being marked Sold.
    const relinked = [];
    const overridesTouched = relinkListings(liveRaw, previous, archivedSold, prevByReg, overrides, removedReg, relinked);

    const enrich = await enrichNewFeatures(liveRaw, prevByReg, 14000, false);
    const live = enrich.list;
    const liveByReg = Object.fromEntries(live.map(v => [v.registration, v]));
    const liveRegs = new Set(Object.keys(liveByReg));
    const today = new Date().toISOString().slice(0, 10);
    const result = [];
    let soldCount = 0, returnedCount = 0, heldBack = 0;
    const newlySoldRegs = [];
    for (const [reg, old] of Object.entries(prevByReg)) {
      if (!liveRegs.has(reg)) {
        const wasOnSite = !['Sold', 'Delivered'].includes(old.category || 'Stock');
        const o = overrides[reg] || {};
        if (old.source === 'manual') {
          // Added by hand and not (yet) on the website: keep it, with the latest edits.
          const row = manualVehicleRow(reg, o, old);
          applyManual(row, old, overrides, false);
          row.category = o.category || old.category || 'Stock';
          result.push(row);
          continue;
        }
        if (wasOnSite && skippedListings > 0) {
          heldBack++;
          result.push(old);
          continue;
        }
        applyManual(old, old, overrides, false);
        if (o.category === 'Delivered' || old.category === 'Delivered') {
          old.category = 'Delivered';
        } else {
          if (wasOnSite) {
            old.sold_date = old.sold_date || today;
            soldCount++;
            newlySoldRegs.push(reg);
          }
          old.category = 'Sold';
          if (o.sold_by) old.sold_by = o.sold_by;
          if (o.sold_date) old.sold_date = o.sold_date;
        }
        old.status_flags = (old.status_flags || []).filter(f => f !== 'Reserved');
        result.push(old);
      }
    }
    for (const [reg, v] of Object.entries(liveByReg)) {
      const prev = prevByReg[reg];
      if (prev && (prev.category === 'Sold' || prev.category === 'Delivered')) returnedCount++;
      applyManual(v, prev, overrides, true);
      v.last_seen = today;
      delete v.delivered_date;
      delete removedReg[reg]; // back on the website
      if (prev && prev.retail_price != null && v.retail_price != null && Number(prev.retail_price) !== Number(v.retail_price)) {
        v.previous_price = prev.retail_price;
      } else if (prev && prev.previous_price != null) {
        v.previous_price = prev.previous_price;
      }
      if (!v.sold_by && prev && prev.sold_by) v.sold_by = prev.sold_by;
      if (v.category === 'Sold' || v.category === 'Delivered') {
        v.category = (v.status_flags || []).includes('New') ? 'New' : 'Stock';
        delete v.sold_date;
      }
      if ((v.status_flags || []).includes('New')) {
        if (!['Demonstrators','Pre-reg','Commercials'].includes(v.category)) v.category = 'New';
      }
      const deskReserved = !!(v.reserved_by && String(v.reserved_by).trim());
      if (v.is_reserved || deskReserved) {
        v.status_flags = Array.from(new Set([...(v.status_flags || []).filter(f => f !== 'Reserved'), 'Reserved']));
      } else if (v.status_flags && v.status_flags.length) {
        v.status_flags = v.status_flags.filter(f => f !== 'Reserved');
      }
      delete v.is_reserved;
      const ov = overrides[reg] || {};
      const deskSpot = v.spoticar === true || (ov && ov.spoticar === true);
      if (v.spoticar || deskSpot || (v.status_flags || []).some(f => /spoticar/i.test(String(f)))) {
        v.spoticar = true;
        v.status_flags = Array.from(new Set([...(v.status_flags || []).filter(f => !/spoticar/i.test(String(f))), 'SPOTiCAR']));
      }
      result.push(v);
    }
    const have = new Set(result.map(v => v.registration));
    for (const v of archivedSold) {
      if (!v || !v.registration) continue;
      if (have.has(v.registration) || liveRegs.has(v.registration) || removedReg[v.registration]) continue;
      if (v.category !== 'Delivered') v.category = 'Sold';
      result.push(v);
      have.add(v.registration);
    }
    // Cars added by hand that aren't in the data yet
    for (const [reg, o] of Object.entries(overrides)) {
      if (!o || !o.manual_vehicle || o.removed_at || have.has(reg) || liveRegs.has(reg) || wasRemoved(reg, o)) continue;
      delete removedReg[reg];
      result.push(manualVehicleRow(reg, o, null));
      have.add(reg);
    }
    // Sold → Delivered → removed, and manager removals (never touches cars still on the website)
    let autoDelivered = 0, removedCount = 0;
    const removedRegs = [];
    for (let i = result.length - 1; i >= 0; i--) {
      const v = result[i];
      if (liveRegs.has(v.registration)) continue;
      const o = overrides[v.registration] || {};
      const wasSold = v.category === 'Sold';
      const offSite = ['Sold', 'Delivered'].includes(v.category) || v.source === 'manual';
      if ((offSite && isRemoved(v, o)) || applyLifecycle(v, today)) {
        result.splice(i, 1);
        removedCount++;
        removedRegs.push(v.registration);
        removedReg[v.registration] = { removed: nowIso };
        continue;
      }
      if (wasSold && v.category === 'Delivered') autoDelivered++;
    }
    result.sort((a, b) => {
      const aOn = ['Stock','Demonstrators','Pre-reg','Commercials','Arriving Soon','New'].includes(a.category) ? 0 : 1;
      const bOn = ['Stock','Demonstrators','Pre-reg','Commercials','Arriving Soon','New'].includes(b.category) ? 0 : 1;
      if (aOn !== bOn) return aOn - bOn;
      const mk = (a.make || '').toLowerCase().localeCompare((b.make || '').toLowerCase());
      if (mk) return mk;
      const ka = naturalModelKey(a.model), kb = naturalModelKey(b.model);
      if (ka[0] !== kb[0]) return ka[0] - kb[0];
      if (ka[1] !== kb[1]) return ka[1] - kb[1];
      if (ka[2] !== kb[2]) return ka[2].localeCompare(kb[2]);
      return (a.retail_price ?? 1e12) - (b.retail_price ?? 1e12);
    });
    const soldRows = result.filter(v => v.category === 'Sold' || v.category === 'Delivered');
    const imgs = {};
    for (const v of result) if (v.image_url) imgs[v.registration] = v.image_url;
    const out = {
      'vehicles.json': [JSON.stringify(result), vehFile.text],
      'sold_cars.json': [JSON.stringify(soldRows), soldFile.text],
      'images_map.json': [JSON.stringify(imgs), imgFile.text],
    };
    if (overridesTouched) out['overrides.json'] = [JSON.stringify(overrides, null, 2), ovFile.text];
    // Keep the removed registry for a year
    const yearAgo = new Date(Date.now() - 365 * 86400000).toISOString();
    for (const [reg, r] of Object.entries(removedReg)) if (!r || !r.removed || r.removed < yearAgo) delete removedReg[reg];
    const remText = JSON.stringify(removedReg);
    if (remText !== (remFile.exists ? remFile.text : '{}')) out['removed.json'] = [remText, remFile.text];
    const changed = {};
    for (const [path, [next, prevText]] of Object.entries(out)) if (next !== prevText) changed[path] = next;
    let committed = false;
    if (Object.keys(changed).length) {
      const extra = [autoDelivered ? `${autoDelivered} to delivered` : '', removedCount ? `${removedCount} removed` : ''].filter(Boolean).join(', ');
      try {
        await commitFiles(changed, `Burton sync: ${live.length} live, ${soldCount} newly sold${extra ? ', ' + extra : ''}`, { baseRef: ref });
      } catch (e) {
        if (e instanceof ConflictError) {
          return res.status(409).json({ ok: false, busy: true, error: 'Another sync finished first, so this one saved nothing: ' + e.message, ms: Date.now() - started, at: new Date().toISOString() });
        }
        throw e;
      }
      committed = true;
    }
    const stockN = result.filter(v => ['Stock','Demonstrators','Pre-reg','Commercials','Arriving Soon','New'].includes(v.category)).length;
    return res.status(200).json({
      ok: true, live: live.length, inStock: stockN, sold: result.filter(v => v.category === 'Sold').length,
      newlySold: soldCount, newlySoldRegs, returned: returnedCount, total: result.length,
      featuresScraped: enrich.scrapedNew, featuresEmpty: enrich.remainingEmpty,
      scrapeErrors: scrapeErrors.length ? scrapeErrors : undefined,
      autoDelivered, removed: removedCount, removedRegs,
      relinked: relinked.length ? relinked : undefined,
      heldBack: heldBack || undefined, skippedListings: skippedListings || undefined, forced: force || undefined,
      stats, committed, filesChanged: Object.keys(changed), via: who.via,
      ms: Date.now() - started, at: new Date().toISOString(),
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e.message || e), ms: Date.now() - started, at: new Date().toISOString() });
  }
};
