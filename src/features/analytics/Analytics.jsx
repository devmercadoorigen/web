import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { getConsent, hasExternalAnalytics, onConsentChange, pageview, setConsent } from '../../lib/analytics.js';

/** Registra cada página de la tienda (analítica propia + GA4/Pixel si hay consentimiento). */
export function AnalyticsTracker() {
  const { pathname } = useLocation();
  useEffect(() => {
    // Espera a que la página ponga su título (useTitle) antes de enviarlo a GA4.
    const t = setTimeout(() => pageview(pathname), 300);
    return () => clearTimeout(t);
  }, [pathname]);
  return null;
}

/**
 * Aviso de cookies. Solo aparece si están configurados GA4 o Meta Pixel y el
 * visitante aún no ha elegido (con "No rastrear"/GPC nunca aparece).
 */
export function CookieBanner() {
  const [open, setOpen] = useState(() => hasExternalAnalytics && getConsent() === null);
  useEffect(() => onConsentChange((v) => setOpen(v === 'ask' && hasExternalAnalytics)), []);
  if (!open) return null;
  const choose = (v) => { setConsent(v); setOpen(false); };
  return (
    <aside className="cookie-banner" role="region" aria-label="Aviso de cookies">
      <p>
        Usamos cookies de analítica (Google, Meta y Microsoft Clarity) para saber cómo se usa la tienda y mejorar nuestras campañas.
        Puedes aceptarlas o seguir solo con las necesarias. <Link to="/tratamiento-de-datos" className="link">Más información</Link>
      </p>
      <div className="cookie-actions">
        <button type="button" className="btn btn-outline" onClick={() => choose('denied')}>Solo necesarias</button>
        <button type="button" className="btn btn-green" onClick={() => choose('granted')}>Aceptar</button>
      </div>
    </aside>
  );
}
