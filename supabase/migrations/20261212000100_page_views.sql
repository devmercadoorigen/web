-- =====================================================================
--  Visitas a la tienda (analítica propia, sin cookies)
--  · page_views: una fila por página vista de la tienda (no del panel ni
--    del admin). El visitante es el id aleatorio del navegador (mo-sid),
--    el mismo de las recomendaciones; sin nombre, correo ni IP.
--  · track_page_view(): único camino de escritura, validado y con freno.
--    Las visitas de administradores no se cuentan.
--  · admin_traffic(): resumen para el admin (visitantes, páginas vistas,
--    fuentes, dispositivos, conversión).
--  · Conservación: 365 días (Ley 1581: finalidad y plazo).
-- =====================================================================

create table if not exists public.page_views (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  session_id text not null check (session_id ~ '^[A-Za-z0-9-]{8,64}$'),
  user_id uuid references auth.users(id) on delete set null,
  path text not null check (char_length(path) between 1 and 300),
  referrer_host text check (char_length(referrer_host) <= 120),
  utm_source text check (char_length(utm_source) <= 80),
  utm_medium text check (char_length(utm_medium) <= 80),
  utm_campaign text check (char_length(utm_campaign) <= 120),
  device text not null default 'escritorio' check (device in ('movil', 'tablet', 'escritorio')),
  landing boolean not null default false
);

create index if not exists page_views_created_idx on public.page_views (created_at);
create index if not exists page_views_session_idx on public.page_views (session_id, created_at);

alter table public.page_views enable row level security;
drop policy if exists "admin: leer" on public.page_views;
create policy "admin: leer" on public.page_views for select to authenticated using (public.is_admin());
revoke insert, update, delete on public.page_views from anon, authenticated;

-- ---------------------------------------------------------------------
-- Registro. p_landing = primera página de la visita (pestaña nueva o
-- regreso después de 30 min); ahí se guardan referente y UTM.
-- ---------------------------------------------------------------------
create or replace function public.track_page_view(
  p_session_id text, p_path text, p_referrer text default null,
  p_utm jsonb default '{}'::jsonb, p_device text default null, p_landing boolean default false)
returns boolean language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_sid text := case when p_session_id ~ '^[A-Za-z0-9-]{8,64}$' then p_session_id end;
  v_path text := left(split_part(split_part(coalesce(p_path, ''), '?', 1), '#', 1), 300);
  v_ref text := lower(left(nullif(trim(p_referrer), ''), 120));
  v_utm jsonb := case when jsonb_typeof(p_utm) = 'object' then p_utm else '{}'::jsonb end;
begin
  if v_sid is null or v_path !~ '^/' then return false; end if;
  -- Ni el admin ni el panel cuentan como visitas de la tienda.
  if v_path ~ '^/(admin|panel|remision)(/|$)' then return false; end if;
  if v_uid is not null and public.is_admin() then return false; end if;
  -- Freno: máximo 200 páginas por hora por visitante; la misma página
  -- seguida en menos de 5 s (recargas, StrictMode) cuenta una vez.
  if (select count(*) from public.page_views
      where session_id = v_sid and created_at > now() - interval '1 hour') >= 200 then
    return false;
  end if;
  if exists (select 1 from public.page_views
             where session_id = v_sid and path = v_path and created_at > now() - interval '5 seconds') then
    return false;
  end if;

  insert into public.page_views (session_id, user_id, path, referrer_host, utm_source, utm_medium, utm_campaign, device, landing)
  values (
    v_sid, v_uid, v_path,
    case when coalesce(p_landing, false) and v_ref ~ '^[a-z0-9.-]+$' then v_ref end,
    case when coalesce(p_landing, false) then lower(left(nullif(trim(v_utm ->> 'source'), ''), 80)) end,
    case when coalesce(p_landing, false) then lower(left(nullif(trim(v_utm ->> 'medium'), ''), 80)) end,
    case when coalesce(p_landing, false) then left(nullif(trim(v_utm ->> 'campaign'), ''), 120) end,
    case when p_device in ('movil', 'tablet', 'escritorio') then p_device else 'escritorio' end,
    coalesce(p_landing, false));
  return true;
end $$;

revoke execute on function public.track_page_view(text, text, text, jsonb, text, boolean) from public;
grant execute on function public.track_page_view(text, text, text, jsonb, text, boolean) to anon, authenticated;

-- ---------------------------------------------------------------------
-- Resumen para el admin (hora de Colombia).
--  visitantes = navegadores distintos · visitas = páginas de entrada
--  (landing) · páginas vistas = todas las filas.
-- ---------------------------------------------------------------------
create or replace function public.admin_traffic(p_days integer default 30)
returns jsonb language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_days integer := least(greatest(coalesce(p_days, 30), 7), 90);
  v_today timestamptz := date_trunc('day', now() at time zone 'America/Bogota') at time zone 'America/Bogota';
  v_week timestamptz := date_trunc('week', now() at time zone 'America/Bogota') at time zone 'America/Bogota';
  v_month timestamptz := date_trunc('month', now() at time zone 'America/Bogota') at time zone 'America/Bogota';
  v_from timestamptz;
  v_env text := public.payment_mode();
  r jsonb;
begin
  if not public.is_admin() then
    raise exception 'Solo administradores' using errcode = '42501';
  end if;
  v_from := v_today - make_interval(days => v_days - 1);

  with pv as (select * from public.page_views where created_at >= least(v_from, v_month)),
  period as (select * from pv where created_at >= v_from),
  -- Fuente de cada visita: UTM > sitio que la refirió > directo.
  sources as (
    select case
             when utm_source is not null then utm_source
             when referrer_host is null then 'directo'
             when referrer_host ~ '(^|\.)(google)\.' then 'google'
             when referrer_host ~ '(^|\.)(facebook\.com|fb\.com|fb\.me|m\.facebook\.com|l\.facebook\.com)$' then 'facebook'
             when referrer_host ~ '(^|\.)(instagram\.com|l\.instagram\.com)$' then 'instagram'
             when referrer_host ~ '(^|\.)(whatsapp\.com|wa\.me)$' then 'whatsapp'
             when referrer_host ~ '(^|\.)(tiktok\.com)$' then 'tiktok'
             when referrer_host ~ '(^|\.)(bing\.com|duckduckgo\.com|yahoo\.com)$' then 'otros buscadores'
             else regexp_replace(referrer_host, '^www\.', '')
           end as source, session_id
    from period where landing
  ),
  days as (
    select generate_series(v_from at time zone 'America/Bogota', v_today at time zone 'America/Bogota', interval '1 day')::date as day
  ),
  orders_paid as (
    select count(*) as n from public.orders o
    where o.paid_at >= v_from and o.environment = v_env
  )
  select jsonb_build_object(
    'days', v_days,
    'today', (select jsonb_build_object('visitors', count(distinct session_id), 'views', count(*)) from pv where created_at >= v_today),
    'week', (select jsonb_build_object('visitors', count(distinct session_id), 'views', count(*)) from pv where created_at >= v_week),
    'month', (select jsonb_build_object('visitors', count(distinct session_id), 'views', count(*)) from pv where created_at >= v_month),
    'period', (select jsonb_build_object(
        'visitors', count(distinct session_id),
        'visits', count(*) filter (where landing),
        'views', count(*),
        'orders', (select n from orders_paid))
      from period),
    'series', (select coalesce(jsonb_agg(jsonb_build_object('day', d.day, 'visitors', coalesce(x.visitors, 0), 'views', coalesce(x.views, 0)) order by d.day), '[]'::jsonb)
      from days d
      left join (select (created_at at time zone 'America/Bogota')::date as day, count(distinct session_id) as visitors, count(*) as views
                 from period group by 1) x on x.day = d.day),
    'top_pages', (select coalesce(jsonb_agg(t order by t.views desc), '[]'::jsonb) from (
        select path as name, count(*) as views, count(distinct session_id) as visitors
        from period group by path order by count(*) desc limit 10) t),
    'sources', (select coalesce(jsonb_agg(t order by t.visits desc), '[]'::jsonb) from (
        select source as name, count(*) as visits from sources group by source order by count(*) desc limit 8) t),
    'devices', (select coalesce(jsonb_agg(t order by t.visitors desc), '[]'::jsonb) from (
        select device as name, count(distinct session_id) as visitors from period group by device) t)
  ) into r;
  return r;
end $$;

revoke execute on function public.admin_traffic(integer) from public, anon;
grant execute on function public.admin_traffic(integer) to authenticated;

-- ---------------------------------------------------------------------
-- Conservación: las visitas se borran a los 365 días.
-- ---------------------------------------------------------------------
create or replace function public.purge_old_page_views()
returns void language sql security definer
set search_path = ''
as $$
  delete from public.page_views where created_at < now() - interval '365 days'
$$;
revoke execute on function public.purge_old_page_views() from public, anon, authenticated;

select cron.unschedule('mo-purge-page-views') where exists (select 1 from cron.job where jobname = 'mo-purge-page-views');
select cron.schedule('mo-purge-page-views', '40 3 * * *', 'select public.purge_old_page_views()');
