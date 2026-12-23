// Hoja de remisión para la bodega: va dentro/encima de la caja. Página aparte, lista para imprimir.
import { useEffect } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { supabase } from '../../lib/supabase.js';
import { dateTime, longDate, money } from '../../lib/format.js';
import { useTitle } from '../../lib/useTitle.js';
import { PageLoader } from '../../components/PageLoader.jsx';
import { Icon } from '../../components/ui.jsx';
import { INBOUND_SELECT, INBOUND_STATUS, supportEmail } from './inbounds.jsx';
import './sheet.css';

const cm = (v) => (v ? `${String(v).replace('.', ',')} cm` : '—');

export default function InboundSheet() {
  const { id } = useParams();
  const q = useQuery({
    queryKey: ['hoko-inbound-rem', id],
    queryFn: async () => {
      const [r, c] = await Promise.all([
        supabase.from('hoko_inbounds').select(INBOUND_SELECT).eq('id', id).maybeSingle(),
        supabase.from('site_settings').select('value').eq('key', 'contact').maybeSingle(),
      ]);
      if (r.error) throw r.error;
      return { r: r.data, contact: c.data?.value || {} };
    },
  });
  const r = q.data?.r;
  useTitle(r ? `Remisión ${r.code}` : 'Remisión');

  useEffect(() => {
    document.documentElement.classList.add('rem-page');
    return () => document.documentElement.classList.remove('rem-page');
  }, []);

  if (q.isLoading) return <PageLoader />;
  if (!r) {
    return (
      <div className="rem-empty">
        <Icon name="box" size={40} stroke={1.6} />
        <b>No encontramos esta remisión</b>
        <Link to="/panel/bodega" className="btn btn-green">Volver</Link>
      </div>
    );
  }

  const p = r.snapshot?.product ?? {};
  const s = r.snapshot?.sender ?? {};
  const c = r.snapshot?.cellar;
  const contact = q.data.contact;
  const productName = p.variant ? `${p.name} · ${p.variant}` : p.name;
  const boxes = Array.from({ length: Math.min(r.boxes, 50) }, (_, i) => i + 1);
  const cancelled = r.status === 'cancelado';
  // Resumen del envío
  const perBox = Math.ceil(r.quantity / Math.max(1, r.boxes));
  const totalKg = p.weight_g ? (p.weight_g * r.quantity) / 1000 : null;
  const price = r.product?.price ?? null;
  const fmtKg = (v) => `${v.toLocaleString('es-CO', { maximumFractionDigits: 2 })} kg`;

  return (
    <div className="rem-wrap">
      <div className="rem-tools no-print">
        <span>Imprime esta hoja: una copia va con la mercancía y los rótulos se pegan en cada caja.</span>
        <button type="button" className="btn btn-green" onClick={() => window.print()}><Icon name="box" size={18} />Imprimir</button>
      </div>

      <article className="rem">
        {cancelled && <p className="rem-void">REMISIÓN CANCELADA · NO ENVIAR</p>}
        <header className="rem-head">
          <img src="/brand/logo-horizontal.svg" alt="Mercado Origen" width="190" height="48" />
          <div className="rem-title">
            <span>Remisión de ingreso a bodega</span>
            <b className="rem-code">{r.code}</b>
            <span>{longDate(r.created_at)}</span>
          </div>
        </header>

        <section className="rem-summary" aria-label="Resumen del envío">
          <h2>Resumen del envío</h2>
          <dl>
            <div><dt>Producto</dt><dd><b>{p.name}</b></dd></div>
            {p.variant && <div><dt>Presentación</dt><dd>{p.variant}</dd></div>}
            <div><dt>Unidades enviadas</dt><dd><b>{r.quantity}</b></dd></div>
            <div><dt>Cajas</dt><dd>{r.boxes}{r.boxes > 1 ? ` (≈ ${perBox} unidades por caja)` : ''}</dd></div>
            <div><dt>Peso</dt><dd>{p.weight_g ? `${p.weight_g} g por unidad${totalKg ? ` · ≈ ${fmtKg(totalKg)} en total` : ''}` : '—'}</dd></div>
            <div><dt>Medidas por unidad (fondo × ancho × alto)</dt><dd>{cm(p.length_cm)} × {cm(p.width_cm)} × {cm(p.height_cm)}</dd></div>
            {price && <div><dt>Valor de la mercancía</dt><dd>{money(price * r.quantity)} <span className="rem-muted">({r.quantity} × {money(price)}, precio de venta)</span></dd></div>}
            <div><dt>Estado</dt><dd>{INBOUND_STATUS[r.status]?.label ?? r.status}</dd></div>
            {r.sent_at && <div><dt>Enviado</dt><dd>{dateTime(r.sent_at)}{r.tracking ? ` · ${r.tracking}` : ''}</dd></div>}
            {r.received_qty > 0 && <div><dt>Registrado por la bodega</dt><dd>{r.received_qty} de {r.quantity} unidades{r.received_at ? ` · ${dateTime(r.received_at)}` : ''}</dd></div>}
            {r.notes && <div><dt>Notas</dt><dd>{r.notes}</dd></div>}
          </dl>
        </section>

        <section className="rem-key" aria-label="Datos para registrar en la bodega">
          <div><span>ID producto en bodega</span><b>{p.hoko_product_id}</b></div>
          <div><span>Referencia en bodega</span><b>{p.hoko_reference}</b></div>
          <div><span>Unidades enviadas</span><b>{r.quantity}</b></div>
          <div><span>Cajas</span><b>{r.boxes}</b></div>
        </section>

        <table className="rem-table">
          <thead>
            <tr><th>Producto</th><th>SKU Mercado Origen</th><th>ID stock en bodega</th><th>Cantidad</th></tr>
          </thead>
          <tbody>
            <tr>
              <td><b>{productName}</b></td>
              <td>{p.sku}</td>
              <td>{p.hoko_stock_id ?? '—'}</td>
              <td className="num">{r.quantity}</td>
            </tr>
          </tbody>
        </table>
        <p className="rem-dims">Una sola unidad empacada (no la caja de envío): {cm(p.length_cm)} × {cm(p.width_cm)} × {cm(p.height_cm)} · {p.weight_g ? `${p.weight_g} g` : '—'}</p>

        <div className="rem-cols">
          <section>
            <h2>Remitente (embajador)</h2>
            <p><b>{s.brand_name}</b> ({s.code})</p>
            {s.legal_name && <p>{s.legal_name}{s.id_number ? ` · ${s.id_type || 'Doc.'} ${s.id_number}` : ''}</p>}
            {s.municipality && <p>{s.municipality}, Huila</p>}
            {s.phone && <p>Tel. {s.phone}</p>}
          </section>
          <section>
            <h2>Destino</h2>
            <p><b>{c?.name || 'Bodega'}</b></p>
            {c?.address && <p>{c.address}</p>}
            {c?.city && <p>{c.city}</p>}
            <p>Tienda: Mercado Origen</p>
          </section>
        </div>


        <section className="rem-hoko">
          <h2>Para la bodega</h2>
          <ol>
            <li>Registrar un <b>Ingreso</b> (no un Conteo) en el producto <b>ID {p.hoko_product_id}</b>{p.variant ? <> · variante <b>{p.variant}</b></> : null} (stock <b>{p.hoko_stock_id ?? '—'}</b>, referencia <b>{p.hoko_reference}</b>) de la tienda Mercado Origen, con motivo <b>«Otro»</b> y la nota <b>{r.code}</b>.</li>
            <li>Si el producto no corresponde, llega dañado o la cantidad no es <b>{r.quantity}</b>, reportarlo por correo a <b>{supportEmail(contact)}</b> con el asunto <b>«Novedad remisión {r.code}»</b> y adjuntar fotos o soportes.</li>
          </ol>
          <div className="rem-sign">
            <div><span>Unidades recibidas</span></div>
            <div><span>Fecha</span></div>
            <div><span>Nombre y firma</span></div>
          </div>
        </section>

        <p className="rem-foot">Estado en Mercado Origen: {INBOUND_STATUS[r.status]?.label}. El stock se publica en la tienda cuando la bodega registra la mercancía.</p>
      </article>

      <article className="rem rem-labels" aria-label="Rótulos para las cajas">
        <p className="rem-cut no-print">Rótulos: recorta y pega uno en cada caja.</p>
        <div className="labels">
          {boxes.map((n) => (
            <div key={n} className="label">
              <span className="label-top">Mercado Origen → Bodega</span>
              <b className="label-code">{r.code}</b>
              <span className="label-prod">{productName}</span>
              <span>ID bodega <b>{p.hoko_product_id}</b> · Ref. <b>{p.hoko_reference}</b></span>
              <span>Total remisión: <b>{r.quantity} und.</b></span>
              <b className="label-box">Caja {n} de {r.boxes}</b>
            </div>
          ))}
        </div>
      </article>
    </div>
  );
}
