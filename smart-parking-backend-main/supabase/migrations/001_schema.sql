-- =====================================================================
-- Smart Parking System — Supabase (PostgreSQL) schema
-- Run once in Supabase Dashboard → SQL Editor (or `supabase db push`).
--
-- Design notes
--  * The EC2 Spring Boot API connects as the `postgres` role through the
--    Supabase pooler, so it bypasses RLS and owns all business logic.
--  * The mobile app / LED signs talk to Supabase directly ONLY to read the
--    live parking map (table `spots`) over Realtime. `spots` therefore holds
--    no personal data (no plates) — plates live in sessions/reservations.
--  * Every other table has RLS enabled with NO policies → the anon key
--    cannot read or write them.
-- =====================================================================

create extension if not exists "pgcrypto";

-- ---------- Customers -------------------------------------------------
create table if not exists users (
  id              uuid primary key default gen_random_uuid(),
  first_name      text not null,
  last_name       text not null,
  email           text not null unique,               -- stored lower-case
  plate           text not null,                      -- stored upper-case
  password_hash   text not null,                      -- bcrypt
  payment_method  text not null default 'card' check (payment_method in ('card','cash')),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists users_plate_idx on users(plate);

-- ---------- Vehicle registry (admin) ----------------------------------
create table if not exists vehicles (
  plate       text primary key,
  user_id     uuid references users(id) on delete set null,
  created_at  timestamptz not null default now()
);

-- ---------- Parking spaces (public, realtime) -------------------------
create table if not exists spots (
  id             text primary key check (id ~ '^P[0-9]{2}$'),
  zone           text not null,
  status         text not null default 'available'
                 check (status in ('available','occupied','reserved','disabled','unavailable')),
  accessible     boolean not null default false,
  solar_powered  boolean not null default false,
  updated_at     timestamptz not null default now()
);

-- ---------- Reservations ----------------------------------------------
create table if not exists reservations (
  id           bigint generated always as identity primary key,
  spot_id      text not null references spots(id),
  plate        text not null,
  status       text not null default 'active' check (status in ('active','cancelled','converted')),
  reserved_at  timestamptz not null default now(),
  ended_at     timestamptz
);
-- one active reservation per plate and per spot
create unique index if not exists reservations_one_active_per_plate
  on reservations(plate)   where status = 'active';
create unique index if not exists reservations_one_active_per_spot
  on reservations(spot_id) where status = 'active';

-- ---------- Parking sessions (also the history) -----------------------
create table if not exists parking_sessions (
  id                bigint generated always as identity primary key,
  spot_id           text not null references spots(id),
  qr_id             text,
  plate             text not null,
  car               text,                                -- optional description (host)
  source            text not null default 'customer' check (source in ('customer','host')),
  entry_timestamp   timestamptz not null default now(),
  paid_minutes      integer not null default 0 check (paid_minutes >= 0),
  paid_amount       numeric(10,2) not null default 0,
  payment_method    text check (payment_method in ('card','cash')),
  expire_timestamp  timestamptz not null,
  status            text not null default 'Active' check (status in ('Active','Completed')),
  ended_at          timestamptz,
  over_minutes      integer,
  created_at        timestamptz not null default now()
);
-- a vehicle can be parked in only one place, a spot holds only one vehicle
create unique index if not exists sessions_one_active_per_plate
  on parking_sessions(plate)   where status = 'Active';
create unique index if not exists sessions_one_active_per_spot
  on parking_sessions(spot_id) where status = 'Active';
create index if not exists sessions_plate_idx on parking_sessions(plate, entry_timestamp desc);

-- ---------- Payments (each pay / extend) -------------------------------
create table if not exists payments (
  id              bigint generated always as identity primary key,
  session_id      bigint not null references parking_sessions(id) on delete cascade,
  plate           text not null,
  minutes         integer not null,
  amount          numeric(10,2) not null,
  payment_method  text check (payment_method in ('card','cash')),
  created_at      timestamptz not null default now()
);

-- ---------- Fines -----------------------------------------------------
create table if not exists fines (
  id            bigint generated always as identity primary key,
  session_id    bigint references parking_sessions(id) on delete set null,
  plate         text not null,
  spot_id       text,
  over_minutes  integer not null,
  amount        numeric(10,2) not null,
  paid          boolean not null default false,
  paid_at       timestamptz,
  created_at    timestamptz not null default now()
);
create index if not exists fines_plate_idx on fines(plate);

-- ---------- Support requests ------------------------------------------
create table if not exists support_requests (
  id            bigint generated always as identity primary key,
  plate         text not null,
  message       text not null check (length(message) between 1 and 2000),
  status        text not null default 'New' check (status in ('New','Completed')),
  created_at    timestamptz not null default now(),
  completed_at  timestamptz
);
create index if not exists support_plate_idx on support_requests(plate);

-- ---------- updated_at triggers ---------------------------------------
create or replace function set_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

drop trigger if exists trg_users_updated on users;
create trigger trg_users_updated before update on users
  for each row execute function set_updated_at();
drop trigger if exists trg_spots_updated on spots;
create trigger trg_spots_updated before update on spots
  for each row execute function set_updated_at();

-- ---------- Accessible spots P37–P38 can never change status ---------
create or replace function protect_accessible_spots() returns trigger language plpgsql as $$
begin
  if old.accessible and new.status <> 'disabled' then
    raise exception 'Spot % is a fixed accessible space', old.id using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists trg_protect_accessible on spots;
create trigger trg_protect_accessible before update on spots
  for each row execute function protect_accessible_spots();

-- ---------- Row Level Security ----------------------------------------
alter table users            enable row level security;
alter table vehicles         enable row level security;
alter table spots            enable row level security;
alter table reservations     enable row level security;
alter table parking_sessions enable row level security;
alter table payments         enable row level security;
alter table fines            enable row level security;
alter table support_requests enable row level security;

-- Only the parking map is publicly readable (no personal data in it).
drop policy if exists "spots are publicly readable" on spots;
create policy "spots are publicly readable" on spots for select using (true);
