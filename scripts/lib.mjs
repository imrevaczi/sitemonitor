// Közös segédfüggvények: Supabase admin kliens, beállítások, hibakezelés, Actions-kimenet.
//
// FONTOS: a repó és így az Actions-naplók is nyilvánosak. Domainnevet, URL-t vagy
// hibaüzenetet, ami ilyet tartalmazhat, SOHA ne írj a konzolra – csak darabszámokat és
// általános hibát. A részletek a Supabase status táblájába kerülnek.
import { writeFile } from 'node:fs/promises';
import { createClient } from '@supabase/supabase-js';

/** Ennyi mérés marad meg domainenként (óránként 1 → 7 nap). */
export const HISTORY_LIMIT = 168;
/** Ennyi napon belüli tanúsítvány-lejárat már figyelmeztetés. */
export const CERT_WARN_DAYS = 14;
/** Ennyi óránál régebbi képernyőképet cserélünk (23 óra, hogy a napi csúszás ne halmozódjon). */
export const SHOT_MAX_AGE_HOURS = 23;
/** Ennyi egymást követő hibás futás után megy leállás-értesítés. */
export const MIN_FAILURES = 2;
export const SHOTS_BUCKET = 'shots';

/** Naplóba írható, domainnevet nem tartalmazó hiba. */
export class PublicError extends Error {}

/** Supabase kliens a secret key-jel (megkerüli az RLS-t – csak szerveroldalon!). */
export function adminClient() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) throw new PublicError('Hiányzik a SUPABASE_URL vagy a SUPABASE_SECRET_KEY.');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

/** Supabase-válasz ellenőrzése: hibánál csak a művelet neve és a hibakód kerül a naplóba. */
export function must({ data, error }, what) {
  if (error) throw new PublicError(`Supabase-hiba (${what}): ${error.code || error.status || 'ismeretlen'}`);
  return data;
}

/**
 * A szkript futtatása: hibánál csak általános üzenet és nem nullás kilépési kód.
 * Helyben DEBUG=1 mellett a teljes hiba is látszik.
 */
export async function runMain(name, fn) {
  try {
    await fn();
  } catch (e) {
    console.error(`${name}: ${e instanceof PublicError ? e.message : 'váratlan hiba'}`);
    if (process.env.DEBUG === '1') console.error(e);
    process.exitCode = 1;
  }
}

/** Hálózati hibák emberi nyelvű (magyar) leírása – a status táblába kerül, nem a naplóba. */
export function describeError(err) {
  if (!err) return 'Ismeretlen hiba';
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'Időtúllépés';
  const code = err.cause?.code || err.code;
  const known = {
    ENOTFOUND: 'DNS: a domain nem oldható fel',
    EAI_AGAIN: 'DNS: átmeneti névfeloldási hiba',
    ECONNREFUSED: 'A szerver elutasította a kapcsolatot',
    ECONNRESET: 'A kapcsolat megszakadt',
    ETIMEDOUT: 'Időtúllépés',
    EHOSTUNREACH: 'A szerver nem érhető el',
    UND_ERR_CONNECT_TIMEOUT: 'Időtúllépés a kapcsolódáskor',
    UND_ERR_HEADERS_TIMEOUT: 'Időtúllépés a válaszra várva',
    CERT_HAS_EXPIRED: 'Lejárt tanúsítvány',
    ERR_TLS_CERT_ALTNAME_INVALID: 'A tanúsítvány nem erre a domainre szól',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'Önaláírt tanúsítvány',
    SELF_SIGNED_CERT_IN_CHAIN: 'Önaláírt tanúsítvány a láncban',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'A tanúsítványlánc nem ellenőrizhető',
  };
  if (code && known[code]) return known[code];
  if (code) return String(code);
  return (err.cause?.message || err.message || String(err)).split('\n')[0];
}

/**
 * Egyetlen domain ellenőrzése kérve? (ONLY_DOMAIN_ID = a domains tábla id-je; a felület
 * ↻ gombja küldi.) Üresen null → minden domain.
 */
export function onlyDomainId() {
  const v = (process.env.ONLY_DOMAIN_ID || '').trim();
  if (!v) return null;
  if (!/^\d{1,15}$/.test(v)) throw new PublicError('Érvénytelen domain_id.');
  return Number(v);
}

/** Kell-e új képernyőkép a sorhoz? */
export function needsShot(row, force = false) {
  if (row.status === 'down') return false;
  if (force || !row.shot_at) return true;
  return Date.now() - Date.parse(row.shot_at) > SHOT_MAX_AGE_HOURS * 3_600_000;
}

/** A képernyőkép útvonala a privát bucketben. */
export const shotPath = (userId, domain) => `${userId}/${domain}.jpg`;

/** Sor hozzáfűzése a GitHub Actions kimeneti fájljához (lokálisan nem csinál semmit). */
export async function setActionOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  await writeFile(file, `${name}=${value}\n`, { flag: 'a' });
}

export async function appendStepSummary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  await writeFile(file, markdown + '\n', { flag: 'a' });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
