-- =====================================================================
-- Seed the 61 parking spaces + enable Realtime on the public map.
-- Zone names other than "North Row (Building Side)" are placeholders —
-- edit them to match the frontend's map layout.
-- =====================================================================

create or replace function zone_for_spot(n int) returns text language sql immutable as $$
  select case
    when n between  1 and 15 then 'North Row (Building Side)'
    when n between 16 and 30 then 'East Row'
    when n between 31 and 45 then 'Center Row'
    else                          'South Row (Entrance Side)'
  end
$$;

-- Default demo state (also used by POST /api/host/reset)
create or replace function reset_parking_demo() returns void language plpgsql as $$
begin
  update reservations     set status = 'cancelled', ended_at = now() where status = 'active';
  update parking_sessions set status = 'Completed', ended_at = now() where status = 'Active';

  insert into spots (id, zone, status, accessible, solar_powered)
  select 'P' || lpad(n::text, 2, '0'),
         zone_for_spot(n),
         case when n in (37, 38) then 'disabled' else 'available' end,
         n in (37, 38),
         n between 24 and 27
  from generate_series(1, 61) as n
  on conflict (id) do update
     set zone = excluded.zone,
         accessible = excluded.accessible,
         solar_powered = excluded.solar_powered,
         status = excluded.status;
end $$;

select reset_parking_demo();

-- Supabase Realtime: mobile app / LED signs subscribe to spot changes.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table spots;
    exception when duplicate_object then null;
    end;
  end if;
end $$;
