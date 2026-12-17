// Admin · Bodega: todas las remisiones, novedades que reporta la bodega y sincronización.
import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { DispatchBox } from '../hoko/dispatch.jsx';
import { supabase } from '../../lib/supabase.js';
import { friendlyError } from '../../lib/errors.js';
import { useTitle } from '../../lib/useTitle.js';
import { Icon } from '../../components/ui.jsx';
import { useToast } from '../../components/Toast.jsx';
import { Field } from '../auth/AuthShell.jsx';
import { ALERT_KINDS, InboundCard, useInbounds } from '../hoko/inbounds.jsx';
import { SyncButton, useRefreshWarehouse } from '../ambassador-panel/WarehousePage.jsx';

const FILTERS = [['abiertas', 'Abiertas'], ['con_novedad', 'Con novedad'], ['por_enviar', 'Por enviar'], ['en_revision', 'En revisión'], ['recibido', 'Recibidas'], ['cancelado', 'Canceladas'], ['todas', 'Todas']];

function InboundsAdmin() {

  const { notify } = useToast();
  const refresh = useRefreshWarehouse();
  const [filter, setFilter] = useState('abiertas');
  const [search, setSearch] = useState('');
  const [alertFor, setAlertFor] = useState(null);
  const [alertF, setAlertF] = useState({ kind: 'cantidad_diferente', message: '' });
  const q = useInbounds();

  const addAlert = useMutation({
    mutationFn: async ({ id, kind, message }) => {
      const { error } = await supabase.rpc('admin_hoko_add_alert', { p_inbound: id, p_kind: kind, p_message: message });
      if (error) throw error;
    },
    onSuccess: () => { refresh(); setAlertFor(null); setAlertF({ kind: 'cantidad_diferente', message: '' }); notify('Novedad registrada: el embajador ya la ve en su panel'); },
    onError: (e) => notify(friendlyError(e), 'error'),
  });
  const resolve = useMutation({
    mutationFn: async ({ id, note }) => {
      const { error } = await supabase.rpc('admin_hoko_resolve_alert', { p_alert: id, p_note: note });
      if (error) throw error;
    },
    onSuccess: () => { refresh(); notify('Novedad resuelta'); },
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

  const list = useMemo(() => {
    const s = search.trim().toLowerCase();
    return (q.data || []).filter((r) => {
      const okStatus = filter === 'todas' || (filter === 'abiertas' ? !['recibido', 'cancelado'].includes(r.status) : r.status === filter);
      const hay = `${r.code} ${r.product?.name} ${r.ambassador?.brand_name} ${r.snapshot?.product?.hoko_product_id} ${r.snapshot?.product?.sku}`.toLowerCase();
      return okStatus && (!s || hay.includes(s));
    });
  }, [q.data, filter, search]);

  return (
    <div className="pn-stack">
      <header className="pn-head pn-head-row">
        <div>
          <h1>Bodega</h1>
          <p className="muted">Remisiones de los embajadores a la bodega. El stock se suma solo cuando la bodega lo registra (sincronización cada 20 minutos). Cuando la bodega reporte algo (producto equivocado, cantidad distinta, daños), regístralo aquí como novedad: el embajador la ve en su panel.</p>
        </div>
        <SyncButton className="btn btn-green" />
      </header>

      <div className="pn-toolbar">
        <label className="pn-search">
          <Icon name="search" size={18} />
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Código, producto, embajador o ID bodega" aria-label="Buscar remisión" />
        </label>
        <div className="chips" role="tablist" aria-label="Filtrar por estado">
          {FILTERS.map(([v, l]) => (
            <button key={v} type="button" role="tab" aria-selected={filter === v} className={filter === v ? 'on' : ''} onClick={() => setFilter(v)}>{l}</button>
          ))}
        </div>
      </div>

      {q.isLoading ? (
        <div className="skeleton-list">{[0, 1, 2].map((i) => <div key={i} className="skeleton" style={{ height: 160 }} />)}</div>
      ) : q.isError ? (
        <p className="notice notice-error">{friendlyError(q.error)}</p>
      ) : !list.length ? (
        <p className="muted">No hay remisiones con ese filtro.</p>
      ) : (
        <ul className="inb-list">
          {list.map((r) => (
            <InboundCard
              key={r.id}
              r={r}
              showAmbassador
              alertActions={(a) => (
                <button type="button" className="link-btn inb-resolve" disabled={resolve.isPending}
                  onClick={() => {
                    const note = window.prompt('¿Cómo se resolvió? (lo verá el embajador)', '');
                    if (note !== null) resolve.mutate({ id: a.id, note });
                  }}>Marcar resuelta</button>
              )}
              actions={(
                <>
                  {r.status !== 'cancelado' && (
                    <button type="button" className="btn btn-outline btn-sm" onClick={() => setAlertFor(alertFor === r.id ? null : r.id)}>
                      <Icon name="shield" size={16} />Registrar novedad de la bodega
                    </button>
                  )}
                  {!['recibido', 'cancelado'].includes(r.status) && r.received_qty === 0 && (
                    <button type="button" className="link-btn danger" onClick={() => window.confirm(`¿Cancelar la remisión ${r.code}?`) && cancel.mutate(r.id)}>Cancelar</button>
                  )}
                  {alertFor === r.id && (
                    <form className="inb-alert-form form" onSubmit={(e) => {
                      e.preventDefault();
                      if (alertF.message.trim().length < 3) return notify('Escribe qué reportó la bodega.', 'error');
                      addAlert.mutate({ id: r.id, ...alertF });
                    }}>
                      <Field id={`al-kind-${r.id}`} label="Tipo de novedad">
                        <select id={`al-kind-${r.id}`} value={alertF.kind} onChange={(e) => setAlertF((s) => ({ ...s, kind: e.target.value }))}>
                          {Object.entries(ALERT_KINDS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                        </select>
                      </Field>
                      <Field id={`al-msg-${r.id}`} label="Qué reportó la bodega" hint="El embajador verá este texto tal cual.">
                        <textarea id={`al-msg-${r.id}`} rows={3} maxLength={1000} value={alertF.message} onChange={(e) => setAlertF((s) => ({ ...s, message: e.target.value }))}
                          placeholder="Ej.: llegaron 22 unidades, no 24; 2 frascos con la tapa rota." />
                      </Field>
                      <div className="form-actions">
                        <button type="submit" className="btn btn-green btn-sm" disabled={addAlert.isPending}>Guardar novedad</button>
                        <button type="button" className="link-btn" onClick={() => setAlertFor(null)}>Cerrar</button>
                      </div>
                    </form>
                  )}
                </>
              )}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

export default function HokoAdmin() {
  useTitle('Bodega');
  const [tab, setTab] = useState('remisiones');
  return (
    <div className="pn-stack">
      <div className="chips" role="tablist" aria-label="Sección">
        <button type="button" role="tab" aria-selected={tab === 'remisiones'} className={tab === 'remisiones' ? 'on' : ''} onClick={() => setTab('remisiones')}>Remisiones (entradas)</button>
        <button type="button" role="tab" aria-selected={tab === 'despachos'} className={tab === 'despachos' ? 'on' : ''} onClick={() => setTab('despachos')}>Despachos (pedidos)</button>
      </div>
      {tab === 'remisiones' ? <InboundsAdmin /> : <DispatchesAdmin />}
    </div>
  );
}

function DispatchesAdmin() {
  const [onlyOpen, setOnlyOpen] = useState(true);
  const q = useQuery({
    queryKey: ['hoko-dispatches', onlyOpen],
    refetchInterval: 60_000,
    queryFn: async () => {
      let s = supabase.from('hoko_orders')
        .select('*, order:orders (order_number, customer_name, status, shipping_address, needs_review)')
        .order('created_at', { ascending: false }).limit(100);
      if (onlyOpen) s = s.not('status', 'in', '(finalizada,cancelada)');
      const { data, error } = await s;
      if (error) throw error;
      return data;
    },
  });
  return (
    <div className="pn-stack">
      <header className="pn-head">
        <h1>Despachos desde la bodega</h1>
        <p className="muted">Cuando se paga un pedido con productos en la bodega, se crea la orden en la bodega (pago crédito: el flete sale de la wallet de la bodega) y se pide la guía. El estado del pedido avanza solo con las actualizaciones de la guía. Si algo falla (ciudad no encontrada, sin saldo, sin stock), aparece aquí y en el pedido.</p>
      </header>
      <label className="check"><input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} /><span>Solo los que están en curso</span></label>
      {q.isLoading ? <div className="skeleton" style={{ height: 160 }} /> : q.isError ? <p className="notice notice-error">{friendlyError(q.error)}</p> : !q.data.length ? (
        <p className="muted">No hay despachos {onlyOpen ? 'en curso' : ''}.</p>
      ) : (
        <ul className="inb-list">
          {q.data.map((d) => (
            <li key={d.id} className="inb">
              <div className="inb-top">
                <div className="inb-info">
                  <Link to={`/admin/pedidos/${d.order?.order_number}`} className="inb-name link">{d.order?.order_number}</Link>
                  <span className="prod-meta"><span>{d.order?.customer_name}</span><span>{d.order?.shipping_address?.city}, {d.order?.shipping_address?.department}</span></span>
                </div>
              </div>
              <DispatchBox d={d} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
