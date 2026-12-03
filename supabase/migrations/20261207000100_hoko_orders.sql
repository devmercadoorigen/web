-- =====================================================================
-- Mercado Origen · Despacho desde la bodega de Hoko
--
--  Cuando un pedido se paga, sus productos con inventario en Hoko
--  (products.inventory_source = 'hoko') se despachan desde allá:
--   1. Trigger: las líneas Hoko quedan con fulfillment = 'hoko' y "en bodega"
--      (el embajador no las alista) y se encola una fila en hoko_orders.
--   2. La Edge Function hoko-orders (pg_cron cada minuto) cotiza con los
--      stock_id reales, crea la orden en Hoko (pago crédito: el cliente ya pagó
--      en Wompi; el flete sale de la wallet de Hoko) y pide la guía.
--   3. El webhook de Hoko «Reportar actualización de la guía» (y una consulta
--      de respaldo cada 30 min) actualiza la guía. Si TODO el pedido sale de
--      Hoko, el pedido avanza solo: preparando -> enviado -> entregado.
--      En pedidos mixtos solo se registra la guía y el admin decide.
--  Los pedidos de prueba (Wompi sandbox) se encolan como 'prueba': no se
--  manda nada a Hoko.
-- =====================================================================

alter table public.order_items
  add column if not exists fulfillment text not null default 'embajador' check (fulfillment in ('embajador', 'hoko'));

create table public.hoko_orders (
  id               uuid primary key default gen_random_uuid(),
  order_id         uuid not null unique references public.orders (id) on delete cascade,
  status           text not null default 'pendiente'
                   check (status in ('pendiente', 'creada', 'guia_solicitada', 'con_guia', 'finalizada', 'error', 'cancelada', 'prueba')),
  hoko_order_id    integer unique,
  courier_id       integer,
  courier_name     text,
  freight          integer,
  guide_id         integer,
  guide_number     text,
  guide_state      integer,
  guide_state_name text,
  request          jsonb,                 -- lo que se envió a Hoko (para revisar errores)
  last_error       text,
  attempts         integer not null default 0,
  next_attempt_at  timestamptz not null default now(),
  cancel_requested boolean not null default false,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index hoko_orders_due_idx on public.hoko_orders (next_attempt_at)
  where status in ('pendiente', 'creada', 'guia_solicitada', 'con_guia') or cancel_requested;
create trigger hoko_orders_updated before update on public.hoko_orders
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------
-- Encolar al pagar / pedir cancelación al cancelar
-- ---------------------------------------------------------------------
create or replace function public.hoko_order_on_status()
returns trigger language plpgsql security definer
set search_path = ''
as $$
declare v_ids uuid[];
begin
  if new.status = 'pagado' and old.status = 'pendiente_pago' then
    select array_agg(oi.id) into v_ids
    from public.order_items oi
    join public.products p on p.id = oi.product_id
    where oi.order_id = new.id and p.inventory_source = 'hoko';
    if v_ids is null then return null; end if;

    update public.order_items
       set fulfillment = 'hoko', item_status = 'recibido_en_bodega',
           ready_at = coalesce(ready_at, now()), received_at = coalesce(received_at, now())
     where id = any(v_ids);
    insert into public.hoko_orders (order_id, status)
    values (new.id, case when new.environment = 'production' then 'pendiente' else 'prueba' end)
    on conflict (order_id) do nothing;

  elsif new.status in ('cancelado', 'reembolsado') and old.status is distinct from new.status then
    update public.hoko_orders set status = 'cancelada'
     where order_id = new.id and hoko_order_id is null and status in ('pendiente', 'prueba', 'error');
    update public.hoko_orders set cancel_requested = true, next_attempt_at = now()
     where order_id = new.id and hoko_order_id is not null and status not in ('cancelada', 'finalizada');
  end if;
  return null;
end $$;

drop trigger if exists orders_hoko on public.orders;
create trigger orders_hoko after update of status on public.orders
  for each row execute function public.hoko_order_on_status();

-- ---------------------------------------------------------------------
-- Estado de la guía -> estado del pedido (lo llama la Edge Function)
--   GuideState de Hoko: 0 cancelada, 1 activa, 2 despachada, 3 entregada,
--   4 siniestro, 5 generada, 6 novedad, 7 reparto, 8 bodega, 9 tránsito,
--   10 reclamar oficina, 11 devolución, 12 siniestro EC, 13 en proceso,
--   15 espera ruta, 17 pagado, 18 error por saldo, 19 tránsito devolución,
--   20 devolución cobrado. Un estado desconocido se trata como "en tránsito".
-- ---------------------------------------------------------------------
create or replace function public.hoko_order_apply_guide(
  p_id uuid, p_guide_id integer, p_number text, p_state integer, p_state_name text, p_courier text)
returns void language plpgsql security definer
set search_path = ''
as $$
declare
  h public.hoko_orders;
  o public.orders;
  v_all_hoko boolean;
  v_final boolean := p_state in (0, 3, 4, 11, 12, 17, 20);
  v_problem text;
begin
  select * into h from public.hoko_orders where id = p_id for update;
  if not found then return; end if;
  select * into o from public.orders where id = h.order_id for update;

  update public.hoko_orders set
    guide_id = coalesce(p_guide_id, guide_id),
    guide_number = coalesce(nullif(p_number, ''), guide_number),
    guide_state = p_state,
    guide_state_name = p_state_name,
    courier_name = coalesce(nullif(p_courier, ''), courier_name),
    status = case when v_final then 'finalizada' when status = 'cancelada' then status else 'con_guia' end,
    last_error = case when p_state = 18 then 'Error por saldo: recarga la wallet de Hoko y reintenta.' else null end,
    attempts = 0,
    next_attempt_at = now() + interval '30 minutes'
  where id = p_id;

  if p_state is null or o.status in ('cancelado', 'reembolsado') then return; end if;

  v_all_hoko := not exists (select 1 from public.order_items where order_id = o.id and fulfillment <> 'hoko');

  v_problem := case p_state
    when 0  then 'Hoko canceló la guía'
    when 4  then 'Siniestro reportado por la transportadora'
    when 12 then 'Siniestro reportado por la transportadora'
    when 6  then 'Novedad en la entrega (ver Gestionar Novedades en Hoko)'
    when 11 then 'El envío está en devolución'
    when 19 then 'El envío está en devolución'
    when 20 then 'El envío fue devuelto'
    when 18 then 'Hoko no generó la guía por falta de saldo en la wallet'
    else null end;
  if v_problem is not null then
    update public.orders set needs_review = true,
           review_reason = concat_ws(' · ', 'Hoko: ' || v_problem, 'guía ' || nullif(p_number, ''))
     where id = o.id;
  end if;

  if not v_all_hoko then return; end if;   -- pedido mixto: decide el admin

  -- Datos de envío visibles para el cliente (también los usa el correo de "enviado")
  if nullif(p_number, '') is not null then
    update public.orders set tracking_code = p_number, carrier = coalesce(nullif(p_courier, ''), carrier)
     where id = o.id and tracking_code is distinct from p_number;
  end if;

  if p_state in (3, 17) then
    perform set_config('app.status_note', 'La transportadora entregó tu pedido', true);
    update public.orders set status = 'entregado' where id = o.id and status in ('pagado', 'preparando', 'consolidado', 'enviado');
  elsif p_state in (2, 6, 7, 8, 9, 10, 13, 15) or p_state > 20 then
    perform set_config('app.status_note', 'Tu pedido salió de la bodega con la transportadora', true);
    update public.orders set status = 'enviado' where id = o.id and status in ('pagado', 'preparando', 'consolidado');
  elsif p_state in (1, 5) then
    perform set_config('app.status_note', 'Estamos empacando tu pedido', true);
    update public.orders set status = 'preparando' where id = o.id and status = 'pagado';
  end if;
  perform set_config('app.status_note', '', true);
end $$;

-- Al crear la orden en Hoko (sin guía aún): el pedido pasa a "preparando".
create or replace function public.hoko_order_created(p_id uuid)
returns void language plpgsql security definer
set search_path = ''
as $$
declare v_order uuid;
begin
  select order_id into v_order from public.hoko_orders where id = p_id;
  if not exists (select 1 from public.order_items where order_id = v_order and fulfillment <> 'hoko') then
    perform set_config('app.status_note', 'Estamos empacando tu pedido', true);
    update public.orders set status = 'preparando' where id = v_order and status = 'pagado';
    perform set_config('app.status_note', '', true);
  end if;
end $$;

-- Reintentar desde el admin (después de recargar la wallet, corregir la ciudad, etc.)
create or replace function public.admin_hoko_order_retry(p_id uuid)
returns void language plpgsql security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then
    raise exception 'Solo administradores.' using errcode = '42501';
  end if;
  update public.hoko_orders
     set status = case
           when hoko_order_id is null then 'pendiente'
           when guide_number is null then 'creada'
           else 'con_guia' end,
         attempts = 0, next_attempt_at = now(), last_error = null
   where id = p_id and status in ('error', 'pendiente', 'creada', 'guia_solicitada', 'con_guia');
  if not found then
    raise exception 'Este despacho ya no se puede reintentar.' using errcode = 'P0001';
  end if;
  perform public.write_audit('hoko_order_retry', 'hoko_orders', p_id::text, '{}'::jsonb);
end $$;

-- Un pedido de prueba se puede mandar a Hoko a mano (para probar la integración de punta a punta).
create or replace function public.admin_hoko_order_send_test(p_id uuid)
returns void language plpgsql security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then
    raise exception 'Solo administradores.' using errcode = '42501';
  end if;
  update public.hoko_orders set status = 'pendiente', attempts = 0, next_attempt_at = now()
   where id = p_id and status = 'prueba';
  if not found then
    raise exception 'Solo se puede enviar un despacho marcado como prueba.' using errcode = 'P0001';
  end if;
  perform public.write_audit('hoko_order_send_test', 'hoko_orders', p_id::text, '{}'::jsonb);
end $$;

-- ---------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------
alter table public.hoko_orders enable row level security;
create policy "admin: todo" on public.hoko_orders for all to authenticated using (public.is_admin()) with check (public.is_admin());
grant select on public.hoko_orders to authenticated;
revoke insert, update, delete, truncate on public.hoko_orders from anon, authenticated;
grant select, insert, update, delete on public.hoko_orders to service_role;

revoke execute on function public.hoko_order_apply_guide(uuid, integer, text, integer, text, text), public.hoko_order_created(uuid)
  from public, anon, authenticated;
grant execute on function public.hoko_order_apply_guide(uuid, integer, text, integer, text, text), public.hoko_order_created(uuid) to service_role;
revoke execute on function public.admin_hoko_order_retry(uuid), public.admin_hoko_order_send_test(uuid) from public, anon;
grant execute on function public.admin_hoko_order_retry(uuid), public.admin_hoko_order_send_test(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- Despertador cada minuto (solo si hay algo pendiente)
-- ---------------------------------------------------------------------
create or replace function public.kick_hoko_orders()
returns void language plpgsql security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
begin
  if not exists (select 1 from public.hoko_orders
                 where next_attempt_at <= now()
                   and (status in ('pendiente', 'creada', 'guia_solicitada', 'con_guia') or cancel_requested)) then
    return;
  end if;
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'mo_functions_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'mo_cron_secret';
  if v_url is null or v_secret is null then return; end if;
  perform net.http_post(
    url := rtrim(v_url, '/') || '/hoko-orders',
    headers := jsonb_build_object('Authorization', 'Bearer ' || v_secret, 'Content-Type', 'application/json'),
    body := '{"action":"process"}'::jsonb);
end $$;
revoke execute on function public.kick_hoko_orders() from public, anon, authenticated;

select cron.schedule('mo-hoko-orders', '* * * * *', 'select public.kick_hoko_orders()');
