-- =====================================================================
-- Mercado Origen · Productos automáticos en Hoko y sin aprobación previa
--
--  · Sin aprobaciones: lo que el embajador envía (o edita) queda publicado al
--    instante. Mercado Origen aún puede rechazar o pausar desde el admin.
--    Mientras Hoko no registre mercancía, el producto se ve agotado.
--  · Al crear un producto o una presentación se encola su creación en Hoko;
--    al borrarlos, su borrado en Hoko. La Edge Function hoko-inventory procesa
--    la cola (pg_cron cada minuto).
--  · El embajador puede borrar cualquier producto suyo sin ventas (antes solo
--    borradores y rechazados). Si ya tiene remisiones a Hoko, la base no lo deja.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Publicación automática. Corre DESPUÉS de products_before_update (los
-- triggers del mismo momento van en orden alfabético), así esa función sigue
-- validando permisos y aquí solo se cambia "pendiente" por "aprobado".
-- ---------------------------------------------------------------------
create or replace function public.products_auto_approve()
returns trigger language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'pendiente' then
    new.status := 'aprobado';
    new.approved_at := coalesce(new.approved_at, now());
    new.rejection_reason := null;
  end if;
  return new;
end $$;

drop trigger if exists products_zz_auto_approve on public.products;
create trigger products_zz_auto_approve before insert or update on public.products
  for each row execute function public.products_auto_approve();

-- Lo que estaba esperando revisión se publica.
update public.products set status = 'aprobado' where status = 'pendiente';

-- El embajador borra cualquier producto suyo que no se haya vendido.
drop policy if exists "embajador: borrar borradores" on public.products;
create policy "embajador: borrar sin ventas" on public.products for delete to authenticated
  using (ambassador_id = public.my_ambassador_id() and sales_count = 0);

-- ---------------------------------------------------------------------
-- Cola de sincronización de productos con Hoko
-- ---------------------------------------------------------------------
create table public.hoko_product_queue (
  id              bigint generated always as identity primary key,
  action          text not null check (action in ('ensure', 'delete')),
  product_id      uuid,                 -- ensure: el producto a crear/completar en Hoko
  hoko_product_id integer,              -- delete: el producto de Hoko a borrar
  attempts        integer not null default 0,
  last_error      text,
  next_attempt_at timestamptz not null default now(),
  done_at         timestamptz,
  created_at      timestamptz not null default now()
);
create index hoko_product_queue_due_idx on public.hoko_product_queue (next_attempt_at) where done_at is null;
-- Un solo "ensure" pendiente por producto.
create unique index hoko_product_queue_ensure_uq on public.hoko_product_queue (product_id) where action = 'ensure' and done_at is null;

alter table public.hoko_product_queue enable row level security;
create policy "admin: leer" on public.hoko_product_queue for select to authenticated using (public.is_admin());
grant select on public.hoko_product_queue to authenticated;
revoke insert, update, delete, truncate on public.hoko_product_queue from anon, authenticated;
grant select, insert, update, delete on public.hoko_product_queue to service_role;

create or replace function public.hoko_enqueue_ensure(p_product uuid)
returns void language sql security definer
set search_path = ''
as $$
  -- 90 s de margen: el editor guarda primero el producto y luego sus fotos y presentaciones.
  insert into public.hoko_product_queue (action, product_id, next_attempt_at)
  select 'ensure', p_product, now() + interval '90 seconds'
  where exists (select 1 from public.products where id = p_product and inventory_source = 'hoko')
  on conflict (product_id) where action = 'ensure' and done_at is null do nothing
$$;

create or replace function public.hoko_queue_on_product()
returns trigger language plpgsql security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'products' then
    if tg_op = 'INSERT' or (new.inventory_source = 'hoko' and old.inventory_source is distinct from 'hoko') then
      perform public.hoko_enqueue_ensure(new.id);
    end if;
  else  -- product_variants: agregar o quitar presentaciones cambia lo que debe existir en Hoko
    perform public.hoko_enqueue_ensure(coalesce(new.product_id, old.product_id));
  end if;
  return null;
end $$;

drop trigger if exists products_hoko_queue on public.products;
create trigger products_hoko_queue after insert or update of inventory_source on public.products
  for each row execute function public.hoko_queue_on_product();
drop trigger if exists variants_hoko_queue on public.product_variants;
create trigger variants_hoko_queue after insert or delete on public.product_variants
  for each row execute function public.hoko_queue_on_product();

-- Al borrarse el vínculo (el producto o la presentación se borró) se borra en Hoko.
create or replace function public.hoko_queue_on_item_delete()
returns trigger language plpgsql security definer
set search_path = ''
as $$
begin
  insert into public.hoko_product_queue (action, hoko_product_id) values ('delete', old.hoko_product_id);
  return null;
end $$;

drop trigger if exists hoko_items_queue_delete on public.hoko_items;
create trigger hoko_items_queue_delete after delete on public.hoko_items
  for each row execute function public.hoko_queue_on_item_delete();

revoke execute on function public.hoko_enqueue_ensure(uuid), public.hoko_queue_on_product(), public.hoko_queue_on_item_delete()
  from public, anon, authenticated;

-- Productos de Hoko que existen aquí pero aún no allá (como los creados antes de esto).
insert into public.hoko_product_queue (action, product_id)
select 'ensure', p.id from public.products p
where p.inventory_source = 'hoko'
  and (
    (not exists (select 1 from public.product_variants v where v.product_id = p.id)
       and not exists (select 1 from public.hoko_items h where h.product_id = p.id and h.variant_id is null))
    or exists (select 1 from public.product_variants v where v.product_id = p.id
               and not exists (select 1 from public.hoko_items h where h.variant_id = v.id))
  )
on conflict do nothing;

-- ---------------------------------------------------------------------
-- Despertador: cada minuto, solo si hay trabajo pendiente.
-- ---------------------------------------------------------------------
create or replace function public.kick_hoko_products()
returns void language plpgsql security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
begin
  if not exists (select 1 from public.hoko_product_queue where done_at is null and next_attempt_at <= now()) then
    return;
  end if;
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'mo_functions_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'mo_cron_secret';
  if v_url is null or v_secret is null then return; end if;
  perform net.http_post(
    url := rtrim(v_url, '/') || '/hoko-inventory',
    headers := jsonb_build_object('Authorization', 'Bearer ' || v_secret, 'Content-Type', 'application/json'),
    body := '{"action":"process_products"}'::jsonb);
end $$;
revoke execute on function public.kick_hoko_products() from public, anon, authenticated;

select cron.schedule('mo-hoko-products', '* * * * *', 'select public.kick_hoko_products()');
