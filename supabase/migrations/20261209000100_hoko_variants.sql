-- =====================================================================
-- Mercado Origen · Presentaciones como variantes de UN producto en Hoko
--
--  Antes cada presentación era un producto aparte en Hoko. Ahora un producto con
--  presentaciones es un solo producto de Hoko con variant_options, y cada variante
--  tiene su propio stock. Por eso:
--   · hoko_items.hoko_product_id deja de ser único (varias filas comparten producto);
--     lo único es el stock (hoko_stock_id).
--   · hoko_apply_amounts recibe las cantidades por stock_id.
--   · El borrado en Hoko se encola una vez por producto, y la función solo borra cuando
--     ya ninguna fila lo usa (al quitar una presentación se rehace el producto entero).
--  Al final se encola la reconstrucción de los productos con presentaciones.
-- =====================================================================

alter table public.hoko_items drop constraint if exists hoko_items_hoko_product_id_key;
create index if not exists hoko_items_hoko_product_idx on public.hoko_items (hoko_product_id);
alter table public.hoko_items add constraint hoko_items_hoko_stock_id_key unique (hoko_stock_id);

-- Un solo borrado pendiente por producto de Hoko.
create unique index if not exists hoko_product_queue_delete_uq
  on public.hoko_product_queue (hoko_product_id) where action = 'delete' and done_at is null;

create or replace function public.hoko_queue_on_item_delete()
returns trigger language plpgsql security definer
set search_path = ''
as $$
begin
  insert into public.hoko_product_queue (action, hoko_product_id) values ('delete', old.hoko_product_id)
  on conflict (hoko_product_id) where action = 'delete' and done_at is null do nothing;
  return null;
end $$;

-- ---------------------------------------------------------------------
-- Sincronización por stock: p_rows = [{"hoko_stock_id": 72610, "amount": 40}, ...]
-- (misma lógica que antes: solo los aumentos entran al stock de la tienda).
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
    join public.hoko_items i on i.hoko_stock_id = (x ->> 'hoko_stock_id')::int
    for update of i
  loop
    v_amount := greatest(coalesce(it.amount, 0), 0);
    v_delta := v_amount - it.last_amount;
    update public.hoko_items set last_amount = v_amount, synced_at = now() where id = it.id;
    continue when v_delta <= 0;

    if it.variant_id is not null then
      update public.product_variants set stock = stock + v_delta where id = it.variant_id;
    else
      update public.products set stock = stock + v_delta where id = it.product_id;
    end if;
    v_received := v_received + v_delta;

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
        jsonb_build_object('hoko_product_id', it.hoko_product_id, 'hoko_stock_id', it.hoko_stock_id, 'unidades', v_left));
    end if;
  end loop;

  for inb in select distinct unnest(v_touched) as id loop
    perform public.hoko_inbound_refresh(inb.id);
  end loop;

  return jsonb_build_object('received', v_received, 'unassigned', v_unassigned, 'inbounds', cardinality(v_touched));
end $$;
revoke execute on function public.hoko_apply_amounts(jsonb) from public, anon, authenticated;
grant execute on function public.hoko_apply_amounts(jsonb) to service_role;

-- Rehacer como variantes los productos con presentaciones (cada una era un producto aparte).
-- (10 min de margen: la Edge Function nueva se despliega después de esta migración.)
insert into public.hoko_product_queue (action, product_id, next_attempt_at)
select 'ensure', p.id, now() + interval '10 minutes' from public.products p
where p.inventory_source = 'hoko' and exists (select 1 from public.product_variants v where v.product_id = p.id)
on conflict do nothing;
