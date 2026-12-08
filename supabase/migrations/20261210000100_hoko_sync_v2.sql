-- =====================================================================
-- Mercado Origen · Sincronización completa de productos con Hoko (API nueva, dic. 2026)
--
--  Hoko habilitó: borrar productos, subir imágenes, agregar/renombrar/descontinuar
--  variantes y registrar movimientos de inventario por la API. Con eso:
--   · Cambiar el nombre, precio, descripción, peso o medidas de un producto actualiza su
--     ficha en Hoko.
--   · Agregar una presentación agrega la variante en Hoko (con stock en 0); renombrarla la
--     renombra; quitarla la DESCONTINÚA (Hoko no borra variantes: conserva pedidos y unidades).
--   · Las fotos se suben como archivos a la galería del producto en Hoko.
--   · Borrar el producto lo borra en Hoko (antes deja en 0 las unidades de alta).
-- =====================================================================

alter table public.hoko_items add column if not exists hoko_variant_id integer;

alter table public.hoko_product_queue drop constraint if exists hoko_product_queue_action_check;
alter table public.hoko_product_queue add constraint hoko_product_queue_action_check
  check (action in ('ensure', 'delete', 'discontinue'));
alter table public.hoko_product_queue add column if not exists hoko_variant_id integer;

-- Al quitarse un vínculo: si otras presentaciones siguen usando el mismo producto de Hoko,
-- se descontinúa solo esa variante; si era el último, se borra el producto en Hoko.
create or replace function public.hoko_queue_on_item_delete()
returns trigger language plpgsql security definer
set search_path = ''
as $$
begin
  if old.variant_id is not null
     and exists (select 1 from public.hoko_items where hoko_product_id = old.hoko_product_id and id <> old.id) then
    insert into public.hoko_product_queue (action, hoko_product_id, hoko_variant_id)
    values ('discontinue', old.hoko_product_id, old.hoko_variant_id);
  else
    insert into public.hoko_product_queue (action, hoko_product_id) values ('delete', old.hoko_product_id)
    on conflict (hoko_product_id) where action = 'delete' and done_at is null do nothing;
  end if;
  return null;
end $$;

-- Qué cambios llevan el producto a Hoko (siempre con los 90 s de margen de hoko_enqueue_ensure).
create or replace function public.hoko_queue_on_product()
returns trigger language plpgsql security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'products' then
    if tg_op = 'INSERT'
       or new.inventory_source is distinct from old.inventory_source
       or new.name is distinct from old.name
       or new.price is distinct from old.price
       or new.short_description is distinct from old.short_description
       or new.weight_grams is distinct from old.weight_grams
       or new.length_cm is distinct from old.length_cm
       or new.width_cm is distinct from old.width_cm
       or new.height_cm is distinct from old.height_cm then
      perform public.hoko_enqueue_ensure(new.id);
    end if;
  elsif tg_table_name = 'product_variants' then
    if tg_op <> 'UPDATE' or new.name is distinct from old.name then
      perform public.hoko_enqueue_ensure(coalesce(new.product_id, old.product_id));
    end if;
  else  -- product_images
    perform public.hoko_enqueue_ensure(coalesce(new.product_id, old.product_id));
  end if;
  return null;
end $$;

drop trigger if exists products_hoko_queue on public.products;
create trigger products_hoko_queue after insert or update on public.products
  for each row execute function public.hoko_queue_on_product();
drop trigger if exists variants_hoko_queue on public.product_variants;
create trigger variants_hoko_queue after insert or delete or update of name on public.product_variants
  for each row execute function public.hoko_queue_on_product();
drop trigger if exists images_hoko_queue on public.product_images;
create trigger images_hoko_queue after insert or delete on public.product_images
  for each row execute function public.hoko_queue_on_product();

-- Reanudar lo que estaba en pausa (rehacer como variantes, borrar el huérfano de la prueba) y
-- pasar todos los productos por la sincronización nueva (fotos, ficha, IDs de variante).
-- 10 min de margen: la Edge Function nueva se despliega después de esta migración.
update public.hoko_product_queue
   set next_attempt_at = now() + interval '10 minutes', attempts = 0, last_error = null
 where done_at is null;
insert into public.hoko_product_queue (action, product_id, next_attempt_at)
select 'ensure', p.id, now() + interval '10 minutes' from public.products p where p.inventory_source = 'hoko'
on conflict do nothing;
