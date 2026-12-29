/**
 * KJS INCOMING INSPECTION — server (Vercel function at /api)
 *
 * Reads GRNs from the Childpart sheet ("4. Incoming" + "6. Purchase Orders") READ ONLY,
 * and keeps all inspection data in a separate sheet "Incoming Inspection Data".
 * The Childpart sheet is never written to.
 *
 * Vercel environment variables:
 *   GOOGLE_SERVICE_ACCOUNT_JSON  the whole JSON key file of the service account (required)
 *   QC_SHEET_ID                  optional, defaults to the "Incoming Inspection Data" sheet below
 *   CHILDPART_SHEET_ID           optional, defaults to the Childpart sheet below
 *
 * The QC sheet must be shared with the service account's email as Editor.
 * The Childpart sheet only needs Viewer access (it already has more).
 */
const crypto = require('crypto');

const QC_ID = process.env.QC_SHEET_ID || '1SD2e79vIfPhMnaUSnHeEES2qUYIJM64T9YRPsawGN-0';
const CP_ID = process.env.CHILDPART_SHEET_ID || '11ExXDflUrqy2vdwmPZzsKyZ1Azju2xR6ees8PMxWvic';
const CP_TAB = { incoming: '4. Incoming', vpo: '6. Purchase Orders' };
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const CHUNK = 45000;   // a Google Sheets cell holds at most 50,000 characters

/* QC sheet tabs. The first columns are for people reading the sheet; the last column holds the full record. */
const TABS = {
  R: { name: 'F-QA-21 Entries',
    head: ['ID', 'S.No', 'GRN No', 'Date', 'Part', 'Supplier', 'P.O. No', 'Challan No', 'Received Nos', 'Received Kg',
      'Heat No', 'Check By', 'Status', 'Appearance', 'Updated At', 'Data (do not edit)'],
    row: r => [r.sn, r.grn, r.date, r.part, r.sup, r.po, r.ch, r.rn, r.rw, r.ht, r.by, r.st, r.ap] },
  Q: { name: 'F-QA-02 Reports',
    head: ['ID', 'GRN No', 'Date', 'Part', 'Vendor', 'Sample Size', 'Qty Received', 'Unit', 'Accepted', 'Rework',
      'Rejected', 'Short', 'Result', 'Conclusion', 'Reviewed By', 'Updated At', 'Data (do not edit)'],
    row: q => [q.grn, q.date, q.part, q.vendor, q.n, q.qr, q.qu, q.qa, q.qw, q.qj, q.qs, q.st, q.cn, q.rb] },
  P: { name: 'Photos', head: ['Report ID', 'Photo Key', 'Taken At', 'Part', 'Image (do not edit)'] },
};

/* ================= Google auth + Sheets API ================= */

let TOKEN = null;
let META = null;   // sheetId of each QC tab, reused while the function stays warm

function b64url(x) { return Buffer.from(x).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_'); }

function readKey_() {
  const name = Object.keys(process.env).find(k => k.trim().toUpperCase() === 'GOOGLE_SERVICE_ACCOUNT_JSON');
  let raw = name ? String(process.env[name]) : '';
  if (!raw.trim()) {
    throw new Error('Server not set up yet: Vercel has no setting named GOOGLE_SERVICE_ACCOUNT_JSON. ' +
      'Add it in Settings → Environment Variables (tick Production), then redeploy.');
  }
  raw = raw.trim();
  if (/^['"]/.test(raw) && raw.slice(-1) === raw[0]) raw = raw.slice(1, -1).trim();
  if (!raw.startsWith('{')) {
    try { const dec = Buffer.from(raw, 'base64').toString('utf8').trim(); if (dec.startsWith('{')) raw = dec; } catch (e) {}
  }
  let key = null;
  try { key = JSON.parse(raw); } catch (e) {
    try { key = JSON.parse(raw.replace(/\r?\n/g, '\\n').replace(/\\n(\s*["}])/g, '\n$1')); } catch (e2) { key = null; }
  }
  if (!key || !key.client_email || !key.private_key) {
    throw new Error('Server setting GOOGLE_SERVICE_ACCOUNT_JSON is not the full key file. Copy the same value used in the childpart-orders project, then redeploy.');
  }
  key.private_key = String(key.private_key).replace(/\\n/g, '\n');
  return key;
}

async function token_() {
  if (TOKEN && TOKEN.exp > Date.now() + 60000) return TOKEN.value;
  const key = readKey_();
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({ iss: key.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = crypto.createSign('RSA-SHA256').update(head + '.' + claim).sign(key.private_key);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + head + '.' + claim + '.' + b64url(sig),
  });
  const j = await res.json();
  if (!j.access_token) throw new Error('Google login failed for the service account: ' + (j.error_description || j.error || res.status));
  TOKEN = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return TOKEN.value;
}

async function gapi_(sheet, path, opts) {
  opts = opts || {};
  const res = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + sheet + path, {
    method: opts.method || 'GET',
    headers: { Authorization: 'Bearer ' + await token_(), 'Content-Type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (j.error && j.error.message) || ('HTTP ' + res.status);
    if (res.status === 403 || res.status === 404) {
      throw new Error((sheet === QC_ID ? 'The "Incoming Inspection Data" sheet' : 'The Childpart sheet') +
        ' is not shared with the service account. ' + msg);
    }
    throw new Error('Google Sheets: ' + msg);
  }
  return j;
}

const q_ = t => "'" + t.replace(/'/g, "''") + "'";

async function read_(sheet, ranges) {
  const qs = ranges.map(r => 'ranges=' + encodeURIComponent(r)).join('&');
  const j = await gapi_(sheet, '/values:batchGet?' + qs + '&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER');
  return (j.valueRanges || []).map(v => v.values || []);
}

/* ================= helpers ================= */

const pad = n => String(n).padStart(2, '0');

/** Sheet date (serial number or text like "11-Nov-26") → "2026-11-11". */
function isoDate_(v) {
  if (typeof v === 'number' && v > 20000) {
    const d = new Date(Math.round((v - 25569) * 86400000));
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
  }
  const s = String(v || '').trim();
  let m = s.match(/^(\d{1,2})[-\s/]([A-Za-z]{3})[A-Za-z]*[-\s/](\d{2,4})/);
  if (m) {
    const mo = MON.findIndex(x => x.toLowerCase() === m[2].toLowerCase());
    if (mo >= 0) return (m[3].length === 2 ? '20' + m[3] : m[3]) + '-' + pad(mo + 1) + '-' + pad(m[1]);
  }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[0];
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})/);
  if (m) return m[3] + '-' + pad(m[2]) + '-' + pad(m[1]);
  return s;
}

function nowIST_() {
  const d = new Date(Date.now() + 5.5 * 3600 * 1000);
  return pad(d.getUTCDate()) + '-' + MON[d.getUTCMonth()] + '-' + String(d.getUTCFullYear()).slice(2) + ' ' +
    pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
}

const num_ = v => { const n = typeof v === 'number' ? v : parseFloat(String(v || '').replace(/,/g, '')); return isFinite(n) ? n : 0; };
const str_ = v => String(v == null ? '' : v).trim();

/** "SS CAP 13.8ID" → "SS CAP 13.80 ID"; other names unchanged. */
function partName_(p) {
  const s = str_(p);
  const m = s.match(/^SS\s*CAP\s*([\d.]+)\s*(?:MM)?\s*ID$/i);
  return m ? 'SS CAP ' + Number(m[1]).toFixed(2) + ' ID' : s;
}

/** Column index by header name (case/space-insensitive). */
function col_(head, name) {
  const n = name.toLowerCase().replace(/\s+/g, '');
  return head.findIndex(h => String(h).toLowerCase().replace(/\s+/g, '') === n);
}

/* ================= GRNs from the Childpart sheet (read only) ================= */

async function grns_() {
  const [inc, vpo] = await read_(CP_ID, [q_(CP_TAB.incoming) + '!A1:Z', q_(CP_TAB.vpo) + '!A1:Z']);
  const ih = inc[0] || [], ph = vpo[0] || [];
  const I = {}, need = ['GRN No', 'Received Date', 'Child Part', 'Qty Received', 'Unit', 'Vendor', 'Vendor Invoice No', 'Against Vendor PO', 'Remarks'];
  need.forEach(n => { I[n] = col_(ih, n); if (I[n] < 0) throw new Error('Childpart sheet "' + CP_TAB.incoming + '" has no column "' + n + '"'); });
  const P = { po: col_(ph, 'Vendor PO No'), part: col_(ph, 'Child Part'), qty: col_(ph, 'Qty Ordered') };

  // ordered quantity per PO + part (a PO can have several lines for the same part)
  const ordered = {};
  if (P.po >= 0 && P.part >= 0 && P.qty >= 0) {
    vpo.slice(1).forEach(r => {
      const k = str_(r[P.po]).toUpperCase() + '|' + partName_(r[P.part]).toLowerCase();
      ordered[k] = (ordered[k] || 0) + num_(r[P.qty]);
    });
  }

  const map = {}, out = [];
  inc.slice(1).forEach(r => {
    const g = str_(r[I['GRN No']]).toUpperCase(), p = partName_(r[I['Child Part']]), q = num_(r[I['Qty Received']]);
    const rem = str_(r[I['Remarks']]);
    if (!g || !p || q <= 0) return;                         // empty or deleted rows
    if (/^opening balance/i.test(rem)) return;              // stock that was already there
    const k = g + '|' + p.toLowerCase(), po = str_(r[I['Against Vendor PO']]).toUpperCase();
    let x = map[k];
    if (!x) {
      x = map[k] = { g: g, d: isoDate_(r[I['Received Date']]), p: p, q: 0, u: str_(r[I['Unit']]).toUpperCase(),
        v: str_(r[I['Vendor']]), i: str_(r[I['Vendor Invoice No']]), pos: [] };
      out.push(x);
    }
    x.q = +(x.q + q).toFixed(3);                            // one GRN split over several POs → one lot
    if (po && x.pos.indexOf(po) < 0) x.pos.push(po);
  });
  out.forEach(x => {
    x.po = x.pos.join(', ');
    x.oq = x.pos.reduce((a, po) => a + (ordered[po + '|' + x.p.toLowerCase()] || 0), 0);
    delete x.pos;
  });
  out.sort((a, b) => a.g.localeCompare(b.g));
  return out;
}

/* ================= QC sheet ================= */

async function meta_() {
  if (META) return META;
  const j = await gapi_(QC_ID, '?fields=sheets.properties(sheetId,title)');
  const have = {};
  (j.sheets || []).forEach(s => { have[s.properties.title] = s.properties.sheetId; });
  const missing = Object.keys(TABS).filter(k => have[TABS[k].name] === undefined);
  if (missing.length) {
    const r = await gapi_(QC_ID, ':batchUpdate', { method: 'POST', body: { requests: missing.map(k => ({
      addSheet: { properties: { title: TABS[k].name, gridProperties: { frozenRowCount: 1 } } } })) } });
    (r.replies || []).forEach((rep, i) => { have[TABS[missing[i]].name] = rep.addSheet.properties.sheetId; });
    await gapi_(QC_ID, '/values:batchUpdate', { method: 'POST', body: { valueInputOption: 'RAW',
      data: missing.map(k => ({ range: q_(TABS[k].name) + '!A1', values: [TABS[k].head] })) } });
  }
  META = {};
  Object.keys(TABS).forEach(k => { META[k] = have[TABS[k].name]; });
  return META;
}

async function readTab_(k) {
  await meta_();
  const [rows] = await read_(QC_ID, [q_(TABS[k].name) + '!A2:Z']);
  return rows;
}

/** All saved entries and reports (photos are left out; ask for them per report). */
async function getRecords_() {
  await meta_();
  const [r, q, p] = await read_(QC_ID, [q_(TABS.R.name) + '!A2:Z', q_(TABS.Q.name) + '!A2:Z', q_(TABS.P.name) + '!A2:B']);
  const parse = (rows, k) => rows.map(x => {
    const s = x[TABS[k].head.length - 1];
    if (!s) return null;
    try { return JSON.parse(s); } catch (e) { return null; }
  }).filter(Boolean);
  const Q = parse(q, 'Q');
  const has = {};
  p.forEach(x => { if (x[0]) (has[String(x[0])] = has[String(x[0])] || {})[x[1]] = 1; });
  Q.forEach(x => { if (x.ph) Object.keys(x.ph).forEach(k => { x.ph[k] = { t: x.ph[k].t, s: has[String(x.id)] && has[String(x.id)][k] ? 1 : 0 }; }); });
  return { R: parse(r, 'R'), Q: Q };
}

async function photos_(id) {
  const rows = await readTab_('P');
  const parts = {};
  rows.forEach(x => {
    if (String(x[0]) !== String(id)) return;
    const k = x[1], [a] = String(x[3] || '1/1').split('/');
    (parts[k] = parts[k] || { t: x[2], c: [] }).c[(+a || 1) - 1] = x[4] || '';
  });
  const out = {};
  Object.keys(parts).forEach(k => { out[k] = { t: parts[k].t, u: parts[k].c.join('') }; });
  return out;
}

/** Delete whole rows (row numbers are 1-based sheet rows), highest first so numbers stay valid. */
async function deleteRows_(k, rowNums) {
  if (!rowNums.length) return;
  const m = await meta_();
  const reqs = rowNums.slice().sort((a, b) => b - a).map(n => ({
    deleteDimension: { range: { sheetId: m[k], dimension: 'ROWS', startIndex: n - 1, endIndex: n } } }));
  await gapi_(QC_ID, ':batchUpdate', { method: 'POST', body: { requests: reqs } });
}

async function append_(k, rows) {
  if (!rows.length) return;
  await gapi_(QC_ID, '/values/' + encodeURIComponent(q_(TABS[k].name) + '!A1') +
    ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', { method: 'POST', body: { values: rows } });
}

function cleanRec_(rec) {
  if (!rec || typeof rec !== 'object' || rec.id === undefined || rec.id === null || rec.id === '') throw new Error('Record has no id');
  return rec;
}

async function put_(k, rec, opt) {
  opt = opt || {};
  rec = cleanRec_(rec);
  const T = TABS[k], id = String(rec.id), stamp = nowIST_();
  let photoRows = null;
  if (k === 'Q' && rec.ph) {
    const ph = {};
    photoRows = [];
    Object.keys(rec.ph).forEach(pk => {
      const x = rec.ph[pk] || {};
      ph[pk] = { t: x.t || '' };
      if (x.u && String(x.u).startsWith('data:image/')) {
        const u = String(x.u), n = Math.ceil(u.length / CHUNK);
        for (let i = 0; i < n; i++) photoRows.push([id, pk, x.t || '', (i + 1) + '/' + n, u.slice(i * CHUNK, (i + 1) * CHUNK)]);
      }
    });
    rec = Object.assign({}, rec, { ph: ph });
    if (!photoRows.length) photoRows = null;   // photos already on the server, keep them
  }
  const rows = await readTab_(k);
  const at = rows.findIndex(x => String(x[0]) === id);
  if (k === 'Q' && !opt.approved) {
    // approval is only set by the approve action (PIN checked); a plain save keeps what the server has
    let old = null;
    if (at >= 0) { try { old = JSON.parse(rows[at][T.head.length - 1] || 'null'); } catch (e) { old = null; } }
    rec = Object.assign({}, rec);
    if (old && old.apr === 'Done') { rec.apr = 'Done'; rec.apBy = old.apBy; rec.apAt = old.apAt; }
    else { rec.apr = 'Pending for approval'; delete rec.apBy; delete rec.apAt; }
  }
  const json = JSON.stringify(rec);
  if (json.length > CHUNK) throw new Error('Record is too large to save');
  const line = [id].concat(T.row(rec).map(v => v == null ? '' : v), [stamp, json]);

  if (at >= 0) {
    await gapi_(QC_ID, '/values/' + encodeURIComponent(q_(T.name) + '!A' + (at + 2)) + '?valueInputOption=RAW',
      { method: 'PUT', body: { values: [line] } });
  } else {
    await append_(k, [line]);
  }
  const rowNo = at >= 0 ? at + 2 : rows.length + 2;
  if (photoRows) {
    const prow = await readTab_('P');
    await deleteRows_('P', prow.map((x, i) => String(x[0]) === id ? i + 2 : 0).filter(Boolean));
    await append_('P', photoRows);
  }
  if (k === 'Q' && rec.ph && rec.ph.S) await setupCell_(id, rowNo);
}

/* Setup photo is not printed; it is shown beside the report row in the sheet (columns after the data column). */
const HOST = process.env.VERCEL_PROJECT_PRODUCTION_URL || 'kjs-incoming-inspection.vercel.app';
let PHEAD = false;
async function setupCell_(id, rowNo) {
  const col = String.fromCharCode(65 + TABS.Q.head.length);          // first column after "Data (do not edit)"
  const col2 = String.fromCharCode(66 + TABS.Q.head.length);
  const url = 'https://' + HOST + '/api?img=' + encodeURIComponent(id) + '&k=S';
  const data = [{ range: q_(TABS.Q.name) + '!' + col + rowNo + ':' + col2 + rowNo,
    values: [['=IMAGE("' + url + '")', '=HYPERLINK("' + url + '","Open setup photo")']] }];
  if (!PHEAD) data.push({ range: q_(TABS.Q.name) + '!' + col + '1:' + col2 + '1', values: [['Setup Photo', 'Setup Photo Link']] });
  await gapi_(QC_ID, '/values:batchUpdate', { method: 'POST', body: { valueInputOption: 'USER_ENTERED', data } });
  PHEAD = true;
}

/* GET /api?img=<report id>&k=S : the saved photo as a JPEG, for the sheet's IMAGE() cell. */
async function sendImg_(req, res) {
  const u = new URL(req.url, 'http://x'), id = u.searchParams.get('img'), k = u.searchParams.get('k') || 'S';
  const ph = (await photos_(id))[k];
  const m = ph && /^data:(image\/[a-z]+);base64,(.+)$/.exec(ph.u || '');
  if (!m) { res.statusCode = 404; return res.end('Photo not found'); }
  res.setHeader('Content-Type', m[1]);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.end(Buffer.from(m[2], 'base64'));
}

async function del_(k, id) {
  id = String(id);
  const rows = await readTab_(k);
  await deleteRows_(k, rows.map((x, i) => String(x[0]) === id ? i + 2 : 0).filter(Boolean));
  if (k === 'Q') {
    const prow = await readTab_('P');
    await deleteRows_('P', prow.map((x, i) => String(x[0]) === id ? i + 2 : 0).filter(Boolean));
  }
}

/* One write at a time inside this instance, so row numbers do not shift under another write. */
let CHAIN = Promise.resolve();
function serial_(f) { const p = CHAIN.then(f, f); CHAIN = p.catch(() => {}); return p; }

async function sync_(ops) {
  if (!Array.isArray(ops)) throw new Error('ops must be a list');
  const done = [];
  for (const op of ops) {
    if (op.k !== 'R' && op.k !== 'Q') throw new Error('Unknown record type');
    if (op.op === 'put') await put_(op.k, op.rec);
    else if (op.op === 'del') await del_(op.k, op.id);
    else throw new Error('Unknown operation');
    done.push(op.n);
  }
  const l = ops.some(o => o.k === 'Q') ? await statusSafe_() : null;
  return { done: done, at: nowIST_(), status: l };
}

/* ================= Inspection Status (column L of Childpart "4. Incoming") =================
 * Only that one column is written. Values: Pending / Pending for approval / Done. */
const ST = { P: 'Pending', A: 'Pending for approval', D: 'Done' };
const INSPECTED = /^(brass insert|brass nut|nylon nut|ss wire|ss cap)/i;
let DV = false;
function colA1_(i) { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; }
async function statusL_(Qin) {
  const [inc] = await read_(CP_ID, [q_(CP_TAB.incoming) + '!A1:Z']);
  const h = inc[0] || [];
  const c = { g: col_(h, 'GRN No'), p: col_(h, 'Child Part'), q: col_(h, 'Qty Received'), rem: col_(h, 'Remarks'), st: col_(h, 'Inspection Status') };
  if (c.st < 0 || c.g < 0 || c.p < 0) return { changed: 0, note: 'Inspection Status column not found' };
  const Q = Qin || (await getRecords_()).Q;
  const rep = {};
  Q.forEach(q => { if (q && q.grn && q.part) { const k = String(q.grn).toUpperCase() + '|' + partName_(q.part).toLowerCase(); rep[k] = q.apr === 'Done' ? ST.D : ST.A; } });
  const data = [];
  inc.slice(1).forEach((r, i) => {
    const g = str_(r[c.g]).toUpperCase(), p = partName_(r[c.p]);
    if (!g || !p || !INSPECTED.test(p) || /nylon insert/i.test(p)) return;
    if (c.q >= 0 && num_(r[c.q]) <= 0) return;
    if (c.rem >= 0 && /^opening balance/i.test(str_(r[c.rem]))) return;
    const want = rep[g + '|' + p.toLowerCase()] || ST.P;
    if (str_(r[c.st]) !== want) data.push({ range: q_(CP_TAB.incoming) + '!' + colA1_(c.st) + (i + 2), values: [[want]] });
  });
  if (data.length) await gapi_(CP_ID, '/values:batchUpdate', { method: 'POST', body: { valueInputOption: 'RAW', data: data } });
  if (!DV) {
    try {
      const j = await gapi_(CP_ID, '?fields=sheets.properties(sheetId,title)');
      const sh = (j.sheets || []).find(x => x.properties.title === CP_TAB.incoming);
      if (sh) await gapi_(CP_ID, ':batchUpdate', { method: 'POST', body: { requests: [{ setDataValidation: {
        range: { sheetId: sh.properties.sheetId, startRowIndex: 1, startColumnIndex: c.st, endColumnIndex: c.st + 1 },
        rule: { condition: { type: 'ONE_OF_LIST', values: [ST.P, ST.A, ST.D].map(v => ({ userEnteredValue: v })) }, showCustomUi: true, strict: false } } }] } });
      DV = true;
    } catch (e) { /* dropdown is only cosmetic */ }
  }
  return { changed: data.length };
}
async function statusSafe_(Q) { try { return await statusL_(Q); } catch (e) { return { error: String(e.message || e) }; } }

/* ================= Login (name + PIN) =================
 * PINs: Vercel env USER_PINS = {"Pooja":"1234", ...}; anyone not listed uses USER_PIN or 0000. */
const USERS = { 'Gurdeep': 'User', 'Pooja': 'User', 'Rakesh Sharma': 'User', 'Rishab': 'Admin' };
const APPROVERS = ['Pooja', 'Rakesh Sharma', 'Rishab'];
const DAYS = 30;
function secret_() { return crypto.createHash('sha256').update('kjs-login|' + (process.env.SESSION_SECRET || readKey_().private_key)).digest(); }
function sign_(s) { return crypto.createHmac('sha256', secret_()).update(s).digest('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_'); }
function userOf_(tok) {
  const [b, sg] = String(tok || '').split('.');
  if (!b || !sg) return null;
  const want = sign_(b);
  if (want.length !== sg.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sg))) return null;
  let d; try { d = JSON.parse(Buffer.from(b.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()); } catch (e) { return null; }
  if (!d || !USERS[d.n] || !(d.e > Date.now())) return null;
  return { name: d.n, role: USERS[d.n], approver: APPROVERS.indexOf(d.n) >= 0 };
}
function login_(req) {
  const n = String(req.name || '');
  if (!USERS[n]) throw new Error('Select your name');
  if (!pinOk_(n, req.pin)) throw new Error('Wrong PIN');
  const b = b64url(JSON.stringify({ n: n, e: Date.now() + DAYS * 864e5 }));
  return { token: b + '.' + sign_(b), name: n, role: USERS[n], approver: APPROVERS.indexOf(n) >= 0 };
}
function pinOk_(name, pin) {
  let pins = {};
  try { pins = JSON.parse(process.env.USER_PINS || process.env.APPROVER_PINS || '{}'); } catch (e) { pins = {}; }
  const want = String(pins[name] || process.env.USER_PIN || process.env.APPROVER_PIN || '0000');
  const a = Buffer.from(String(pin || '')), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
async function approve_(req, user) {
  const by = user.name;
  if (APPROVERS.indexOf(by) < 0) throw new Error('Only Pooja, Rakesh Sharma or Rishab can approve');
  const rows = await readTab_('Q');
  const row = rows.find(x => String(x[0]) === String(req.id));
  if (!row) throw new Error('Report not found on server yet. Wait for it to save, then approve.');
  const rec = JSON.parse(row[TABS.Q.head.length - 1]);
  rec.apr = 'Done'; rec.apBy = by; rec.apAt = nowIST_();
  await put_('Q', rec, { approved: true });
  const l = await statusSafe_();
  return { apr: rec.apr, apBy: rec.apBy, apAt: rec.apAt, status: l };
}

/* ================= AI setup check (photo of sample pieces + tools) ================= */

let AI = null;   // Anthropic client, reused while warm
async function ai_() {
  if (AI) return AI;
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('AI_NOT_SET_UP');
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  AI = new Anthropic();
  return AI;
}

async function claude_(prompt, imgs, Result, fmt) {
  const client = await ai_();
  const res = await client.beta.messages.parse({
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: fmt(Result) },
    messages: [{ role: 'user', content: [
      ...imgs.map(x => ({ type: 'image', source: { type: 'base64', media_type: x.mime, data: x.data } })),
      { type: 'text', text: prompt },
    ] }],
  });
  if (res.stop_reason === 'refusal') throw new Error('AI could not check this photo. Take the photo again.');
  if (!res.parsed_output) throw new Error('AI gave no answer. Take the photo again.');
  return res.parsed_output;
}

/* Google Gemini (free tier key from aistudio.google.com, env GEMINI_API_KEY; optional GEMINI_MODEL). */
const GBASE = 'https://generativelanguage.googleapis.com/v1beta/';
let GMODEL = null;
async function gfetch_(path, body, ms) {
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), ms || 15000);
  let r;
  try {
    r = await fetch(GBASE + path, { signal: ac.signal, method: body ? 'POST' : 'GET',
    headers: { 'x-goog-api-key': String(process.env.GEMINI_API_KEY).trim(), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, j };
  } catch (e) {
    return { status: 504, j: { error: { message: 'no answer in time' } } };
  } finally { clearTimeout(tm); }
}
async function gmodels_() {
  if (GMODEL) return GMODEL;
  const { status, j } = await gfetch_('models?pageSize=1000', null, 5000);
  if (status !== 200) throw new Error('Gemini key not working (' + ((j.error && j.error.message) || status) + ')');
  const v = n => parseFloat(n.replace('models/gemini-', '')) || 0;
  const ok = (j.models || []).map(x => x).filter(x => /^models\/gemini-[\d.]+-flash(-lite)?(-latest)?$/.test(x.name) &&
    (x.supportedGenerationMethods || []).includes('generateContent'));
  ok.sort((a, b) => (/lite/.test(b.name) - /lite/.test(a.name)) || (v(b.name) - v(a.name)));   // Lite first (faster, less busy), newest first, then full Flash
  return (GMODEL = ok.map(x => x.name.replace('models/', '')));
}
const wait_ = ms => new Promise(r => setTimeout(r, ms));
async function gemini_(prompt, imgs, schema2, budget) {
  const schema = schema2 || { type: 'OBJECT', properties: {
      part_seen: { type: 'STRING' }, part_matches: { type: 'BOOLEAN' }, piece_count: { type: 'INTEGER' },
      tools_seen: { type: 'ARRAY', items: { type: 'STRING' } }, tools_ok: { type: 'BOOLEAN' },
      gauge_count: { type: 'INTEGER' }, gauges_missing: { type: 'ARRAY', items: { type: 'STRING' } }, note: { type: 'STRING' } },
    required: ['part_seen', 'part_matches', 'piece_count', 'tools_seen', 'tools_ok', 'gauge_count', 'gauges_missing', 'note'] };
  const body = { contents: [{ role: 'user', parts: imgs.map(x => ({ inline_data: { mime_type: x.mime, data: x.data } })).concat([{ text: prompt }]) }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0 } };
  // Free models are often busy (503) or rate limited (429): retry once, then move to the next Flash model.
  let list = process.env.GEMINI_MODEL ? [String(process.env.GEMINI_MODEL).trim()] : [];
  try { list = list.concat(await gmodels_()); } catch (e) { if (/key not working/.test(e.message)) throw e; }
  list = [...new Set(list.concat(['gemini-flash-lite-latest', 'gemini-flash-latest']))];
  let think = true;   // ask for low thinking (faster); dropped if the model does not accept it
  const t0 = Date.now(), tried = []; let res = null;
  for (const model of list.slice(0, 7)) {
    for (let k = 0; k < 2; k++) {
      const left = (budget || 48000) - (Date.now() - t0);
      if (left < 4000) break;
      const b2 = think ? Object.assign({}, body, { generationConfig: Object.assign({ thinkingConfig: { thinkingLevel: 'low' } }, body.generationConfig) }) : body;
      res = await gfetch_('models/' + model + ':generateContent', b2, Math.min(25000, left));
      if (think && res.status === 400 && /think/i.test(JSON.stringify(res.j))) { think = false; k--; continue; }
      tried.push(model.replace('gemini-', '') + ' ' + res.status);
      if (res.status === 200 || res.status === 404 || res.status === 400 || res.status === 403 || res.status === 504) break;
      await wait_(1500);
    }
    if (res.status === 200) break;
    if (res.status === 400 || res.status === 403) break;
  }
  if (!res || res.status !== 200) {
    console.log('gemini failed', tried.join(', '), res && JSON.stringify(res.j).slice(0, 500));
    if (res && (res.status === 429 || res.status >= 500)) throw new Error('Free AI is busy right now. Retake the photo after a minute, or continue without AI check. [' + tried.join(', ') + ']');
    throw new Error('Gemini error: ' + ((res && res.j.error && res.j.error.message) || (res && res.status)) + ' [' + tried.join(', ') + ']');
  }
  const c = (res.j.candidates || [])[0];
  const txt = c && c.content && (c.content.parts || []).map(p => p.text || '').join('');
  let out; try { out = JSON.parse(txt); } catch (e) { out = null; }
  if (!out) throw new Error('AI gave no answer. Take the photo again.');
  return out;
}

/* Fixed gauge sets with reference photos (api/ref). The AI compares the live photo with these. */
const GSETS = [
  { test: /insert/i, files: ['insert-gauges-1.jpg', 'insert-gauges-2.jpg'], list: [
    'U-shaped snap gauge with white label 9.15 / 9.45',
    'large plain U-shaped slot gauge (no label, biggest flat plate)',
    'U-shaped snap gauge with white label 8.10 / 8.55',
    'knurled double-ended plug gauge without label',
    'small slotted block gauge with white label',
    'thick cylindrical gauge with black and yellow GO-OK / NO-GO label 9.58 / 9.85 mm (hollow bore at the end)',
    'knurled double-ended plug gauge with white label 9.10 / 9.40',
    'double-ended plug gauge with yellow and black GO-OK / NO-GO label' ] },
  { test: /brass nut/i, files: ['nut-gauges-1.jpg', 'nut-gauges-2.jpg'], part: ['brassnut-part-1.jpg', 'brassnut-part-2.jpg', 'brassnut-part-3.jpg'], list: [
    'U-shaped snap gauge with white label 21.90 / 22.50',
    'black hexagonal thread plug gauge (BAKER) with GO / NO-GO threaded ends and a red ring',
    'L-shaped step gauge made of two steel bars screwed together, white label 10.75 / 11.50',
    'knurled double-ended plain plug gauge without label' ] },
  { test: /nylon nut/i, files: ['nylon-gauges-1.jpg', 'nylon-gauges-2.jpg'], part: ['nylon-part-1.jpg', 'nylon-part-2.jpg', 'nylon-part-3.jpg'], list: [
    'L-shaped step gauge made of steel bars, white label 15.70 / 16.30',
    'large U-shaped snap gauge with a round opening, white label 31.70 / 33.30',
    'knurled double-ended plain plug gauge without label',
    'black hexagonal thread plug gauge (BAKER, G1/2-14) with GO / NO-GO threaded ends and a red ring' ] },
];
const REFS = {};
function gset_(part) {
  const g = GSETS.find(x => x.test.test(part));
  if (!g) return null;
  const fs = require('fs'), path = require('path');
  const load = fl => (fl || []).map(f => {
    if (!REFS[f]) { try { REFS[f] = fs.readFileSync(path.join(__dirname, 'ref', f)).toString('base64'); } catch (e) { REFS[f] = ''; } }
    return { mime: 'image/jpeg', data: REFS[f] };
  }).filter(x => x.data);
  return { list: g.list, imgs: load(g.files), pimgs: load(g.part) };
}

async function setupCheck_(req) {
  const img = String(req.image || '');
  const m = img.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
  if (!m) throw new Error('No photo received');
  const part = str_(req.part), n = Math.max(1, Math.min(200, parseInt(req.n, 10) || 40));
  const tools = (Array.isArray(req.tools) ? req.tools : []).map(str_).filter(Boolean).slice(0, 8);
  const coil = /wire/i.test(part);
  const gs = gset_(part);
  const ng = gs ? gs.list.length : Math.max(0, Math.min(30, parseInt(req.gauges, 10) || 0)), gdesc = str_(req.gaugeDesc);
  const refN = gs ? gs.imgs.length : 0, partN = gs ? gs.pimgs.length : 0;
  if (!process.env.GEMINI_API_KEY && !process.env.ANTHROPIC_API_KEY) throw new Error('AI_NOT_SET_UP');
  const { z } = await import('zod');
  const { betaZodOutputFormat } = await import('@anthropic-ai/sdk/helpers/beta/zod');
  const Result = z.object({
    part_seen: z.string(),
    part_matches: z.boolean(),
    piece_count: z.number().int(),
    tools_seen: z.array(z.string()),
    tools_ok: z.boolean(),
    gauge_count: z.number().int(),
    gauges_missing: z.array(z.string()),
    note: z.string(),
  });
  const prompt =
    (refN || partN ? 'You get ' + (refN + partN + 1) + ' images. ' +
      (refN ? 'Images 1-' + refN + ' are REFERENCE photos of the required gauge set (same gauges, from above and from an angle). ' : '') +
      (partN ? 'Images ' + (refN + 1) + '-' + (refN + partN) + ' are REFERENCE photos of a few pieces of the correct part (' + part + ') from different sides; use them to judge part_matches. ' : '') +
      'The LAST image is the LIVE photo to check. Count pieces and tools only in the LIVE photo.\n\n' : '') +
    'The ' + (refN ? 'LIVE ' : '') + 'photo is taken by a quality inspector at an incoming-material inspection table in a hose-fitting factory, ' +
    'just before inspecting a sample. Check the photo and fill the fields.\n\n' +
    'Part to be inspected: ' + part + '.\n' +
    (coil
      ? 'This is wire on a coil/spool, so do not count pieces: set piece_count to 0. Check that the wire coil is visible.\n'
      : 'Count the sample pieces of this part on the table. You are NOT told how many there should be: count only what you ' +
        'really see, one by one, and never guess or round. If they are in rows or a grid, count each row and add the rows up. ' +
        'Count only pieces of this part, not gauges, tools or other objects. Put the exact count in piece_count.\n') +
    (gs ? 'These ' + ng + ' gauges (shown in the reference photos) must all be on the table in the LIVE photo:\n' +
        gs.list.map((x, i) => (i + 1) + '. ' + x).join('\n') + '\nCompare by shape, size, knurling and label colour. ' +
        'Put in gauges_missing the exact names (from this list) of the gauges you cannot find in the LIVE photo, and in gauge_count how many of the ' + ng + ' you found. ' +
        'Do not count the Vernier caliper or other tools as gauges.\n'
      : ng ? 'A set of ' + ng + ' gauges for this part must also be on the table' + (gdesc ? ' (' + gdesc + ')' : '') + '. Count the gauges you can see in gauge_count (do not count the Vernier caliper). Set gauges_missing to [].\n'
      : 'Set gauge_count to 0 and gauges_missing to [].\n') +
    'Tools that must be visible: ' + (tools.length ? tools.join(', ') : 'none') + '. A tool written as "A / B" means either A or B is enough.\n\n' +
    'part_seen: what parts you see, in a few words. part_matches: true if the pieces look like the named part ' +
    '(for example brass inserts are small brass tubes, brass nuts are hexagon nuts, often nickel plated so they can look silver, nylon nuts are light grey plastic wing nuts). ' +
    'tools_seen: the measuring tools you can see. tools_ok: true only if every required tool is visible. ' +
    'note: one short sentence in simple English for the inspector, saying what is missing or wrong, or "OK" if nothing is.';
  const imgs = (gs ? gs.imgs.concat(gs.pimgs) : []).concat([{ mime: m[1], data: m[2] }]);
  const r = process.env.GEMINI_API_KEY ? await gemini_(prompt, imgs) : await claude_(prompt, imgs, Result, betaZodOutputFormat);
  const miss = (Array.isArray(r.gauges_missing) ? r.gauges_missing : []).map(str_).filter(Boolean);
  if (gs) r.gauge_count = Math.min(ng, Math.max(0, miss.length ? ng - miss.length : r.gauge_count));
  const countOk = coil || r.piece_count >= n - 2;   // 1-2 pieces miscount is accepted (Rishab, 2026-12-18)
  const gaugeOk = !ng || (r.gauge_count >= ng && !miss.length);   // all gauges required, no allowance (Rishab, 2026-12-22)
  const ok = !!(r.part_matches && r.tools_ok && countOk && gaugeOk);
  const why = [];
  if (!r.part_matches) why.push('Part does not look like ' + part + ' (seen: ' + r.part_seen + ')');
  if (!coil && !countOk) why.push('Only ' + r.piece_count + ' pieces found, place ' + n);
  if (!gaugeOk) why.push('Only ' + r.gauge_count + ' of ' + ng + ' gauges found' + (miss.length ? '. Missing: ' + miss.join('; ') : ''));
  if (!r.tools_ok) why.push('Required tools not all visible (' + (tools.join(', ') || '-') + ')');
  return { ok: ok, count: coil ? null : r.piece_count, n: n, gauges: ng ? r.gauge_count : null, missing: miss, part_seen: r.part_seen, tools_seen: r.tools_seen,
    note: ok ? r.note : why.join('. ') + '.', at: nowIST_() };
}

/* Shuffle photo check (Brass Nut, Nylon Nut): the nut and the right gauge for this parameter must be in the photo.
 * Returns {ai:true, ok, note} when the AI answered, {ai:false, note} when the AI could not be reached (site then continues). */
const PGAUGE = [
  { part: /nylon nut/i, map: [[/wing/i, 1], [/length/i, 0], [/thread/i, 3], [/back bore/i, 2]] },
  { part: /insert/i, any: true, map: [[/length/i, 1], [/disc/i, 4]] },   // Rishab 2026-12-29: only Length + Disc Thickness need the exact gauge; other params any gauge / Vernier
  { part: /brass nut/i, map: [[/across|flat/i, 0], [/thick/i, 2], [/back bore/i, 3], [/thread/i, 1]] },
];
async function pieceCheck_(req) {
  const img = String(req.image || ''), m = img.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
  if (!m) throw new Error('No photo received');
  const part = str_(req.part), param = str_(req.param);
  const pg = PGAUGE.find(x => x.part.test(part)), gs = gset_(part);
  if (!pg || !gs) return { ai: false, note: 'No AI check for this part' };
  const gi = (pg.map.find(x => x[0].test(param)) || [])[1];
  if (gi == null && !pg.any) return { ai: false, note: 'No gauge set for ' + param };
  if (!process.env.GEMINI_API_KEY) return { ai: false, note: 'AI not set up' };
  const gauge = gi == null ? 'ANY gauge from the set, or a Vernier caliper / micrometer (any measuring tool is fine)' : gs.list[gi];
  const schema = { type: 'OBJECT', properties: { part_visible: { type: 'BOOLEAN' }, gauge_visible: { type: 'BOOLEAN' }, right_gauge: { type: 'BOOLEAN' },
    gauge_seen: { type: 'STRING' }, note: { type: 'STRING' } }, required: ['part_visible', 'gauge_visible', 'right_gauge', 'gauge_seen', 'note'] };
  const refs = gs.imgs.concat(gs.pimgs.slice(0, 1));
  const prompt = 'You get ' + (refs.length + 1) + ' images. Images 1-' + gs.imgs.length + ' are REFERENCE photos of the full gauge set for ' + part + '. ' +
    (gs.pimgs.length ? 'Image ' + refs.length + ' is a REFERENCE photo of the part (' + part + '). ' : '') +
    'The LAST image is a LIVE photo taken by an inspector while checking ONE piece for the parameter "' + param + '".\n' +
    'The gauge for this parameter is: ' + gauge + '.\n' +
    'Check the LIVE photo: part_visible = a ' + part + ' piece is visible (brass nuts are hexagon nuts, often nickel plated so they look silver; nylon nuts are light grey plastic wing nuts; brass inserts are small brass tubes with a disc/collar at one end). ' +
    'gauge_visible = any gauge is visible. right_gauge = the gauge visible is this one (' + gauge + '), compared by shape, size, knurling and label with the reference photos; ' + (gi == null ? 'any gauge or measuring tool is true. ' : 'a different gauge of the set is false. ') +
    'Ignore the photo date/time strip at the bottom. gauge_seen: which gauge you see, in a few words. note: one short sentence in simple English for the inspector, or "OK".';
  let r;
  try { r = await gemini_(prompt, refs.concat([{ mime: m[1], data: m[2] }]), schema, 16000); }
  catch (e) { return { ai: false, note: 'AI not available: ' + String(e.message || e).slice(0, 120) }; }
  const ok = !!(r.part_visible && r.right_gauge);
  const why = [];
  if (!r.part_visible) why.push(part + ' not visible');
  if (!r.right_gauge) why.push(gi == null ? 'No gauge or measuring tool visible' : r.gauge_visible ? 'Wrong gauge (seen: ' + str_(r.gauge_seen) + '). Use: ' + gauge : 'Gauge not visible. Use: ' + gauge);
  return { ai: true, ok: ok, note: ok ? 'OK' : why.join('. ') + '.', seen: str_(r.gauge_seen) };
}

/* SS Wire MTC photo check (Rishab 2026-12-29): must be a wire test certificate, grade 304 family, diameter 0.15 mm.
 * {ai:true, ok, note, read} when the AI answered; {ai:false, note} when it could not run (site then continues). */
async function mtcCheck_(req) {
  const img = String(req.image || ''), m = img.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
  if (!m) throw new Error('No photo received');
  if (!process.env.GEMINI_API_KEY) return { ai: false, note: 'AI not set up' };
  const S = { type: 'STRING' };
  const schema = { type: 'OBJECT', properties: { is_certificate: { type: 'BOOLEAN' }, readable: { type: 'BOOLEAN' }, product: S, grade: S, diameter_mm: S,
    supplier: S, customer: S, cert_no: S, cert_date: S, po_no: S, lot_no: S, quantity: S, note: S },
    required: ['is_certificate', 'readable', 'product', 'grade', 'diameter_mm', 'supplier', 'customer', 'cert_no', 'cert_date', 'po_no', 'lot_no', 'quantity', 'note'] };
  const prompt = 'This photo should show a Material Test Certificate / Inspection Certificate (MTC) for stainless steel wire, received by an inspector at a hose factory. ' +
    'is_certificate: true only if it is a material test / inspection certificate document. readable: true if the main fields can be read. ' +
    'Copy these fields exactly as printed (empty string if not found): product (description), grade (e.g. AISI 304L), diameter_mm (the nominal/specified diameter in mm, number only), ' +
    'supplier (company that issued it), customer, cert_no, cert_date, po_no, lot_no, quantity (with unit). note: one short sentence in simple English, or "OK".';
  let r;
  try { r = await gemini_(prompt, [{ mime: m[1], data: m[2] }], schema, 20000); }
  catch (e) { return { ai: false, note: 'AI not available: ' + String(e.message || e).slice(0, 120) }; }
  const g = str_(r.grade), d = parseFloat(String(r.diameter_mm).replace(/[^\d.]/g, ''));
  const why = [];
  if (!r.is_certificate) why.push('This does not look like an MTC');
  else if (!r.readable) why.push('MTC not readable, take a clearer photo');
  else {
    if (!/304/.test(g)) why.push('Grade on MTC is "' + (g || 'not found') + '", needed SS304');
    if (!(Math.abs(d - 0.15) < 0.0005)) why.push('Diameter on MTC is "' + (str_(r.diameter_mm) || 'not found') + '", needed 0.150 mm');
    if (!/wire/i.test(str_(r.product))) why.push('Product on MTC is "' + (str_(r.product) || 'not found') + '", needed stainless steel wire');
  }
  const read = { product: r.product, grade: g, diameter: r.diameter_mm, supplier: r.supplier, customer: r.customer, cert: r.cert_no, date: r.cert_date, po: r.po_no, lot: r.lot_no, qty: r.quantity };
  for (const k in read) read[k] = str_(read[k]);
  return { ai: true, ok: !why.length, note: why.length ? why.join('. ') + '.' : 'OK', read: read };
}

/* ================= request handling ================= */

async function handle_(req) {
  if (req.fn === 'login') return login_(req);
  if (req.fn === 'ping') return { ok: true, at: nowIST_() };
  const user = userOf_(req.token);
  if (!user) throw new Error('LOGIN');
  switch (req.fn) {
    case 'me': return user;
    case 'pieceCheck': return pieceCheck_(req);
    case 'mtcCheck': return mtcCheck_(req);
    case 'getAll': {
      const [g, rec] = await Promise.all([grns_(), getRecords_()]);
      await serial_(() => statusSafe_(rec.Q));
      return { grns: g, at: nowIST_(), R: rec.R, Q: rec.Q };
    }
    case 'grns': return { grns: await grns_(), at: nowIST_() };
    case 'photos': return photos_(req.id);
    case 'sync': return serial_(() => sync_(req.ops));
    case 'setupCheck': return setupCheck_(req);
    case 'approve': return serial_(() => approve_(req, user));
    case 'status': return serial_(() => statusSafe_());
    default: throw new Error('Unknown action: ' + req.fn);
  }
}

module.exports = async function (req, res) {
  if (req.method === 'GET' && /[?&]img=/.test(req.url || '')) {
    try { return await sendImg_(req, res); } catch (err) { res.statusCode = 500; return res.end('Error'); }
  }
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.statusCode = 405; return res.end(JSON.stringify({ ok: false, error: 'Use POST' })); }
  let out;
  try {
    let body = req.body;
    if (typeof body === 'string') body = JSON.parse(body || '{}');
    if (!body || typeof body !== 'object') {
      const chunks = []; for await (const c of req) chunks.push(c);
      body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    }
    out = { ok: true, data: await handle_(body) };
  } catch (err) {
    out = { ok: false, error: String(err && err.message ? err.message : err) };
  }
  res.end(JSON.stringify(out));
};
module.exports._test = { handle_, isoDate_, partName_, setAI: c => { AI = c; }, reset: () => { TOKEN = null; META = null; } };
