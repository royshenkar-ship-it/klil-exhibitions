-- v52: per-person hotel vouchers (private: owner + admin). Applied 1.1.2027.
create table if not exists public.vouchers(id uuid primary key default gen_random_uuid(), event_id text not null, owner_email text not null, kind text not null default 'hotel', data jsonb not null default '{}'::jsonb, pdf text, created_at timestamptz default now());
alter table public.vouchers enable row level security;
create policy vouchers_read on public.vouchers for select using (is_member() and (lower(owner_email) in (select lower(e) from public.my_emails() e) or is_admin()));
create policy vouchers_admin on public.vouchers for all using (is_admin()) with check (is_admin());
grant select,insert,update,delete on public.vouchers to authenticated;
