// Remisiones a la bodega: lo que comparten el panel del embajador y el admin.
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { supabase } from '../../lib/supabase.js';
import { dateTime } from '../../lib/format.js';
import { Icon } from '../../components/ui.jsx';

export const INBOUND_STATUS = {
  por_enviar: { label: 'Por enviar', tone: 'mute', help: 'Imprime la hoja, pégala en la caja y envíala a la bodega.' },
  en_revision: { label: 'En revisión de la bodega', tone: 'ocre', help: 'La bodega está recibiendo y contando la mercancía. El stock aparece en la tienda cuando la registren.' },
  recibido: { label: 'Recibido', tone: 'verde', help: 'La bodega registró las unidades: ya están a la venta.' },
  con_novedad: { label: 'Con novedad', tone: 'err', help: 'La bodega reportó algo con este envío. Revisa la alerta.' },
  cancelado: { label: 'Cancelado', tone: 'mute', help: '' },
};

export const ALERT_KINDS = {
  cantidad_diferente: 'Cantidad diferente',
  producto_incorrecto: 'Producto que no corresponde',
  producto_danado: 'Producto dañado o vencido',
  empaque_etiqueta: 'Empaque o rótulo incompleto',
  no_llego: 'El envío no ha llegado',
  otro: 'Otra novedad',
};

export const InboundStatus = ({ status }) => {
  const s = INBOUND_STATUS[status] || { label: status, tone: 'mute' };
  return <span className={`pill pill-${s.tone}`}>{s.label}</span>;
};

export const INBOUND_SELECT = `id, code, status, quantity, received_qty, boxes, notes, tracking, snapshot, sent_at, received_at, cancelled_at, created_at,
  product:products (id, name, sku, price, stock, mockup, images:product_images (thumb_url, url, sort_order)),
  variant:product_variants (id, name, sku, stock),
  ambassador:ambassadors (id, code, brand_name),
  alerts:hoko_inbound_alerts (id, kind, message, source, created_at, resolved_at, resolved_note)`;

/** Remisiones (la RLS deja al embajador ver solo las suyas). */
export function useInbounds({ ambassadorId, status, enabled = true } = {}) {
  return useQuery({
    queryKey: ['hoko-inbounds', ambassadorId ?? 'all', status ?? 'todas'],
    enabled,
    queryFn: async () => {
      let q = supabase.from('hoko_inbounds').select(INBOUND_SELECT).order('created_at', { ascending: false }).limit(200);
      if (ambassadorId) q = q.eq('ambassador_id', ambassadorId);
      if (status && status !== 'todas') q = q.eq('status', status);
      const { data, error } = await q;
      if (error) throw error;
      return data.map((r) => ({ ...r, alerts: [...(r.alerts || [])].sort((a, b) => b.created_at.localeCompare(a.created_at)) }));
    },
  });
}

/** Alertas de la bodega sin resolver (para el contador del menú). */
export function useOpenAlerts(enabled = true) {
  return useQuery({
    queryKey: ['hoko-open-alerts'],
    enabled,
    staleTime: 60_000,
    queryFn: async () => {
      const { count, error } = await supabase.from('hoko_inbound_alerts').select('id', { count: 'exact', head: true }).is('resolved_at', null);
      if (error) throw error;
      return count ?? 0;
    },
  });
}

/** Llama la Edge Function hoko-inventory y devuelve el mensaje de error en español. */
export async function hokoInventory(body) {
  const { data, error } = await supabase.functions.invoke('hoko-inventory', { body });
  if (error) {
    let payload = null;
    try { payload = await error.context.json(); } catch { /* sin cuerpo */ }
    const err = new Error(payload?.error || 'No pudimos conectar con la bodega. Inténtalo de nuevo.');
    err.fields = payload?.fields;
    throw err;
  }
  return data;
}

export const inboundName = (r) => (r.variant?.name ? `${r.product?.name ?? r.snapshot?.product?.name} · ${r.variant.name}` : r.product?.name ?? r.snapshot?.product?.name);

/** Correo de soporte para las novedades (se edita en Admin · Contenido). */
export const supportEmail = (contact) => contact?.email || 'mercadoorigen.57@gmail.com';

/** Enlace para escribir por una novedad, con el asunto y el mensaje ya empezados. */
const inboundMailto = (mail, r) => {
  const subject = `Novedad remisión ${r.code}`;
  const body = `Hola, escribo por la novedad de la remisión ${r.code} (${inboundName(r)}, ${r.quantity} unidades).\r\n\r\nQué pasó:\r\n\r\nAdjunto los soportes (fotos, guía de la transportadora, etc.).`;
  return `mailto:${mail}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
};

/** Tarjeta de una remisión con su estado, cantidades y alertas. `actions` va a la derecha.
 *  Con `mail` se invita a responder la novedad por correo (panel del embajador). */
export function InboundCard({ r, actions, showAmbassador = false, alertActions, mail }) {
  const s = INBOUND_STATUS[r.status];
  const open = r.alerts.filter((a) => !a.resolved_at);
  const closed = r.alerts.filter((a) => a.resolved_at);
  const p = r.snapshot?.product ?? {};
  return (
    <li className="inb">
      <div className="inb-top">
        <div className="inb-info">
          <span className="inb-code">{r.code}</span>
          <b className="inb-name">{inboundName(r)}</b>
          <span className="prod-meta">
            {showAmbassador && <span>{r.ambassador?.brand_name}</span>}
            <span className="sku">{p.sku}</span>
            <span>ID bodega {p.hoko_product_id}</span>
            <span>Creada {dateTime(r.created_at)}</span>
          </span>
        </div>
        <InboundStatus status={r.status} />
      </div>

      <dl className="inb-nums">
        <div><dt>Enviadas</dt><dd>{r.quantity}</dd></div>
        <div><dt>Registradas por la bodega</dt><dd className={r.received_qty && r.received_qty !== r.quantity ? 'warn' : ''}>{r.received_qty}</dd></div>
        <div><dt>Cajas</dt><dd>{r.boxes}</dd></div>
        {r.sent_at && <div><dt>Enviada</dt><dd className="sm">{dateTime(r.sent_at)}{r.tracking ? ` · ${r.tracking}` : ''}</dd></div>}
        {r.received_at && <div><dt>Recibida</dt><dd className="sm">{dateTime(r.received_at)}</dd></div>}
      </dl>

      {s?.help && r.status !== 'con_novedad' && <p className="muted small">{s.help}</p>}

      {open.map((a) => (
        <div key={a.id} className="notice notice-error" role="status">
          <Icon name="shield" size={18} />
          <div>
            <b>{a.source === 'sistema' ? 'Alerta automática' : 'Novedad de la bodega'} · {ALERT_KINDS[a.kind]}:</b> {a.message}
            <span className="inb-when">{dateTime(a.created_at)}</span>
            {alertActions?.(a)}
          </div>
        </div>
      ))}
      {mail && r.status === 'con_novedad' && (
        <p className="muted small">
          Escríbenos a <a className="link" href={inboundMailto(mail, r)}>{mail}</a> con el asunto «Novedad remisión {r.code}» y adjunta los soportes: fotos, guía de la transportadora, etc.
        </p>
      )}
      {closed.length > 0 && (
        <details className="inb-closed">
          <summary>{closed.length} {closed.length === 1 ? 'novedad resuelta' : 'novedades resueltas'}</summary>
          <ul>
            {closed.map((a) => (
              <li key={a.id}><b>{ALERT_KINDS[a.kind]}:</b> {a.message}{a.resolved_note ? <> — <i>{a.resolved_note}</i></> : null} <span className="muted">({dateTime(a.resolved_at)})</span></li>
            ))}
          </ul>
        </details>
      )}

      <div className="inb-actions">
        <Link to={`/remision/${r.id}`} target="_blank" className="btn btn-outline btn-sm"><Icon name="box" size={16} />Ver hoja para la bodega</Link>
        {actions}
      </div>
    </li>
  );
}
