-- =====================================================================
-- Mercado Origen · Las presentaciones no tienen precio propio (igual que en Hoko)
--
--  En Hoko el precio es del producto y las variantes lo heredan. Para que la tienda y
--  Hoko coincidan, una presentación ya no puede tener un precio distinto.
--
--  Los productos que vendían tamaños a precios distintos se separan POR PRECIO:
--   · cada precio distinto pasa a ser un producto aparte, con ese mismo precio
--     (ej. «Chocolate … · 250 g» $27.700 y «Chocolate … · 1 kg · 50 bolitas» $93.200);
--   · las presentaciones de igual precio siguen como variantes del mismo producto
--     (ej. «Café Geisha … · 500 g» con Grano / Molido);
--   · lo que comparten todas las presentaciones de un grupo (ej. «500 g») pasa al
--     nombre del producto y cada variante queda con el resto (ej. «Grano»).
--  El grupo al precio del producto se queda en el producto original (conserva su URL,
--  reseñas, deseos, kits y pedidos). Nadie cambia de precio. Ninguna de estas
--  presentaciones tenía pedidos ni estaba en carritos (revisado antes de migrar).
--
--  Al final, product_variants.price_override queda siempre vacío.
--  Hoko se ajusta solo: se borran los vínculos de estos productos y la cola los vuelve
--  a crear como corresponde (ninguno tiene remisiones).
-- =====================================================================

do $$
declare
  p record;
  v record;
  v_groups integer[];
  v_base integer;
  v_price integer;
  v_ids uuid[];
  v_common text[];
  v_label text;
  v_name text;
  v_target uuid;
  v_weight integer;
  v_image text;
begin
  for p in
    select pr.* from public.products pr
    where exists (select 1 from public.product_variants pv
                  where pv.product_id = pr.id and pv.price_override is not null and pv.price_override <> pr.price)
    order by pr.sku
  loop
    -- Hoko: se rehace desde cero (borrar los vínculos encola el borrado allá).
    delete from public.hoko_items where product_id = p.id;

    select array_agg(distinct coalesce(pv.price_override, p.price)) into v_groups
    from public.product_variants pv where pv.product_id = p.id;
    select array_agg(x order by x) into v_groups from unnest(v_groups) x;
    -- El grupo que se queda en el producto: el de su precio actual, o el más barato.
    v_base := case when p.price = any(v_groups) then p.price else v_groups[1] end;

    foreach v_price in array v_groups loop
      select array_agg(pv.id order by pv.sort_order) into v_ids
      from public.product_variants pv where pv.product_id = p.id and coalesce(pv.price_override, p.price) = v_price;

      -- Partes del nombre que comparten todas las presentaciones del grupo ("500 g").
      v_common := null;
      for v in select pv.name from public.product_variants pv where pv.id = any(v_ids) loop
        if v_common is null then
          v_common := string_to_array(v.name, ' · ');
        else
          v_common := array(select x from unnest(v_common) x where x = any(string_to_array(v.name, ' · ')));
        end if;
      end loop;
      v_label := case when cardinality(v_ids) = 1
                      then (select name from public.product_variants where id = v_ids[1])
                      else nullif(array_to_string(v_common, ' · '), '') end;
      v_name := left(p.name || coalesce(' · ' || v_label, ''), 160);

      -- Peso y foto de la presentación (si es una sola).
      v_weight := null; v_image := null;
      if cardinality(v_ids) = 1 then
        select case when attributes ->> 'weight_g' ~ '^\d+$' then (attributes ->> 'weight_g')::int end, attributes ->> 'image'
          into v_weight, v_image
        from public.product_variants where id = v_ids[1];
      end if;

      if v_price = v_base then
        v_target := p.id;
        update public.products
           set name = v_name, price = v_base, weight_grams = coalesce(v_weight, weight_grams)
         where id = p.id;
      else
        insert into public.products (ambassador_id, category_id, name, short_description, description, price,
          weight_grams, badges, mockup, status, is_featured, is_age_restricted, supplier_code, package,
          inventory_source, length_cm, width_cm, height_cm, approved_at, stock)
        values (p.ambassador_id, p.category_id, v_name, p.short_description, p.description, v_price,
          coalesce(v_weight, p.weight_grams), p.badges, p.mockup, p.status, false, p.is_age_restricted, p.supplier_code, p.package,
          p.inventory_source, p.length_cm, p.width_cm, p.height_cm, coalesce(p.approved_at, now()), 0)
        returning id into v_target;
        -- Mismas fotos; la de la presentación primero.
        insert into public.product_images (product_id, url, thumb_url, alt, width, height, sort_order)
        select v_target, url, thumb_url, v_name, width, height,
               (row_number() over (order by (url = v_image) desc nulls last, sort_order) - 1)::smallint
        from public.product_images where product_id = p.id;
      end if;

      if cardinality(v_ids) = 1 then
        delete from public.product_variants where id = v_ids[1];          -- producto simple
      else
        update public.product_variants pv
           set product_id = v_target,
               price_override = null,
               name = coalesce(nullif(array_to_string(array(
                        select x from unnest(string_to_array(pv.name, ' · ')) x where not (x = any(v_common))), ' · '), ''), pv.name)
         where pv.id = any(v_ids);
      end if;
    end loop;

    perform public.write_audit('variants_split_by_price', 'products', p.id::text,
      jsonb_build_object('sku', p.sku, 'precios', to_jsonb(v_groups)));
  end loop;
end $$;

-- Desde aquí ninguna presentación tiene precio propio.
update public.product_variants set price_override = null where price_override is not null;
alter table public.product_variants drop constraint if exists product_variants_no_own_price;
alter table public.product_variants add constraint product_variants_no_own_price check (price_override is null);
