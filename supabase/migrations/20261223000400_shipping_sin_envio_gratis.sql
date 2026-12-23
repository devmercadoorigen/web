-- =====================================================================
-- Mercado Origen · Sin envío gratis: el envío siempre sale de la cotización de Hoko
--  · checkout_build da envío gratis si subtotal >= free_shipping_threshold. Con 0 lo daba en
--    TODAS las compras; 999.999.999 lo apaga (el admin ya no muestra ese campo).
--  · La ruleta deja de entregar el premio «Envío gratis» (los demás premios siguen igual).
--  · hoko_stock_id ya no se usa: se cotiza con el stock_id real de cada producto (hoko_items).
-- =====================================================================
alter table public.shipping_settings alter column free_shipping_threshold set default 999999999;
update public.shipping_settings set free_shipping_threshold = 999999999, provider = 'hoko';
update public.wheel_prizes set is_active = false where coupon_type::text = 'envio_gratis';
