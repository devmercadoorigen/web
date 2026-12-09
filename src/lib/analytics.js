import { supabase } from './supabase.js';
import { getSessionId, optedOut } from '../features/recommendations/track.js';

/*
 * Analítica de la tienda, en dos capas:
 *
 *  1. Propia (Supabase, tabla page_views): una fila por página vista, con el
 *     id aleatorio del navegador. Sin cookies ni datos personales; es lo que
 *     muestra el Resumen del admin. Se apaga con "No rastrear" / GPC.
 *
 *  2. Externa (opcional): Google Analytics 4 (VITE_GA_ID=G-XXXX) y Meta Pixel
 *     (VITE_META_PIXEL_ID) y Microsoft Clarity (VITE_CLARITY_ID: grabaciones
 *     de sesión y mapas de calor) y Google Tag Manager (VITE_GTM_ID=GTM-XXXX:
 *     recibe page_view y los eventos de comercio en el dataLayer, en el
 *     formato estándar de GA4). Usan cookies, así que solo se cargan cuando el
 *     visitante acepta en el aviso de cookies. Sin las variables no se carga
 *     nada ni se muestra el aviso.
 *
 *  El admin, el panel del embajador y la remisión no se registran
 *  (no usan RootLayout, y el servidor también los descarta).
 */

const GA_ID = (import.meta.env.VITE_GA_ID || '').trim();
const PIXEL_ID = (import.meta.env.VITE_META_PIXEL_ID || '').trim();
const CLARITY_ID = (import.meta.env.VITE_CLARITY_ID || '').trim();
const GTM_ID = (import.meta.env.VITE_GTM_ID || '').trim();
const CONSENT_KEY = 'mo-cookies';
const VISIT_KEY = 'mo-visit';
const VISIT_GAP = 30 * 60_000;
const CURRENCY = 'COP';

export const hasExternalAnalytics = !!(GA_ID || PIXEL_ID || CLARITY_ID || GTM_ID);

/* ------------------------------------------------------------------ */
/* Consentimiento de cookies (solo para las herramientas externas)     */
/* ------------------------------------------------------------------ */
const consentListeners = new Set();

/** 'granted' | 'denied' | null (no ha elegido). Con GPC/DNT es 'denied'. */
export function getConsent() {
  if (optedOut()) return 'denied';
  try {
    const v = localStorage.getItem(CONSENT_KEY);
    return v === 'granted' || v === 'denied' ? v : null;
  } catch {
    return null;
  }
}

export function setConsent(value) {
  try { localStorage.setItem(CONSENT_KEY, value); } catch { /* sin almacenamiento */ }
  if (value === 'granted' && !loaded) {
    loadExternal();
    // La página en la que estaba cuando aceptó.
    if (lastPath) externalPageview(lastPath + location.search);
  } else if (value === 'granted' && loaded) {
    window.clarity?.('consent');
    window.fbq?.('consent', 'grant');
    window.gtag?.('consent', 'update', { analytics_storage: 'granted', ad_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted' });
  } else if (loaded) {
    window.gtag?.('consent', 'update', { analytics_storage: 'denied', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' });
    window.clarity?.('consent', false);
    window.fbq?.('consent', 'revoke');
  }
  consentListeners.forEach((fn) => fn(value));
}

export function onConsentChange(fn) {
  consentListeners.add(fn);
  return () => consentListeners.delete(fn);
}

/** Pide reabrir el aviso (enlace "Cookies" del pie de página). */
export function openCookieSettings() {
  consentListeners.forEach((fn) => fn('ask'));
}

/* ------------------------------------------------------------------ */
/* Carga de GA4, Tag Manager, Clarity y Meta Pixel                    */
/* ------------------------------------------------------------------ */
let loaded = false;
let lastPath = null;

function addScript(src) {
  const s = document.createElement('script');
  s.async = true;
  s.src = src;
  document.head.appendChild(s);
}

function loadExternal() {
  if (loaded || !hasExternalAnalytics || typeof window === 'undefined') return;
  loaded = true;

  if (GA_ID || GTM_ID) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = function gtag() { window.dataLayer.push(arguments); };
    window.gtag('consent', 'default', { analytics_storage: 'granted', ad_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted' });
    window.gtag('js', new Date());
  }

  if (GTM_ID) {
    window.dataLayer.push({ 'gtm.start': Date.now(), event: 'gtm.js' });
    addScript(`https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(GTM_ID)}`);
  }

  if (GA_ID) {
    // page_view lo enviamos nosotros en cada cambio de ruta (es una SPA).
    window.gtag('config', GA_ID, { send_page_view: false });
    addScript(`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(GA_ID)}`);
  }

  if (CLARITY_ID) {
    window.clarity = window.clarity || function clarity() { (window.clarity.q = window.clarity.q || []).push(arguments); };
    addScript(`https://www.clarity.ms/tag/${encodeURIComponent(CLARITY_ID)}`);
    window.clarity('consent');
  }

  if (PIXEL_ID) {
    /* eslint-disable */
    !function (f, b, e, v, n, t, s) { if (f.fbq) return; n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments) }; if (!f._fbq) f._fbq = n; n.push = n; n.loaded = !0; n.version = '2.0'; n.queue = []; t = b.createElement(e); t.async = !0; t.src = v; s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s) }(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
    /* eslint-enable */
    window.fbq('init', PIXEL_ID);
  }
}

const externalOn = () => loaded && getConsent() === 'granted';

/** Evento para Tag Manager (formato de comercio electrónico de GA4). */
function dl(event, data) {
  if (!GTM_ID) return;
  if (data?.ecommerce) window.dataLayer.push({ ecommerce: null }); // limpia el anterior
  window.dataLayer.push({ event, ...data });
}

function externalPageview(path) {
  if (!externalOn()) return;
  if (GA_ID) window.gtag('event', 'page_view', { page_path: path, page_location: location.href, page_title: document.title });
  dl('page_view', { page_path: path, page_location: location.href, page_title: document.title });
  window.fbq?.('track', 'PageView');
}

if (typeof window !== 'undefined' && getConsent() === 'granted') loadExternal();

/* ------------------------------------------------------------------ */
/* Páginas vistas                                                      */
/* ------------------------------------------------------------------ */
function device() {
  try {
    const w = Math.min(window.screen?.width || window.innerWidth, window.innerWidth);
    const touch = window.matchMedia?.('(pointer: coarse)').matches;
    if (w < 768) return 'movil';
    if (touch && w < 1200) return 'tablet';
  } catch { /* por defecto escritorio */ }
  return 'escritorio';
}

/** ¿Empieza una visita? (pestaña nueva o 30 min sin actividad) */
function isLanding() {
  const now = Date.now();
  let last = 0;
  try {
    last = Number(sessionStorage.getItem(VISIT_KEY)) || 0;
    sessionStorage.setItem(VISIT_KEY, String(now));
  } catch { /* sin almacenamiento: cada página cuenta como entrada */ }
  return !last || now - last > VISIT_GAP;
}

function externalReferrer() {
  try {
    if (!document.referrer) return null;
    const host = new URL(document.referrer).hostname;
    return host && host !== location.hostname ? host : null;
  } catch {
    return null;
  }
}

function utm() {
  const q = new URLSearchParams(location.search);
  const out = {};
  for (const k of ['source', 'medium', 'campaign']) {
    const v = q.get(`utm_${k}`);
    if (v) out[k] = v.slice(0, 120);
  }
  // Clics de anuncios sin UTM
  if (!out.source && q.has('gclid')) Object.assign(out, { source: 'google', medium: 'cpc' });
  if (!out.source && q.has('fbclid')) out.source = 'facebook';
  return out;
}

/** Registra la página actual (la llama <AnalyticsTracker /> en cada cambio de ruta). */
export function pageview(pathname) {
  if (typeof window === 'undefined' || pathname === lastPath) return;
  lastPath = pathname;

  externalPageview(pathname + location.search);

  if (optedOut()) return;
  const landing = isLanding();
  supabase
    .rpc('track_page_view', {
      p_session_id: getSessionId(),
      p_path: pathname,
      p_referrer: landing ? externalReferrer() : null,
      p_utm: landing ? utm() : {},
      p_device: device(),
      p_landing: landing,
    })
    .then(() => {}, () => { /* la analítica no es crítica */ });
}

/* ------------------------------------------------------------------ */
/* Eventos de comercio (externos; lo propio ya lo hace track.js)      */
/* ------------------------------------------------------------------ */
const toItems = (lines) => lines.map((l) => ({ item_id: l.id, item_name: l.name, price: l.price, quantity: l.qty || 1 }));

export function trackViewItem({ id, name, price, category }) {
  if (!externalOn() || !id) return;
  const ecommerce = { currency: CURRENCY, value: price, items: [{ item_id: id, item_name: name, price, item_category: category }] };
  if (GA_ID) window.gtag('event', 'view_item', ecommerce);
  dl('view_item', { ecommerce });
  window.fbq?.('track', 'ViewContent', { content_ids: [id], content_name: name, content_type: 'product', value: price, currency: CURRENCY });
}

export function trackAddToCart({ id, name, price, qty = 1 }) {
  if (!externalOn() || !id) return;
  const ecommerce = { currency: CURRENCY, value: price * qty, items: [{ item_id: id, item_name: name, price, quantity: qty }] };
  if (GA_ID) window.gtag('event', 'add_to_cart', ecommerce);
  dl('add_to_cart', { ecommerce });
  window.fbq?.('track', 'AddToCart', { content_ids: [id], content_name: name, content_type: 'product', value: price * qty, currency: CURRENCY });
}

export function trackBeginCheckout(lines, value) {
  if (!externalOn() || !lines.length) return;
  const ecommerce = { currency: CURRENCY, value, items: toItems(lines) };
  if (GA_ID) window.gtag('event', 'begin_checkout', ecommerce);
  dl('begin_checkout', { ecommerce });
  window.fbq?.('track', 'InitiateCheckout', { content_ids: lines.map((l) => l.id), num_items: lines.reduce((s, l) => s + l.qty, 0), value, currency: CURRENCY });
}

/** Compra aprobada; una sola vez por pedido en este navegador. */
export function trackPurchase({ orderNumber, total }) {
  if (!externalOn() || !orderNumber) return;
  const key = `mo-purchase:${orderNumber}`;
  try {
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, '1');
  } catch { /* sin almacenamiento */ }
  const ecommerce = { transaction_id: orderNumber, currency: CURRENCY, value: total };
  if (GA_ID) window.gtag('event', 'purchase', ecommerce);
  dl('purchase', { ecommerce });
  window.fbq?.('track', 'Purchase', { value: total, currency: CURRENCY }, { eventID: orderNumber });
}
