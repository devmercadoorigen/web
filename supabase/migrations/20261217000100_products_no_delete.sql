-- =====================================================================
-- Mercado Origen · Solo el admin elimina productos
--
--  · El embajador ya no puede borrar productos; puede pausarlos y
--    reactivarlos (ambassador_set_paused) como hasta ahora.
--  · El admin sigue borrando con la política "admin: todo". La base no deja
--    borrar un producto que está en un kit o tiene remisiones a la bodega
--    (llaves "on delete restrict"): en ese caso se pausa.
-- =====================================================================

drop policy if exists "embajador: borrar sin ventas" on public.products;
drop policy if exists "embajador: borrar borradores" on public.products;
