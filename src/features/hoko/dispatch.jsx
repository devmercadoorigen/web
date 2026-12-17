// Despachos desde la bodega (admin): estado de la orden y la guía en la bodega.
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { supabase } from '../../lib/supabase.js';
import { friendlyError } from '../../lib/errors.js';
import { dateTime, money } from '../../lib/format.js';
import { useToast } from '../../components/Toast.jsx';

export const DISPATCH_STATUS = {
  pendiente: ['Por crear en la bodega', 'ocre'],
  creada: ['Orden creada', 'ocre'],
  guia_solicitada: ['Generando guía', 'ocre'],
  con_guia: ['Con guía', 'cielo'],
  finalizada: ['Finalizada', 'verde'],
  error: ['Error', 'err'],
  cancelada: ['Cancelada', 'mute'],
  prueba: ['Pedido de prueba (no enviado)', 'mute'],
};

export const GUIDE_STATE = {
  0: 'Cancelada', 1: 'Activa', 2: 'Despachada', 3: 'Entregada', 4: 'Siniestro', 5: 'Generada', 6: 'En novedad', 7: 'En reparto',
  8: 'En bodega', 9: 'En tránsito', 10: 'Reclamar en oficina', 11: 'Devolución', 12: 'Siniestro', 13: 'En proceso',
  15: 'En espera de ruta', 17: 'Pagado', 18: 'Error por saldo', 19: 'Tránsito devolución', 20: 'Devolución cobrada',
};

export const DispatchStatus = ({ status }) => {
  const [label, tone] = DISPATCH_STATUS[status] || [status, 'mute'];
  return <span className={`pill pill-${tone}`}>{label}</span>;
};

/** Detalle de un despacho con sus acciones (reintentar, mandar un pedido de prueba). */
export function DispatchBox({ d }) {
  const { notify } = useToast();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  if (!d) return null;

  const run = async (fn, ok) => {
    setBusy(true);
    const { error } = await supabase.rpc(fn, { p_id: d.id });
    setBusy(false);
    if (error) return notify(friendlyError(error), 'error');
    qc.invalidateQueries({ queryKey: ['admin'] });
    qc.invalidateQueries({ queryKey: ['hoko-dispatches'] });
    notify(ok);
  };

  return (
    <div className="dispatch">
      <div className="dispatch-head"><DispatchStatus status={d.status} />{d.hoko_order_id && <span className="sku">Orden en bodega #{d.hoko_order_id}</span>}</div>
      <dl className="kv">
        {d.courier_name && (<><dt>Transportadora</dt><dd>{d.courier_name}</dd></>)}
        {d.freight != null && (<><dt>Flete (wallet de la bodega)</dt><dd>{money(d.freight)}</dd></>)}
        {d.guide_number && (<><dt>Guía</dt><dd>{d.guide_number}</dd></>)}
        {d.guide_state != null && (<><dt>Estado de la guía</dt><dd>{d.guide_state_name || GUIDE_STATE[d.guide_state] || `Estado ${d.guide_state}`}</dd></>)}
        <dt>Actualizado</dt><dd>{dateTime(d.updated_at)}</dd>
      </dl>
      {d.last_error && <p className="notice notice-error small">{d.last_error}</p>}
      {d.status === 'prueba' && <p className="muted small">Se pagó en modo prueba de Wompi, así que no se mandó a la bodega. Puedes mandarlo para probar la integración: la bodega creará una orden real y cobrará el flete.</p>}
      <div className="form-actions">
        {['error', 'pendiente', 'creada', 'guia_solicitada', 'con_guia'].includes(d.status) && (
          <button type="button" className="btn btn-outline btn-sm" disabled={busy} onClick={() => run('admin_hoko_order_retry', 'Se reintentará en el próximo minuto')}>Reintentar ahora</button>
        )}
        {d.status === 'prueba' && (
          <button type="button" className="btn btn-outline btn-sm" disabled={busy}
            onClick={() => window.confirm('¿Mandar este pedido de prueba a la bodega? Se crea una orden real y se genera la guía (cobra el flete).') && run('admin_hoko_order_send_test', 'Se enviará a la bodega en el próximo minuto')}>
            Mandar a la bodega igual
          </button>
        )}
      </div>
    </div>
  );
}
