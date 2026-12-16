import { money } from '../../lib/format.js';
import { Icon } from '../../components/ui.jsx';

/** Comisión de Mercado Origen según el precio de venta (IVA incluido). `to: null` = en adelante. */
export const COMMISSION_TIERS = [
  { from: 1, to: 19_999, pct: 48 },
  { from: 20_000, to: 49_999, pct: 40 },
  { from: 50_000, to: 99_999, pct: 30 },
  { from: 100_000, to: 149_999, pct: 27 },
  { from: 150_000, to: null, pct: 25 },
];

export function commissionTier(price) {
  if (!price || price < 1) return null;
  return COMMISSION_TIERS.find((t) => t.to === null || price <= t.to) ?? null;
}

export function CommissionButton({ open, onToggle }) {
  return (
    <button
      type="button"
      className={`commission-btn${open ? ' is-open' : ''}`}
      onClick={onToggle}
      aria-expanded={open}
      aria-controls="commission-info"
      aria-label="Ver la comisión de Mercado Origen según el precio"
      title="Comisión de Mercado Origen"
    >
      <Icon name="alert" size={18} />
    </button>
  );
}

export function CommissionTable({ price }) {
  const tier = commissionTier(price);
  const fee = tier ? Math.round((price * tier.pct) / 100) : 0;
  return (
    <div className="commission" id="commission-info" role="region" aria-label="Comisión de Mercado Origen">
      <p className="commission-title">Comisión de Mercado Origen sobre el precio de venta</p>
      <p className="muted small">Rangos de precio con IVA incluido.</p>
      <table className="commission-table">
        <thead>
          <tr><th scope="col">Desde</th><th scope="col">Hasta</th><th scope="col">Comisión</th></tr>
        </thead>
        <tbody>
          {COMMISSION_TIERS.map((t) => (
            <tr key={t.from} className={t === tier ? 'is-current' : undefined} aria-current={t === tier ? 'true' : undefined}>
              <td>{money(t.from)}</td>
              <td>{t.to === null ? 'En adelante' : money(t.to)}</td>
              <td>{t.pct}%</td>
            </tr>
          ))}
        </tbody>
      </table>
      {tier && (
        <p className="commission-calc">
          Con {money(price)}, la comisión es del <b>{tier.pct}%</b>: <b>{money(fee)}</b> por unidad vendida.
        </p>
      )}
    </div>
  );
}
