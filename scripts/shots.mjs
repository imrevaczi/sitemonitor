// Képernyőképek készítése Playwright Chromiummal azokról az elérhető domainekről, amelyek
// képe hiányzik vagy régebbi SHOT_MAX_AGE_HOURS óránál. A kép a privát Supabase-bucketbe
// kerül (<user_id>/<domain>.jpg), a status sor shot_* mezői frissülnek.
// A check.mjs után fut. A naplóba csak darabszám kerül.
import { chromium } from 'playwright';
import {
  SHOTS_BUCKET, adminClient, must, runMain, describeError, needsShot, shotPath, onlyDomainId,
} from './lib.mjs';

const NAV_TIMEOUT_MS = 30_000;
const SETTLE_MS = 2_000; // animációk, betűtípusok, sütisávok megjelenése

/** Képernyőkép JPEG bufferként; a "load" kicsúszásakor is fotóz, ha már van tartalom. */
async function capture(context, url) {
  const page = await context.newPage();
  try {
    try {
      await page.goto(url, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
    } catch (e) {
      if (e.name !== 'TimeoutError' || page.url() === 'about:blank') throw e;
    }
    await page.waitForTimeout(SETTLE_MS);
    return await page.screenshot({ type: 'jpeg', quality: 70, timeout: 15_000 });
  } finally {
    await page.close();
  }
}

await runMain('Képernyőképek', async () => {
  const db = adminClient();
  const onlyId = onlyDomainId();
  let rows = must(await db.from('status').select('user_id, domain, status, final_url, shot_at'), 'status olvasása');
  if (onlyId) {
    // Egy domain kérésekor csak arról, de arról mindenképp új kép készül
    const target = must(await db.from('domains').select('user_id, domain').eq('id', onlyId), 'domains olvasása')[0];
    rows = target ? rows.filter((r) => r.user_id === target.user_id && r.domain === target.domain) : [];
  }
  const force = process.env.FORCE_SHOTS === '1' || Boolean(onlyId);
  rows = rows.filter((r) => needsShot(r, force));

  if (!rows.length) {
    console.log('Nincs frissítendő képernyőkép.');
    return;
  }

  // Domainenként egy kép, akkor is, ha több felhasználó figyeli
  const byDomain = new Map();
  for (const r of rows) {
    if (!byDomain.has(r.domain)) byDomain.set(r.domain, []);
    byDomain.get(r.domain).push(r);
  }

  let ok = 0;
  let failed = 0;
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      ignoreHTTPSErrors: true, // lejárt tanúsítványú oldalról is legyen kép
      locale: 'hu-HU',
      timezoneId: 'Europe/Budapest',
    });

    for (const [domain, owners] of byDomain) {
      let image = null;
      let shotError = null;
      try {
        image = await capture(context, owners[0].final_url || `https://${domain}/`);
      } catch (e) {
        shotError = describeError(e); // a régi kép (ha volt) megmarad
      }

      for (const o of owners) {
        if (image) {
          const path = shotPath(o.user_id, domain);
          must(await db.storage.from(SHOTS_BUCKET).upload(path, image, {
            contentType: 'image/jpeg', upsert: true, cacheControl: '300',
          }), 'kép feltöltése');
          must(await db.from('status')
            .update({ shot_path: path, shot_at: new Date().toISOString(), shot_error: null })
            .match({ user_id: o.user_id, domain }), 'status frissítése');
        } else {
          must(await db.from('status').update({ shot_error: shotError })
            .match({ user_id: o.user_id, domain }), 'status frissítése');
        }
      }
      if (image) ok++; else failed++;
    }
  } finally {
    await browser.close();
  }

  console.log(`Képernyőképek: ${ok} elkészült, ${failed} sikertelen.`);
});
