-- CI-only Supabase stubs so every migration can replay on a plain
-- ephemeral Postgres (Batch S4, audit §9). NEVER run this on a real
-- Supabase project: it fakes auth/realtime surfaces migrations assume:
--   * roles anon / authenticated / service_role (grants + RLS policies)
--   * auth.users table (FK targets), auth.uid() / auth.jwt() / auth.role()
--     reading the same request.jwt.* GUCs PostgREST sets
--   * realtime.messages table + realtime.topic() / realtime.send()
--   * extensions schema (0001 creates it + pgcrypto itself)
-- Known gaps vs real Supabase: no GoTrue triggers, no PostgREST, no
-- realtime partitioning/authorization internals, auth.users has only the
-- columns migrations reference. Replay proves migrations apply in order
-- and PL/pgSQL bodies at least parse/plan on the smoke paths; it does
-- not prove RLS behaviour under real JWTs.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end;
$$;

create schema if not exists auth;
create schema if not exists extensions;
create schema if not exists realtime;

create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text,
  raw_app_meta_data jsonb not null default '{}'::jsonb,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- Same GUC contract as Supabase: PostgREST sets request.jwt.claims
-- (JSON) and request.jwt.claim.sub. Tests may set either.
create or replace function auth.jwt()
returns jsonb
language sql
stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb,
    '{}'::jsonb
  );
$$;

create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    nullif(auth.jwt() ->> 'sub', '')
  )::uuid;
$$;

create or replace function auth.role()
returns text
language sql
stable
as $$
  select coalesce(nullif(auth.jwt() ->> 'role', ''), 'anon');
$$;

create table if not exists realtime.messages (
  id uuid primary key default gen_random_uuid(),
  topic text,
  extension text,
  event text,
  payload jsonb,
  private boolean not null default false,
  inserted_at timestamptz not null default now()
);
alter table realtime.messages enable row level security;

create or replace function realtime.topic()
returns text
language sql
stable
as $$
  select nullif(current_setting('realtime.topic', true), '');
$$;

create or replace function realtime.send(
  payload jsonb,
  event text,
  topic text,
  private boolean default false
)
returns void
language sql
as $$
  insert into realtime.messages (topic, extension, event, payload, private)
  values (topic, 'broadcast', event, payload, private);
$$;

grant usage on schema public, auth, extensions, realtime
  to anon, authenticated, service_role;
grant all on all tables in schema public to service_role;
grant select on realtime.messages to authenticated;
