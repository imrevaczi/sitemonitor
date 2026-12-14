// E-mail-értesítés Gmailen keresztül (nodemailer + alkalmazásjelszó).
// - Leállás: MIN_FAILURES egymást követő hibás futás után; helyreálláskor „újra elérhető” levél.
// - Tanúsítvány: CERT_WARN_DAYS napon belüli lejáratnál (csak a domainhez tartozó, érvényes
//   tanúsítványra); megújításkor „rendben” levél.
// Felhasználónként egy összesítő levél megy futásonként. Az elküldött riasztást a status
// tábla down_alert_at / cert_alert_at mezője jegyzi, így ugyanarról nem megy újabb levél.
//
// Környezeti változók: SUPABASE_URL, SUPABASE_SECRET_KEY, GMAIL_USER, GMAIL_APP_PASSWORD, SITE_URL
import nodemailer from 'nodemailer';
import {
  CERT_WARN_DAYS, MIN_FAILURES, PublicError, adminClient, must, runMain,
} from './lib.mjs';

const SITE_URL = process.env.SITE_URL || '';
const fmt = (iso) => (iso ? new Date(iso).toLocaleString('hu-HU', { timeZone: 'Europe/Budapest' }) : '–');

/** Az egy sorhoz tartozó események és a status-frissítés, amit sikeres küldés után írunk. */
function eventsFor(r) {
  const events = [];
  const patch = {};
  const now = new Date().toISOString();

  if (r.consecutive_failures >= MIN_FAILURES && !r.down_alert_at) {
    events.push({ kind: 'down', text: `🔴 ${r.domain} nem elérhető – ${r.problems.join('; ') || 'ismeretlen hiba'} (óta: ${fmt(r.last_change)})` });
    patch.down_alert_at = now;
  } else if (r.status !== 'down' && r.down_alert_at) {
    events.push({ kind: 'up', text: `✅ ${r.domain} újra elérhető (HTTP ${r.status_code ?? '–'})` });
    patch.down_alert_at = null;
  }

  const days = r.cert?.daysLeft;
  if (days != null && r.cert.valid) {
    if (days <= CERT_WARN_DAYS && !r.cert_alert_at) {
      events.push({ kind: 'cert', text: `🔒 ${r.domain} tanúsítványa ${days < 0 ? 'lejárt' : `${days} nap múlva lejár`} (${fmt(r.cert.validTo)})` });
      patch.cert_alert_at = now;
    } else if (days > CERT_WARN_DAYS && r.cert_alert_at) {
      events.push({ kind: 'cert_ok', text: `✅ ${r.domain} tanúsítványát megújították (lejárat: ${fmt(r.cert.validTo)})` });
      patch.cert_alert_at = null;
    }
  }
  return { events, patch };
}

function subjectFor(events) {
  const n = (k) => events.filter((e) => e.kind === k).length;
  const parts = [];
  if (n('down')) parts.push(`${n('down')} domain nem elérhető`);
  if (n('cert')) parts.push(`${n('cert')} tanúsítvány lejár`);
  if (n('up')) parts.push(`${n('up')} domain helyreállt`);
  if (n('cert_ok')) parts.push(`${n('cert_ok')} tanúsítvány megújult`);
  const icon = n('down') ? '🔴' : n('cert') ? '🔒' : '✅';
  return `${icon} Domainfigyelő: ${parts.join(', ')}`;
}

await runMain('Értesítés', async () => {
  const db = adminClient();
  const rows = must(await db.from('status').select('*'), 'status olvasása');

  // Események felhasználónként
  const byUser = new Map();
  for (const r of rows) {
    const { events, patch } = eventsFor(r);
    if (!events.length) continue;
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
    byUser.get(r.user_id).push({ row: r, events, patch });
  }
  if (!byUser.size) {
    console.log('Nincs új értesítés.');
    return;
  }

  const user = process.env.GMAIL_USER?.trim();
  // A Google az alkalmazásjelszót „xxxx xxxx xxxx xxxx” alakban mutatja: a szóközök nem részei
  const pass = process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, '');
  if (!user || !pass) {
    // Actionsben ez hiba (különben csendben elmaradnának a riasztások), helyben csak kihagyjuk.
    if (process.env.GITHUB_ACTIONS) throw new PublicError('Hiányzik a GMAIL_USER vagy a GMAIL_APP_PASSWORD.');
    console.log('Gmail nincs beállítva – értesítés kihagyva (lokális futás).');
    return;
  }
  // Az SMTP-bejelentkezés a valódi fiókcímmel megy („nev+cimke@gmail.com” → „nev@gmail.com”),
  // feladóként viszont maradhat a „+” toldalékos cím.
  const login = user.replace(/\+[^@]*@/, '@');
  const transporter = nodemailer.createTransport({ service: 'Gmail', auth: { user: login, pass } });

  let sent = 0;
  for (const [userId, items] of byUser) {
    const { data, error } = await db.auth.admin.getUserById(userId);
    if (error || !data?.user?.email) throw new PublicError('Supabase-hiba (felhasználó e-mail-címe)');

    const events = items.flatMap((i) => i.events);
    const text = [
      ...events.map((e) => e.text),
      '',
      SITE_URL ? `Állapotoldal: ${SITE_URL}` : null,
      `Ellenőrizve: ${fmt(items[0].row.checked_at)}`,
    ].filter((l) => l !== null).join('\n');

    try {
      await transporter.sendMail({
        from: `Domainfigyelő <${user}>`,
        to: data.user.email,
        subject: subjectFor(events),
        text,
      });
    } catch (e) {
      // A Gmail válaszkódja nem tartalmaz érzékeny adatot, és megmondja a hiba okát
      const hints = {
        534: 'alkalmazásjelszó kell – a fiókon kapcsold be a kétlépcsős azonosítást, és ne a Gmail-jelszót add meg',
        535: 'a Gmail nem fogadta el a felhasználónevet vagy az alkalmazásjelszót',
      };
      const rc = e.responseCode;
      throw new PublicError(`SMTP-hiba: ${e.code || 'ismeretlen'}${rc ? ` (${rc}${hints[rc] ? ` – ${hints[rc]}` : ''})` : ''}`);
    }
    sent++;

    // Csak sikeres küldés után jegyezzük fel, hogy a riasztás kiment.
    for (const { row, patch } of items) {
      must(await db.from('status').update(patch).match({ user_id: row.user_id, domain: row.domain }),
        'értesítési állapot írása');
    }
  }
  console.log(`Értesítés: ${sent} levél elküldve.`);
});
