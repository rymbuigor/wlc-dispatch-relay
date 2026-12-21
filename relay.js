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
/* Dispatcher names come from Alvys users automatically. Goals:
   DISPATCHER_GOAL = one monthly gross goal used for every dispatcher
   DISPATCHERS     = Name:goal; Other Name:goal      (per-person goals, matched by the name Alvys shows)
                     or  alvysId=Name To Show:goal   (to rename someone or when a name is missing) */
const DISPATCHERS = {}, GOAL_BY_NAME = {}, DEFAULT_GOAL = num(cfg('DISPATCHER_GOAL', ''));
String(cfg('DISPATCHERS', '')).split(';').forEach((p) => {
  let m = p.match(/^\s*([^=]+?)\s*=\s*([^:]+?)\s*(?::\s*([\d.,$]+))?\s*$/);
  if (m) { DISPATCHERS[m[1]] = { name: m[2], goal: num(m[3]) }; return; }
  m = p.match(/^\s*([^:=]+?)\s*:\s*([\d.,$]+)\s*$/); if (m) GOAL_BY_NAME[m[1].toLowerCase()] = num(m[2]);
});
let alvysUsers = {}, usersAt = 0, usersNote = '';
const dispName = (id) => (DISPATCHERS[id] && DISPATCHERS[id].name) || alvysUsers[id] || alvysUsers[String(id).toLowerCase()] || null;
/* GOAL_PER_TRUCK = monthly gross goal for one truck. A dispatcher's goal is then that amount times the number of
   trucks they loaded this month. A truck shared by several dispatchers is split between them by their share of its trips. */
const GOAL_PER_TRUCK = num(cfg('GOAL_PER_TRUCK', ''));
const goalFor = (id, tr) => { const n = dispName(id);
  return (DISPATCHERS[id] && DISPATCHERS[id].goal) || (n && GOAL_BY_NAME[n.toLowerCase()]) || (GOAL_PER_TRUCK && tr > 0 ? GOAL_PER_TRUCK * tr : null) || DEFAULT_GOAL || null; };
const dispGoal = (id) => goalFor(id, state.dispTrucks[id] || 0);

const state = { prevPct: {}, nowPct: {}, weeks: [], dispTrucks: {}, late: [], opsNote: '', trucks: [], legend: null, alvys: {}, board: [], weather: [], sheetGoals: {}, attention: [], seenDispatchers: {}, tripCount: 0,
  sources: { radar: { ok: false, note: 'starting' }, samsara: { ok: false, note: 'not set up' }, alvys: { ok: false, note: 'not set up' }, weather: { ok: false, note: 'starting' }, sheet: { ok: false, note: 'not set up' } } };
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
    const j = await getJSON(ALVYS + '/' + what + '/search', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ Page: page, PageSize: 200 }, body)) });
    const got = j.Items || []; items.push(...got);
    if (got.length < 200 || items.length >= (j.Total || 0)) break;
  }
  return items;
}
const localParts = (d) => { const p = {}; new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(d).forEach((x) => { p[x.type] = +x.value; }); return p; };
const miles = (m) => { if (!m || !m.Distance) return 0; const v = +m.Distance.Value || 0, u = String(m.Distance.UnitOfMeasure || 'Miles').toLowerCase(); return u.startsWith('kilo') ? v * 0.621371 : u.startsWith('meter') ? v / 1609.344 : u.startsWith('feet') ? v / 5280 : v; };
const amt = (a) => (a && +a.Amount) || 0;
/* Weeks of the year, numbered 1 to 52 (or 53) the ISO way: a week runs Monday to Sunday and week 1 holds the year's first Thursday. */
function weekOfYMD(y, m, d) { const t = new Date(Date.UTC(y, m - 1, d)), dow = (t.getUTCDay() + 6) % 7; t.setUTCDate(t.getUTCDate() - dow + 3);
  const yr = t.getUTCFullYear(), w1 = new Date(Date.UTC(yr, 0, 4)), week = 1 + Math.round(((t - w1) / 86400000 - 3 + ((w1.getUTCDay() + 6) % 7)) / 7); return { year: yr, week, key: yr + '-' + week }; }
const weekOf = (ms) => { const p = localParts(new Date(ms)); return weekOfYMD(p.year, p.month, p.day); };
function holidayWeeks(year) { /* week key -> holiday name, for the major US holidays */
  const nth = (m, dow, n) => { const f = new Date(Date.UTC(year, m - 1, 1)).getUTCDay(); return 1 + ((dow - f + 7) % 7) + 7 * (n - 1); };
  const lastMon = (m) => { const e = new Date(Date.UTC(year, m, 0)); return e.getUTCDate() - ((e.getUTCDay() + 6) % 7); };
  const out = {}; [['New Year', 1, 1], ['Memorial Day', 5, lastMon(5)], ['July 4th', 7, 4], ['Labor Day', 9, nth(9, 1, 1)], ['Thanksgiving', 11, nth(11, 4, 4)], ['Christmas', 12, 25]]
    .forEach((h) => { out[weekOfYMD(year, h[1], h[2]).key] = h[0]; }); return out; }
/* Alvys gives some times without a time zone. Those are read as local time in TIMEZONE. */
function when(s) { if (!s) return NaN; s = String(s); if (/Z$|[+-]\d\d:?\d\d$/.test(s)) return Date.parse(s);
  const u = Date.parse(s.replace(' ', 'T') + 'Z'); if (!isFinite(u)) return NaN;
  const p = {}; new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(u)).forEach((x) => { p[x.type] = +x.value; });
  return u - (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - u); }
const dueText = (ms) => { const d = new Date(ms), same = localParts(d).day === localParts(new Date()).day && Date.now() - ms < 86400e3;
  return same ? d.toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString('en-US', { timeZone: TZ, month: 'short', day: 'numeric' }); };
function dept(trip) { const e = [(trip.Trailer && trip.Trailer.EquipmentType) || ''].concat(trip.RequiredEquipment || []).join(' ').toLowerCase();
  return /reefer|refriger|temp/.test(e) ? 'reefer' : /flat|step|conestoga|deck|rgn|lowboy/.test(e) ? 'flatbed' : /van|dry/.test(e) ? 'dryvan' : 'other'; }

async function pollAlvys() {
  if (!cfg('ALVYS_CLIENT_ID', '') || !cfg('ALVYS_CLIENT_SECRET', '')) return;
  try {
    const now = new Date(), cur = localParts(now);
    const CHART_WEEKS = Math.min(8, Math.max(2, +cfg('CHART_WEEKS', 5)));
    const start = new Date(Math.min(Date.UTC(cur.year, cur.month - 2, 1) - 36 * 3600e3, /* back to the start of last month, for the trend arrows */ Date.now() - (CHART_WEEKS * 7 + 2) * 86400e3)), end = new Date(Date.UTC(cur.year, cur.month, 1) + 36 * 3600e3);
    if (Date.now() - usersAt > 3600e3) { /* names for the leaderboard */
      try { const us = await alvysSearch('users', {}), map = {}; for (const x of us) { if (x.Id && x.Name) { map[x.Id] = x.Name; if (x.UserName) map[String(x.UserName).toLowerCase()] = x.Name; if (x.Email) map[String(x.Email).toLowerCase()] = x.Name; } }
        alvysUsers = map; usersAt = Date.now(); usersNote = us.length + ' Alvys users read'; }
      catch (e) { usersNote = 'could not read Alvys users: ' + String(e.message || e).slice(0, 80); }
    }
    const all = await alvysSearch('trips', { IncludeDeleted: false, Status: DELIVERED, DeliveryDateRange: { Start: start.toISOString(), End: end.toISOString() } });
    const trips = all.filter((t) => { const d = when(t.DeliveredAt || t.DeliveryDate); if (!isFinite(d)) return false; const p = localParts(new Date(d)); return p.year === cur.year && p.month === cur.month; });
    /* revenue comes from the load (counted once per load); miles from its trips */
    const loadNos = [...new Set(all.map((t) => t.LoadNumber).filter(Boolean))], loadRev = {};
    for (let i = 0; i < loadNos.length; i += 150) {
      const loads = await alvysSearch('loads', { IncludeDeleted: false, LoadNumbers: loadNos.slice(i, i + 150) });
      for (const l of loads) if (l.LoadNumber) loadRev[l.LoadNumber] = { total: amt(l.CustomerRate) || amt(l.Linehaul) + amt(l.FuelSurcharge) + amt(l.CustomerAccessorials), linehaul: amt(l.Linehaul) };
    }
    const agg = () => ({ rev: 0, gross: 0, mi: 0 }), A = { all: agg(), reefer: agg(), dryvan: agg(), flatbed: agg(), other: agg() }, weeks = {}, disp = {}, counted = {}, truckTrips = {}, dispTruck = {};
    let loaded = 0, total = 0, onTime = 0, timed = 0;
    for (const t of trips) {
      const key = t.LoadNumber || t.TripNumber || t.Id, first = !counted[key]; counted[key] = true;
      const r = loadRev[t.LoadNumber] || { total: amt(t.TripValue), linehaul: amt(t.TripValue) };
      const gross = first ? r.total : 0, rev = first ? (RPM_REVENUE === 'linehaul' ? r.linehaul : r.total) : 0;
      const lm = miles(t.LoadedMileage), tm = miles(t.TotalMileage) || lm + miles(t.EmptyMileage), mi = RPM_MILES === 'loaded' ? lm : tm;
      loaded += lm; total += tm;
      const d = dept(t), wk = Math.min(5, Math.ceil(localParts(new Date(when(t.DeliveredAt || t.DeliveryDate))).day / 7));
      for (const b of [A.all, A[d], (weeks[wk] = weeks[wk] || agg())]) { b.rev += rev; b.gross += gross; b.mi += mi; }
      const id = t.DispatcherId || t.DispatchedBy || 'unassigned'; (disp[id] = disp[id] || { gross: 0, loads: 0 });
      const trk = t.Truck && t.Truck.Id; if (trk) { truckTrips[trk] = (truckTrips[trk] || 0) + 1; (dispTruck[id] = dispTruck[id] || {})[trk] = (dispTruck[id][trk] || 0) + 1; } disp[id].gross += gross; if (first) disp[id].loads++;
      if (t.DeliveredAt && t.DeliveryDate && isFinite(when(t.DeliveredAt)) && isFinite(when(t.DeliveryDate))) { timed++; if (when(t.DeliveredAt) <= when(t.DeliveryDate) + GRACE_MIN * 60000) onTime++; }
    }
    const rpm = (b) => (b.mi > 0 ? +(b.rev / b.mi).toFixed(2) : null), G = {};
    const goal = num(cfg('GROSS_GOAL', ''));
    if (goal) G.gross_pct = Math.round(A.all.gross / goal * 100);
    if (rpm(A.all) != null) G.rpm_month = rpm(A.all);
    for (const d of ['reefer', 'dryvan', 'flatbed']) if (rpm(A[d]) != null) G[d + '_rpm'] = rpm(A[d]);
    /* weekly RPM by week of the year, for the last CHART_WEEKS weeks, with holiday weeks named */
    const wanted = [], byWeek = {}, seenLoad = {}, hol = Object.assign({}, holidayWeeks(cur.year - 1), holidayWeeks(cur.year), holidayWeeks(cur.year + 1));
    for (let i = CHART_WEEKS - 1; i >= 0; i--) { const w = weekOf(Date.now() - i * 7 * 86400e3); wanted.push(w); byWeek[w.key] = agg(); for (const dn of ['reefer', 'dryvan', 'flatbed', 'other']) byWeek[w.key + dn] = agg(); }
    for (const t of all) { const d = when(t.DeliveredAt || t.DeliveryDate); if (!isFinite(d) || d > Date.now() + 86400e3) continue; const b = byWeek[weekOf(d).key]; if (!b) continue;
      const key = t.LoadNumber || t.TripNumber || t.Id, first = !seenLoad[key]; seenLoad[key] = true; const rv = loadRev[t.LoadNumber] || { total: amt(t.TripValue), linehaul: amt(t.TripValue) };
      const lm = miles(t.LoadedMileage), tm = miles(t.TotalMileage) || lm + miles(t.EmptyMileage); const wRev = first ? (RPM_REVENUE === 'linehaul' ? rv.linehaul : rv.total) : 0, wMi = RPM_MILES === 'loaded' ? lm : tm, bd = byWeek[weekOf(d).key + dept(t)]; b.rev += wRev; b.mi += wMi; bd.rev += wRev; bd.mi += wMi; }
    const byDept = String(cfg('CHART_DEPARTMENTS', 'on')).toLowerCase() === 'on'; /* three lines, one per department, when switched on */
    state.weeks = wanted.map((w) => Object.assign({ label: 'WK ' + w.week, rpm: rpm(byWeek[w.key]), note: hol[w.key] || '' }, byDept ? { reefer: rpm(byWeek[w.key + 'reefer']), dryvan: rpm(byWeek[w.key + 'dryvan']), flatbed: rpm(byWeek[w.key + 'flatbed']) } : {}));
    if (total > 0) G.loaded_miles_pct = Math.round(loaded / total * 100);
    if (timed > 0) G.on_time_pct = Math.round(onTime / timed * 100);
    /* ----- operations picture: loads booked, trucks covered for the next 48 hours, trucks running late ----- */
    const ops = [];
    try {
      const monthStart = new Date(Date.UTC(cur.year, cur.month - 1, 1) - 12 * 3600e3);
      const booked = (await alvysSearch('loads', { IncludeDeleted: false, Status: String(cfg('ALVYS_BOOKED_STATUSES', 'Open,Reserved,Covered,Dispatched,En-Route,In Transit,Delivered,Trip Completed,Released,Released-Carrier Paid,Carrier Paid,Queued,Invoiced,Financed,Completed,Paid')).split(',').map((s) => s.trim()).filter(Boolean), DateRange: { Start: monthStart.toISOString(), End: new Date(Date.now() + 86400e3).toISOString() } }))
        .filter((l) => !/cancel|quoted|tonu|in review/i.test(String(l.Status || '')) && (() => { const c = when(l.CreatedAt); if (!isFinite(c)) return true; const p = localParts(new Date(c)); return p.year === cur.year && p.month === cur.month; })());
      const loadsGoal = num(cfg('LOADS_GOAL', ''));
      if (loadsGoal) G.loads_booked_pct = Math.round(booked.length / loadsGoal * 100);
      ops.push(booked.length + ' loads booked this month' + (loadsGoal ? '' : ' (set LOADS_GOAL to show it as a % on the wall)'));
    } catch (e) { ops.push('loads booked: ' + String(e.message || e).slice(0, 80)); }
    try {
      const trucks = await alvysSearch('trucks', { IsActive: true }), numOf = {}; trucks.forEach((t) => { if (t.Id) numOf[t.Id] = String(t.TruckNum || ''); });
      const open = await alvysSearch('trips', { IncludeDeleted: false, Status: ['Covered', 'Dispatched', 'In Transit'] });
      const nowMs = Date.now(), covered = new Set(), late = [], lateGrace = +cfg('LATE_GRACE_MINUTES', 60) * 60000, lateMax = +cfg('LATE_MAX_HOURS', 72) * 3600e3;
      for (const t of open) {
        const id = t.Truck && t.Truck.Id, pick = when(t.PickupDate), due = when(t.DeliveryDate), moving = /transit/i.test(t.Status || '');
        if (id && numOf[id] !== undefined && (moving || !isFinite(pick) || (pick <= nowMs + 48 * 3600e3 && pick >= nowMs - 7 * 86400e3))) covered.add(id);
        if (!id || numOf[id] === undefined) continue; /* only our own trucks */
        if (!t.DeliveredAt && isFinite(due) && nowMs - due > lateGrace && nowMs - due < lateMax && (moving || t.PickedUpAt)) late.push({ unit: numOf[id] || t.TripNumber, over: nowMs - due, text: 'Load ' + (t.LoadNumber || t.TripNumber || '') + ' · delivery was due ' + dueText(due) });
        else if (!t.PickedUpAt && !moving && isFinite(pick) && nowMs - pick > lateGrace && nowMs - pick < lateMax) late.push({ unit: numOf[id] || t.TripNumber, over: nowMs - pick, text: 'Load ' + (t.LoadNumber || t.TripNumber || '') + ' · pickup was due ' + dueText(pick) });
      }
      const seen = {}; state.late = late.sort((a, b) => b.over - a.over).filter((x) => (seen[x.unit] ? false : (seen[x.unit] = true)));
      if (trucks.length) G.trucks_covered_48h_pct = Math.round(covered.size / trucks.length * 100);
      ops.push(trucks.length + ' active trucks, ' + covered.size + ' covered for the next 48 h, ' + state.late.length + ' running late');
    } catch (e) { ops.push('trucks covered / late: ' + String(e.message || e).slice(0, 80)); }
    state.opsNote = ops.join(' | ');
    state.alvys = G; state.tripCount = trips.length;
    state.seenDispatchers = {}; for (const id in disp) state.seenDispatchers[id] = disp[id].loads;
    state.dispTrucks = {}; for (const id in dispTruck) { let n = 0; for (const trk in dispTruck[id]) n += dispTruck[id][trk] / truckTrips[trk]; state.dispTrucks[id] = Math.round(n * 10) / 10; }
    /* trend: the same dispatcher's % to goal last month, counted through the same day of the month */
    const pm = cur.month === 1 ? { y: cur.year - 1, m: 12 } : { y: cur.year, m: cur.month - 1 }, pGross = {}, pTT = {}, pDT = {}, pSeen = {};
    for (const t of all) { const dd = when(t.DeliveredAt || t.DeliveryDate); if (!isFinite(dd)) continue; const lp = localParts(new Date(dd)); if (lp.year !== pm.y || lp.month !== pm.m || lp.day > cur.day) continue;
      const key = t.LoadNumber || t.TripNumber || t.Id, first = !pSeen[key]; pSeen[key] = true; const rv = loadRev[t.LoadNumber] || { total: amt(t.TripValue) };
      const id = t.DispatcherId || t.DispatchedBy || 'unassigned'; pGross[id] = (pGross[id] || 0) + (first ? rv.total : 0);
      const trk = t.Truck && t.Truck.Id; if (trk) { pTT[trk] = (pTT[trk] || 0) + 1; (pDT[id] = pDT[id] || {})[trk] = (pDT[id][trk] || 0) + 1; } }
    state.prevPct = {}; for (const id in pGross) { let n = 0; for (const trk in pDT[id] || {}) n += pDT[id][trk] / pTT[trk]; const g = goalFor(id, n); if (g) state.prevPct[id] = Math.round(pGross[id] / g * 100); }
    state.nowPct = {};
    state.board = Object.keys(disp).filter((id) => id !== 'unassigned' && dispName(id) && dispGoal(id)).map((id) => { const pct = Math.round(disp[id].gross / dispGoal(id) * 100); state.nowPct[id] = pct; return [dispName(id), pct, state.prevPct[id] != null ? pct - state.prevPct[id] : null]; });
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

/* ---------- Weather radar: newest real radar picture, then the HRRR forecast model for the next hours ----------
   Pictures come from the Iowa Environmental Mesonet's public map services (NEXRAD mosaic and NOAA HRRR simulated radar).
   The relay fetches them so the wall can load them from one place. */
const IEM = cfg('IEM_BASE', 'https://mesonet.agron.iastate.edu'), RADAR_HOURS = Math.min(17, Math.max(0, +cfg('RADAR_HOURS', 12)));
const RADAR_BOX = [-126, 23, -66, 50], RADAR_W = 1200, RADAR_H = 540;
const wms = (cgi, layer) => IEM + cgi + '?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=' + layer + '&STYLES=&SRS=EPSG:4326&BBOX=' + RADAR_BOX.join(',') + '&WIDTH=' + RADAR_W + '&HEIGHT=' + RADAR_H + '&FORMAT=image/png&TRANSPARENT=TRUE';
const radar = { frames: [], run: null, now: null, fc: null, ndfd: null };
const netWhy = (e) => { const c = e && e.cause && (e.cause.code || e.cause.message); return String((e && e.message) || e).slice(0, 60) + (c ? ' (' + String(c).slice(0, 40) + ')' : ''); };
async function getPNG(url, tries) {
  for (let n = 0; ; n++) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 45000);
    try { const res = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'WLC-Group-dispatch-wall (' + cfg('CONTACT_EMAIL', 'dispatch wall') + ')' } });
      const buf = Buffer.from(await res.arrayBuffer());
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a picture: ' + buf.toString('utf8', 0, 100).replace(/\s+/g, ' '));
      return buf; }
    catch (e) { if (n + 1 >= (tries || 2)) throw e; await new Promise((ok) => setTimeout(ok, 2500)); }
    finally { clearTimeout(t); }
  }
}
const findKey = (o, k) => { if (!o || typeof o !== 'object') return null; if (o[k]) return o[k]; for (const x of Object.values(o)) { const v = findKey(x, k); if (v) return v; } return null; };
/* Current radar: Iowa State's NEXRAD mosaic first, NOAA's own radar mosaic as the stand-by. */
const NOW_SOURCES = [['Iowa State NEXRAD', () => cfg('RADAR_NOW_URL', wms('/cgi-bin/wms/nexrad/n0q.cgi', 'nexrad-n0q-900913'))],
  ['NOAA MRMS', () => cfg('RADAR_NOW_URL_2', 'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=conus_bref_qcd&STYLES=&SRS=EPSG:4326&BBOX=' + RADAR_BOX.join(',') + '&WIDTH=' + RADAR_W + '&HEIGHT=' + RADAR_H + '&FORMAT=image/png&TRANSPARENT=TRUE')]];
/* Read a time list out of a map service's catalogue. Values come as a comma list or as start/end/step. */
function timeList(xml, name, keepHours) {
  const re = new RegExp('<(?:Dimension|Extent)[^>]*name="' + name + '"[^>]*>([^<]*)(?=<)', 'gi'); let m, text = '';
  while ((m = re.exec(xml))) if (m[1].trim()) { text = m[1]; break; }           /* skip the empty <Dimension .../> that some catalogues list first */
  const out = [], asMs = (s) => Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(s) ? s : (s.length <= 10 ? s + 'T00:00' : s) + 'Z');
  for (const part of text.split(',').map((s) => s.trim()).filter(Boolean)) {
    const iv = part.split('/');
    if (iv.length === 3) { const a = asMs(iv[0]), b = asMs(iv[1]), pm = iv[2].match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/), step = pm ? ((+pm[1] || 0) * 86400 + (+pm[2] || 0) * 3600 + (+pm[3] || 0) * 60 + (+pm[4] || 0)) * 1000 : 0;
      if (step > 0 && isFinite(a) && isFinite(b)) for (let x = Math.max(a, b - (keepHours || 3) * 3600e3); x <= b; x += step) out.push([x, new Date(x).toISOString().replace('.000Z', 'Z')]); }
    else { const x = asMs(part); if (isFinite(x)) out.push([x, part]); }
  }
  return out;
}
/* Stand-by forecast straight from the National Weather Service (NDFD "weather" grids), used when the radar-style forecast is unreachable.
   These maps come in the web-mercator projection; the wall redraws them onto its own map. */
const MERC = (lon, lat) => [lon * 20037508.34 / 180, Math.log(Math.tan((90 + lat) * Math.PI / 360)) * 6378137];
const NDFD_BOX = MERC(RADAR_BOX[0], RADAR_BOX[1]).concat(MERC(RADAR_BOX[2], RADAR_BOX[3])).map((v) => Math.round(v)), NDFD_W = 1200, NDFD_H = Math.round(1200 * (NDFD_BOX[3] - NDFD_BOX[1]) / (NDFD_BOX[2] - NDFD_BOX[0]));
async function pollNdfd(problems) {
  if (String(cfg('RADAR_NDFD', 'on')).toLowerCase() === 'off') { radar.ndfd = null; return; }
  if (radar.ndfd && Date.now() - radar.ndfd.at < 55 * 60000 && radar.ndfd.frames.length) return;
  try {
    const base = cfg('NDFD_BASE', 'https://digital.weather.gov/ndfd.conus/wms');
    const xml = await getJSON(base + '?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetCapabilities', { raw: true });
    let el = null, times = [];
    for (const e of String(cfg('NDFD_ELEMENTS', 'wx,pop12,qpf')).split(',').map((s) => s.trim())) { const i = xml.indexOf('<Name>ndfd.conus.' + e + '</Name>'); if (i < 0) continue;
      const end = xml.indexOf('</Layer>', i); times = timeList(xml.slice(i, end < 0 ? i + 200000 : end), 'vtit', 96); if (times.length) { el = e; break; } }
    if (!el) throw new Error('no usable forecast layer in the NWS catalogue');
    const now = Date.now(), frames = [], used = {};
    for (let k = 1; k <= Math.max(1, RADAR_HOURS); k++) { let best = null; for (const x of times) if (x[0] > now + 20 * 60000 && (!best || Math.abs(x[0] - (now + k * 3600e3)) < Math.abs(best[0] - (now + k * 3600e3)))) best = x;
      if (!best || used[best[1]] || Math.abs(best[0] - (now + k * 3600e3)) > 100 * 60000) continue; used[best[1]] = true;
      try { frames.push({ due: best[0], png: await getPNG(base + '?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=ndfd.conus.' + el + '&STYLES=&FORMAT=image/png&TRANSPARENT=TRUE&CRS=EPSG:3857&SRS=EPSG:3857&BBOX=' + NDFD_BOX.join(',') + '&WIDTH=' + NDFD_W + '&HEIGHT=' + NDFD_H + '&VTIT=' + encodeURIComponent(best[1]), 1) }); }
      catch (e) { if (problems.length < 7) problems.push('NWS forecast: ' + netWhy(e)); if (frames.length === 0 && k >= 3) break; } }
    if (frames.length) radar.ndfd = { at: now, el, frames }; else if (!radar.ndfd) throw new Error('no forecast pictures came back');
  } catch (e) { problems.push('NWS forecast: ' + netWhy(e)); }
}
async function pollRadar() {
  if (String(cfg('RADAR', 'on')).toLowerCase() === 'off') return;
  const problems = [];
  let got = null;
  for (const [name, url] of NOW_SOURCES) { try { got = { png: await getPNG(url()), t: new Date().toISOString(), src: name }; break; } catch (e) { problems.push('current radar from ' + name + ': ' + netWhy(e)); } }
  if (got) radar.now = got; else if (radar.now && Date.now() - Date.parse(radar.now.t) > 45 * 60000) radar.now = null; /* never show a "now" picture older than 45 minutes */
  /* Forecast: the model makes a new run about once an hour, so fetch it once an hour, a few pictures at a time. */
  if (RADAR_HOURS > 0 && (!radar.fc || Date.now() - radar.fc.at > +cfg('RADAR_FORECAST_MINUTES', 60) * 60000 || radar.fc.frames.length < RADAR_HOURS / 2)) {
    let init = null;
    try { const v = findKey(await getJSON(IEM + '/data/gis/images/4326/hrrr/refd_1080.json'), 'model_init_utc'); if (v) init = Date.parse(/Z|[+-]\d\d:?\d\d$/.test(v) ? v : v + 'Z'); } catch (e) { /* fall back to an estimate */ }
    if (!init || !isFinite(init)) init = Math.floor((Date.now() - 100 * 60000) / 3600e3) * 3600e3;
    const base = Date.now(), frames = [], todo = [];
    for (let k = 1; k <= RADAR_HOURS; k++) { const min = Math.round((base + k * 3600e3 - init) / 900e3) * 15; if (min >= 0 && min <= 1080) todo.push([k, 'refd_' + String(min).padStart(4, '0')]); }
    let fails = 0;
    for (let i = 0; i < todo.length && fails < 3; i += 3) /* three at a time; stop early if the server is not answering */
      (await Promise.all(todo.slice(i, i + 3).map(([k, layer]) => getPNG(cfg('RADAR_FORECAST_URL', wms('/cgi-bin/wms/hrrr/refd.cgi', '{layer}')).replace('{layer}', layer), 1)
        .then((png) => ({ k, due: base + k * 3600e3, png }), (e) => { fails++; if (problems.length < 4) problems.push('forecast +' + k + 'h: ' + netWhy(e)); return null; })))).filter(Boolean).forEach((f) => frames.push(f));
    if (frames.length) { radar.fc = { at: base, frames: frames.sort((a, b) => a.k - b.k) }; radar.run = new Date(init).toISOString(); }
  }
  /* No forecast at all: fall back to the last two hours of real radar from NOAA, so the map still shows which way storms move. */
  const haveFc = radar.fc && radar.fc.frames.some((f) => f.due - Date.now() > 30 * 60000);
  if (!haveFc && String(cfg('RADAR_PAST', 'on')).toLowerCase() !== 'off') {
    try {
      const base = cfg('RADAR_PAST_BASE', 'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows');
      const xml = await getJSON(base + '?service=WMS&version=1.1.1&request=GetCapabilities', { raw: true });
      const times = timeList(xml, 'time', 3);
      if (!times.length) throw new Error('no time list in the radar catalogue');
      const newest = Math.max(...times.map((x) => x[0])), want = [120, 100, 80, 60, 40, 20], past = [], used = {};
      radar.pastCache = radar.pastCache || {};
      for (const ago of want) { let best = null; for (const x of times) if (!best || Math.abs(x[0] - (newest - ago * 60000)) < Math.abs(best[0] - (newest - ago * 60000))) best = x;
        if (!best || used[best[1]] || best[0] >= newest) continue; used[best[1]] = true;
        try { const png = radar.pastCache[best[1]] || await getPNG(base + '?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=conus_bref_qcd&STYLES=&SRS=EPSG:4326&BBOX=' + RADAR_BOX.join(',') + '&WIDTH=' + RADAR_W + '&HEIGHT=' + RADAR_H + '&FORMAT=image/png&TRANSPARENT=TRUE&TIME=' + encodeURIComponent(best[1]), 1);
          past.push({ at: best[0], key: best[1], png }); } catch (e) { if (problems.length < 6) problems.push('earlier radar: ' + netWhy(e)); } }
      radar.pastCache = {}; past.forEach((f) => { radar.pastCache[f.key] = f.png; }); radar.past = past;
    } catch (e) { problems.push('earlier radar: ' + netWhy(e)); radar.past = radar.past || []; }
  } else radar.past = [];
  if (!haveFc) await pollNdfd(problems); else radar.ndfd = null;
  /* what the wall plays: earlier radar if there is no forecast, the current picture, then every forecast picture still in the future */
  const out = []; (radar.past || []).forEach((f) => { const mins = Math.round((Date.now() - f.at) / 60000); if (mins >= 10 && mins <= 200) out.push({ label: mins >= 60 ? '-' + Math.floor(mins / 60) + ' h' + (mins % 60 >= 10 ? ' ' + Math.round(mins % 60 / 10) * 10 : '') : '-' + Math.round(mins / 10) * 10 + ' min', t: new Date(f.at).toISOString(), png: f.png }); });
  if (radar.now) out.push({ label: 'Now', t: radar.now.t, png: radar.now.png });
  if (radar.fc) radar.fc.frames.forEach((f) => { const h = Math.round((f.due - Date.now()) / 3600e3); if (h >= 1) out.push({ label: '+' + h + ' h', t: new Date(f.due).toISOString(), png: f.png }); });
  if (!haveFc && radar.ndfd) radar.ndfd.frames.forEach((f) => { const h = Math.round((f.due - Date.now()) / 3600e3); if (h >= 1 && h <= RADAR_HOURS + 1 && !out.some((o) => o.label === '+' + h + ' h')) out.push({ label: '+' + h + ' h', t: new Date(f.due).toISOString(), png: f.png, src: 'ndfd', geo: { proj: 'merc', box: NDFD_BOX, w: NDFD_W, h: NDFD_H } }); });
  radar.frames = out;
  mark('radar', out.length > 0, out.length + ' pictures' + ((radar.past || []).length ? ', ' + radar.past.length + ' earlier radar' : '') + (radar.now ? ', now from ' + radar.now.src : ', no current picture') + (!haveFc && radar.ndfd ? ', stand-by forecast from NWS (' + radar.ndfd.el + ', ' + radar.ndfd.frames.length + ')' : '') + (radar.fc ? ', forecast fetched ' + new Date(radar.fc.at).toISOString().slice(11, 16) + 'Z' : ', no forecast') + (problems.length ? ' | ' + problems.join(' | ') : ''));
}

/* ---------- Google Sheet: the fleet manager's attention list, targets and manual numbers ---------- */
function parseCSV(t) { const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < t.length; i++) { const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ',') { row.push(cur); cur = ''; } else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; } else if (ch !== '\r') cur += ch; }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); } return rows.map((r) => r.map((c) => c.trim())); }
async function tab(name) { const t = await getJSON(SHEET_BASE + encodeURIComponent(cfg('SHEET_ID', '')) + '/gviz/tq?tqx=out:csv&headers=1&sheet=' + encodeURIComponent(name), { raw: true });
  if (/^\s*<(!doctype|html)/i.test(t)) throw new Error('sheet is not shared as "Anyone with the link"'); return parseCSV(t).slice(1); }
const sheetWhy = (e) => { const m = String(e.message || e); return /HTTP 404/.test(m) ? 'Google found no Google Sheet with this SHEET_ID. Use only the code between /d/ and /edit, and make sure the file is a real Google Sheet (File > Save as Google Sheets), not an .xlsx.' : /HTTP 40[13]/.test(m) ? 'The sheet is not shared. Set Share > General access to "Anyone with the link".' : m.slice(0, 120); };
async function pollSheet() {
  if (!cfg('SHEET_ID', '')) return;
  try {
    const [att, goals] = await Promise.all([tab('Attention'), tab('Goals')]);
    state.attention = att.filter((x) => x[0] && !/^(no|n|false|0|done|cleared)$/i.test(x[4] || '')).map((x) => ({ unit: x[0], reason: x[1] || 'Repair', text: x[2] || '', near: x[3] || '' }));
    const g = {}; goals.forEach((x) => { if (x[0] && num(x[1]) != null) g[x[0].toLowerCase()] = num(x[1]); }); state.sheetGoals = g;
    mark('sheet', true, state.attention.length + ' trucks flagged');
  } catch (e) { mark('sheet', false, sheetWhy(e)); }
}

/* ---------- the feed ---------- */
function feed() {
  const targets = {}; for (const k of ['rpm_target', 'reefer_target', 'dryvan_target', 'flatbed_target', 'loaded_miles_target']) { const v = num(cfg(k.toUpperCase(), '')); if (v != null) targets[k] = v; }
  const goals = Object.assign({}, targets, state.sheetGoals, state.alvys);
  const byName = {}; state.trucks.forEach((t) => { byName[t.n.toLowerCase()] = t; });
  const flagged = {}; state.attention.forEach((a) => { flagged[String(a.unit).toLowerCase()] = true; });
  const autoLate = String(cfg('AUTO_LATE', 'on')).toLowerCase() === 'off' ? [] : state.late.filter((l) => !flagged[String(l.unit).toLowerCase()]).map((l) => ({ unit: l.unit, reason: 'Late', text: l.text, near: '' }));
  /* A redirect row: the fleet manager types only where the truck should go (the sheet's city column);
     where it is now comes from Samsara. For other rows the city column is only a fallback location. */
  const attention = state.attention.concat(autoLate).map((a) => { const t = byName[String(a.unit).toLowerCase()], redirect = /redirect/i.test(a.reason || '');
    const o = Object.assign({}, a); if (redirect) { o.to = a.near; o.near = ''; }
    if (!t) return o;
    const parts = String(t.w).split(',').map((s) => s.trim()), st = stateOf(t.w), city = parts.length >= 2 ? parts[parts.length - 2] : '';
    o.lat = t.lat; o.lon = t.lon; if (city && st) o.near = city + ', ' + st; return o; });
  return { updated: new Date().toISOString(), sources: state.sources, trucks: state.sources.samsara.at ? state.trucks.map((t) => ({ n: t.n, lat: t.lat, lon: t.lon, s: t.s })) : null,
    weeks: state.weeks,
    legend: state.legend && state.sources.alvys.ok ? state.legend.concat([['Running late', state.late.length, '#f0883c']]) : state.legend, goals, board: state.board, weather: state.sources.weather.at ? state.weather : null, attention: state.sources.sheet.at || state.sources.alvys.at ? attention : null };
}
function statusText() {
  const L = ['WLC dispatch wall relay', 'Time: ' + new Date().toString(), ''];
  for (const k in state.sources) { const s = state.sources[k]; L.push((s.ok ? 'OK      ' : 'PROBLEM ') + k.padEnd(8) + ' ' + (s.note || '') + (s.at ? '   (checked ' + s.at + ')' : '')); }
  if (state.opsNote) L.push('', 'Alvys operations: ' + state.opsNote);
  L.push('', 'RPM formula: ' + RPM_REVENUE + ' revenue / ' + RPM_MILES + ' miles.  Month rule: delivered this month (' + TZ + ').');
  L.push('Gross goal set: ' + (num(cfg('GROSS_GOAL', '')) ? 'yes' : 'NO - company gross % will not show'), '', 'Dispatchers in Alvys this month' + (usersNote ? '  (' + usersNote + ')' : '') + ':');
  for (const id in state.seenDispatchers) { const n = dispName(id), g = dispGoal(id);
    L.push('  ' + String(n || id).padEnd(38) + String(state.seenDispatchers[id]).padStart(4) + ' loads  ' + String((state.dispTrucks[id] || 0).toFixed(1)).padStart(5) + ' trucks   ' + (state.nowPct[id] != null ? String(state.nowPct[id]).padStart(4) + '% now, ' + (state.prevPct[id] != null ? state.prevPct[id] + '% by this day last month   ' : 'no trips by this day last month   ') : '') + (id === 'unassigned' ? 'trips with no dispatcher' : !n ? 'no name found: add  ' + id + '=Name:goal  to DISPATCHERS' : g ? 'on the leaderboard' : 'no goal yet: set GOAL_PER_TRUCK or DISPATCHER_GOAL, or add  ' + n + ':goal  to DISPATCHERS')); }
  L.push('', 'Leaderboard goal: ' + (GOAL_PER_TRUCK ? 'GOAL_PER_TRUCK x trucks loaded this month (a shared truck is split by trips)' : DEFAULT_GOAL ? 'the same DISPATCHER_GOAL for everyone' : 'not set') + '. A goal written for a person in DISPATCHERS wins.');
  L.push('', 'Change these under Environment in Render (or settings.env on your own computer).');
  return L.join('\n') + '\n';
}
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), key = /^(off|none|no|open)$/i.test(String(cfg('ACCESS_KEY', '')).trim()) ? '' : cfg('ACCESS_KEY', ''); /* no key, or the word off = open to anyone with the link */
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Cache-Control', 'no-store');
  if (u.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok\n'); }
  /* the wall page itself, so a player can simply open  https://THIS-RELAY/wall/?key=...  */
  /* The key can come in the address (?key=...) or from this browser's saved cookie. A correct key in the address is
     remembered for a year, so the plain address works on that device afterwards. */
  const cookie = (String(req.headers.cookie || '').match(/(?:^|;\s*)wlc_key=([^;]+)/) || [])[1], given = u.searchParams.get('key');
  const authed = !key || given === key || (cookie && decodeURIComponent(cookie) === key);
  if (key && given === key) res.setHeader('Set-Cookie', 'wlc_key=' + encodeURIComponent(key) + '; Max-Age=31536000; Path=/; HttpOnly; SameSite=Lax' + (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''));
  const askKey = () => { res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>WLC dispatch wall</title><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#060a12;color:#f3ecdc;font-family:Georgia,serif"><form method="get" style="width:min(520px,90vw);display:flex;flex-direction:column;gap:16px"><div style="font-size:28px;letter-spacing:.12em;color:#e8cf9a">WLC GROUP · DISPATCH WALL</div><label for="k" style="font-size:17px;color:#c3cad8">' + (given ? 'That key was not accepted. ' : '') + 'Paste the access key (ACCESS_KEY in Render, under Environment). This device will remember it.</label><input id="k" name="key" type="password" autocomplete="off" autofocus required style="font-size:20px;padding:12px;background:#0b1322;color:#f3ecdc;border:1px solid #c9a35c"><button style="font-size:18px;padding:12px;background:#c9a35c;color:#060a12;border:0;cursor:pointer">Open</button></form></body>'); };
  const wantsPage = u.pathname === '/' || u.pathname === '/status' || u.pathname === '/wall' || u.pathname === '/wall/' || u.pathname === '/wall/index.html';
  if (!authed && wantsPage) return askKey();
  if (u.pathname === '/wall') { res.writeHead(302, { Location: '/wall/' + u.search }); return res.end(); }
  if (u.pathname.startsWith('/wall/')) {
    const rel = u.pathname.slice(6) || 'index.html', file = path.join(__dirname, 'public', path.normalize(rel).replace(/^(\.\.[\/\\])+/, ''));
    if (!file.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found\n'); }
    const type = { '.html': 'text/html; charset=utf-8', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' }[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type }); return fs.createReadStream(file).pipe(res);
  }
  if (!authed) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Key required\n'); }
  if (u.pathname === '/radar/meta.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ box: RADAR_BOX, w: RADAR_W, h: RADAR_H, frames: radar.frames.map((f, i) => Object.assign({ i, label: f.label, t: f.t }, f.src ? { src: f.src } : {}, f.geo || {})) })); }
  const rm = u.pathname.match(/^\/radar\/(\d+)\.png$/);
  if (rm) { const f = radar.frames[+rm[1]]; if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('No such radar picture\n'); } res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(f.png); }
  if (u.pathname === '/dispatch.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(feed())); }
  /* the plain address opens the wall at its true proportions; the status page lives at /status */
  if (u.pathname === '/') { res.writeHead(302, { Location: '/wall/?preview=1' }); return res.end(); }
  if (u.pathname !== '/status') { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found\n'); }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(statusText() + '\nThe wall as the TVs show it: /wall/     The wall at true proportions on a computer: /wall/?preview=1\n');
}).listen(PORT, () => console.log('Relay running. Feed: http://localhost:' + PORT + '/dispatch.json   Status: http://localhost:' + PORT + '/'));

const every = (fn, sec) => { const run = () => fn().catch((e) => console.log(e)); run(); setInterval(run, sec * 1000); };
every(pollSamsara, +cfg('SAMSARA_SECONDS', 30));
every(pollSheet, 60);
every(pollAlvys, +cfg('ALVYS_MINUTES', 10) * 60);
setTimeout(() => every(pollWeather, 300), 8000);
every(pollRadar, +cfg('RADAR_MINUTES', 10) * 60); /* after the first truck positions arrive */
