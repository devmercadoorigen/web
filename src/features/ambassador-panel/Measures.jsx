import { Field } from '../auth/AuthShell.jsx';

/** Medidas de una unidad empacada. Las claves son las que lee el cotizador (products.package / variants.attributes). */
export const MEASURES = [
  { key: 'height_cm', label: 'Alto (cm)', error: 'Escribe el alto en cm.' },
  { key: 'width_cm', label: 'Ancho (cm)', error: 'Escribe el ancho en cm.' },
  { key: 'depth_cm', label: 'Fondo (cm)', error: 'Escribe el fondo en cm.' },
  { key: 'weight_g', label: 'Peso (g)', error: 'Escribe el peso en gramos, sin decimales.' },
];
export const EMPTY_MEASURES = { height_cm: '', width_cm: '', depth_cm: '', weight_g: '' };

/** Número válido para la base, o null (acepta coma decimal). */
export function measure(key, value) {
  const s = String(value ?? '').trim().replace(',', '.');
  const n = s === '' ? NaN : Number(s);
  if (key === 'weight_g') return Number.isInteger(n) && n >= 1 && n <= 100000 ? n : null;
  return n >= 0.5 && n <= 300 ? Math.round(n * 10) / 10 : null;
}
export const toMeasures = (o) => Object.fromEntries(MEASURES.map(({ key }) => [key, measure(key, o[key])]));
export const fromMeasures = (o) => Object.fromEntries(MEASURES.map(({ key }) => [key, o?.[key] ? String(o[key]) : '']));

/** La variante más voluminosa: sus medidas representan al producto en la bodega. */
export function largest(list) {
  const volume = (m) => (m.height_cm || 0) * (m.width_cm || 0) * (m.depth_cm || 0);
  return list.reduce((a, b) => (volume(b) > volume(a) ? b : a));
}

export function MeasureFields({ idPrefix, values, errors, errorKey = (k) => k, onChange }) {
  return (
    <div className="measures">
      {MEASURES.map(({ key, label }) => {
        const id = `${idPrefix}-${key}`;
        const error = errors[errorKey(key)];
        return (
          <Field key={key} id={id} label={label} error={error}>
            <input
              id={id}
              inputMode={key === 'weight_g' ? 'numeric' : 'decimal'}
              value={values[key]}
              onChange={(e) => onChange(key, e.target.value)}
              aria-required="true"
              aria-invalid={!!error || undefined}
              aria-describedby={error ? `${id}-err` : undefined}
            />
          </Field>
        );
      })}
    </div>
  );
}
