-- Supabase creates these roles by itself; a plain PostgreSQL container needs them before the migrations.
create role anon nologin;
create role authenticated nologin;
