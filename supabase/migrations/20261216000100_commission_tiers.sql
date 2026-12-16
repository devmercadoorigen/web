-- =====================================================================
-- Mercado Origen · Comisión por rangos de precio (igual para todos)
--
--  · La comisión ya no se acuerda con cada embajador: depende del precio de
--    venta del producto (IVA incluido), según la tabla oficial:
--        $1        – $19.999   48 %
--        $20.000   – $49.999   40 %
--        $50.000   – $99.999   30 %
--        $100.000  – $149.999  27 %
--        $150.000  en adelante 25 %
--    La misma tabla está en src/features/ambassador-panel/Commission.jsx.
--  · El rango sale del precio del producto que puso el embajador (no del precio
--    repartido dentro de un kit) y el porcentaje se aplica a lo cobrado en la línea.
--  · Un trigger en ambassador_ledger calcula la comisión de cada venta nueva;
--    así apply_payment_approval() no cambia.
--  · ambassador_private.commission_rate queda sin uso (se conserva el dato).
--  · Ventas aún sin liquidar que no tenían comisión (embajador "por acordar")
--    se calculan con la tabla. Las que ya tenían comisión no se tocan.
-- =====================================================================

create or replace function public.commission_rate_for_price(p_price integer)
returns numeric language sql immutable
set search_path = ''
as $$
  select case
    when p_price is null or p_price < 1 then null
    when p_price < 20000  then 48
    when p_price < 50000  then 40
    when p_price < 100000 then 30
    when p_price < 150000 then 27
    else 25
  end::numeric
$$;

create or replace function public.ledger_set_commission()
returns trigger language plpgsql
set search_path = ''
as $$
declare
  v_price integer;
  v_rate numeric;
begin
  select coalesce(p.price, oi.unit_price) into v_price
  from public.order_items oi
  left join public.products p on p.id = oi.product_id
  where oi.id = new.order_item_id;

  v_rate := public.commission_rate_for_price(v_price);
  if v_rate is not null then
    new.commission_rate := v_rate;
    new.commission := round(new.gross * v_rate / 100)::int;
    new.net := new.gross - new.commission;
  end if;
  return new;
end $$;

drop trigger if exists ambassador_ledger_commission on public.ambassador_ledger;
create trigger ambassador_ledger_commission before insert on public.ambassador_ledger
  for each row execute function public.ledger_set_commission();

-- El porcentaje por embajador ya no se aplica.
drop trigger if exists ambassador_private_fill_commission on public.ambassador_private;
drop function if exists public.fill_pending_commission();
comment on column public.ambassador_private.commission_rate is
  'Sin uso desde 20261216000100: la comisión sale de commission_rate_for_price().';

-- Ventas pendientes de liquidar que no tenían comisión.
update public.ambassador_ledger l set
  commission_rate = x.rate,
  commission = round(l.gross * x.rate / 100)::int,
  net = l.gross - round(l.gross * x.rate / 100)::int
from (
  select l2.id, public.commission_rate_for_price(coalesce(p.price, oi.unit_price)) as rate
  from public.ambassador_ledger l2
  join public.order_items oi on oi.id = l2.order_item_id
  left join public.products p on p.id = oi.product_id
  left join public.ambassador_payouts po on po.id = l2.payout_id
  where l2.commission is null and (l2.payout_id is null or po.status = 'pendiente')
) x
where l.id = x.id and x.rate is not null;

select public.refresh_payout(po.id) from public.ambassador_payouts po where po.status = 'pendiente';
