// Domainek állapotellenőrzése: HTTP(S) válasz, válaszidő, TLS-tanúsítvány lejárata.
// A domainlistát a Supabase domains táblájából olvassa, az eredményt a status táblába írja
// (felhasználónként), az előzményt és a hibaszámlálót a meglévő sorból továbbvíve.
//
// Környezeti változók: SUPABASE_URL, SUPABASE_SECRET_KEY, FORCE_SHOTS ("1" = minden kép újra),
// ONLY_DOMAIN_ID (a domains tábla id-je: csak azt az egy domaint ellenőrzi, új képpel)
import tls from 'node:tls';
import {
  HISTORY_LIMIT, CERT_WARN_DAYS, SHOTS_BUCKET,
  adminClient, must, runMain, describeError, needsShot, shotPath, onlyDomainId,
  setActionOutput, appendStepSummary, sleep,
} from './lib.mjs';

const FETCH_TIMEOUT_MS = 15_000;
const TLS_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 10_000;
const USER_AGENT = 'Mozilla/5.0 (compatible; sitemonitor/2.0)';
/**
 * Egyszerre legfeljebb ennyi domaint ellenőrzünk. A domainek többsége egy megosztott
 * tárhelyszerveren van, amelynek tűzfala egy IP-ről jövő kapcsolatözönt támadásnak vesz,
 * és letiltja a GitHub-gépet (2026-12-14: 11 domain egyszerre „Időtúllépés a kapcsolódáskor”).
 */
const CONCURRENCY = 2;
/** Kapcsolódási időtúllépés: a gép nem érhető el (vagy tűzfal dobja) – HTTP-n sem érdemes próbálni. */
const CONNECT_TIMEOUT_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT']);

/** Egy URL lekérése átirányítás-követéssel. */
async function probe(url) {
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,*/*' },
    });
    const ms = Math.round(performance.now() - t0);
    await res.body?.cancel().catch(() => {});
    return { ok: true, statusCode: res.status, finalUrl: res.url, ms };
  } catch (e) {
    return {
      ok: false,
      error: describeError(e),
      connectTimeout: CONNECT_TIMEOUT_CODES.has(e.cause?.code || e.code),
      ms: Math.round(performance.now() - t0),
    };
  }
}

/** A 443-as porton kapott tanúsítvány adatai (érvényességtől függetlenül). */
function getCert(domain) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const socket = tls.connect(
      { host: domain, port: 443, servername: domain, rejectUnauthorized: false, timeout: TLS_TIMEOUT_MS },
      () => {
        const c = socket.getPeerCertificate();
        if (!c || !c.valid_to) {
          finish({ error: 'Nincs tanúsítvány' });
        } else {
          const validTo = new Date(c.valid_to);
          finish({
            validTo: validTo.toISOString(),
            daysLeft: Math.floor((validTo - Date.now()) / 86_400_000),
            issuer: c.issuer?.O || c.issuer?.CN || null,
            valid: socket.authorized,
            error: socket.authorized ? null : describeError({ code: String(socket.authorizationError) }),
          });
        }
        socket.end();
      },
    );
    socket.on('error', (e) => finish({ error: describeError(e) }));
    socket.on('timeout', () => { socket.destroy(); finish({ error: 'Időtúllépés' }); });
  });
}

/**
 * Egy domain teljes kiértékelése: előbb HTTPS, ha az nem megy, HTTP.
 * A kapcsolatok egymás után nyílnak (nem párhuzamosan), és kapcsolódási időtúllépésnél
 * se HTTP-próba, se tanúsítvány-lekérés nincs – ilyenkor a gép amúgy sem válaszol.
 */
async function evaluate(domain) {
  const https = await probe(`https://${domain}/`);
  let r = https;
  let httpsError = null;
  if (!https.ok) {
    httpsError = https.error;
    if (!https.connectTimeout) {
      const http = await probe(`http://${domain}/`);
      r = http.ok ? http : { ...http, error: `HTTPS: ${https.error}; HTTP: ${http.error}` };
    }
  }
  const cert = https.connectTimeout ? { error: 'Nem elérhető' } : await getCert(domain);

  const secure = Boolean(r.ok && r.finalUrl?.startsWith('https:'));
  const problems = [];
  let status = 'ok';

  if (!r.ok) {
    status = 'down';
    problems.push(r.error);
  } else if (r.statusCode >= 500) {
    status = 'down';
    problems.push(`HTTP ${r.statusCode} – szerverhiba`);
  } else {
    if (r.statusCode >= 400) problems.push(`HTTP ${r.statusCode}`);
    if (!secure) problems.push(httpsError ? `Csak HTTP-n érhető el (HTTPS: ${httpsError})` : 'Csak HTTP-n érhető el');
    if (cert.daysLeft != null && cert.daysLeft <= CERT_WARN_DAYS) {
      problems.push(cert.daysLeft < 0 ? 'A tanúsítvány lejárt' : `A tanúsítvány ${cert.daysLeft} nap múlva lejár`);
    }
    if (problems.length) status = 'warn';
  }

  return {
    status,
    status_code: r.statusCode ?? null,
    final_url: r.finalUrl ?? null,
    secure,
    response_ms: r.ok ? r.ms : null,
    problems,
    cert,
  };
}

/** Kiértékelés egy újrapróbálással, ha az első kör leállást mutat. */
async function evaluateWithRetry(domain) {
  const first = await evaluate(domain);
  if (first.status !== 'down') return first;
  await sleep(RETRY_DELAY_MS);
  return evaluate(domain);
}

/** Az elemek feldolgozása legfeljebb `limit` párhuzamos feladattal, az eredeti sorrendben. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const STATUS_CODE = { ok: 0, warn: 1, down: 2 };
const key = (userId, domain) => `${userId}|${domain}`;

await runMain('Állapotellenőrzés', async () => {
  const db = adminClient();
  const onlyId = onlyDomainId();
  let domainsQuery = db.from('domains').select('id, user_id, domain');
  if (onlyId) domainsQuery = domainsQuery.eq('id', onlyId);
  const domains = must(await domainsQuery, 'domains olvasása');
  if (onlyId && !domains.length) {
    console.log(`Egy domain ellenőrzése (#${onlyId}): a domain már nincs a listán.`);
    await setActionOutput('need_shots', 'false');
    return;
  }
  const prevRows = must(await db.from('status').select('*'), 'status olvasása');
  const prevMap = new Map(prevRows.map((r) => [key(r.user_id, r.domain), r]));
  const now = new Date().toISOString();

  // Minden domaint egyszer ellenőrzünk, akkor is, ha több felhasználó listáján szerepel.
  const unique = [...new Set(domains.map((d) => d.domain))];
  const results = new Map(await mapLimit(unique, CONCURRENCY, async (d) => [d, await evaluateWithRetry(d)]));

  // Upsert: a shot_* és *_alert_at mezőket nem küldjük, így azok megmaradnak.
  const rows = domains.map(({ user_id, domain }) => {
    const r = results.get(domain);
    const p = prevMap.get(key(user_id, domain)) || {};
    return {
      user_id,
      domain,
      ...r,
      checked_at: now,
      last_change: p.status === r.status && p.last_change ? p.last_change : now,
      consecutive_failures: r.status === 'down' ? (p.consecutive_failures || 0) + 1 : 0,
      history: [...(p.history || []), { t: now, s: STATUS_CODE[r.status], ms: r.response_ms }]
        .slice(-HISTORY_LIMIT),
    };
  });
  if (rows.length) {
    must(await db.from('status').upsert(rows, { onConflict: 'user_id,domain' }), 'status írása');
  }

  // A listáról levett domainek eredményének és képének törlése (csak teljes futásnál,
  // egy domain ellenőrzésekor a többi sor nem „árva”)
  const current = new Set(domains.map((d) => key(d.user_id, d.domain)));
  const orphans = onlyId ? [] : prevRows.filter((r) => !current.has(key(r.user_id, r.domain)));
  for (const o of orphans) {
    must(await db.from('status').delete().match({ user_id: o.user_id, domain: o.domain }), 'status törlése');
  }
  const orphanShots = orphans.map((o) => o.shot_path || shotPath(o.user_id, o.domain));
  if (orphanShots.length) {
    must(await db.storage.from(SHOTS_BUCKET).remove(orphanShots), 'képek törlése');
  }

  // Kell-e képernyőkép-futás? (egy domain kérésekor mindig új kép készül, ha elérhető)
  const prevShot = (r) => prevMap.get(key(r.user_id, r.domain))?.shot_at ?? null;
  const force = process.env.FORCE_SHOTS === '1' || Boolean(onlyId);
  const needShots = rows.some((r) => needsShot({ status: r.status, shot_at: prevShot(r) }, force));
  await setActionOutput('need_shots', String(needShots));

  // Csak darabszámok – a napló nyilvános!
  const count = { ok: 0, warn: 0, down: 0 };
  for (const r of results.values()) count[r.status]++;
  const LABEL = { ok: 'rendben', warn: 'figyelmeztetés', down: 'hiba' };
  const line = onlyId
    ? `Egy domain ellenőrzése (#${onlyId}): ${LABEL[[...results.values()][0].status]}`
    : `${results.size} domain: ${count.ok} rendben, ${count.warn} figyelmeztetés, ${count.down} hiba` +
      (orphans.length ? `; ${orphans.length} eltávolított sor törölve` : '');
  console.log(line);
  console.log(`Új képernyőkép kell: ${needShots ? 'igen' : 'nem'}`);
  await appendStepSummary(`## Állapotellenőrzés – ${now}\n\n${line}\n`);
});
