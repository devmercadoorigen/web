// Hoja de remisión para Hoko: va dentro/encima de la caja. Página aparte, lista para imprimir.
import { useEffect } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { supabase } from '../../lib/supabase.js';
import { longDate } from '../../lib/format.js';
import { useTitle } from '../../lib/useTitle.js';
import { PageLoader } from '../../components/PageLoader.jsx';
import { Icon } from '../../components/ui.jsx';
import { INBOUND_SELECT, INBOUND_STATUS } from './inbounds.jsx';
import './sheet.css';

const cm = (v) => (v ? `${String(v).replace('.', ',')} cm` : '—');

export default function InboundSheet() {
  const { id } = useParams();
  const q = useQuery({
    queryKey: ['hoko-inbound-sheet', id],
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
    document.documentElement.classList.add('sheet-page');
    return () => document.documentElement.classList.remove('sheet-page');
  }, []);

  if (q.isLoading) return <PageLoader />;
  if (!r) {
    return (
      <div className="sheet-empty">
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

  return (
    <div className="sheet-wrap">
      <div className="sheet-tools no-print">
        <span>Imprime esta hoja: una copia va con la mercancía y los rótulos se pegan en cada caja.</span>
        <button type="button" className="btn btn-green" onClick={() => window.print()}><Icon name="box" size={18} />Imprimir</button>
      </div>

      <article className="sheet">
        {cancelled && <p className="sheet-void">REMISIÓN CANCELADA · NO ENVIAR</p>}
        <header className="sheet-head">
          <img src="/brand/logo-horizontal.svg" alt="Mercado Origen" width="190" height="48" />
          <div className="sheet-title">
            <span>Remisión de ingreso a bodega Hoko</span>
            <b className="sheet-code">{r.code}</b>
            <span>{longDate(r.created_at)}</span>
          </div>
        </header>

        <section className="sheet-key" aria-label="Datos para registrar en Hoko">
          <div><span>ID producto Hoko</span><b>{p.hoko_product_id}</b></div>
          <div><span>Referencia Hoko</span><b>{p.hoko_reference}</b></div>
          <div><span>Unidades enviadas</span><b>{r.quantity}</b></div>
          <div><span>Cajas</span><b>{r.boxes}</b></div>
        </section>

        <table className="sheet-table">
          <thead>
            <tr><th>Producto</th><th>SKU Mercado Origen</th><th>ID stock Hoko</th><th>Cantidad</th></tr>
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
        <p className="sheet-dims">Una unidad empacada: {cm(p.length_cm)} × {cm(p.width_cm)} × {cm(p.height_cm)} · {p.weight_g ? `${p.weight_g} g` : '—'}</p>

        <div className="sheet-cols">
          <section>
            <h2>Remitente (embajador)</h2>
            <p><b>{s.brand_name}</b> ({s.code})</p>
            {s.legal_name && <p>{s.legal_name}{s.id_number ? ` · ${s.id_type || 'Doc.'} ${s.id_number}` : ''}</p>}
            {s.municipality && <p>{s.municipality}, Huila</p>}
            {s.phone && <p>Tel. {s.phone}</p>}
          </section>
          <section>
            <h2>Destino</h2>
            <p><b>{c?.name || 'Bodega Hoko'}</b></p>
            {c?.address && <p>{c.address}</p>}
            {c?.city && <p>{c.city}</p>}
            <p>Tienda: Mercado Origen</p>
          </section>
        </div>

        {r.notes && <p className="sheet-notes"><b>Notas:</b> {r.notes}</p>}

        <section className="sheet-hoko">
          <h2>Para Hoko</h2>
          <ol>
            <li>Registrar un <b>Ingreso</b> (no un Conteo) en el producto <b>ID {p.hoko_product_id}</b>{p.variant ? <> · variante <b>{p.variant}</b></> : null} (stock <b>{p.hoko_stock_id ?? '—'}</b>, referencia <b>{p.hoko_reference}</b>) de la tienda Mercado Origen, con motivo <b>«Otro»</b> y la nota <b>{r.code}</b>.</li>
            <li>Si el producto no corresponde, llega dañado o la cantidad no es <b>{r.quantity}</b>, reportarlo a Mercado Origen citando <b>{r.code}</b>{contact.whatsapp ? ` · WhatsApp ${contact.whatsapp}` : ''}{contact.email ? ` · ${contact.email}` : ''}.</li>
          </ol>
          <div className="sheet-sign">
            <div><span>Unidades recibidas</span></div>
            <div><span>Fecha</span></div>
            <div><span>Nombre y firma</span></div>
          </div>
        </section>

        <p className="sheet-foot">Estado en Mercado Origen: {INBOUND_STATUS[r.status]?.label}. El stock se publica en la tienda cuando Hoko registra la mercancía.</p>
      </article>

      <article className="sheet sheet-labels" aria-label="Rótulos para las cajas">
        <p className="sheet-cut no-print">Rótulos: recorta y pega uno en cada caja.</p>
        <div className="labels">
          {boxes.map((n) => (
            <div key={n} className="label">
              <span className="label-top">Mercado Origen → Bodega Hoko</span>
              <b className="label-code">{r.code}</b>
              <span className="label-prod">{productName}</span>
              <span>ID Hoko <b>{p.hoko_product_id}</b> · Ref. <b>{p.hoko_reference}</b></span>
              <span>Total remisión: <b>{r.quantity} und.</b></span>
              <b className="label-box">Caja {n} de {r.boxes}</b>
            </div>
          ))}
        </div>
      </article>
    </div>
  );
}
