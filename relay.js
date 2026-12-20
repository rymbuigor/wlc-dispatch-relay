/* WLC Group dispatch wall relay
   Keeps the API keys on this computer, pulls Samsara, Alvys, weather alerts and the fleet manager's
   Google Sheet, and serves one small feed the TV wall reads:  http://THIS-COMPUTER:8787/dispatch.json
   Needs Node.js 18 or newer. No other installs.  Start:  node relay.js   Settings: settings.env */
'use strict';
const http = require('http'), fs = require('fs'), path = require('path');

/* ---------- settings ---------- */
const S = {};
const envFile = path.join(__dirname, 'settings.env');
if (fs.existsSync(envFile)) for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m && !line.trim().startsWith('#')) S[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const cfg = (k, d) => (process.env[k] !== undefined ? process.env[k] : S[k] !== undefined && S[k] !== '' ? S[k] : d);
const num = (v) => { const n = parseFloat(String(v == null ? '' : v).replace(/[$,%\s]/g, '')); return isFinite(n) ? n : null; };
const PORT = +cfg('PORT', 8787), TZ = cfg('TIMEZONE', 'America/Chicago');
const SAMSARA = cfg('SAMSARA_BASE', 'https://api.samsara.com'), ALVYS = cfg('ALVYS_BASE', 'https://integrations.alvys.com/api/p/v1');
const ALVYS_AUTH = cfg('ALVYS_AUTH_URL', 'https://auth.alvys.com/oauth/token'), NWS = cfg('NWS_BASE', 'https://api.weather.gov');
const SHEET_BASE = cfg('SHEET_BASE', 'https://docs.google.com/spreadsheets/d/');
const RPM_REVENUE = String(cfg('RPM_REVENUE', 'total')).toLowerCase(), RPM_MILES = String(cfg('RPM_MILES', 'all')).toLowerCase();
const DELIVERED = String(cfg('ALVYS_DELIVERED_STATUSES', 'Delivered,Invoiced,Completed,Released,Financed,Paid')).split(',').map((s) => s.trim()).filter(Boolean);
const GRACE_MIN = +cfg('ON_TIME_GRACE_MINUTES', 120);
/* DISPATCHERS = alvysDispatcherId=Name:monthlyGoal; another=Name:goal */
const DISPATCHERS = {};
String(cfg('DISPATCHERS', '')).split(';').forEach((p) => { const m = p.match(/^\s*([^=]+?)\s*=\s*([^:]+?)\s*(?::\s*([\d.,$]+))?\s*$/); if (m) DISPATCHERS[m[1]] = { name: m[2], goal: num(m[3]) }; });

const state = { trucks: [], legend: null, alvys: {}, board: [], weather: [], sheetGoals: {}, attention: [], seenDispatchers: {}, tripCount: 0,
  sources: { samsara: { ok: false, note: 'not set up' }, alvys: { ok: false, note: 'not set up' }, weather: { ok: false, note: 'starting' }, sheet: { ok: false, note: 'not set up' } } };
const mark = (name, ok, note) => { state.sources[name] = { ok, note: note || '', at: new Date().toISOString() }; if (!ok) console.log('[' + name + '] ' + note); };

async function getJSON(url, opt) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 30000);
  try { const r = await fetch(url, Object.assign({ signal: ctl.signal }, opt)); const txt = await r.text();
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + txt.slice(0, 160).replace(/\s+/g, ' '));
    return opt && opt.raw ? txt : JSON.parse(txt); } finally { clearTimeout(t); }
}

/* ---------- Samsara: truck GPS ---------- */
async function pollSamsara() {
  const token = cfg('SAMSARA_TOKEN', ''); if (!token) return;
  try {
    const out = []; let after = '';
    for (let i = 0; i < 50; i++) {
      const j = await getJSON(SAMSARA + '/fleet/vehicles/stats?types=gps' + (after ? '&after=' + encodeURIComponent(after) : ''), { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } });
      for (const v of j.data || []) { const g = v.gps; if (!g || g.latitude == null) continue;
        out.push({ n: String(v.name || v.id), lat: +(+g.latitude).toFixed(4), lon: +(+g.longitude).toFixed(4), mph: Math.round(g.speedMilesPerHour || 0), w: (g.reverseGeo && g.reverseGeo.formattedLocation) || '', t: g.time || '' }); }
      if (j.pagination && j.pagination.hasNextPage && j.pagination.endCursor) after = j.pagination.endCursor; else break;
    }
    const maxAge = +cfg('SAMSARA_MAX_AGE_HOURS', 72) * 3600e3, now = Date.now();
    state.trucks = out.filter((t) => !t.t || now - Date.parse(t.t) < maxAge).map((t) => Object.assign(t, { s: t.mph >= 5 ? 0 : 1 }));
    const moving = state.trucks.filter((t) => t.s === 0).length;
    state.legend = [['Trucks on map', state.trucks.length, '#f3ecdc'], ['Moving', moving, '#e8cf9a'], ['Stopped', state.trucks.length - moving, '#6fb1ff']];
    mark('samsara', true, state.trucks.length + ' trucks');
  } catch (e) { mark('samsara', false, String(e.message || e)); }
}

/* ---------- Alvys: gross, RPM, departments, weeks, loaded miles, on-time, leaderboard ---------- */
let alvysToken = null, alvysTokenUntil = 0;
async function alvysAuth() {
  if (alvysToken && Date.now() < alvysTokenUntil) return alvysToken;
  const j = await getJSON(ALVYS_AUTH, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: cfg('ALVYS_CLIENT_ID', ''), client_secret: cfg('ALVYS_CLIENT_SECRET', ''), audience: 'https://api.alvys.com/public/', grant_type: 'client_credentials' }) });
  if (!j.access_token) throw new Error('Alvys sign-in returned no token');
  alvysToken = j.access_token; alvysTokenUntil = Date.now() + Math.max(60, (j.expires_in || 3600) - 120) * 1000; return alvysToken;
}
async function alvysSearch(what, body) {
  const token = await alvysAuth(), items = [];
  for (let page = 0; page < 100; page++) {
    const j = await getJSON(ALVYS + '/' + what + '/search', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ Page: page, PageSize: 200, IncludeDeleted: false }, body)) });
    const got = j.Items || []; items.push(...got);
    if (got.length < 200 || items.length >= (j.Total || 0)) break;
  }
  return items;
}
const localParts = (d) => { const p = {}; new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(d).forEach((x) => { p[x.type] = +x.value; }); return p; };
const miles = (m) => { if (!m || !m.Distance) return 0; const v = +m.Distance.Value || 0, u = String(m.Distance.UnitOfMeasure || 'Miles').toLowerCase(); return u.startsWith('kilo') ? v * 0.621371 : u.startsWith('meter') ? v / 1609.344 : u.startsWith('feet') ? v / 5280 : v; };
const amt = (a) => (a && +a.Amount) || 0;
function dept(trip) { const e = [(trip.Trailer && trip.Trailer.EquipmentType) || ''].concat(trip.RequiredEquipment || []).join(' ').toLowerCase();
  return /reefer|refriger|temp/.test(e) ? 'reefer' : /flat|step|conestoga|deck|rgn|lowboy/.test(e) ? 'flatbed' : /van|dry/.test(e) ? 'dryvan' : 'other'; }

async function pollAlvys() {
  if (!cfg('ALVYS_CLIENT_ID', '') || !cfg('ALVYS_CLIENT_SECRET', '')) return;
  try {
    const now = new Date(), cur = localParts(now);
    const start = new Date(Date.UTC(cur.year, cur.month - 1, 1) - 36 * 3600e3), end = new Date(Date.UTC(cur.year, cur.month, 1) + 36 * 3600e3);
    const all = await alvysSearch('trips', { Status: DELIVERED, DeliveryDateRange: { Start: start.toISOString(), End: end.toISOString() } });
    const trips = all.filter((t) => { const d = t.DeliveredAt || t.DeliveryDate; if (!d) return false; const p = localParts(new Date(d)); return p.year === cur.year && p.month === cur.month; });
    /* revenue comes from the load (counted once per load); miles from its trips */
    const loadNos = [...new Set(trips.map((t) => t.LoadNumber).filter(Boolean))], loadRev = {};
    for (let i = 0; i < loadNos.length; i += 150) {
      const loads = await alvysSearch('loads', { LoadNumbers: loadNos.slice(i, i + 150) });
      for (const l of loads) if (l.LoadNumber) loadRev[l.LoadNumber] = { total: amt(l.CustomerRate) || amt(l.Linehaul) + amt(l.FuelSurcharge) + amt(l.CustomerAccessorials), linehaul: amt(l.Linehaul) };
    }
    const agg = () => ({ rev: 0, gross: 0, mi: 0 }), A = { all: agg(), reefer: agg(), dryvan: agg(), flatbed: agg(), other: agg() }, weeks = {}, disp = {}, counted = {};
    let loaded = 0, total = 0, onTime = 0, timed = 0;
    for (const t of trips) {
      const key = t.LoadNumber || t.TripNumber || t.Id, first = !counted[key]; counted[key] = true;
      const r = loadRev[t.LoadNumber] || { total: amt(t.TripValue), linehaul: amt(t.TripValue) };
      const gross = first ? r.total : 0, rev = first ? (RPM_REVENUE === 'linehaul' ? r.linehaul : r.total) : 0;
      const lm = miles(t.LoadedMileage), tm = miles(t.TotalMileage) || lm + miles(t.EmptyMileage), mi = RPM_MILES === 'loaded' ? lm : tm;
      loaded += lm; total += tm;
      const d = dept(t), wk = Math.min(5, Math.ceil(localParts(new Date(t.DeliveredAt || t.DeliveryDate)).day / 7));
      for (const b of [A.all, A[d], (weeks[wk] = weeks[wk] || agg())]) { b.rev += rev; b.gross += gross; b.mi += mi; }
      const id = t.DispatcherId || t.DispatchedBy || 'unassigned'; (disp[id] = disp[id] || { gross: 0, loads: 0 }); disp[id].gross += gross; if (first) disp[id].loads++;
      if (t.DeliveredAt && t.DeliveryDate) { timed++; if (Date.parse(t.DeliveredAt) <= Date.parse(t.DeliveryDate) + GRACE_MIN * 60000) onTime++; }
    }
    const rpm = (b) => (b.mi > 0 ? +(b.rev / b.mi).toFixed(2) : null), G = {};
    const goal = num(cfg('GROSS_GOAL', ''));
    if (goal) G.gross_pct = Math.round(A.all.gross / goal * 100);
    if (rpm(A.all) != null) G.rpm_month = rpm(A.all);
    for (const d of ['reefer', 'dryvan', 'flatbed']) if (rpm(A[d]) != null) G[d + '_rpm'] = rpm(A[d]);
    for (let w = 1; w <= 5; w++) G['week' + w + '_rpm'] = weeks[w] && rpm(weeks[w]) != null ? rpm(weeks[w]) : '';
    if (total > 0) G.loaded_miles_pct = Math.round(loaded / total * 100);
    if (timed > 0) G.on_time_pct = Math.round(onTime / timed * 100);
    state.alvys = G; state.tripCount = trips.length;
    state.seenDispatchers = {}; for (const id in disp) state.seenDispatchers[id] = disp[id].loads;
    state.board = Object.keys(disp).filter((id) => DISPATCHERS[id] && DISPATCHERS[id].goal).map((id) => [DISPATCHERS[id].name, Math.round(disp[id].gross / DISPATCHERS[id].goal * 100)]);
    mark('alvys', true, trips.length + ' delivered trips this month');
  } catch (e) { alvysToken = null; mark('alvys', false, String(e.message || e)); }
}

/* ---------- National Weather Service: alerts for the states our trucks are in ---------- */
const stateOf = (w) => { const m = String(w || '').match(/,\s*([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?(?:,\s*(?:USA?|United States))?\s*$/); return m ? m[1] : null; };
async function pollWeather() {
  try {
    const j = await getJSON(NWS + '/alerts/active?status=actual&message_type=alert&severity=Severe,Extreme', { headers: { 'User-Agent': 'WLC-Group-dispatch-wall (' + cfg('CONTACT_EMAIL', 'dispatch wall') + ')', Accept: 'application/geo+json' } });
    const ours = new Set(state.trucks.map((t) => stateOf(t.w)).filter(Boolean)), groups = {};
    for (const f of j.features || []) { const p = f.properties || {}, ugc = (p.geocode && p.geocode.UGC) || [];
      const sts = [...new Set(ugc.map((u) => String(u).slice(0, 2)))].filter((s) => /^[A-Z]{2}$/.test(s) && (!ours.size || ours.has(s)));
      for (const st of sts) { const k = st + '|' + p.event; (groups[k] = groups[k] || { st, event: p.event || 'Alert', areas: 0, first: String(p.areaDesc || '').split(';')[0].trim() }).areas++; } }
    const list = Object.values(groups).map((g) => [g.st, g.event + ' · ' + g.first + (g.areas > 1 ? ' +' + (g.areas - 1) + ' more areas' : ''), /warning/i.test(g.event) ? 'warning' : 'advisory']);
    list.sort((a, b) => (a[2] === b[2] ? a[0].localeCompare(b[0]) : a[2] === 'warning' ? -1 : 1));
    state.weather = list.slice(0, +cfg('WEATHER_MAX_ITEMS', 14)); mark('weather', true, state.weather.length + ' alerts shown');
  } catch (e) { mark('weather', false, String(e.message || e)); }
}

/* ---------- Google Sheet: the fleet manager's attention list, targets and manual numbers ---------- */
function parseCSV(t) { const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < t.length; i++) { const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ',') { row.push(cur); cur = ''; } else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; } else if (ch !== '\r') cur += ch; }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); } return rows.map((r) => r.map((c) => c.trim())); }
async function tab(name) { const t = await getJSON(SHEET_BASE + encodeURIComponent(cfg('SHEET_ID', '')) + '/gviz/tq?tqx=out:csv&headers=1&sheet=' + encodeURIComponent(name), { raw: true });
  if (/^\s*<(!doctype|html)/i.test(t)) throw new Error('sheet is not shared as "Anyone with the link"'); return parseCSV(t).slice(1); }
async function pollSheet() {
  if (!cfg('SHEET_ID', '')) return;
  try {
    const [att, goals] = await Promise.all([tab('Attention'), tab('Goals')]);
    state.attention = att.filter((x) => x[0] && !/^(no|n|false|0|done|cleared)$/i.test(x[4] || '')).map((x) => ({ unit: x[0], reason: x[1] || 'Repair', text: x[2] || '', near: x[3] || '' }));
    const g = {}; goals.forEach((x) => { if (x[0] && num(x[1]) != null) g[x[0].toLowerCase()] = num(x[1]); }); state.sheetGoals = g;
    mark('sheet', true, state.attention.length + ' trucks flagged');
  } catch (e) { mark('sheet', false, String(e.message || e)); }
}

/* ---------- the feed ---------- */
function feed() {
  const targets = {}; for (const k of ['rpm_target', 'reefer_target', 'dryvan_target', 'flatbed_target', 'loaded_miles_target']) { const v = num(cfg(k.toUpperCase(), '')); if (v != null) targets[k] = v; }
  const goals = Object.assign({}, targets, state.sheetGoals, state.alvys);
  const byName = {}; state.trucks.forEach((t) => { byName[t.n.toLowerCase()] = t; });
  const attention = state.attention.map((a) => { const t = byName[String(a.unit).toLowerCase()]; if (!t) return a;
    const parts = String(t.w).split(',').map((s) => s.trim()), st = stateOf(t.w), city = parts.length >= 2 ? parts[parts.length - 2] : '';
    return Object.assign({}, a, { lat: t.lat, lon: t.lon, near: city && st ? city + ', ' + st : a.near }); });
  return { updated: new Date().toISOString(), sources: state.sources, trucks: state.sources.samsara.at ? state.trucks.map((t) => ({ n: t.n, lat: t.lat, lon: t.lon, s: t.s })) : null,
    legend: state.legend, goals, board: state.board, weather: state.sources.weather.at ? state.weather : null, attention: state.sources.sheet.at ? attention : null };
}
function statusText() {
  const L = ['WLC dispatch wall relay', 'Time: ' + new Date().toString(), ''];
  for (const k in state.sources) { const s = state.sources[k]; L.push((s.ok ? 'OK      ' : 'PROBLEM ') + k.padEnd(8) + ' ' + (s.note || '') + (s.at ? '   (checked ' + s.at + ')' : '')); }
  L.push('', 'RPM formula: ' + RPM_REVENUE + ' revenue / ' + RPM_MILES + ' miles.  Month rule: delivered this month (' + TZ + ').');
  L.push('Gross goal set: ' + (num(cfg('GROSS_GOAL', '')) ? 'yes' : 'NO - company gross % will not show'), '', 'Dispatcher IDs seen in Alvys this month (loads):');
  for (const id in state.seenDispatchers) L.push('  ' + id + '  ' + state.seenDispatchers[id] + ' loads' + (DISPATCHERS[id] ? '   -> ' + DISPATCHERS[id].name + (DISPATCHERS[id].goal ? '' : ' (no goal set)') : '   -> not named yet, add to DISPATCHERS in settings.env'));
  return L.join('\n') + '\n';
}
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), key = cfg('ACCESS_KEY', '');
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Cache-Control', 'no-store');
  if (u.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok\n'); }
  /* the wall page itself, so a player can simply open  https://THIS-RELAY/wall/?key=...  */
  if (u.pathname === '/wall') { res.writeHead(302, { Location: '/wall/' + u.search }); return res.end(); }
  if (u.pathname.startsWith('/wall/')) {
    const rel = u.pathname.slice(6) || 'index.html', file = path.join(__dirname, 'public', path.normalize(rel).replace(/^(\.\.[\/\\])+/, ''));
    if (!file.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found\n'); }
    const type = { '.html': 'text/html; charset=utf-8', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' }[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type }); return fs.createReadStream(file).pipe(res);
  }
  if (key && u.searchParams.get('key') !== key) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Key required\n'); }
  if (u.pathname === '/dispatch.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(feed())); }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(statusText());
}).listen(PORT, () => console.log('Relay running. Feed: http://localhost:' + PORT + '/dispatch.json   Status: http://localhost:' + PORT + '/'));

const every = (fn, sec) => { const run = () => fn().catch((e) => console.log(e)); run(); setInterval(run, sec * 1000); };
every(pollSamsara, +cfg('SAMSARA_SECONDS', 30));
every(pollSheet, 60);
every(pollAlvys, +cfg('ALVYS_MINUTES', 10) * 60);
setTimeout(() => every(pollWeather, 300), 8000); /* after the first truck positions arrive */
