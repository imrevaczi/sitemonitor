// Domainfigyelő – felület. Belépés Supabase Auth-tal (e-mail + jelszó), majd a saját
// domainek állapota és a lista szerkesztése. Minden adatot az RLS véd: a böngésző csak a
// bejelentkezett felhasználó sorait kapja meg.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm';
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from './config.js?v=2.0.4';

const REFRESH_MS = 5 * 60 * 1000;
const SIGNED_URL_TTL_S = 3600;
const CERT_WARN_DAYS = 14;
const LABEL = { ok: 'Rendben', warn: 'Figyelmeztetés', down: 'Hiba', pending: 'Ellenőrzésre vár' };
const ORDER = { down: 0, warn: 1, pending: 2, ok: 3 };
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

const $ = (sel) => document.querySelector(sel);
const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

let session = null;
let rows = [];          // összefésült állapot: domainenként egy elem
let domainList = [];    // a domains tábla tartalma
let domainIds = new Map();           // domain → domains.id (a ↻ gomb ezt küldi)
const pendingRefresh = new Map();    // domain → { since } – folyamatban lévő ↻ frissítés
const refreshNotes = new Map();      // domain → üzenet a kártya aljára (hiba, várakozás)
let pollTimer = null;
let filter = 'all';
let refreshTimer = null;
const signedCache = new Map(); // shot_path → { url, shotAt, exp }

// ---------------------------------------------------------------------------
// Segédek
// ---------------------------------------------------------------------------
const fmtDate = (iso) =>
  iso ? new Date(iso).toLocaleString('hu-HU', { dateStyle: 'medium', timeStyle: 'short' }) : '–';

/** „5 perce”, „3 órája”, „2 napja” */
function ago(iso) {
  if (!iso) return '–';
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (min < 1) return 'most';
  if (min < 60) return `${min} perce`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} órája`;
  return `${Math.round(h / 24)} napja`;
}

function showError(msg) {
  const el = $('#error');
  el.textContent = msg || '';
  el.hidden = !msg;
}

/** Egy sor domainné alakítása: előtag, útvonal, port le; ékezetes név punycode-ra. */
function normalizeDomain(line) {
  let s = line.trim().toLowerCase();
  if (!s || s.startsWith('#')) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = `http://${s}`;
  try {
    const host = new URL(s).hostname.replace(/\.$/, '');
    return DOMAIN_RE.test(host) ? { domain: host } : { invalid: line.trim() };
  } catch {
    return { invalid: line.trim() };
  }
}

// ---------------------------------------------------------------------------
// Belépés / kijelentkezés
// ---------------------------------------------------------------------------
const AUTH_ERRORS = {
  invalid_credentials: 'Hibás e-mail-cím vagy jelszó.',
  email_not_confirmed: 'Az e-mail-cím még nincs megerősítve.',
  over_request_rate_limit: 'Túl sok próbálkozás, várj egy kicsit.',
  user_banned: 'Ez a fiók le van tiltva.',
};

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const btn = form.querySelector('button');
  const err = $('#login-error');
  err.hidden = true;
  btn.disabled = true;
  const { error } = await supabase.auth.signInWithPassword({
    email: form.email.value.trim(),
    password: form.password.value,
  });
  btn.disabled = false;
  if (error) {
    err.textContent = AUTH_ERRORS[error.code] || `A belépés nem sikerült (${error.code || error.message}).`;
    err.hidden = false;
  } else {
    form.password.value = '';
  }
});

$('#logout').addEventListener('click', () => supabase.auth.signOut());

supabase.auth.onAuthStateChange((_event, s) => {
  const prevUser = session?.user?.id;
  session = s;
  $('#login-view').hidden = Boolean(s);
  $('#app-view').hidden = !s;
  if (!s) {
    clearInterval(refreshTimer);
    clearTimeout(pollTimer);
    pendingRefresh.clear();
    refreshNotes.clear();
    rows = [];
    domainList = [];
    domainIds = new Map();
    signedCache.clear();
    $('#grid').replaceChildren();
    return;
  }
  if (s.user.id !== prevUser) {
    // setTimeout: az Auth-eseménykezelőn belül nem ajánlott más Supabase-hívást várni
    setTimeout(load, 0);
    clearInterval(refreshTimer);
    refreshTimer = setInterval(load, REFRESH_MS);
  }
});

if (SUPABASE_URL.includes('IDE-JON') || SUPABASE_PUBLISHABLE_KEY.includes('IDE-JON')) {
  const err = $('#login-error');
  err.textContent = 'A config.js még nincs kitöltve (Supabase URL és publishable key).';
  err.hidden = false;
}

// ---------------------------------------------------------------------------
// Adatok betöltése
// ---------------------------------------------------------------------------
async function signedUrls(paths) {
  const now = Date.now();
  const missing = paths.filter((p) => !(signedCache.get(p.path)?.shotAt === p.shotAt
    && signedCache.get(p.path).exp > now + 60_000));
  if (missing.length) {
    const { data, error } = await supabase.storage.from('shots')
      .createSignedUrls(missing.map((p) => p.path), SIGNED_URL_TTL_S);
    if (!error) {
      data.forEach((d, i) => {
        if (d.signedUrl) {
          signedCache.set(missing[i].path, {
            url: d.signedUrl, shotAt: missing[i].shotAt, exp: now + SIGNED_URL_TTL_S * 1000,
          });
        }
      });
    }
  }
}

async function load() {
  if (!session) return;
  const [dom, st] = await Promise.all([
    supabase.from('domains').select('id, domain').order('domain'),
    supabase.from('status').select('*'),
  ]);
  if (dom.error || st.error) {
    showError(`Az adatok nem tölthetők be (${(dom.error || st.error).message}).`);
    return;
  }
  showError('');
  domainList = dom.data.map((d) => d.domain);
  domainIds = new Map(dom.data.map((d) => [d.domain, d.id]));
  const statusMap = new Map(st.data.map((r) => [r.domain, r]));

  // A listán szereplő domainek; ami még nem futott le, „Ellenőrzésre vár”
  rows = domainList.map((domain) => statusMap.get(domain) || { domain, status: 'pending', history: [], problems: [] });
  updatePendingRefreshes();

  await signedUrls(rows.filter((r) => r.shot_path && r.shot_at)
    .map((r) => ({ path: r.shot_path, shotAt: r.shot_at })));

  const last = st.data.reduce((m, r) => (r.checked_at > m ? r.checked_at : m), '');
  $('#meta').textContent = `${session.user.email} · ${rows.length} domain · utolsó ellenőrzés: ` +
    (last ? `${fmtDate(last)} (${ago(last)})` : 'még nem volt');

  render();
  if (document.activeElement !== $('#domains-input')) fillEditor();
}

// ---------------------------------------------------------------------------
// Állapotnézet
// ---------------------------------------------------------------------------
function renderSummary() {
  const count = { ok: 0, warn: 0, down: 0, pending: 0 };
  rows.forEach((d) => count[d.status]++);
  const box = $('#summary');
  box.replaceChildren();
  for (const s of ['ok', 'warn', 'down', 'pending']) {
    if (s === 'pending' && !count[s]) continue;
    const pill = document.createElement('span');
    pill.className = 'pill';
    pill.title = LABEL[s];
    const dot = document.createElement('span');
    dot.className = `dot ${s}`;
    pill.append(dot, `${count[s]} ${LABEL[s].toLowerCase()}`);
    box.append(pill);
  }
  document.title = count.down ? `(${count.down}) Domainfigyelő` : 'Domainfigyelő';
}

function openViewer(d, src) {
  $('#viewer-img').src = src;
  $('#viewer-img').alt = `${d.domain} képernyőképe`;
  $('#viewer-caption').textContent = `${d.domain} · ${fmtDate(d.shot_at)}`;
  $('#viewer').showModal();
}
$('#viewer').addEventListener('click', (e) => { if (e.target.id === 'viewer') e.target.close(); });

function renderCard(d) {
  const node = $('#card-tpl').content.firstElementChild.cloneNode(true);
  node.classList.add(d.status);

  // Képernyőkép (aláírt, lejáró URL a privát bucketből)
  const shotBtn = node.querySelector('.shot');
  const img = shotBtn.querySelector('img');
  const signed = d.shot_path ? signedCache.get(d.shot_path)?.url : null;
  if (signed) {
    img.src = signed;
    img.alt = `${d.domain} képernyőképe`;
    img.addEventListener('error', () => shotBtn.classList.add('empty'));
    shotBtn.addEventListener('click', () => openViewer(d, signed));
  } else {
    shotBtn.classList.add('empty');
    shotBtn.disabled = true;
  }

  // Fejléc
  const link = node.querySelector('.domain');
  link.textContent = d.domain;
  link.href = d.final_url?.startsWith('http') ? d.final_url : `https://${d.domain}/`;
  const badge = node.querySelector('.badge');
  badge.textContent = LABEL[d.status];
  badge.classList.add(d.status);

  // Problémák
  const ul = node.querySelector('.problems');
  for (const p of d.problems || []) {
    const li = document.createElement('li');
    li.textContent = p;
    ul.append(li);
  }

  // Adatok
  const code = node.querySelector('.f-code');
  code.textContent = d.status_code ?? '–';
  if (d.status_code >= 500) code.classList.add('down');
  else if (d.status_code >= 400) code.classList.add('warn');

  node.querySelector('.f-ms').textContent = d.response_ms != null ? `${d.response_ms} ms` : '–';

  const cert = node.querySelector('.f-cert');
  if (d.cert?.daysLeft != null) {
    cert.textContent = d.cert.daysLeft < 0 ? 'lejárt' : `${d.cert.daysLeft} nap`;
    cert.title = `Lejárat: ${fmtDate(d.cert.validTo)}${d.cert.issuer ? ` · Kiadó: ${d.cert.issuer}` : ''}` +
      `${d.cert.error ? ` · ${d.cert.error}` : ''}`;
    if (d.cert.daysLeft <= CERT_WARN_DAYS) cert.classList.add(d.cert.daysLeft < 0 ? 'down' : 'warn');
    else if (d.cert.error) cert.classList.add('warn');
  } else {
    cert.textContent = d.status === 'pending' ? '–' : 'nincs';
    cert.title = d.cert?.error || '';
  }

  const hist = d.history || [];
  const up = hist.filter((h) => h.s < 2).length;
  node.querySelector('.f-uptime').textContent = hist.length
    ? `${(Math.floor((up / hist.length) * 1000) / 10).toLocaleString('hu-HU')}%`
    : '–';

  // Idővonal (legrégebbi balra)
  const tl = node.querySelector('.timeline');
  for (const h of hist) {
    const seg = document.createElement('span');
    seg.className = `s${h.s}`;
    seg.title = `${fmtDate(h.t)} · ${['Rendben', 'Figyelmeztetés', 'Hiba'][h.s]}${h.ms != null ? ` · ${h.ms} ms` : ''}`;
    tl.append(seg);
  }

  // ↻ gomb: azonnali, teljes ellenőrzés csak erre a domainre
  const refreshBtn = node.querySelector('.refresh');
  const busy = pendingRefresh.has(d.domain);
  refreshBtn.classList.toggle('busy', busy);
  refreshBtn.disabled = busy || !domainIds.has(d.domain);
  refreshBtn.addEventListener('click', () => requestRefresh(d.domain));

  // Lábléc
  const foot = node.querySelector('.foot');
  const note = refreshNotes.get(d.domain);
  if (busy) {
    foot.textContent = 'Ellenőrzés folyamatban… (kb. 1–2 perc)';
  } else if (note) {
    foot.textContent = note;
    foot.classList.add('note');
  } else if (d.status === 'pending') {
    foot.textContent = 'A következő óránkénti futáskor kerül ellenőrzésre.';
  } else {
    const parts = [`${LABEL[d.status]} ${ago(d.last_change)} óta`];
    parts.push(d.shot_at ? `kép: ${ago(d.shot_at)}` : 'kép: nincs');
    if (d.shot_error) parts.push(`képhiba: ${d.shot_error}`);
    foot.textContent = parts.join(' · ');
    foot.title = `Állapotváltozás: ${fmtDate(d.last_change)} · Kép: ${fmtDate(d.shot_at)}`;
  }
  return node;
}

// ---------------------------------------------------------------------------
// ↻ Egy domain azonnali ellenőrzése
// A refresh-domain Edge Function elindítja a GitHub-futást erre az egy domainre; utána
// 15 másodpercenként újratöltjük az adatokat, amíg meg nem jön az új eredmény és kép.
// ---------------------------------------------------------------------------
const POLL_MS = 15_000;
const SHOT_WAIT_MS = 4 * 60_000;     // ennyi ideig várunk az új képre az eredmény után
const REFRESH_TIMEOUT_MS = 8 * 60_000;
const NOTE_MS = 60_000;              // ennyi ideig látszik a kártyán egy hibaüzenet

function setRefreshNote(domain, msg) {
  refreshNotes.set(domain, msg);
  setTimeout(() => {
    if (refreshNotes.get(domain) === msg) { refreshNotes.delete(domain); render(); }
  }, NOTE_MS);
}

async function requestRefresh(domain) {
  const id = domainIds.get(domain);
  if (!id || pendingRefresh.has(domain)) return;
  pendingRefresh.set(domain, { since: Date.now() });
  refreshNotes.delete(domain);
  render();

  const { data, error } = await supabase.functions.invoke('refresh-domain', { body: { domain_id: id } });
  if (error) {
    pendingRefresh.delete(domain);
    let msg = 'A frissítés nem indult el.';
    try {
      const body = await error.context?.json();
      if (body?.error) msg = body.error + (body.retry_after ? ` Próbáld újra ${body.retry_after} mp múlva.` : '');
    } catch { /* nem JSON válasz */ }
    setRefreshNote(domain, msg);
    render();
    return;
  }
  if (!data?.ok || !data.requested_at) {
    // Pl. a telepített függvény nem ez a kód (a Supabase mintája más választ ad)
    pendingRefresh.delete(domain);
    setRefreshNote(domain, 'Váratlan válasz a refresh-domain függvénytől – ellenőrizd a telepített kódot.');
    render();
    return;
  }
  pendingRefresh.set(domain, { since: Date.parse(data.requested_at) });
  schedulePoll();
}

/** Lezárja azokat a frissítéseket, amelyekhez már megjött az új eredmény (és kép). */
function updatePendingRefreshes() {
  for (const [domain, { since }] of pendingRefresh) {
    const r = rows.find((x) => x.domain === domain);
    const checked = r?.checked_at && Date.parse(r.checked_at) > since;
    const shotDone = r && (r.status === 'down' || (r.shot_at && Date.parse(r.shot_at) > since)
      || Date.now() - since > SHOT_WAIT_MS);
    if (checked && shotDone) {
      pendingRefresh.delete(domain);
    } else if (Date.now() - since > REFRESH_TIMEOUT_MS) {
      pendingRefresh.delete(domain);
      setRefreshNote(domain, 'A frissítés nem fejeződött be 8 percen belül – nézd meg a GitHub Actions oldalt.');
    }
  }
  schedulePoll();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = pendingRefresh.size ? setTimeout(load, POLL_MS) : null;
}

function render() {
  renderSummary();
  const sorted = [...rows].sort(
    (a, b) => ORDER[a.status] - ORDER[b.status] || a.domain.localeCompare(b.domain, 'hu'));
  $('#empty-note').hidden = rows.length > 0;
  $('#grid').replaceChildren(...sorted.filter((d) => filter === 'all' || d.status === filter).map(renderCard));
}

document.querySelectorAll('.filters button').forEach((btn) =>
  btn.addEventListener('click', () => {
    filter = btn.dataset.filter;
    document.querySelectorAll('.filters button').forEach((b) => b.classList.toggle('active', b === btn));
    render();
  }));

// ---------------------------------------------------------------------------
// Nézetváltás
// ---------------------------------------------------------------------------
document.querySelectorAll('.tabs button[data-view]').forEach((btn) =>
  btn.addEventListener('click', () => {
    const view = btn.dataset.view;
    document.querySelectorAll('.tabs button[data-view]').forEach((b) => b.classList.toggle('active', b === btn));
    $('#status-view').hidden = view !== 'status';
    $('#domains-view').hidden = view !== 'domains';
    if (view === 'domains') fillEditor();
  }));

// ---------------------------------------------------------------------------
// Domainlista szerkesztése
// ---------------------------------------------------------------------------
function fillEditor() {
  $('#domains-input').value = domainList.join('\n');
}

function setMsg(text, kind = '') {
  const el = $('#domains-msg');
  el.textContent = text;
  el.className = `form-msg ${kind}`;
}

$('#domains-save').addEventListener('click', async () => {
  const parsed = $('#domains-input').value.split(/[\r\n,]+/).map(normalizeDomain).filter(Boolean);
  const invalid = parsed.filter((p) => p.invalid).map((p) => p.invalid);
  if (invalid.length) {
    setMsg(`Érvénytelen sor: ${invalid.join(', ')}`, 'error-text');
    return;
  }
  const wanted = [...new Set(parsed.map((p) => p.domain))];
  const current = new Set(domainList);
  const toAdd = wanted.filter((d) => !current.has(d));
  const toRemove = domainList.filter((d) => !wanted.includes(d));
  if (!toAdd.length && !toRemove.length) {
    setMsg('Nincs változás.');
    return;
  }
  if (toRemove.length && !confirm(`Biztosan törlöd ezeket a domaineket a figyelésből?\n\n${toRemove.join('\n')}`)) {
    return;
  }

  const btn = $('#domains-save');
  btn.disabled = true;
  setMsg('Mentés…');
  try {
    if (toAdd.length) {
      const { error } = await supabase.from('domains').insert(toAdd.map((domain) => ({ domain })));
      if (error) throw error;
    }
    if (toRemove.length) {
      const { error } = await supabase.from('domains').delete().in('domain', toRemove);
      if (error) throw error;
    }
    setMsg(`Mentve: ${toAdd.length} új, ${toRemove.length} törölt domain.`, 'ok-text');
    await load();
    fillEditor();
  } catch (e) {
    setMsg(`A mentés nem sikerült (${e.message}).`, 'error-text');
  } finally {
    btn.disabled = false;
  }
});
