-- Private tables for the Dropbox export job (only the server function can read them)
create table if not exists public.kx_settings (key text primary key, value text, updated_at timestamptz default now());
create table if not exists public.kx_exported_photos (path text primary key, dropbox_path text, exported_at timestamptz default now());
alter table public.kx_settings enable row level security;
alter table public.kx_exported_photos enable row level security;
revoke all on public.kx_settings, public.kx_exported_photos from anon, authenticated;

-- Hourly runs during BAU (10-15 Jan, 06:00-21:00 UTC = 07:00-22:00 Munich), and once a night otherwise
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
select cron.unschedule(jobname) from cron.job where jobname in ('kx-export-fair','kx-export-nightly');
select cron.schedule('kx-export-fair', '0 6-21 10-15 1 *',
  $$select net.http_post(url:='https://dkolsffdvzugfhyizzaw.supabase.co/functions/v1/dropbox-export', headers:='{"content-type":"application/json"}'::jsonb, body:='{}'::jsonb)$$);
select cron.schedule('kx-export-nightly', '30 20 * * *',
  $$select net.http_post(url:='https://dkolsffdvzugfhyizzaw.supabase.co/functions/v1/dropbox-export', headers:='{"content-type":"application/json"}'::jsonb, body:='{}'::jsonb)$$);
select jobname, schedule from cron.job;
