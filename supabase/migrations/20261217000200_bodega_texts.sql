-- Textos que ven los embajadores: "la bodega" en lugar del nombre del proveedor.
-- Solo cambian los mensajes; la lógica es la misma de 20261206000100_hoko_inventory.sql.

create or replace function public.products_inventory_guard()
returns trigger language plpgsql
set search_path = ''
as $$
begin
  if not public.is_client_write() then return new; end if;
  if tg_op = 'INSERT' then
    new.inventory_source := 'hoko';   -- todo producto nuevo de un embajador va a la bodega
    new.stock := 0;
    return new;
  end if;
  if new.inventory_source is distinct from old.inventory_source then
    raise exception 'Solo Mercado Origen puede cambiar dónde se maneja el inventario.' using errcode = '42501';
  end if;
  if new.inventory_source = 'hoko' and new.stock is distinct from old.stock then
    raise exception 'El stock de este producto lo actualiza la bodega cuando recibe la mercancía.' using errcode = '42501';
  end if;
  return new;
end $$;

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
    raise exception 'El stock de esta variante lo actualiza la bodega cuando recibe la mercancía.' using errcode = '42501';
  end if;
  return new;
end $$;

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
             then format('La bodega registró %s de %s unidades. Si enviaste todas, escríbenos: puede que falte contar una caja.', r.received_qty, r.quantity)
             else format('La bodega registró %s unidades y la remisión decía %s.', r.received_qty, r.quantity) end
     where inbound_id = p_id and source = 'sistema' and kind = 'cantidad_diferente' and resolved_at is null;
    if not found then
      insert into public.hoko_inbound_alerts (inbound_id, kind, source, message)
      values (p_id, 'cantidad_diferente', 'sistema',
        case when r.received_qty < r.quantity
          then format('La bodega registró %s de %s unidades. Si enviaste todas, escríbenos: puede que falte contar una caja.', r.received_qty, r.quantity)
          else format('La bodega registró %s unidades y la remisión decía %s.', r.received_qty, r.quantity) end);
    end if;
  elsif r.received_qty = r.quantity then
    update public.hoko_inbound_alerts set resolved_at = now(), resolved_note = 'La bodega completó la cantidad.'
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

-- Alertas automáticas ya guardadas.
update public.hoko_inbound_alerts
   set message = replace(message, 'Hoko registró', 'La bodega registró')
 where message like '%Hoko registró%';
update public.hoko_inbound_alerts
   set resolved_note = 'La bodega completó la cantidad.'
 where resolved_note = 'Hoko completó la cantidad.';
