-- =====================================================================
-- 003: Camera entry/exit log (real-life data for stats/graphs)
-- Run once in Supabase Dashboard → SQL Editor, after 001 and 002.
--
-- Every plate read sent by the camera phone is stored here, whether or
-- not the car has a QR parking session. Entries and exits do not have
-- to match: cars that were already inside when collection started, or
-- that use the second road, only appear once.
-- The admin (host) can also add rows by hand (source = 'manual').
-- =====================================================================

create table if not exists camera_events (
  id           bigserial primary key,
  plate        text not null,                                        -- upper-case, like everywhere else
  direction    text not null check (direction in ('entry','exit')),
  event_time   timestamptz not null,                                 -- when the camera saw the car (phone clock)
  received_at  timestamptz not null default now(),                   -- when the server got it
  source       text not null default 'camera' check (source in ('camera','manual')),
  lot          text,                                                 -- optional: which lot / gate / camera
  note         text,
  session_id   bigint references parking_sessions(id) on delete set null  -- QR session ended by this exit, if any
);

create index if not exists camera_events_time_idx  on camera_events(event_time);
create index if not exists camera_events_plate_idx on camera_events(plate, event_time);

-- Private table: RLS on, no policies → the anon key cannot read it.
alter table camera_events enable row level security;
