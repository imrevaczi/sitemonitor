# Domainfigyelő (sitemonitor)

Óránként ellenőrzi a saját domaineket, naponta képernyőképet készít róluk, és leálláskor
Gmailen értesít. Az ellenőrzés GitHub Actionsön fut, az adatok a Supabase-ben vannak,
a felület a GitHub Pagesen – így független a domainek tárhelyszolgáltatójától.

**A domainlista és az eredmények nem nyilvánosak:** a Pagesen csak az üres felület van, az
adatok belépés (e-mail + jelszó) után, a Supabase sorszintű jogosultságkezelésén (RLS)
keresztül töltődnek be. Az Actions-naplók nyilvánosak, ezért a szkriptek csak
darabszámokat írnak ki, domainnevet soha.

## Mit ellenőriz
- HTTPS, ha az nem megy, HTTP: státuszkód, válaszidő, átirányítás utáni végső URL
- a TLS-tanúsítvány lejárata (14 napon belül figyelmeztet)
- **Rendben** / **Figyelmeztetés** (4xx, csak HTTP, lejáró tanúsítvány) / **Hiba** (5xx, nem
  elérhető)
- 7 napos előzmény (168 mérés) és rendelkezésre állási százalék
- naponta egy képernyőkép (privát tárhelyen, lejáró aláírt linkkel jelenik meg)

## Értesítés
- Két egymást követő hibás óra után e-mail megy, helyreálláskor újabb.
- A tanúsítvány lejárata előtt 14 nappal is jön levél.
- Ha maga a monitor hibázik (Supabase vagy Gmail), a futás piros lesz, és erről a GitHub
  küld e-mailt.

## Beállítás
1. **Supabase:** új projekt (Free, régió: Frankfurt), majd a SQL Editorban a
   [`supabase/schema.sql`](supabase/schema.sql) futtatása.
2. **Authentication:**
   - a regisztráció kikapcsolása („Allow new users to sign up”)
   - Users → *Add user* (e-mail + jelszó, „Auto Confirm User”)
   - URL Configuration: Site URL = a Pages-cím, Redirect URL = a localhost-os cím is
3. **API Keys:**
   - a projekt URL-je és a **publishable** key → [`public/config.js`](public/config.js)
   - a **secret** key → GitHub secret (soha ne kerüljön a repóba!)
4. **Gmail:** kétlépcsős azonosítás, majd alkalmazásjelszó.
5. **GitHub** (Settings → Secrets and variables → Actions):
   - változó: `SUPABASE_URL`
   - secretek: `SUPABASE_SECRET_KEY`, `GMAIL_USER`, `GMAIL_APP_PASSWORD`
   - Settings → Pages → Source: **GitHub Actions**
6. Belépés után a **Domainek** fülön kell felvenni a figyelt domaineket.

## Kézi futtatás
GitHub → Actions → *Domainfigyelő* → *Run workflow*. A „Minden képernyőkép újrakészítése”
opcióval minden kép frissül. A `main` ágra pusholva csak a felület frissül, ellenőrzés nem fut.

## Lokális futtatás
```
npm install
npx playwright install chromium
copy .env.example .env      # és töltsd ki
npm run check               # állapot → Supabase status tábla
npm run shots               # képek → Supabase shots bucket
npm run notify              # Gmail-értesítés (GMAIL_* nélkül kihagyja)
```
Részletes hibaüzenethez: `DEBUG=1`. A felület: `http://localhost/_Sajat/sitemonitor/public/`

## Felépítés
- `scripts/check.mjs` – állapotellenőrzés, a status tábla upsertje, a levett domainek takarítása
- `scripts/shots.mjs` – képernyőképek (Playwright Chromium), csak ha 23 óránál régebbiek
- `scripts/notify.mjs` – összesítő levél felhasználónként (nodemailer, Gmail)
- `scripts/lib.mjs` – Supabase admin kliens, közös beállítások, „csendes” hibakezelés
- `supabase/schema.sql` – táblák, RLS-szabályok, privát bucket
- `public/` – a felület (belépés, állapot, domainlista-szerkesztő); csak ez megy a Pagesre
- `.github/workflows/monitor.yml` – óránkénti ellenőrzés + Pages-deploy pushra
