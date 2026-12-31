-- v47: notes for chosen people (visibility 'some' + to_list), "come to the stand" (come, loc); files download fix
alter table public.notes add column if not exists to_list text[];
alter table public.notes add column if not exists come boolean default false;
alter table public.notes add column if not exists loc text;
alter table public.photos add column if not exists to_list text[];
alter table public.files add column if not exists to_list text[];
create or replace function public.sees_some(lst text[]) returns boolean language sql stable security definer set search_path = public as $f$ select coalesce(lst,'{}'::text[]) && array(select lower(e) from public.my_emails() e) $f$;
grant execute on function public.sees_some(text[]) to authenticated;
drop policy if exists notes_read on public.notes;
create policy notes_read on public.notes for select using (is_member() and (author = auth.uid() or visibility = 'team' or (visibility = 'some' and public.sees_some(to_list))));
drop policy if exists photos_read on public.photos;
create policy photos_read on public.photos for select using (is_member() and (author = auth.uid() or visibility = 'team' or (visibility = 'some' and public.sees_some(to_list))));
drop policy if exists files_read on public.files;
create policy files_read on public.files for select using (is_member() and (visibility = 'team' or owner = auth.uid() or (visibility = 'some' and public.sees_some(to_list))));
drop policy if exists photos_obj_read on storage.objects;
create policy photos_obj_read on storage.objects for select using (bucket_id = 'photos' and is_member() and ((storage.foldername(name))[1] = auth.uid()::text or exists (select 1 from public.photos p where p.path = objects.name and (p.visibility = 'team' or (p.visibility = 'some' and public.sees_some(p.to_list))))));
drop policy if exists files_obj_read on storage.objects;
create policy files_obj_read on storage.objects for select using (bucket_id = 'files' and is_member() and ((storage.foldername(name))[1] = auth.uid()::text or exists (select 1 from public.files f where f.path = objects.name and (f.visibility = 'team' or (f.visibility = 'some' and public.sees_some(f.to_list))))));
-- visibility check constraints now allow 'some' (notes, photos, files) - applied 31.12.2026 23:45
-- (each table's visibility check: visibility in ('private','team','some'))
