import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useOutletContext, useSearchParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '../../lib/supabase.js';
import { friendlyError } from '../../lib/errors.js';
import { dateTime } from '../../lib/format.js';
import { useTitle } from '../../lib/useTitle.js';
import { Icon } from '../../components/ui.jsx';
import { useToast } from '../../components/Toast.jsx';
import { Field, FormNotice } from '../auth/AuthShell.jsx';
import { useSite } from '../site/SiteProvider.jsx';
import { hokoInventory, InboundCard, INBOUND_STATUS, supportEmail, useInbounds } from '../hoko/inbounds.jsx';

const FILTERS = [['todas', 'Todas'], ['por_enviar', 'Por enviar'], ['en_revision', 'En revisión'], ['con_novedad', 'Con novedad'], ['recibido', 'Recibidas']];

/** Refresca lo que depende del stock y de las remisiones. */
export function useRefreshWarehouse() {
  const qc = useQueryClient();
  return () => {
    ['hoko-inbounds', 'hoko-open-alerts', 'my-products', 'my-product', 'amb-dashboard', 'catalog', 'admin'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  };
}

/** Botón "Actualizar desde la bodega": trae el stock que la bodega ya registró. */
export function SyncButton({ className = 'btn btn-outline' }) {
  const { notify } = useToast();
  const refresh = useRefreshWarehouse();
  const m = useMutation({
    mutationFn: () => hokoInventory({ action: 'sync' }),
    onSuccess: (r) => {
      refresh();
      if (r?.skipped) notify(`Ya se actualizó hace un momento (${dateTime(r.synced_at)}).`);
      else if (r?.received) notify(`La bodega registró ${r.received} ${r.received === 1 ? 'unidad nueva' : 'unidades nuevas'}.`);
      else notify('Al día: la bodega no ha registrado unidades nuevas.');
    },
    onError: (e) => notify(e.message, 'error'),
  });
  return (
    <button type="button" className={className} disabled={m.isPending} onClick={() => m.mutate()}>
      <Icon name="refresh" size={18} />{m.isPending ? 'Consultando a la bodega…' : 'Actualizar desde la bodega'}
    </button>
  );
}

export default function WarehousePage() {
  useTitle('Bodega');
  const { amb } = useOutletContext();
  const { contact } = useSite();
  const mail = supportEmail(contact);
  const { notify } = useToast();
  const refresh = useRefreshWarehouse();
  const [filter, setFilter] = useState('todas');
  const q = useInbounds({ ambassadorId: amb.id });
  const [sending, setSending] = useState(null);   // remisión a la que se le marca "ya lo envié"
  const [tracking, setTracking] = useState('');

  const markSent = useMutation({
    mutationFn: async ({ id, tracking: t }) => {
      const { error } = await supabase.rpc('hoko_inbound_mark_sent', { p_id: id, p_tracking: t || null });
      if (error) throw error;
    },
    onSuccess: () => { refresh(); setSending(null); setTracking(''); notify('Listo: la remisión quedó en revisión de la bodega'); },
    onError: (e) => notify(friendlyError(e), 'error'),
  });
  const cancel = useMutation({
    mutationFn: async (id) => {
      const { error } = await supabase.rpc('hoko_inbound_cancel', { p_id: id });
      if (error) throw error;
    },
    onSuccess: () => { refresh(); notify('Remisión cancelada'); },
    onError: (e) => notify(friendlyError(e), 'error'),
  });

  const list = useMemo(() => (q.data || []).filter((r) => filter === 'todas' || r.status === filter), [q.data, filter]);
  const counts = useMemo(() => (q.data || []).reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {}), [q.data]);

  return (
    <div className="pn-stack">
      <header className="pn-head pn-head-row">
        <div>
          <h1>Bodega</h1>
          <p className="muted">Tus productos se guardan y despachan desde la bodega. Cada envío lleva una hoja (remisión) para que la bodega sepa qué producto es y cuántas unidades mandaste. El stock aparece en la tienda solo cuando la bodega lo registra.</p>
        </div>
        <div className="form-actions">
          <SyncButton />
          <Link to="/panel/bodega/nueva" className="btn btn-green"><Icon name="truck" size={18} />Nuevo envío a la bodega</Link>
        </div>
      </header>

      <ol className="inb-steps" aria-label="Cómo funciona">
        <li><b>1.</b> Crea el envío: eliges el producto y cuántas unidades mandas. Es una remisión por cada producto o presentación.</li>
        <li><b>2.</b> Imprime la hoja, pégala en la caja y envíala a la bodega.</li>
        <li><b>3.</b> Marca «Ya lo envié». Queda <i>en revisión de la bodega</i>.</li>
        <li><b>4.</b> La bodega cuenta y registra: las unidades quedan a la venta.</li>
      </ol>

      <div className="chips" role="tablist" aria-label="Filtrar por estado">
        {FILTERS.map(([v, l]) => (
          <button key={v} type="button" role="tab" aria-selected={filter === v} className={filter === v ? 'on' : ''} onClick={() => setFilter(v)}>
            {l}{v !== 'todas' && counts[v] ? <em>{counts[v]}</em> : null}
          </button>
        ))}
      </div>

      {q.isLoading ? (
        <div className="skeleton-list">{[0, 1].map((i) => <div key={i} className="skeleton" style={{ height: 160 }} />)}</div>
      ) : q.isError ? (
        <p className="notice notice-error">{friendlyError(q.error)}</p>
      ) : !q.data?.length ? (
        <div className="empty">
          <Icon name="truck" size={40} stroke={1.6} />
          <b>Aún no has enviado productos a la bodega</b>
          <p>Crea tu primer envío: te damos la hoja para pegar en la caja.</p>
          <Link className="btn btn-green" to="/panel/bodega/nueva">Crear mi primer envío</Link>
        </div>
      ) : !list.length ? (
        <p className="muted">No hay remisiones con ese filtro.</p>
      ) : (
        <ul className="inb-list">
          {list.map((r) => (
            <InboundCard key={r.id} r={r} mail={mail} actions={r.status === 'por_enviar' && (
              sending === r.id ? (
                <form className="inb-send" onSubmit={(e) => { e.preventDefault(); markSent.mutate({ id: r.id, tracking }); }}>
                  <input value={tracking} onChange={(e) => setTracking(e.target.value)} maxLength={120} placeholder="Transportadora y guía (opcional)" aria-label="Transportadora y número de guía" />
                  <button type="submit" className="btn btn-green btn-sm" disabled={markSent.isPending}>Confirmar</button>
                  <button type="button" className="link-btn" onClick={() => setSending(null)}>Volver</button>
                </form>
              ) : (
                <>
                  <button type="button" className="btn btn-green btn-sm" onClick={() => { setSending(r.id); setTracking(''); }}><Icon name="truck" size={16} />Ya lo envié</button>
                  <button type="button" className="link-btn danger" onClick={() => window.confirm(`¿Cancelar la remisión ${r.code}?`) && cancel.mutate(r.id)}>Cancelar</button>
                </>
              )
            )} />
          ))}
        </ul>
      )}
      <p className="muted small">Estados: {Object.values(INBOUND_STATUS).map((s) => s.label).join(' · ')}. Si tienes una novedad, escríbenos a <a className="link" href={`mailto:${mail}`}>{mail}</a> con el código de la remisión en el asunto y adjunta fotos, guía y demás soportes.</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
const toNum = (v) => (v === '' ? NaN : Number(String(v).replace(',', '.')));

/** Nuevo envío a la bodega: producto, cantidad, cajas y medidas de una unidad. */
export function NewInboundPage() {
  useTitle('Nuevo envío a la bodega');
  const { amb } = useOutletContext();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const refresh = useRefreshWarehouse();
  const { notify } = useToast();
  const [f, setF] = useState({ product_id: params.get('producto') || '', variant_id: '', quantity: '', boxes: '1', length_cm: '', width_cm: '', height_cm: '', weight_g: '', notes: '' });
  const [errors, setErrors] = useState({});
  const [general, setGeneral] = useState('');
  const [busy, setBusy] = useState(false);

  const products = useQuery({
    queryKey: ['my-products-hoko', amb.id],
    queryFn: async () => {
      const { data, error } = await supabase.from('products')
        .select('id, name, sku, status, inventory_source, weight_grams, length_cm, width_cm, height_cm, variants:product_variants (id, name, sku, sort_order, attributes)')
        .eq('ambassador_id', amb.id).order('name');
      if (error) throw error;
      return data;
    },
  });

  const all = products.data || [];
  const eligible = all.filter((p) => p.inventory_source === 'hoko' && ['pendiente', 'aprobado', 'inactivo'].includes(p.status));
  const blocked = all.filter((p) => p.inventory_source === 'hoko' && ['borrador', 'rechazado'].includes(p.status));
  const product = eligible.find((p) => p.id === f.product_id);
  const variants = [...(product?.variants || [])].sort((a, b) => a.sort_order - b.sort_order);

  // Al elegir el producto se llenan las medidas que ya tenga guardadas.
  useEffect(() => {
    if (!product) return;
    setF((s) => ({
      ...s,
      variant_id: '',
      length_cm: product.length_cm ? String(product.length_cm) : s.length_cm,
      width_cm: product.width_cm ? String(product.width_cm) : s.width_cm,
      height_cm: product.height_cm ? String(product.height_cm) : s.height_cm,
      weight_g: product.weight_grams ? String(product.weight_grams) : s.weight_g,
    }));
  }, [product?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Cada presentación tiene sus propias medidas.
  useEffect(() => {
    const a = variants.find((v) => v.id === f.variant_id)?.attributes;
    if (!a) return;
    const pick = (v, prev) => (v ? String(v) : prev);
    setF((s) => ({ ...s, length_cm: pick(a.depth_cm, s.length_cm), width_cm: pick(a.width_cm, s.width_cm), height_cm: pick(a.height_cm, s.height_cm), weight_g: pick(a.weight_g, s.weight_g) }));
  }, [f.variant_id]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (k) => (e) => { setF((s) => ({ ...s, [k]: e.target.value })); setErrors((er) => ({ ...er, [k]: undefined })); };
  const errProps = (k) => ({ 'aria-invalid': !!errors[k] || undefined, 'aria-describedby': errors[k] ? `ni-${k}-err` : undefined });

  const validate = () => {
    const e = {};
    if (!product) e.product_id = 'Elige el producto.';
    if (variants.length && !f.variant_id) e.variant_id = 'Elige la presentación.';
    const qn = toNum(f.quantity);
    if (!Number.isInteger(qn) || qn < 1 || qn > 100000) e.quantity = 'Escribe cuántas unidades vas a enviar.';
    const b = toNum(f.boxes);
    if (!Number.isInteger(b) || b < 1 || b > 50) e.boxes = 'De 1 a 50 cajas.';
    for (const k of ['length_cm', 'width_cm', 'height_cm']) if (!(toNum(f[k]) >= 0.5 && toNum(f[k]) <= 300)) e[k] = 'En cm.';
    const w = toNum(f.weight_g);
    if (!Number.isInteger(w) || w < 1) e.weight_g = 'Peso de una unidad en gramos.';
    return e;
  };

  const submit = async (ev) => {
    ev.preventDefault();
    setGeneral('');
    const e = validate();
    setErrors(e);
    if (Object.keys(e).length) {
      document.getElementById(`ni-${Object.keys(e)[0]}`)?.focus();
      return setGeneral('Revisa los campos marcados.');
    }
    setBusy(true);
    try {
      const r = await hokoInventory({
        action: 'create_inbound', product_id: f.product_id, variant_id: f.variant_id || null,
        quantity: Number(f.quantity), boxes: Number(f.boxes), weight_g: Number(f.weight_g),
        length_cm: toNum(f.length_cm), width_cm: toNum(f.width_cm), height_cm: toNum(f.height_cm), notes: f.notes,
      });
      refresh();
      notify(`Remisión ${r.code} creada. Imprime la hoja y pégala en la caja.`);
      window.open(`/remision/${r.id}`, '_blank', 'noopener');
      navigate('/panel/bodega');
    } catch (err) {
      if (err.fields) setErrors(err.fields);
      setGeneral(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pn-stack">
      <Link to="/panel/bodega" className="back-link"><Icon name="arrow" size={16} stroke={2.4} /> Bodega</Link>
      <header className="pn-head">
        <h1>Nuevo envío a la bodega</h1>
        <p className="muted">Haz una remisión por cada producto (y por cada presentación, si tiene varias). Al guardar te damos la hoja (remisión) con el ID del producto en la bodega y la cantidad: imprímela y pégala en la caja.</p>
      </header>

      <form className="pe-grid" noValidate onSubmit={submit}>
        <div className="pe-main">
          <section className="panel form">
            <h2 className="panel-title">Producto</h2>
            {products.isLoading ? <div className="skeleton" style={{ height: 56 }} /> : (
              <Field id="ni-product_id" label="¿Qué producto envías?" error={errors.product_id}>
                <select id="ni-product_id" value={f.product_id} onChange={set('product_id')} {...errProps('product_id')}>
                  <option value="">Elige…</option>
                  {eligible.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.sku}</option>)}
                </select>
              </Field>
            )}
            {!products.isLoading && !eligible.length && (
              <p className="notice notice-mute"><Icon name="leaf" size={18} />Primero sube y publica tu producto; después podrás mandar unidades a la bodega. <Link to="/panel/productos/nuevo">Subir producto</Link></p>
            )}
            {blocked.length > 0 && (
              <p className="muted small">No aparecen aquí los borradores ni los rechazados ({blocked.map((p) => p.name).join(', ')}): publícalos primero.</p>
            )}
            {variants.length > 0 && (
              <Field id="ni-variant_id" label="Presentación" hint="Cada presentación es un producto distinto en la bodega: haz una remisión por cada una." error={errors.variant_id}>
                <select id="ni-variant_id" value={f.variant_id} onChange={set('variant_id')} {...errProps('variant_id')}>
                  <option value="">Elige…</option>
                  {variants.map((v) => <option key={v.id} value={v.id}>{v.name} · {v.sku}</option>)}
                </select>
              </Field>
            )}
            <div className="form-2">
              <Field id="ni-quantity" label="Unidades que envías" error={errors.quantity}>
                <input id="ni-quantity" inputMode="numeric" value={f.quantity} onChange={set('quantity')} placeholder="24" {...errProps('quantity')} />
              </Field>
              <Field id="ni-boxes" label="¿En cuántas cajas?" error={errors.boxes}>
                <input id="ni-boxes" inputMode="numeric" value={f.boxes} onChange={set('boxes')} {...errProps('boxes')} />
              </Field>
            </div>
            <Field id="ni-notes" label="Notas para la bodega" optional hint="Ej.: frágil, mantener en lugar fresco, fecha de vencimiento.">
              <textarea id="ni-notes" rows={3} maxLength={500} value={f.notes} onChange={set('notes')} />
            </Field>
          </section>
        </div>

        <aside className="pe-side">
          <section className="panel form">
            <h2 className="panel-title">Medidas y peso de una sola unidad</h2>
            <p className="muted small">Mide y pesa <b>un solo producto</b> ya en su empaque, no la caja en la que mandas todas las unidades. La bodega las usa para guardar el producto y cotizar los envíos a los clientes.</p>
            <div className="form-2">
              <Field id="ni-length_cm" label="Fondo (cm)" error={errors.length_cm}><input id="ni-length_cm" inputMode="decimal" value={f.length_cm} onChange={set('length_cm')} {...errProps('length_cm')} /></Field>
              <Field id="ni-width_cm" label="Ancho (cm)" error={errors.width_cm}><input id="ni-width_cm" inputMode="decimal" value={f.width_cm} onChange={set('width_cm')} {...errProps('width_cm')} /></Field>
              <Field id="ni-height_cm" label="Alto (cm)" error={errors.height_cm}><input id="ni-height_cm" inputMode="decimal" value={f.height_cm} onChange={set('height_cm')} {...errProps('height_cm')} /></Field>
              <Field id="ni-weight_g" label="Peso (g)" error={errors.weight_g}><input id="ni-weight_g" inputMode="numeric" value={f.weight_g} onChange={set('weight_g')} {...errProps('weight_g')} /></Field>
            </div>
          </section>
          <div className="pe-actions">
            <FormNotice>{general}</FormNotice>
            <button type="submit" className="btn btn-green btn-block" disabled={busy || !eligible.length}>{busy ? 'Creando en la bodega…' : 'Crear remisión e imprimir hoja'}</button>
            <p className="muted small center">El stock no aparece en la tienda hasta que la bodega reciba y registre la mercancía.</p>
          </div>
        </aside>
      </form>
    </div>
  );
}
