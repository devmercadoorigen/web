-- Aceptación de los Términos y Condiciones (sección 1: evidencia verificable de
-- la versión aceptada, fecha, hora y usuario). Una fila por usuario y versión;
-- solo se crea con accept_terms(), que toma el usuario y la hora del servidor.
-- Al publicar una versión nueva: cambiar current_terms_version() y TERMS_VERSION
-- en src/content/terms.js; a quien no la haya aceptado se le vuelve a pedir.

create or replace function public.current_terms_version()
returns text language sql immutable
set search_path = ''
as $$ select '1.0' $$;

create table public.terms_acceptances (
  id            bigint generated always as identity primary key,
  user_id       uuid not null references public.profiles (id) on delete cascade,
  terms_version text not null,
  role          public.user_role not null,          -- rol de la cuenta al aceptar
  accepted_at   timestamptz not null default now(),
  user_agent    text,                               -- navegador desde el que aceptó
  unique (user_id, terms_version)
);
create index terms_acceptances_version_idx on public.terms_acceptances (terms_version);

alter table public.terms_acceptances enable row level security;
create policy "propio: leer" on public.terms_acceptances for select to authenticated using (user_id = auth.uid());
create policy "admin: leer"  on public.terms_acceptances for select to authenticated using (public.is_admin());
-- Sin políticas de insert/update/delete: nadie la edita desde el navegador.
revoke insert, update, delete on public.terms_acceptances from anon, authenticated;
grant select on public.terms_acceptances to authenticated;
grant select, insert, update, delete on public.terms_acceptances to service_role;

create or replace function public.accept_terms(p_version text, p_user_agent text default null)
returns public.terms_acceptances language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid  uuid := auth.uid();
  v_role public.user_role;
  v_row  public.terms_acceptances;
begin
  if v_uid is null then
    raise exception 'Inicia sesión para aceptar los términos.' using errcode = '42501';
  end if;
  if p_version is distinct from public.current_terms_version() then
    raise exception 'Esa versión de los términos ya no está vigente. Recarga la página.' using errcode = '22023';
  end if;
  select role into v_role from public.profiles where id = v_uid;
  if v_role is null then
    raise exception 'No encontramos tu perfil.' using errcode = 'P0002';
  end if;
  insert into public.terms_acceptances (user_id, terms_version, role, user_agent)
  values (v_uid, p_version, v_role, left(p_user_agent, 400))
  on conflict (user_id, terms_version) do nothing
  returning * into v_row;
  if v_row.id is null then   -- ya la había aceptado: se conserva la primera fecha
    select * into v_row from public.terms_acceptances where user_id = v_uid and terms_version = p_version;
  end if;
  return v_row;
end $$;

revoke execute on function public.accept_terms(text, text) from public, anon;
grant execute on function public.accept_terms(text, text) to authenticated;
grant execute on function public.current_terms_version() to anon, authenticated, service_role;
