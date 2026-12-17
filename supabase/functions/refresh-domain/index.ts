// refresh-domain – egyetlen domain azonnali, teljes ellenőrzésének indítása.
//
// A felület kártyáján lévő ↻ gomb hívja (supabase.functions.invoke). A függvény:
//   1. csak bejelentkezett felhasználót enged be (withSupabase, auth: 'user'),
//   2. az RLS-en keresztül ellenőrzi, hogy a domain a hívóé,
//   3. ugyanarra a domainre legfeljebb COOLDOWN_S másodpercenként enged új kérést,
//   4. elindítja a GitHub Actions workflow-t a domain azonosító számával (domain_id).
// A domain neve így nem kerül a nyilvános Actions-naplóba, csak az azonosító.
//
// Titok (Edge Functions → Secrets): GH_DISPATCH_TOKEN – csak a sitemonitor repóra szóló,
// „Actions: Read and write” jogú fine-grained GitHub-token.
import { withSupabase } from 'npm:@supabase/server@^1';

const REPO = 'imrevaczi/sitemonitor';
const WORKFLOW = 'monitor.yml';
const COOLDOWN_S = 120;

const json = (body: unknown, status = 200) => Response.json(body, { status });

export default {
  fetch: withSupabase({ auth: 'user' }, async (req, ctx) => {
    if (req.method !== 'POST') return json({ error: 'Csak POST kérés engedélyezett.' }, 405);

    let domainId: number;
    try {
      domainId = Number((await req.json())?.domain_id);
    } catch {
      return json({ error: 'Hibás kérés.' }, 400);
    }
    if (!Number.isSafeInteger(domainId) || domainId <= 0) return json({ error: 'Hibás domain_id.' }, 400);

    // A hívó RLS-ével olvasunk: idegen domaint nem talál meg
    const { data: dom, error } = await ctx.supabase
      .from('domains')
      .select('id, refresh_requested_at')
      .eq('id', domainId)
      .maybeSingle();
    if (error) return json({ error: 'Adatbázis-hiba.' }, 500);
    if (!dom) return json({ error: 'Nincs ilyen domain a listádon.' }, 404);

    // Várakozási idő ugyanarra a domainre
    if (dom.refresh_requested_at) {
      const elapsed = (Date.now() - Date.parse(dom.refresh_requested_at)) / 1000;
      if (elapsed < COOLDOWN_S) {
        return json({ error: 'Nemrég kértél frissítést.', retry_after: Math.ceil(COOLDOWN_S - elapsed) }, 429);
      }
    }

    const token = Deno.env.get('GH_DISPATCH_TOKEN');
    if (!token) return json({ error: 'A GH_DISPATCH_TOKEN titok nincs beállítva.' }, 500);

    const gh = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'sitemonitor-refresh',
      },
      body: JSON.stringify({ ref: 'main', inputs: { domain_id: String(domainId) } }),
    });
    if (!gh.ok) return json({ error: `A GitHub elutasította az indítást (HTTP ${gh.status}).` }, 502);

    // A kérés idejének feljegyzése (a felhasználó ezt a mezőt nem írhatja, ezért admin klienssel)
    const now = new Date().toISOString();
    await ctx.supabaseAdmin.from('domains').update({ refresh_requested_at: now }).eq('id', domainId);

    return json({ ok: true, requested_at: now }, 202);
  }),
};
