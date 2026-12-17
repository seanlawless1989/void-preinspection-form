'use strict';
// Checks a submitted void pre-inspection, re-prices every SOR from the NHF8 book and hands the
// Power Automate flow everything it needs, already shaped: the PDF, the SharePoint list rows and
// the email. The flow only copies fields across, so all the rules live here.
const crypto = require('crypto');
const VPI = require('../../shared/preinspection');
const CAT = VPI.catalogue(require('../../shared/sors.json'));
const SURVEYORS = require('../../shared/surveyors.json');

const MAX_PDF_BYTES = 6e6;
// Photos are kept with the record (shared/README: "Surveyor review") so a surveyor can open the
// form again with everything on it. Same limit as the form: 12 photos, already shrunk on the device.
const MAX_PHOTOS = 12, MAX_PHOTO_CHARS = 2e6;
const PHOTO_RE = /^data:image\/(jpeg|png);base64,[A-Za-z0-9+/]+=*$/;
const REF_RE = /^VPI-\d{8}-[0-9A-F]{4}$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
// The browser makes one key per submission and sends it again on every retry, so a retry gets the
// same reference (and file names) as the attempt before it instead of a new one.
const KEY_RE = /^[A-Za-z0-9-]{8,40}$/;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => '£' + Number(n || 0).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const str = (v, max = 2000) => String(v ?? '').slice(0, max);
// Commas, semicolons, apostrophes and the usual Windows-awkward characters are taken out: Outlook can refuse to copy or drag an
// attachment whose name has a comma (Norton Road, Nov 2026).
const safeName = s => String(s).replace(/['’]/g, '').replace(/[\\/:*?"<>|#%~&{},;]+/g, ' ').replace(/\s+/g, ' ').trim();

// The property's surveyor in HMS (shared/surveyors.json, built from an HMS export). When the
// property or its surveyor isn't known, the Property Services team mailbox gets the copy instead.
// cover lists who else is copied in for that surveyor's properties (COVER below).
function surveyorFor(propRef) {
  const name = SURVEYORS.properties[String(propRef || '').trim().toUpperCase()];
  const email = name && SURVEYORS.emails[name];
  if (!(name && email)) return { ...SURVEYORS.fallback, fallback: true, cover: [] };
  const cover = (COVER[name] || []).map(n => ({ name: n, email: SURVEYORS.emails[n] })).filter(c => c.email);
  return { name, email, fallback: false, cover };
}

// Surveyors who cover for a colleague: they are copied into every email for that colleague's
// properties, so a void keeps moving on the colleague's days off. Deborah Olver doesn't work
// Thursdays and Fridays and Jakub Napierala covers her voids (Deb's request, 30 Nov 2026).
// Names must match shared/surveyors.json.
const COVER = { 'Deborah Olver': ['Jakub Napierala'] };

// Sean is copied into every submission while the form beds in. Remove this, or move the date,
// when he no longer needs it; after the date it stops on its own.
const MONITOR_CC = { email: 'sean.lawless@northstarhg.co.uk', until: '2026-12-01' };

class InputError extends Error {}
const fail = m => { throw new InputError(m); };

// Who is signed in, from the header Azure Static Web Apps adds after Entra sign-in.
function principal(headers) {
  const raw = headers['x-ms-client-principal'];
  if (!raw) return null;
  try {
    const p = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    if (!p || !(p.userRoles || []).includes('authenticated')) return null;
    const claim = t => (p.claims || []).find(c => c.typ === t)?.val;
    const email = claim('preferred_username') || claim('http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress') || p.userDetails;
    return { name: claim('name') || p.userDetails, email };
  } catch { return null; }
}

// Keeps only the known inventory rooms and items, whatever the browser sent.
function cleanInventory(v) {
  const inv = { on: false, rooms: {}, access: '', clearance: '' };
  if (!v || typeof v !== 'object' || v.on !== true) return inv;
  inv.on = true;
  inv.access = str(v.access, 1000).trim();
  inv.clearance = str(v.clearance, 1000).trim();
  const act = a => (VPI.INV_ACTS.includes(a) ? a : '');
  for (const rm of VPI.INVENTORY) {
    const s = v.rooms && v.rooms[rm.key];
    if (!s || typeof s !== 'object') continue;
    const out = { items: {}, lists: {} };
    rm.items.forEach((_, i) => {
      const r = s.items && s.items[i];
      if (r && typeof r === 'object' && (act(r.act) || r.clean === true)) out.items[i] = { act: act(r.act), clean: r.clean === true };
    });
    for (const l of rm.lists) {
      const arr = Array.isArray(s.lists && s.lists[l]) ? s.lists[l].slice(0, 30) : [];
      out.lists[l] = arr.map(e => ({ text: str(e && e.text, 120).trim(), act: act(e && e.act), clean: !!e && e.clean === true })).filter(e => e.text);
    }
    inv.rooms[rm.key] = out;
  }
  return inv;
}

function clean(f) {
  if (!f || typeof f !== 'object') fail('The form is missing.');
  const o = {};
  for (const k of ['id', 'officer', 'officerOther', 'propRef', 'date', 'address', 'propType', 'duration', 'keysafe', 'access', 'hs', 'redec', 'redecOther', 'redecSor', 'colour', 'colourOther', 'notes', 'external', 'cc', 'stockRecord'])
    o[k] = str(f[k]).trim();
  for (const [k] of VPI.YN) o[k] = str(f[k]);
  o.noWorks = f.noWorks === true;
  o.inventory = cleanInventory(f.inventory);
  if (!Array.isArray(f.rooms) || f.rooms.length > 40) fail('The rooms are missing.');
  o.rooms = f.rooms.map(r => {
    if (!VPI.ITEMS[r?.type]) fail('A room has an unknown type.');
    const ticks = {};
    for (const [i, t] of Object.entries(r.ticks || {})) {
      if (!VPI.ITEMS[r.type][+i]) fail(`${str(r.name, 60)}: unknown repair.`);
      ticks[+i] = { qty: str(t?.qty, 12), where: str(t?.where, 200) };
    }
    const extra = (Array.isArray(r.extra) ? r.extra : []).slice(0, 60).map(e => {
      const s = (e?.id && CAT.byId.get(String(e.id))) || CAT.byCode.get(String(e?.code));
      if (!s) fail(`${str(r.name, 60)}: SOR ${str(e?.code, 20)} is not in the NHF8 book.`);
      return { id: s.id, code: s.code, qty: str(e.qty, 12) };
    });
    const photos = Array.isArray(r.photos) ? r.photos.filter(p => typeof p === 'string' && p.length <= MAX_PHOTO_CHARS && PHOTO_RE.test(p)) : null;
    return { id: str(r.id, 40), name: str(r.name, 80).trim() || 'Room', type: r.type, ticks, extra, notes: str(r.notes), photos: photos || [], photoCount: photos ? photos.length : Math.max(0, Math.min(99, Number(r.photoCount) || 0)) };
  });
  // General photos, not tied to a room: [{ data, caption }].
  o.generalPhotos = (Array.isArray(f.generalPhotos) ? f.generalPhotos : [])
    .filter(p => p && typeof p.data === 'string' && p.data.length <= MAX_PHOTO_CHARS && PHOTO_RE.test(p.data))
    .map(p => ({ data: p.data, caption: str(p.caption, 200).trim() }));
  if (o.rooms.reduce((n, r) => n + r.photos.length, 0) + o.generalPhotos.length > MAX_PHOTOS) fail(`Up to ${MAX_PHOTOS} photos per pre-inspection.`);
  return o;
}

function validate(f) {
  if (!VPI.officerName(f)) fail('Choose who completed the form.');
  if (f.officer && f.officer !== 'Other' && !VPI.OFFICERS.some(o => o[0] === f.officer)) fail('Choose the person who completed the form from the list.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date)) fail('Enter the date of inspection.');
  if (!f.address) fail('Enter the property address.');
  for (const [k, l] of VPI.YN) if (!['Yes', 'No'].includes(f[k])) fail(`Answer Yes or No for "${l}".`);
  for (const [k, vals] of Object.entries(VPI.CHOICES)) if (f[k] && !vals.includes(f[k])) fail(`Choose a valid ${k === 'redec' ? 'redecoration' : k === 'redecSor' ? 'redecoration SOR' : 'colour'}.`);
  if (!f.redec) fail('Choose the redecoration: full, part, no or other.');
  if (f.redec === 'Full' && !f.redecSor) fail('Choose the redecoration SOR for the size of the property.');
  if (f.redec !== 'Full') f.redecSor = '';
  if (f.redec === 'Other' && !f.redecOther) fail('Describe the redecoration for "Other".');
  if (f.colour === 'Other' && !f.colourOther) fail('Give the colour for "Other".');
  if (f.inventory.on) {
    const bad = VPI.invRows(f.inventory).find(r => r.listed && !r.act && !r.clean);
    if (bad) fail(`Inventory, ${bad.room}: choose Stay, Remove or Clean for "${bad.item}".`);
    if (!VPI.invHasContent(f.inventory)) fail('The inventory is switched on but nothing is recorded. Add some items, or switch the inventory off.');
  }
  if (f.noWorks) return;
  let any = false;
  for (const r of f.rooms) for (const l of VPI.lines(r, CAT)) {
    any = true;
    const q = Number(l.qty);
    if (!(q > 0 && q < 10000)) fail(`${r.name}: enter the ${l.sqm ? 'area in m²' : 'quantity'} for "${l.label}".`);
  }
  if (!any) fail('Tick at least one repair, or tick "No repairs needed" if this void needs no works.');
}

function reference(f, submittedAt, key) {
  const h = crypto.createHash('sha256').update(f.id + '|' + (key || submittedAt)).digest('hex').slice(0, 4).toUpperCase();
  return `VPI-${submittedAt.slice(0, 10).replace(/-/g, '')}-${h}`;
}

function inventoryHtml(f) {
  if (!f.inventory.on) return '<p style="color:#46566b;font-size:12px">No inventory was completed on this form.</p>';
  const rows = VPI.invRows(f.inventory), rooms = [...new Set(rows.map(r => r.room))];
  const block = rooms.map(rm => `<p style="margin:10px 0 2px"><b>${esc(rm)}</b></p><table>${rows.filter(r => r.room === rm).map(r => `<tr><td style="padding:2px 16px 2px 0">${esc(r.item)}</td><td style="padding:2px 0"><b>${esc(VPI.invActText(r) || 'no decision')}</b></td></tr>`).join('')}</table>`).join('');
  return `<h3 style="color:#005291">Inventory</h3>${block || '<p>No items recorded.</p>'}${f.inventory.access ? `<p><b>Access instructions:</b> ${esc(f.inventory.access)}</p>` : ''}${f.inventory.clearance ? `<p><b>Clearance instructions:</b> ${esc(f.inventory.clearance)}</p>` : ''}`;
}

function emailHtml(f, ref, works, total, by, surveyor, reviewUrl) {
  const row = (k, v) => `<tr><td style="padding:4px 12px 4px 0;vertical-align:top"><b>${esc(k)}</b></td><td style="padding:4px 0">${esc(v)}</td></tr>`;
  return `<div style="font-family:Arial,sans-serif;color:#06122b">
<h2 style="color:#005291">Void pre-inspection: ${esc(VPI.addr1(f.address))}</h2>
<p>Reference <b>${esc(ref)}</b>, submitted by ${esc(by.name)}. The PDF report is attached and saved in the Void Pre-Inspection Records library.</p>
${f.noWorks ? '<p style="background:#fff8db;padding:8px 12px"><b>No repairs needed. Please close off this void.</b></p>' : `<p>${works.length} repair${works.length === 1 ? '' : 's'}.</p>`}
<table>${row('Completed by', VPI.officerName(f))}${row('Date', VPI.ukDate(f.date))}${row('Address', f.address.replace(/\s*\n\s*/g, ', '))}${row('Property reference', f.propRef || '—')}${row('Property type', f.propType || '—')}${row('Property surveyor', surveyor.fallback ? `Not found in HMS, copied to the ${surveyor.name}` : surveyor.name + (surveyor.cover.length ? ` (cover: ${surveyor.cover.map(c => c.name).join(', ')})` : ''))}${f.stockRecord ? row('Stock record', f.stockRecord) : ''}${row('Void duration', f.duration || '—')}${row('Keysafe number', f.keysafe || '—')}${row('Access', f.access || '—')}${VPI.YN.map(([k, l]) => row(l, f[k])).join('')}${row('Redecoration', VPI.redecChoice(f))}${row('Colour', VPI.choice(f, 'colour', 'colourOther'))}${row('H&S issues', f.hs || 'None recorded')}${row('Notes / appointments', f.notes || '—')}${row('External works', f.external || '—')}</table>
<h3 style="color:#005291">SOR codes by room (copy and paste)</h3>
<pre style="background:#e9f8f5;padding:12px;font-size:13px">${esc(VPI.sorText(f, CAT))}</pre>
${inventoryHtml(f)}${reviewUrl ? reviewButton(reviewUrl, 'Surveyor: review or change this pre-inspection') : ''}</div>`;
}

const reviewButton = (url, text) => `<p style="margin:20px 0 4px"><a href="${esc(url)}" style="display:inline-block;background:#005291;color:#ffffff;padding:10px 18px;border-radius:999px;font-weight:bold;text-decoration:none">${esc(text)}</a></p><p style="color:#46566b;font-size:12px;margin:0">Opens the form with everything filled in. Changes create an updated PDF and update SharePoint.</p>`;

// Returns { status, body, log }. postToFlow(json) must resolve to { ok, status, text, ms?, timedOut? }.
// loadRecord(ref) (optional, the review load flow) resolves to { ok, status, text }: on a retry it
// tells us whether the attempt before already went all the way through.
// log is for the function's own logging (Application Insights) and never goes to the browser.
async function handleSubmit({ headers, body }, { postToFlow, loadRecord, now = () => new Date() }) {
  const user = principal(headers || {});
  if (!user) return { status: 401, body: { error: 'Please sign in.' } };
  let f;
  try {
    if (!body || typeof body !== 'object') fail('Nothing was sent.');
    f = clean(body.form);
    validate(f);
    if (typeof body.pdfBase64 !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(body.pdfBase64)) fail('The PDF report is missing.');
    const bytes = Buffer.from(body.pdfBase64, 'base64');
    if (bytes.length > MAX_PDF_BYTES) fail('The report is too large. Remove some photos and submit again.');
    if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') fail('The report is not a PDF.');
  } catch (e) {
    if (e instanceof InputError) return { status: 400, body: { error: e.message } };
    throw e;
  }

  const submittedAt = now().toISOString();
  const key = typeof body.submitKey === 'string' && KEY_RE.test(body.submitKey) ? body.submitKey : '';
  const attempt = Math.max(1, Math.min(20, Math.floor(Number(body.attempt)) || 1));
  const ref = reference(f, submittedAt, key);
  const log = {
    reference: ref, attempt, user: user.email, address: VPI.addr1(f.address), pdfKB: Math.round(body.pdfBase64.length * 0.75 / 1024),
    photos: f.rooms.reduce((n, r) => n + r.photos.length, 0) + f.generalPhotos.length,
    earlierAttempts: (Array.isArray(body.earlierAttempts) ? body.earlierAttempts : []).slice(0, 10).map(a => ({ status: Number(a && a.status) || 0, ms: Number(a && a.ms) || 0, error: str(a && a.error, 200) })),
  };
  const { works, inventoryItems, total, sharepointItem } = buildRows(f, ref, submittedAt, user);
  const addr = VPI.addr1(f.address);
  const officerEmail = VPI.officerEmail(f);
  const surveyor = surveyorFor(f.propRef);
  const monitor = submittedAt < MONITOR_CC.until ? MONITOR_CC.email : '';
  const cc = ccList([officerEmail, surveyor.email, ...surveyor.cover.map(c => c.email), monitor, ...f.cc.split(/[,;\s]+/)], user.email);
  const reviewUrl = reviewLink(headers || {}, ref);
  const record = { schema: 1, reference: ref, revision: 0, status: 'Submitted', submittedAt, submittedBy: user, form: f, history: [] };

  const payload = {
    reference: ref,
    submissionId: f.id || ref,
    submittedAt,
    submittedByName: user.name,
    submittedByEmail: user.email,
    address: f.address.replace(/\s*\n\s*/g, ', '),
    propRef: f.propRef,
    surveyorName: surveyor.name,
    surveyorEmail: surveyor.email,
    surveyorFound: !surveyor.fallback,
    noWorks: f.noWorks,
    worksValue: total,
    recordFileName: `${ref} - ${safeName(addr || 'Property').slice(0, 60)} - Void Pre-Inspection - ${VPI.ukDate(f.date).replace(/\//g, '-')}.pdf`,
    pdfBase64: body.pdfBase64,
    sharepointItem,
    worksItems: works,
    inventoryItems,
    hasInventory: f.inventory.on,
    inventoryText: VPI.inventoryText(f),
    // The whole form, photos included, for the surveyor review page. The flow saves it as
    // Data/<reference>.json in the records library (flow/README.md, step 2b).
    dataFileName: `${ref}.json`,
    recordJson: JSON.stringify(record),
    reviewUrl,
    emailTo: user.email,
    emailCc: cc.join(';'),
    emailSubject: `Void pre-inspection${f.noWorks ? ' (NO WORKS – close void)' : ''} – ${addr} – ${VPI.ukDate(f.date)} – ${ref}`,
    emailHtml: emailHtml(f, ref, works, total, user, surveyor, reviewUrl),
  };

  const done = { status: 200, body: { reference: ref, worksCount: works.length, worksValue: total } };

  // A retry of the same submission: if the attempt before finished after the browser gave up on it
  // (the flow carries on when the connection drops), don't save and email it a second time.
  if (key && attempt > 1 && loadRecord) {
    const saved = await alreadySaved(ref, loadRecord);
    log.alreadySavedCheck = saved;
    if (saved === 'yes') return { ...done, body: { ...done.body, alreadySaved: true }, log: { ...log, outcome: 'already saved' } };
  }

  let res;
  try { res = await postToFlow(payload); } catch (e) { res = { ok: false, status: 0, text: String(e && e.message || e) }; }
  log.flowStatus = res.status;
  log.flowMs = res.ms;
  if (!res.ok) {
    log.outcome = res.timedOut ? 'flow timed out' : 'flow failed';
    log.flowError = flowError(res.text);
    const error = res.timedOut
      ? `SharePoint is taking longer than usual to save the report (reference ${ref}). It may still go through. Nothing was lost.`
      : `The report could not be saved to SharePoint just now (reference ${ref}). Nothing was lost.`;
    return { status: res.timedOut ? 504 : 502, body: { error, reference: ref, retry: true, code: `flow-${res.status || 'unreachable'}` }, log };
  }
  return { ...done, log: { ...log, outcome: 'saved' } };
}

// 'yes', 'no' or 'unknown' (the check itself failed: carry on and submit).
async function alreadySaved(ref, loadRecord) {
  try {
    const r = await loadRecord(ref);
    if (r.status === 404) return 'no';
    if (!r.ok) return 'unknown';
    let j = JSON.parse(r.text);
    if (j && typeof j.$content === 'string') j = JSON.parse(Buffer.from(j.$content, 'base64').toString('utf8'));
    if (typeof j === 'string') j = JSON.parse(j);
    return j && j.reference === ref ? 'yes' : 'no';
  } catch { return 'unknown'; }
}

// The useful part of what the flow sent back when it failed, e.g. the failed action's error code.
function flowError(text) {
  const t = String(text || '');
  try {
    const j = JSON.parse(t);
    const e = j.error || j;
    return str([e.code, e.message].filter(Boolean).join(': ') || t, 500);
  } catch { return str(t, 500); }
}

// Up to ten distinct, valid addresses, leaving out the person the email is sent to.
function ccList(list, toEmail) {
  return list.map(x => String(x || '').trim())
    .filter((x, i, a) => EMAIL_RE.test(x) && x.toLowerCase() !== String(toEmail || '').toLowerCase() && a.findIndex(y => y.toLowerCase() === x.toLowerCase()) === i)
    .slice(0, 10);
}

// The address of this site, for the "review and edit" link. SITE_URL wins when it is set.
function siteUrl(headers) {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/+$/, '');
  try { if (headers['x-ms-original-url']) return new URL(headers['x-ms-original-url']).origin; } catch { /* fall through */ }
  const host = headers['x-forwarded-host'] || headers.host;
  return host ? `https://${String(host).split(',')[0].trim()}` : '';
}
const reviewLink = (headers, ref) => { const u = siteUrl(headers); return u ? `${u}/?review=${encodeURIComponent(ref)}` : ''; };

// The list rows for one version of a pre-inspection: the main row, one per SOR and one per inventory item.
function buildRows(f, ref, submittedAt, user) {
  const works = [];
  for (const r of f.rooms) for (const l of VPI.lines(r, CAT)) {
    const q = Number(l.qty);
    works.push({ Title: ref, Room: r.name, SORCode: l.code, Repair: l.label, SORDescription: l.description, Where: l.where, UOM: l.uom, Quantity: q, Rate: l.rate, LineValue: VPI.lineValue({ rate: l.rate, qty: q }), AddedFromBook: !!l.extra });
  }
  if (f.noWorks) works.length = 0;
  const inventoryItems = VPI.invRows(f.inventory).map(r => ({
    Title: ref, Room: r.room, Item: r.item, Decision: r.act === 'stay' ? 'Stay' : r.act === 'remove' ? 'Remove' : '', Clean: r.clean,
    Address: f.address.replace(/\s*\n\s*/g, ', '), PropertyRef: f.propRef, AccessInstructions: f.inventory.access, ClearanceInstructions: f.inventory.clearance,
  }));
  const total = Math.round(works.reduce((a, w) => a + w.LineValue, 0) * 100) / 100;
  const sharepointItem = {
    Title: ref,
    SubmittedAt: submittedAt,
    InspectionDate: f.date,
    Officer: VPI.officerName(f),
    OfficerEmail: VPI.officerEmail(f),
    Address: f.address.replace(/\s*\n\s*/g, ', '),
    PropertyRef: f.propRef,
    PropertyType: f.propType,
    StockRecord: f.stockRecord,
    VoidDuration: f.duration,
    Keysafe: f.keysafe,
    Access: f.access,
    GasCap: f.gasCap, EPCRequired: f.epc, UtilitiesSwap: f.utilities, ElectricOn: f.elec, WhiteGoodsPAT: f.pat,
    Redecoration: VPI.redecChoice(f),
    Colour: f.colour ? VPI.choice(f, 'colour', 'colourOther') : '',
    HSIssues: f.hs,
    Notes: f.notes,
    ExternalWorks: f.external,
    NoWorks: f.noWorks,
    SORText: VPI.sorText(f, CAT),
    WorksCount: works.length,
    WorksValue: total,
    PhotoCount: f.rooms.reduce((n, r) => n + r.photoCount, 0) + (f.generalPhotos || []).length,
    SubmittedBy: user.name,
    SubmittedByEmail: user.email,
    SubmissionId: f.id || ref,
  };
  return { works, inventoryItems, total, sharepointItem };
}

module.exports = { COVER, handleSubmit, alreadySaved, flowError, KEY_RE, principal, surveyorFor, clean, validate, buildRows, ccList, siteUrl, reviewLink, reviewButton, inventoryHtml, InputError, fail, esc, money, safeName, str, CAT, MONITOR_CC, MAX_PDF_BYTES, REF_RE, EMAIL_RE };
