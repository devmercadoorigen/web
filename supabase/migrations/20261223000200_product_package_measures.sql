-- =====================================================================
-- Mercado Origen · Empaque y medidas obligatorias en el formulario de producto
--
--  El cotizador (checkout_build) lee peso y medidas de products.package y de
--  product_variants.attributes: { format, weight_g, height_cm, width_cm, depth_cm }.
--  El panel y las remisiones escriben las columnas weight_grams, length_cm (fondo),
--  width_cm y height_cm, así que sus medidas nunca llegaban a la cotización.
--
--  · Las columnas mandan: un trigger las copia a package en cada cambio.
--  · package.format es la descripción del empaque de una unidad ("Bolsa ziploc").
--  · Las medidas de cada variante viven en product_variants.attributes.
-- =====================================================================

create or replace function public.products_package_sync()
returns trigger language plpgsql
set search_path = ''
as $$
begin
  -- Los productos importados traen las medidas solo en package.
  if tg_op = 'INSERT' then
    new.weight_grams := coalesce(new.weight_grams, nullif(round(public.jnum(new.package, 'weight_g')), 0)::int);
    new.length_cm    := coalesce(new.length_cm, nullif(round(public.jnum(new.package, 'depth_cm'), 1), 0));
    new.width_cm     := coalesce(new.width_cm, nullif(round(public.jnum(new.package, 'width_cm'), 1), 0));
    new.height_cm    := coalesce(new.height_cm, nullif(round(public.jnum(new.package, 'height_cm'), 1), 0));
  end if;
  new.package := nullif(
    (coalesce(new.package, '{}'::jsonb) - array['weight_g', 'depth_cm', 'width_cm', 'height_cm'])
    || jsonb_strip_nulls(jsonb_build_object(
         'weight_g', new.weight_grams, 'depth_cm', new.length_cm, 'width_cm', new.width_cm, 'height_cm', new.height_cm)),
    '{}'::jsonb);
  return new;
end $$;

-- Productos que ya existen: primero las columnas vacías se llenan con lo importado...
update public.products set
  weight_grams = coalesce(weight_grams, nullif(round(public.jnum(package, 'weight_g')), 0)::int),
  length_cm    = coalesce(length_cm, nullif(round(public.jnum(package, 'depth_cm'), 1), 0)),
  width_cm     = coalesce(width_cm, nullif(round(public.jnum(package, 'width_cm'), 1), 0)),
  height_cm    = coalesce(height_cm, nullif(round(public.jnum(package, 'height_cm'), 1), 0))
where package is not null;

drop trigger if exists products_package_sync on public.products;
create trigger products_package_sync before insert or update on public.products
  for each row execute function public.products_package_sync();

-- ... y luego package se iguala a las columnas (el trigger hace el trabajo).
update public.products set package = package
where num_nonnulls(weight_grams, length_cm, width_cm, height_cm) > 0;

-- Si cambia el empaque, la ficha del producto en la bodega también se actualiza.
-- (Copia de 20261210000100_hoko_sync_v2.sql; lo nuevo es package.format.)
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
       or new.height_cm is distinct from old.height_cm
       or new.package ->> 'format' is distinct from old.package ->> 'format' then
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
