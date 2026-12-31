-- v49 phone notifications: push_subs (per user, RLS own rows), push_cfg (VAPID keys, service role only)
create table if not exists public.push_subs (endpoint text primary key, user_id uuid not null default auth.uid(), email text not null, sub jsonb not null, created_at timestamptz default now());
alter table public.push_subs enable row level security;
create policy push_subs_ins on public.push_subs for insert with check (is_member() and user_id = auth.uid());
create policy push_subs_sel on public.push_subs for select using (user_id = auth.uid());
create policy push_subs_upd on public.push_subs for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy push_subs_del on public.push_subs for delete using (user_id = auth.uid());
grant select, insert, update, delete on public.push_subs to authenticated, service_role;
create table if not exists public.push_cfg (k text primary key, v jsonb not null);
alter table public.push_cfg enable row level security;
revoke all on public.push_cfg from anon, authenticated;
grant select, insert, update on public.push_cfg to service_role;
