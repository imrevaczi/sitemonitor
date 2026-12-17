-- sitemonitor – Supabase séma
-- A Supabase SQL Editorban kell lefuttatni (többször is futtatható, nem rontja el a meglévőt).
--
-- domains – a felhasználó által figyelt domainek (a felületről szerkeszthető)
-- status  – az ellenőrzés eredménye domainenként (csak olvasható; a GitHub Actions írja
--           a secret key-jel, ami megkerüli az RLS-t)
-- shots   – privát tárhely a képernyőképeknek: <user_id>/<domain>.jpg

-- ---------------------------------------------------------------------------
-- Táblák
-- ---------------------------------------------------------------------------
create table if not exists public.domains (
  id         bigint generated always as identity primary key,
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  domain     text not null
             check (
               domain = lower(domain)
               and length(domain) <= 253
               and domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
             ),
  created_at timestamptz not null default now(),
  unique (user_id, domain)
);

create table if not exists public.status (
  user_id              uuid not null references auth.users (id) on delete cascade,
  domain               text not null,
  status               text not null check (status in ('ok', 'warn', 'down')),
  status_code          integer,
  final_url            text,
  secure               boolean not null default false,
  response_ms          integer,
  problems             text[] not null default '{}',
  cert                 jsonb,
  checked_at           timestamptz not null default now(),
  last_change          timestamptz not null default now(),
  consecutive_failures integer not null default 0,
  history              jsonb not null default '[]'::jsonb,
  shot_path            text,
  shot_at              timestamptz,
  shot_error           text,
  down_alert_at        timestamptz,
  cert_alert_at        timestamptz,
  primary key (user_id, domain)
);

-- 2026-12-17: a kártyánkénti ↻ frissítés kérésének ideje (a refresh-domain Edge Function
-- írja a secret key-jel; ebből számolja a 2 perces várakozást). A felhasználó csak olvassa.
alter table public.domains add column if not exists refresh_requested_at timestamptz;

-- ---------------------------------------------------------------------------
-- Jogosultságok: a bejelentkezett felhasználó csak a saját sorait látja
-- ---------------------------------------------------------------------------
alter table public.domains enable row level security;
alter table public.status  enable row level security;

revoke all on public.domains, public.status from anon;
grant select, insert, delete on public.domains to authenticated;
grant select on public.status to authenticated;
grant all on public.domains, public.status to service_role;

drop policy if exists "domains: saját sorok olvasása" on public.domains;
create policy "domains: saját sorok olvasása" on public.domains
  for select to authenticated using (user_id = (select auth.uid()));

drop policy if exists "domains: saját sor felvétele" on public.domains;
create policy "domains: saját sor felvétele" on public.domains
  for insert to authenticated with check (user_id = (select auth.uid()));

drop policy if exists "domains: saját sor törlése" on public.domains;
create policy "domains: saját sor törlése" on public.domains
  for delete to authenticated using (user_id = (select auth.uid()));

drop policy if exists "status: saját sorok olvasása" on public.status;
create policy "status: saját sorok olvasása" on public.status
  for select to authenticated using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- Képernyőképek: privát bucket, mindenki csak a saját mappáját olvashatja
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('shots', 'shots', false, 2097152, array['image/jpeg'])
on conflict (id) do nothing;

drop policy if exists "shots: saját képek olvasása" on storage.objects;
create policy "shots: saját képek olvasása" on storage.objects
  for select to authenticated
  using (bucket_id = 'shots' and (storage.foldername(name))[1] = (select auth.uid())::text);
