-- =====================================================================
-- Mercado Origen · Registro abierto de embajadores
-- Cualquiera puede ser embajador al registrarse: ya no hay solicitud ni
-- aprobación previa. Dos caminos, los dos con el correo ya verificado:
--  · Con sesión:   become_ambassador(datos) crea el embajador de esa cuenta.
--  · Cuenta nueva: el registro manda los datos en options.data.ambassador; se
--    guardan en ambassador_signups y el embajador se crea al confirmar el correo.
-- ambassador_applications queda como historial (estado 'aprobada').
-- =====================================================================

alter table public.email_outbox drop constraint if exists email_outbox_kind_check;
alter table public.email_outbox add constraint email_outbox_kind_check check (kind in (
  'pedido_confirmado', 'pedido_estado', 'producto_revisado',
  'bienvenida', 'pago_rechazado', 'pedido_embajador', 'pedido_admin',
  'solicitud_recibida', 'solicitud_admin', 'solicitud_rechazada', 'premio_ruleta',
  'embajador_bienvenida', 'embajador_admin'));

-- El formulario ya no inserta solicitudes desde el navegador.
drop policy if exists "publico: enviar" on public.ambassador_applications;
revoke insert on public.ambassador_applications from anon, authenticated;

-- Una fila que nace aprobada es un registro directo: no lleva correo de "solicitud recibida".
drop trigger if exists applications_enqueue_email on public.ambassador_applications;
drop trigger if exists applications_enqueue_email_insert on public.ambassador_applications;
create trigger applications_enqueue_email_insert
  after insert on public.ambassador_applications
  for each row when (new.status = 'nueva') execute function public.enqueue_application_email();
create trigger applications_enqueue_email
  after update of status on public.ambassador_applications
  for each row execute function public.enqueue_application_email();

-- ---------------------------------------------------------------------
-- Crear el embajador de una cuenta (uso interno)
-- ---------------------------------------------------------------------
create or replace function public.create_ambassador_for(p_user uuid, p_data jsonb, p_accepted_at timestamptz)
returns uuid language plpgsql security definer
set search_path = ''
as $$
declare
  v_prev     text := coalesce(current_setting('app.trusted', true), '');
  v_profile  public.profiles%rowtype;
  v_email    text;
  v_name     text := trim(coalesce(p_data ->> 'name', ''));
  v_brand    text := trim(coalesce(p_data ->> 'brand_name', ''));
  v_phone    text := trim(coalesce(p_data ->> 'phone', ''));
  v_muni     uuid;
  v_cat      uuid;
  v_short    text := nullif(trim(p_data ->> 'short_description'), '');
  v_story    text := nullif(trim(p_data ->> 'story'), '');
  v_present  text := nullif(trim(p_data ->> 'story_present'), '');
  v_future   text := nullif(trim(p_data ->> 'story_future'), '');
  v_id_type  text := nullif(trim(p_data ->> 'id_type'), '');
  v_id_num   text := nullif(trim(p_data ->> 'id_number'), '');
  v_amb      uuid;
  v_app      uuid;
  v_admin    text;
  k          text;
begin
  -- El bloqueo evita dos embajadores por un doble clic.
  select * into v_profile from public.profiles where id = p_user for update;
  if not found then raise exception 'No encontramos tu perfil.' using errcode = 'P0002'; end if;
  if not v_profile.is_active then
    raise exception 'Tu cuenta está desactivada. Escríbenos para reactivarla.' using errcode = '42501';
  end if;
  select email into v_email from auth.users where id = p_user and email_confirmed_at is not null;
  if v_email is null then
    raise exception 'Confirma tu correo antes de crear tu cuenta de embajador.' using errcode = '42501';
  end if;
  if v_profile.role = 'admin' then
    raise exception 'Las cuentas de administrador no pueden ser embajadoras. Usa otro correo.' using errcode = '42501';
  end if;
  if exists (select 1 from public.ambassadors where profile_id = p_user) then
    raise exception 'Esta cuenta ya es de un embajador.' using errcode = 'P0001';
  end if;

  if char_length(v_name) not between 3 and 120 then
    raise exception 'Escribe tu nombre completo.' using errcode = '22023';
  end if;
  if char_length(v_brand) not between 2 and 80 or coalesce(public.slugify(v_brand), '') = '' then
    raise exception 'Escribe el nombre de tu marca.' using errcode = '22023';
  end if;
  if v_phone !~ '^\+?[0-9 -]{7,15}$' then
    raise exception 'Escribe un celular válido, por ejemplo 300 123 4567.' using errcode = '22023';
  end if;
  select id into v_muni from public.municipalities where id::text = p_data ->> 'municipality_id';
  if v_muni is null then raise exception 'Elige tu municipio.' using errcode = '22023'; end if;
  select id into v_cat from public.categories where id::text = p_data ->> 'category_id';
  if v_cat is null then raise exception 'Elige qué produces.' using errcode = '22023'; end if;
  if v_short is null then raise exception 'Escribe la frase corta de tu marca.' using errcode = '22023'; end if;
  if v_story is null or v_present is null or v_future is null then
    raise exception 'Completa las tres partes de tu historia.' using errcode = '22023';
  end if;
  if v_id_num is null or v_id_type is null then raise exception 'Escribe tu documento de identidad.' using errcode = '22023'; end if;
  if char_length(v_short) > 280 or char_length(v_story) > 3000 or char_length(v_present) > 3000
     or char_length(v_future) > 3000 or char_length(v_id_num) > 30 then
    raise exception 'Uno de los textos es demasiado largo.' using errcode = '22023';
  end if;
  if v_id_type is not null and v_id_type not in ('Cédula de Ciudadanía', 'Cédula de Extranjería', 'NIT') then
    raise exception 'Elige un tipo de documento válido.' using errcode = '22023';
  end if;
  foreach k in array array['instagram', 'facebook', 'website'] loop
    if nullif(trim(p_data ->> k), '') is not null
       and (trim(p_data ->> k) !~* '^https?://[^[:space:]]+$' or char_length(p_data ->> k) > 300) then
      raise exception 'Los enlaces deben empezar por https://' using errcode = '22023';
    end if;
  end loop;
  if p_data ->> 'terms_version' is distinct from public.current_terms_version() then
    raise exception 'Acepta la versión vigente de los términos y condiciones. Recarga la página.' using errcode = '22023';
  end if;

  perform set_config('app.trusted', 'on', true);

  -- Si Mercado Origen ya había creado la ficha de esta marca con este mismo
  -- correo (y nadie la maneja), se vincula en vez de duplicarla.
  select a.id into v_amb
    from public.ambassadors a
    join public.ambassador_private ap on ap.ambassador_id = a.id
   where a.profile_id is null and lower(ap.email::text) = lower(v_email)
   order by a.code limit 1
     for update of a;

  if v_amb is not null then
    -- La ficha conserva lo que ya tenía; lo vacío se llena con lo que escribió la persona.
    update public.ambassadors
       set profile_id = p_user,
           short_description = coalesce(nullif(trim(short_description), ''), v_short),
           story_origin      = coalesce(nullif(trim(story_origin), ''), v_story),
           story_present     = coalesce(nullif(trim(story_present), ''), v_present),
           story_future      = coalesce(nullif(trim(story_future), ''), v_future)
     where id = v_amb;
  else
    insert into public.ambassadors (profile_id, brand_name, municipality_id, short_description, story_origin, story_present, story_future,
                                    instagram, facebook, website, whatsapp, status)
    values (p_user, v_brand, v_muni, v_short, v_story, v_present, v_future,
            nullif(trim(p_data ->> 'instagram'), ''), nullif(trim(p_data ->> 'facebook'), ''), nullif(trim(p_data ->> 'website'), ''),
            case when p_data ->> 'public_whatsapp' = 'true' then v_phone end, 'activo')
    returning id into v_amb;
    insert into public.ambassador_private (ambassador_id, id_type, id_number, legal_name, email, phone)
    values (v_amb, case when v_id_num is not null then v_id_type end, v_id_num, v_name, v_email, v_phone);
  end if;

  update public.profiles
     set role = 'embajador',
         full_name = coalesce(nullif(trim(full_name), ''), v_name),
         phone = coalesce(nullif(trim(phone), ''), v_phone),
         data_policy_accepted_at = coalesce(data_policy_accepted_at, p_accepted_at)
   where id = p_user;

  insert into public.terms_acceptances (user_id, terms_version, role, accepted_at, user_agent)
  values (p_user, public.current_terms_version(), 'embajador', p_accepted_at, left(p_data ->> 'user_agent', 400))
  on conflict (user_id, terms_version) do nothing;

  -- Historial. Una solicitud antigua sin responder con este correo queda resuelta.
  insert into public.ambassador_applications
    (name, email, phone, brand_name, municipality_id, category_id, description, status, data_policy_accepted_at, reviewed_at, ambassador_id)
  values (v_name, v_email, v_phone, v_brand, v_muni, v_cat, coalesce(v_story, v_short), 'aprobada', p_accepted_at, now(), v_amb)
  returning id into v_app;
  update public.ambassador_applications
     set status = 'aprobada', ambassador_id = v_amb, reviewed_at = now()
   where lower(email::text) = lower(v_email) and status in ('nueva', 'en_revision');

  insert into public.email_outbox (kind, to_email, ref_id, dedupe_key)
  values ('embajador_bienvenida', v_email, v_app, 'embajador_bienvenida:' || p_user)
  on conflict (dedupe_key) do nothing;
  v_admin := public.admin_notify_email();
  if v_admin is not null then
    insert into public.email_outbox (kind, to_email, ref_id, dedupe_key)
    values ('embajador_admin', v_admin, v_app, 'embajador_admin:' || p_user)
    on conflict (dedupe_key) do nothing;
  end if;

  perform set_config('app.trusted', v_prev, true);
  return v_amb;
end $$;
revoke execute on function public.create_ambassador_for(uuid, jsonb, timestamptz) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- Camino 1 · Con sesión iniciada
-- ---------------------------------------------------------------------
create or replace function public.become_ambassador(p_data jsonb)
returns uuid language plpgsql security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'Inicia sesión para crear tu cuenta de embajador.' using errcode = '42501';
  end if;
  return public.create_ambassador_for(auth.uid(), p_data, now());
end $$;
revoke execute on function public.become_ambassador(jsonb) from public, anon;
grant execute on function public.become_ambassador(jsonb) to authenticated;

-- ---------------------------------------------------------------------
-- Camino 2 · Cuenta nueva: los datos esperan a que se confirme el correo
-- ---------------------------------------------------------------------
create table public.ambassador_signups (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  data       jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.ambassador_signups enable row level security;   -- sin políticas: solo la base
revoke all on public.ambassador_signups from anon, authenticated;

-- Pasa los datos de los metadatos a la tabla: los metadatos viajan en el token
-- de la sesión y ahí no deben ir ni la historia ni el documento.
create or replace function public.stash_ambassador_signup()
returns trigger language plpgsql security definer
set search_path = ''
as $$
begin
  if jsonb_typeof(new.raw_user_meta_data -> 'ambassador') is distinct from 'object' then return new; end if;
  begin
    insert into public.ambassador_signups (user_id, data) values (new.id, new.raw_user_meta_data -> 'ambassador');
    update auth.users set raw_user_meta_data = raw_user_meta_data - 'ambassador' where id = new.id;
  exception when others then
    raise warning 'stash_ambassador_signup: %', sqlerrm;
  end;
  return new;
end $$;

-- Nunca bloquea la confirmación: si algo falla, la persona entra como cliente y
-- completa el registro en /quiero-ser-embajador.
create or replace function public.finish_ambassador_signup()
returns trigger language plpgsql security definer
set search_path = ''
as $$
declare
  v public.ambassador_signups%rowtype;
begin
  if new.email_confirmed_at is null then return new; end if;
  if tg_op = 'UPDATE' and old.email_confirmed_at is not null then return new; end if;
  select * into v from public.ambassador_signups where user_id = new.id;
  if not found then return new; end if;
  begin
    perform public.create_ambassador_for(new.id, v.data, v.created_at);
  exception when others then
    raise warning 'finish_ambassador_signup: %', sqlerrm;
  end;
  delete from public.ambassador_signups where user_id = new.id;
  begin
    -- Supabase Auth también copia los metadatos del registro en la identidad.
    update auth.identities set identity_data = identity_data - 'ambassador'
     where user_id = new.id and identity_data ? 'ambassador';
  exception when others then
    raise warning 'finish_ambassador_signup (identidad): %', sqlerrm;
  end;
  return new;
end $$;

-- Quien se registra como embajador recibe la bienvenida de embajador, no la de comprador.
create or replace function public.enqueue_welcome_email()
returns trigger language plpgsql security definer
set search_path = ''
as $$
begin
  if new.email is null or new.email_confirmed_at is null then return new; end if;
  if tg_op = 'UPDATE' and old.email_confirmed_at is not null then return new; end if;
  begin
    if exists (select 1 from public.ambassador_signups where user_id = new.id) then return new; end if;
    insert into public.email_outbox (kind, to_email, ref_id, dedupe_key)
    values ('bienvenida', new.email, new.id, 'bienvenida:' || new.id)
    on conflict (dedupe_key) do nothing;
  exception when others then
    raise warning 'enqueue_welcome_email: %', sqlerrm;
  end;
  return new;
end $$;

-- Los triggers corren en orden alfabético: el perfil (on_auth_user_created) va antes que estos.
drop trigger if exists on_auth_user_embajador_1 on auth.users;
create trigger on_auth_user_embajador_1 after insert on auth.users
  for each row execute function public.stash_ambassador_signup();
drop trigger if exists on_auth_user_embajador_2 on auth.users;
create trigger on_auth_user_embajador_2 after insert or update of email_confirmed_at on auth.users
  for each row execute function public.finish_ambassador_signup();

-- ---------------------------------------------------------------------
-- ¿Este correo ya tiene cuenta? Para ofrecer asociarla desde el formulario.
-- Limitada por IP para que no sirva para averiguar correos en masa. Devuelve
-- null al pasar el límite (el registro lo detecta igual al enviarse).
-- ---------------------------------------------------------------------
create table public.email_check_log (
  ip         text not null,
  created_at timestamptz not null default now()
);
create index email_check_log_idx on public.email_check_log (ip, created_at);
alter table public.email_check_log enable row level security;
revoke all on public.email_check_log from anon, authenticated;

create or replace function public.email_has_account(p_email text)
returns boolean language plpgsql security definer
set search_path = ''
as $$
declare
  v_headers json := nullif(current_setting('request.headers', true), '')::json;
  v_ip text := coalesce(v_headers ->> 'cf-connecting-ip', trim(split_part(v_headers ->> 'x-forwarded-for', ',', 1)), 'sin-ip');
begin
  delete from public.email_check_log where created_at < now() - interval '1 hour';
  if (select count(*) from public.email_check_log where ip = v_ip) >= 20 then return null; end if;
  insert into public.email_check_log (ip) values (v_ip);
  return exists (
    select 1 from public.profiles p join auth.users u on u.id = p.id
    where lower(p.email::text) = lower(trim(p_email)) and u.email_confirmed_at is not null);
end $$;
revoke execute on function public.email_has_account(text) from public;
grant execute on function public.email_has_account(text) to anon, authenticated;
