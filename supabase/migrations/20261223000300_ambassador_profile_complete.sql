-- =====================================================================
-- Mercado Origen · Perfil completo del embajador
--  · Hasta 5 fotos de portada (carrete) y video de presentación en YouTube
--  · Certificado de Cámara de Comercio y RUT en un bucket PRIVADO
--  · El embajador registra la cuenta, Nequi o llave donde recibe sus pagos
--  · Sin perfil completo no se publican productos nuevos
-- =====================================================================

-- ---------------------------------------------------------------------
-- Portadas y video
-- ---------------------------------------------------------------------
alter table public.ambassadors
  add column cover_urls text[] not null default '{}',
  add column video_url  text;
update public.ambassadors set cover_urls = array[banner_url] where nullif(trim(banner_url), '') is not null;
alter table public.ambassadors
  add constraint ambassadors_covers_max check (cardinality(cover_urls) <= 5 and array_position(cover_urls, null) is null),
  add constraint ambassadors_video_youtube check (video_url ~ '^https://www\.youtube\.com/(watch\?v=|shorts/)[A-Za-z0-9_-]{11}$');
comment on column public.ambassadors.cover_urls is 'Portadas en orden (máx. 5). banner_url es siempre la primera: la usan las tarjetas al compartir y el admin.';
comment on column public.ambassadors.video_url is 'Video de presentación: https://www.youtube.com/watch?v=ID o /shorts/ID.';

-- banner_url y cover_urls[1] son la misma foto, se cambie la que se cambie.
create or replace function public.sync_ambassador_covers()
returns trigger language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if cardinality(new.cover_urls) = 0 and new.banner_url is not null then new.cover_urls := array[new.banner_url]; end if;
  elsif new.cover_urls is not distinct from old.cover_urls and new.banner_url is distinct from old.banner_url then
    new.cover_urls := case when new.banner_url is null then new.cover_urls[2:]
                           else array[new.banner_url] || new.cover_urls[2:] end;
  end if;
  new.banner_url := new.cover_urls[1];
  return new;
end $$;
create trigger ambassadors_covers before insert or update on public.ambassadors
  for each row execute function public.sync_ambassador_covers();

-- ---------------------------------------------------------------------
-- Documentos de la empresa: bucket PRIVADO, carpeta {ambassador_id}/
-- ---------------------------------------------------------------------
create table public.ambassador_documents (
  ambassador_id uuid not null references public.ambassadors (id) on delete cascade,
  kind          text not null check (kind in ('camara_comercio', 'rut')),
  path          text not null,
  issued_at     date,                              -- expedición; obligatoria en Cámara de Comercio
  uploaded_at   timestamptz not null default now(),
  primary key (ambassador_id, kind),
  check (kind <> 'camara_comercio' or issued_at is not null)
);
alter table public.ambassador_documents enable row level security;
create policy "propio: leer" on public.ambassador_documents for select to authenticated
  using (ambassador_id = public.my_ambassador_id());
create policy "admin: leer" on public.ambassador_documents for select to authenticated using (public.is_admin());
-- Se registran solo con ambassador_save_document(), que revisa el archivo y la fecha.
revoke all on public.ambassador_documents from anon, authenticated;
grant select on public.ambassador_documents to authenticated;
grant select, insert, update, delete on public.ambassador_documents to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('ambassador-docs', 'ambassador-docs', false, 10 * 1024 * 1024, array['application/pdf', 'image/webp', 'image/jpeg', 'image/png'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

create policy "mo: documentos embajador leer" on storage.objects for select to authenticated
  using (bucket_id = 'ambassador-docs' and (storage.foldername(name))[1] = public.my_ambassador_id()::text);
create policy "mo: documentos embajador subir" on storage.objects for insert to authenticated
  with check (bucket_id = 'ambassador-docs' and (storage.foldername(name))[1] = public.my_ambassador_id()::text);
-- Puede limpiar versiones reemplazadas, nunca el documento vigente.
create policy "mo: documentos embajador borrar" on storage.objects for delete to authenticated
  using (bucket_id = 'ambassador-docs' and (storage.foldername(name))[1] = public.my_ambassador_id()::text
         and not exists (select 1 from public.ambassador_documents d where d.path = storage.objects.name));
create policy "mo: documentos admin leer" on storage.objects for select to authenticated
  using (bucket_id = 'ambassador-docs' and public.is_admin());

create or replace function public.ambassador_save_document(p_kind text, p_path text, p_issued_at date default null)
returns void language plpgsql security definer
set search_path = ''
as $$
declare
  v_amb   uuid := public.my_ambassador_id();
  v_today date := (now() at time zone 'America/Bogota')::date;
begin
  if v_amb is null then
    raise exception 'Esta cuenta no es de un embajador.' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('camara_comercio', 'rut') then
    raise exception 'Ese documento no es válido.' using errcode = '22023';
  end if;
  if p_kind = 'camara_comercio' then
    if p_issued_at is null then
      raise exception 'Escribe la fecha de expedición del certificado.' using errcode = '22023';
    elsif p_issued_at > v_today then
      raise exception 'La fecha de expedición no puede ser futura.' using errcode = '22023';
    elsif p_issued_at < v_today - 60 then
      raise exception 'El certificado tiene más de 60 días. Descarga uno reciente en la Cámara de Comercio.' using errcode = '22023';
    end if;
  end if;
  if split_part(coalesce(p_path, ''), '/', 1) <> v_amb::text
     or not exists (select 1 from storage.objects where bucket_id = 'ambassador-docs' and name = p_path) then
    raise exception 'No encontramos el archivo. Súbelo de nuevo.' using errcode = 'P0002';
  end if;
  insert into public.ambassador_documents (ambassador_id, kind, path, issued_at)
  values (v_amb, p_kind, p_path, case when p_kind = 'camara_comercio' then p_issued_at end)
  on conflict (ambassador_id, kind) do update
    set path = excluded.path, issued_at = excluded.issued_at, uploaded_at = now();
end $$;
revoke execute on function public.ambassador_save_document(text, text, date) from public, anon;
grant execute on function public.ambassador_save_document(text, text, date) to authenticated;

-- ---------------------------------------------------------------------
-- Cuenta para pagos. Mismas claves de bank_info que usan el admin y las
-- liquidaciones: banco, tipo_cuenta, numero, titular, documento_titular.
-- ---------------------------------------------------------------------
create or replace function public.ambassador_save_payout_account(
  p_method text, p_number text, p_holder text, p_holder_doc text, p_bank text default null, p_account_type text default null)
returns void language plpgsql security definer
set search_path = ''
as $$
declare
  v_amb    uuid := public.my_ambassador_id();
  v_number text := regexp_replace(coalesce(p_number, ''), '\s', '', 'g');
  v_holder text := trim(coalesce(p_holder, ''));
  v_doc    text := regexp_replace(coalesce(p_holder_doc, ''), '[\s.]', '', 'g');
  v_bank   text := trim(coalesce(p_bank, ''));
  v_type   text := p_account_type;
begin
  if v_amb is null then
    raise exception 'Esta cuenta no es de un embajador.' using errcode = '42501';
  end if;
  case p_method
    when 'cuenta' then
      v_number := replace(v_number, '-', '');
      if char_length(v_bank) not between 3 and 60 then raise exception 'Escribe el nombre del banco.' using errcode = '22023'; end if;
      if v_type is null or v_type not in ('Ahorros', 'Corriente') then raise exception 'Elige el tipo de cuenta.' using errcode = '22023'; end if;
      if v_number !~ '^[0-9]{6,20}$' then raise exception 'Escribe el número de cuenta, solo números.' using errcode = '22023'; end if;
    when 'nequi' then
      v_bank := 'Nequi';
      v_type := 'Billetera digital';
      if v_number !~ '^3[0-9]{9}$' then raise exception 'Escribe el celular de Nequi, de 10 dígitos.' using errcode = '22023'; end if;
    when 'llave' then
      v_bank := 'Bre-B';
      v_type := 'Llave';
      if char_length(v_number) not between 4 and 100 then raise exception 'Escribe tu llave completa.' using errcode = '22023'; end if;
    else
      raise exception 'Elige cómo quieres recibir tus pagos.' using errcode = '22023';
  end case;
  if char_length(v_holder) not between 3 and 120 then raise exception 'Escribe el nombre del titular.' using errcode = '22023'; end if;
  if v_doc !~ '^[A-Za-z0-9-]{5,20}$' then raise exception 'Escribe el documento del titular.' using errcode = '22023'; end if;

  insert into public.ambassador_private (ambassador_id, bank_info)
  values (v_amb, jsonb_build_object('banco', v_bank, 'tipo_cuenta', v_type, 'numero', v_number, 'titular', v_holder, 'documento_titular', v_doc))
  on conflict (ambassador_id) do update set bank_info = excluded.bank_info;
  -- Queda constancia de quién y cuándo la cambió, sin guardar los datos.
  insert into public.audit_log (actor_id, action, entity, entity_id, payload)
  values (auth.uid(), 'payout_account_changed', 'ambassador_private', v_amb::text, '{"bank_info": "***"}');
end $$;
revoke execute on function public.ambassador_save_payout_account(text, text, text, text, text, text) from public, anon;
grant execute on function public.ambassador_save_payout_account(text, text, text, text, text, text) to authenticated;

-- ---------------------------------------------------------------------
-- Sin perfil completo no se publica. Lo que falta debe coincidir con
-- profileSteps() (src/features/ambassador-panel/profileStatus.js).
-- ---------------------------------------------------------------------
create or replace function public.my_profile_missing()
returns text[] language sql stable security definer
set search_path = ''
as $$
  select array_remove(array[
    case when coalesce(trim(a.avatar_url), '') = '' then 'logo' end,
    case when cardinality(a.cover_urls) = 0 then 'fotos de portada' end,
    case when coalesce(trim(a.short_description), '') = '' then 'frase corta' end,
    case when coalesce(trim(a.story_origin), '') = '' or coalesce(trim(a.story_present), '') = ''
           or coalesce(trim(a.story_future), '') = '' then 'tu historia' end,
    case when coalesce(a.video_url, '') = '' then 'video de presentación' end,
    case when not exists (select 1 from public.ambassador_documents d where d.ambassador_id = a.id and d.kind = 'camara_comercio') then 'certificado de Cámara de Comercio' end,
    case when not exists (select 1 from public.ambassador_documents d where d.ambassador_id = a.id and d.kind = 'rut') then 'RUT' end,
    case when coalesce(trim(p.bank_info ->> 'numero'), '') = '' then 'cuenta para tus pagos' end
  ], null)
  from public.ambassadors a
  left join public.ambassador_private p on p.ambassador_id = a.id
  where a.id = public.my_ambassador_id()
$$;
revoke execute on function public.my_profile_missing() from public, anon;
grant execute on function public.my_profile_missing() to authenticated;

-- Solo frena a los embajadores y solo al sacar un producto de borrador o rechazado
-- (o crearlo publicado). Lo ya publicado sigue a la venta y se puede editar.
-- Corre entre products_before_* y products_zz_auto_approve (orden alfabético).
create or replace function public.products_require_profile()
returns trigger language plpgsql
set search_path = ''
as $$
declare
  v_missing text[];
begin
  if not public.is_client_write() or new.status in ('borrador', 'rechazado') then return new; end if;
  if tg_op = 'UPDATE' then
    if old.status not in ('borrador', 'rechazado') then return new; end if;
  end if;
  v_missing := public.my_profile_missing();
  if cardinality(v_missing) > 0 then
    raise exception 'Para publicar, completa tu perfil. Te falta: %.', array_to_string(v_missing, ', ') using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger products_profile_gate before insert or update of status on public.products
  for each row execute function public.products_require_profile();
