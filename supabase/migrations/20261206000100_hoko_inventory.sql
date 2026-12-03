-- =====================================================================
-- Mercado Origen · Inventario en la bodega de Hoko
--
--  Flujo:
--   1. El embajador crea su producto y pide "Enviar unidades a Hoko".
--      La Edge Function hoko-inventory crea el producto en Hoko con stock 0
--      (hoko_items guarda el product_id y el stock_id de Hoko) y una remisión
--      (hoko_inbounds) con la cantidad que va a mandar. La remisión se imprime:
--      es la hoja que acompaña la mercancía.
--   2. "Por enviar" -> el embajador marca "Ya lo envié" -> "En revisión de Hoko".
--   3. Hoko cuenta la mercancía y sube el stock en su plataforma. La sincronización
--      (pg_cron cada 20 min, o el botón "Actualizar") lee el stock en Hoko y aplica
--      SOLO los aumentos: esas unidades pasan al stock de la tienda y se asignan a
--      las remisiones abiertas (la más antigua primero).
--   4. Si Hoko registró una cantidad distinta, se crea una alerta automática.
--      Las novedades que Hoko reporta por fuera (producto equivocado, dañado, etc.)
--      las registra Mercado Origen como alertas; el embajador las ve en su panel.
--
--  Los productos con inventory_source = 'hoko' no permiten que el embajador
--  edite el stock: solo sube cuando Hoko recibe la mercancía, y baja con las ventas.
--  Los productos que ya existían quedan en 'propio' (sin cambios) hasta que el
--  admin los pase a Hoko.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Productos: origen del inventario y medidas de una unidad empacada
-- ---------------------------------------------------------------------
alter table public.products
  add column if not exists inventory_source text not null default 'propio' check (inventory_source in ('propio', 'hoko')),
  add column if not exists length_cm numeric(6, 1) check (length_cm is null or length_cm > 0),
  add column if not exists width_cm  numeric(6, 1) check (width_cm is null or width_cm > 0),
  add column if not exists height_cm numeric(6, 1) check (height_cm is null or height_cm > 0);
-- Los existentes quedan en 'propio'; los nuevos nacen en 'hoko'.
alter table public.products alter column inventory_source set default 'hoko';

-- Un cambio hecho directamente desde el navegador (PostgREST corre como
-- authenticated); las funciones security definer (pagos, cancelaciones,
-- sincronización) corren como su dueño y no pasan por aquí.
create or replace function public.is_client_write()
returns boolean language sql stable
set search_path = ''
as $$ select current_user in ('authenticated', 'anon') and not public.is_admin() $$;

create or replace function public.products_inventory_guard()
returns trigger language plpgsql
set search_path = ''
as $$
begin
  if not public.is_client_write() then return new; end if;
  if tg_op = 'INSERT' then
    new.inventory_source := 'hoko';   -- todo producto nuevo de un embajador va a Hoko
    new.stock := 0;
    return new;
  end if;
  if new.inventory_source is distinct from old.inventory_source then
    raise exception 'Solo Mercado Origen puede cambiar dónde se maneja el inventario.' using errcode = '42501';
  end if;
  if new.inventory_source = 'hoko' and new.stock is distinct from old.stock then
    raise exception 'El stock de este producto lo actualiza Hoko cuando recibe la mercancía.' using errcode = '42501';
  end if;
  return new;
end $$;

drop trigger if exists products_inventory_guard on public.products;
create trigger products_inventory_guard before insert or update on public.products
  for each row execute function public.products_inventory_guard();

create or replace function public.variants_inventory_guard()
returns trigger language plpgsql
set search_path = ''
as $$
begin
  if not public.is_client_write() then return new; end if;
  if not exists (select 1 from public.products p where p.id = new.product_id and p.inventory_source = 'hoko') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.stock := 0;
  elsif new.stock is distinct from old.stock then
    raise exception 'El stock de esta variante lo actualiza Hoko cuando recibe la mercancía.' using errcode = '42501';
  end if;
  return new;
end $$;

drop trigger if exists variants_inventory_guard on public.product_variants;
create trigger variants_inventory_guard before insert or update on public.product_variants
  for each row execute function public.variants_inventory_guard();

-- ---------------------------------------------------------------------
-- hoko_items: un producto (o una variante) de Mercado Origen = un producto en Hoko
-- ---------------------------------------------------------------------
create table public.hoko_items (
  id              uuid primary key default gen_random_uuid(),
  product_id      uuid not null references public.products (id) on delete cascade,
  variant_id      uuid references public.product_variants (id) on delete cascade,
  hoko_product_id integer not null unique,
  hoko_stock_id   integer,
  hoko_reference  text not null,
  last_amount     integer not null default 0,     -- último stock leído en Hoko
  synced_at       timestamptz,
  created_at      timestamptz not null default now(),
  unique nulls not distinct (product_id, variant_id)
);

-- ---------------------------------------------------------------------
-- hoko_inbounds: remisiones (envíos del embajador a la bodega de Hoko)
-- ---------------------------------------------------------------------
create table public.hoko_inbounds (
  id            uuid primary key default gen_random_uuid(),
  code          text not null unique,                       -- REM-EM0004-00001 (lo asigna la base)
  ambassador_id uuid not null references public.ambassadors (id) on delete restrict,
  product_id    uuid not null references public.products (id) on delete restrict,
  variant_id    uuid references public.product_variants (id) on delete set null,
  hoko_item_id  uuid not null references public.hoko_items (id) on delete restrict,
  quantity      integer not null check (quantity between 1 and 100000),
  received_qty  integer not null default 0 check (received_qty >= 0),
  boxes         smallint not null default 1 check (boxes between 1 and 50),
  status        text not null default 'por_enviar'
                check (status in ('por_enviar', 'en_revision', 'recibido', 'con_novedad', 'cancelado')),
  notes         text check (char_length(notes) <= 500),
  tracking      text check (char_length(tracking) <= 120),  -- transportadora y guía con que lo mandó
  snapshot      jsonb not null default '{}'::jsonb,         -- producto, remitente y bodega al crearla (para la hoja)
  created_by    uuid references public.profiles (id) on delete set null,
  sent_at       timestamptz,
  received_at   timestamptz,
  cancelled_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index hoko_inbounds_amb_idx on public.hoko_inbounds (ambassador_id, created_at desc);
create index hoko_inbounds_open_idx on public.hoko_inbounds (hoko_item_id, created_at) where status not in ('recibido', 'cancelado');
create index hoko_inbounds_status_idx on public.hoko_inbounds (status, created_at desc);
create trigger hoko_inbounds_updated before update on public.hoko_inbounds
  for each row execute function public.set_updated_at();

create or replace function public.hoko_inbounds_code()
returns trigger language plpgsql security definer
set search_path = ''
as $$
declare v_amb text;
begin
  select code into v_amb from public.ambassadors where id = new.ambassador_id;
  new.code := 'REM-' || v_amb || '-' || lpad(public.next_counter('HOKO_INBOUND:' || v_amb)::text, 5, '0');
  return new;
end $$;
create trigger hoko_inbounds_code before insert on public.hoko_inbounds
  for each row execute function public.hoko_inbounds_code();

-- ---------------------------------------------------------------------
-- Alertas de una remisión: automáticas (sistema) o reportadas por Hoko
-- ---------------------------------------------------------------------
create table public.hoko_inbound_alerts (
  id            uuid primary key default gen_random_uuid(),
  inbound_id    uuid not null references public.hoko_inbounds (id) on delete cascade,
  kind          text not null check (kind in ('cantidad_diferente', 'producto_incorrecto', 'producto_danado', 'empaque_etiqueta', 'no_llego', 'otro')),
  message       text not null check (char_length(message) between 3 and 1000),
  source        text not null default 'hoko' check (source in ('sistema', 'hoko')),
  created_by    uuid references public.profiles (id) on delete set null,
  created_at    timestamptz not null default now(),
  resolved_at   timestamptz,
  resolved_note text check (char_length(resolved_note) <= 500)
);
create index hoko_inbound_alerts_inbound_idx on public.hoko_inbound_alerts (inbound_id, created_at desc);
create index hoko_inbound_alerts_open_idx on public.hoko_inbound_alerts (inbound_id) where resolved_at is null;

-- Estado de la remisión según lo recibido y las alertas abiertas.
create or replace function public.hoko_inbound_refresh(p_id uuid)
returns void language plpgsql security definer
set search_path = ''
as $$
declare
  r public.hoko_inbounds;
  v_open boolean;
  v_next text;
begin
  select * into r from public.hoko_inbounds where id = p_id for update;
  if not found or r.status = 'cancelado' then return; end if;

  -- Alerta automática de cantidad: se crea, se actualiza o se cierra sola.
  if r.received_qty > 0 and r.received_qty <> r.quantity then
    update public.hoko_inbound_alerts
       set message = case when r.received_qty < r.quantity
             then format('Hoko registró %s de %s unidades. Si enviaste todas, escríbenos: puede que falte contar una caja.', r.received_qty, r.quantity)
             else format('Hoko registró %s unidades y la remisión decía %s.', r.received_qty, r.quantity) end
     where inbound_id = p_id and source = 'sistema' and kind = 'cantidad_diferente' and resolved_at is null;
    if not found then
      insert into public.hoko_inbound_alerts (inbound_id, kind, source, message)
      values (p_id, 'cantidad_diferente', 'sistema',
        case when r.received_qty < r.quantity
          then format('Hoko registró %s de %s unidades. Si enviaste todas, escríbenos: puede que falte contar una caja.', r.received_qty, r.quantity)
          else format('Hoko registró %s unidades y la remisión decía %s.', r.received_qty, r.quantity) end);
    end if;
  elsif r.received_qty = r.quantity then
    update public.hoko_inbound_alerts set resolved_at = now(), resolved_note = 'Hoko completó la cantidad.'
     where inbound_id = p_id and source = 'sistema' and kind = 'cantidad_diferente' and resolved_at is null;
  end if;

  v_open := exists (select 1 from public.hoko_inbound_alerts where inbound_id = p_id and resolved_at is null);
  v_next := case
    when v_open then 'con_novedad'
    when r.received_qty >= r.quantity then 'recibido'
    when r.sent_at is not null then 'en_revision'
    else 'por_enviar' end;

  update public.hoko_inbounds
     set status = v_next,
         received_at = case when r.received_qty > 0 then coalesce(r.received_at, now()) else r.received_at end
   where id = p_id;
end $$;

-- ---------------------------------------------------------------------
-- Sincronización: aplica el stock leído en Hoko.
--   p_rows = [{"hoko_product_id": 123, "amount": 40}, ...]
--   Solo los productos que vengan en p_rows se tocan; quien llama manda 0 para
--   los que Hoko ya no lista con stock.
-- ---------------------------------------------------------------------
create or replace function public.hoko_apply_amounts(p_rows jsonb)
returns jsonb language plpgsql security definer
set search_path = ''
as $$
declare
  it record;
  inb record;
  v_amount integer;
  v_delta integer;
  v_left integer;
  v_take integer;
  v_last uuid;
  v_received integer := 0;
  v_unassigned integer := 0;
  v_touched uuid[] := '{}';
begin
  for it in
    select i.*, (x ->> 'amount')::int as amount
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) x
    join public.hoko_items i on i.hoko_product_id = (x ->> 'hoko_product_id')::int
    for update of i
  loop
    v_amount := greatest(coalesce(it.amount, 0), 0);
    v_delta := v_amount - it.last_amount;
    update public.hoko_items set last_amount = v_amount, synced_at = now() where id = it.id;
    -- Las bajas (ventas despachadas, ajustes) ya se descontaron aquí al vender.
    continue when v_delta <= 0;

    -- Las unidades nuevas pasan al stock de la tienda.
    if it.variant_id is not null then
      update public.product_variants set stock = stock + v_delta where id = it.variant_id;
    else
      update public.products set stock = stock + v_delta where id = it.product_id;
    end if;
    v_received := v_received + v_delta;

    -- Se asignan a las remisiones abiertas, la más antigua primero; lo que sobre
    -- queda en la última (y su alerta de cantidad lo muestra).
    v_left := v_delta;
    v_last := null;
    for inb in
      select id, quantity, received_qty from public.hoko_inbounds
      where hoko_item_id = it.id and status not in ('recibido', 'cancelado') and received_qty < quantity
      order by created_at
      for update
    loop
      exit when v_left <= 0;
      v_take := least(v_left, inb.quantity - inb.received_qty);
      update public.hoko_inbounds set received_qty = received_qty + v_take where id = inb.id;
      v_left := v_left - v_take;
      v_last := inb.id;
      v_touched := v_touched || inb.id;
    end loop;
    if v_left > 0 and v_last is not null then
      update public.hoko_inbounds set received_qty = received_qty + v_left where id = v_last;
      v_left := 0;
    end if;
    if v_left > 0 then
      v_unassigned := v_unassigned + v_left;
      perform public.write_audit('hoko_stock_sin_remision', 'hoko_items', it.id::text,
        jsonb_build_object('hoko_product_id', it.hoko_product_id, 'unidades', v_left));
    end if;
  end loop;

  for inb in select distinct unnest(v_touched) as id loop
    perform public.hoko_inbound_refresh(inb.id);
  end loop;

  return jsonb_build_object('received', v_received, 'unassigned', v_unassigned, 'inbounds', cardinality(v_touched));
end $$;

-- ---------------------------------------------------------------------
-- Acciones del embajador y del admin
-- ---------------------------------------------------------------------
create or replace function public.hoko_inbound_mark_sent(p_id uuid, p_tracking text default null)
returns void language plpgsql security definer
set search_path = ''
as $$
begin
  update public.hoko_inbounds
     set sent_at = now(), tracking = nullif(left(trim(coalesce(p_tracking, '')), 120), '')
   where id = p_id and status = 'por_enviar'
     and (ambassador_id = public.my_ambassador_id() or public.is_admin());
  if not found then
    raise exception 'Esta remisión ya no está pendiente de envío.' using errcode = 'P0001';
  end if;
  perform public.hoko_inbound_refresh(p_id);
end $$;

create or replace function public.hoko_inbound_cancel(p_id uuid)
returns void language plpgsql security definer
set search_path = ''
as $$
begin
  update public.hoko_inbounds set status = 'cancelado', cancelled_at = now()
   where id = p_id and received_qty = 0
     and ((ambassador_id = public.my_ambassador_id() and status = 'por_enviar')
          or (public.is_admin() and status not in ('recibido', 'cancelado')));
  if not found then
    raise exception 'Solo se puede cancelar una remisión que aún no se ha enviado ni recibido.' using errcode = 'P0001';
  end if;
  perform public.write_audit('hoko_inbound_cancel', 'hoko_inbounds', p_id::text, '{}'::jsonb);
end $$;

create or replace function public.admin_hoko_add_alert(p_inbound uuid, p_kind text, p_message text)
returns uuid language plpgsql security definer
set search_path = ''
as $$
declare v_id uuid;
begin
  if not public.is_admin() then
    raise exception 'Solo los administradores pueden registrar novedades de Hoko.' using errcode = '42501';
  end if;
  insert into public.hoko_inbound_alerts (inbound_id, kind, message, source, created_by)
  values (p_inbound, p_kind, trim(p_message), 'hoko', auth.uid())
  returning id into v_id;
  perform public.hoko_inbound_refresh(p_inbound);
  perform public.write_audit('hoko_alert', 'hoko_inbounds', p_inbound::text, jsonb_build_object('kind', p_kind, 'message', p_message));
  return v_id;
end $$;

create or replace function public.admin_hoko_resolve_alert(p_alert uuid, p_note text default null)
returns void language plpgsql security definer
set search_path = ''
as $$
declare v_inbound uuid;
begin
  if not public.is_admin() then
    raise exception 'Solo los administradores pueden cerrar novedades.' using errcode = '42501';
  end if;
  update public.hoko_inbound_alerts set resolved_at = now(), resolved_note = nullif(left(trim(coalesce(p_note, '')), 500), '')
   where id = p_alert and resolved_at is null
  returning inbound_id into v_inbound;
  if v_inbound is null then return; end if;
  perform public.hoko_inbound_refresh(v_inbound);
end $$;

-- ---------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------
alter table public.hoko_items enable row level security;
alter table public.hoko_inbounds enable row level security;
alter table public.hoko_inbound_alerts enable row level security;

create policy "admin: todo" on public.hoko_items for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy "admin: todo" on public.hoko_inbounds for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy "admin: todo" on public.hoko_inbound_alerts for all to authenticated using (public.is_admin()) with check (public.is_admin());

create policy "embajador: leer propios" on public.hoko_items for select to authenticated
  using (exists (select 1 from public.products p where p.id = product_id and p.ambassador_id = public.my_ambassador_id()));
create policy "embajador: leer propias" on public.hoko_inbounds for select to authenticated
  using (ambassador_id = public.my_ambassador_id());
create policy "embajador: leer propias" on public.hoko_inbound_alerts for select to authenticated
  using (exists (select 1 from public.hoko_inbounds i where i.id = inbound_id and i.ambassador_id = public.my_ambassador_id()));

-- Lectura desde el navegador; los cambios van por las funciones de arriba o la Edge Function.
grant select on public.hoko_items, public.hoko_inbounds, public.hoko_inbound_alerts to authenticated;
revoke insert, update, delete, truncate on public.hoko_items, public.hoko_inbounds, public.hoko_inbound_alerts from anon, authenticated;
grant select, insert, update, delete on public.hoko_items, public.hoko_inbounds, public.hoko_inbound_alerts to service_role;

revoke execute on function public.hoko_apply_amounts(jsonb), public.hoko_inbound_refresh(uuid) from public, anon, authenticated;
grant execute on function public.hoko_apply_amounts(jsonb), public.hoko_inbound_refresh(uuid) to service_role;
revoke execute on function public.hoko_inbound_mark_sent(uuid, text), public.hoko_inbound_cancel(uuid),
  public.admin_hoko_add_alert(uuid, text, text), public.admin_hoko_resolve_alert(uuid, text) from public, anon;
grant execute on function public.hoko_inbound_mark_sent(uuid, text), public.hoko_inbound_cancel(uuid),
  public.admin_hoko_add_alert(uuid, text, text), public.admin_hoko_resolve_alert(uuid, text) to authenticated, service_role;
grant execute on function public.is_client_write() to authenticated, service_role;

-- ---------------------------------------------------------------------
-- Sincronización automática cada 20 minutos (Hoko pide no consultar más seguido).
-- Usa los mismos secretos de Vault que el enviador de correos.
-- ---------------------------------------------------------------------
create or replace function public.kick_hoko_sync()
returns void language plpgsql security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
begin
  if not exists (select 1 from public.hoko_items) then return; end if;
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'mo_functions_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'mo_cron_secret';
  if v_url is null or v_secret is null then return; end if;
  perform net.http_post(
    url := rtrim(v_url, '/') || '/hoko-inventory',
    headers := jsonb_build_object('Authorization', 'Bearer ' || v_secret, 'Content-Type', 'application/json'),
    body := '{"action":"sync"}'::jsonb);
end $$;
revoke execute on function public.kick_hoko_sync() from public, anon, authenticated;

select cron.schedule('mo-hoko-inventory-sync', '*/20 * * * *', 'select public.kick_hoko_sync()');
