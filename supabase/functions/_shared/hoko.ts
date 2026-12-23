// Cliente de la API de la bodega (transportadora). Docs: https://hoko.com.co/api-documentation
// (OpenAPI en https://hoko.com.co/api-docs/openapi.yaml).
//   · POST /login                   -> token Bearer (se guarda en hoko_session y se reutiliza)
//   · GET  /member/get-cities       -> ciudades (id = city_to)
//   · GET  /member/get-states       -> departamentos
//   · POST /member/stock/quotation  -> transportadoras disponibles con su flete
// Todas las peticiones van en multipart/form-data, como pide la bodega.
// Secretos: HOKO_EMAIL, HOKO_PASSWORD y opcional HOKO_API_URL (por defecto Colombia).
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

const BASE = (Deno.env.get('HOKO_API_URL') ?? 'https://hoko.com.co/api').replace(/\/$/, '');
const TIMEOUT_MS = 12_000;

export class HokoError extends Error {
  constructor(message: string, public status = 0, public code?: string) {
    super(message);
  }
}

export const hokoConfigured = () => !!(Deno.env.get('HOKO_EMAIL') && Deno.env.get('HOKO_PASSWORD'));

let memToken: { token: string; exp: number } | null = null;

/** Vencimiento del JWT (o 12 horas si no se puede leer). */
function tokenExp(token: string): number {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const exp = JSON.parse(atob(part)).exp;
    if (typeof exp === 'number') return exp * 1000;
  } catch { /* token opaco */ }
  return Date.now() + 12 * 3600_000;
}

async function login(sb: SupabaseClient): Promise<string> {
  const email = Deno.env.get('HOKO_EMAIL');
  const password = Deno.env.get('HOKO_PASSWORD');
  if (!email || !password) throw new HokoError('Faltan HOKO_EMAIL y HOKO_PASSWORD.');
  const form = new FormData();
  form.set('email', email);
  form.set('password', password);
  const res = await fetch(`${BASE}/login`, { method: 'POST', body: form, headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body?.token) throw new HokoError(`Bodega (login): ${body?.message ?? res.status}`, res.status);
  const exp = tokenExp(body.token);
  memToken = { token: body.token, exp };
  const { error } = await sb.from('hoko_session').upsert({ id: true, token: body.token, expires_at: new Date(exp).toISOString(), updated_at: new Date().toISOString() });
  if (error) console.error('hoko_session', error);
  return body.token;
}

async function token(sb: SupabaseClient, fresh = false): Promise<string> {
  const margin = 5 * 60_000;
  if (!fresh && memToken && memToken.exp - margin > Date.now()) return memToken.token;
  if (!fresh) {
    const { data } = await sb.from('hoko_session').select('token, expires_at').eq('id', true).maybeSingle();
    if (data && new Date(data.expires_at).getTime() - margin > Date.now()) {
      memToken = { token: data.token, exp: new Date(data.expires_at).getTime() };
      return data.token;
    }
  }
  return login(sb);
}

/** Petición autenticada; si el token venció (401) inicia sesión de nuevo una vez. */
export async function hoko<T = unknown>(sb: SupabaseClient, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, fields?: Record<string, unknown> | FormData, asJson = false): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const t = await token(sb, attempt > 0);
    let body: FormData | string | undefined;
    const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${t}` };
    if (fields instanceof FormData) {
      body = fields;   // archivos (imágenes): fetch arma el multipart
    } else if (fields && asJson) {
      // JSON conserva los números (la bodega rechaza un stock "0" enviado como texto de formulario).
      body = JSON.stringify(Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null)));
      headers['Content-Type'] = 'application/json';
    } else if (fields) {
      body = new FormData();
      for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) body.set(k, String(v));
    }
    const res = await fetch(`${BASE}${path}`, {
      method, body,
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 401 && attempt === 0) continue;
    const text = await res.text();
    let data: any;
    try { data = JSON.parse(text); } catch { data = text; }
    if (!res.ok || data?.status === 'error') {
      throw new HokoError(`Bodega ${path}: ${data?.message ?? data?.msg ?? res.status}`, res.status, data?.code);
    }
    return data as T;
  }
  throw new HokoError('La bodega: sesión rechazada.', 401);
}

/** freight = flete final para la tienda (campo `value` de Hoko: ya trae recargos y picking). Hoko no informa días. */
export type HokoQuotation = { courier_id: number; courier_name: string; freight: number };

/** Transportadoras disponibles para el stock hacia la ciudad (payment 1 = crédito: pagado por la tienda). */
export async function quotation(sb: SupabaseClient, q: {
  stockIds: string; cityTo: number; payment: 0 | 1; declaredValue: number;
  weight: number; length: number; width: number; height: number;
}): Promise<HokoQuotation[]> {
  const data = await hoko<{ quotations?: { courier_id: number; courier_name: string; value: number | string }[] }>(sb, 'POST', '/member/stock/quotation', {
    stock_ids: q.stockIds,
    city_to: q.cityTo,
    payment: q.payment,
    declared_value: q.declaredValue,
    weight: q.weight,
    length: q.length,
    width: q.width,
    height: q.height,
  });
  return (data?.quotations ?? [])
    .map((x) => ({ courier_id: Number(x.courier_id), courier_name: String(x.courier_name ?? ''), freight: Number(x.value) }))
    .filter((x) => x.courier_id > 0 && x.freight > 0);
}

/** Copia las ciudades de la bodega en hoko_cities. Devuelve cuántas quedaron. */
export async function syncCities(sb: SupabaseClient): Promise<number> {
  const [cities, states] = await Promise.all([
    hoko<{ id: number; name: string; department_id: number }[]>(sb, 'GET', '/member/get-cities'),
    hoko<{ cod: number; name: string }[]>(sb, 'GET', '/member/get-states'),
  ]);
  const dep = new Map((Array.isArray(states) ? states : []).map((s) => [Number(s.cod), s.name]));
  const rows = (Array.isArray(cities) ? cities : [])
    .filter((c) => c?.id && c?.name)
    .map((c) => ({ id: Number(c.id), name: String(c.name).trim(), department_id: c.department_id ?? null, department_name: dep.get(Number(c.department_id)) ?? null, updated_at: new Date().toISOString() }));
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await sb.from('hoko_cities').upsert(rows.slice(i, i + 500));
    if (error) throw error;
  }
  return rows.length;
}


// ---------------------------------------------------------------------------
// Productos propios en la bodega
//   · POST   /member/product/create                  -> product_id (simple, o con variant_options)
//   · GET    /member/product/update?...               -> reemplaza la ficha completa (todos los campos)
//   · GET    /member/product/detail?id=               -> ficha, variantes y stocks
//   · DELETE /member/product/delete?product_id=       -> solo productos sin pedidos ni unidades
//   · POST   /member/product/{id}/variants            -> activar variantes en un producto simple
//   · POST   /member/product/{id}/variants/values     -> agregar un valor (variante nueva, sin stock)
//   · PUT    /member/product/{id}/variants/values     -> renombrar un valor
//   · PATCH  /member/product/{id}/variants/{id}       -> descontinuar/reactivar, SKU
//   · POST   /member/product/{id}/stocks              -> stock en bodega para variantes nuevas
//   · GET/POST/DELETE /member/product/{id}/images     -> galería (archivo, campo "image"; no URLs)
//   · POST   /member/inventory/movements              -> Ingreso / Salida / Conteo
//   · GET    /member/cellar/list                      -> bodegas de la tienda
// Notas confirmadas con la bodega (dic. 2026): peso en kg (admite decimales), medidas en cm; "tax" no
// existe (no se envía); update rechaza parámetros en 0 o vacíos; un producto simple se crea con
// al menos 1 unidad y se deja en 0 con un Conteo; con variantes cada stock arranca en 0.
// ---------------------------------------------------------------------------

export type HokoStock = {
  id?: number; stock_id?: number; cellar_id?: number; amount?: number | string;
  product_variant_id?: number | null; variant_label?: string | null; variant_option_values?: Record<string, string> | null;
};
export type HokoVariant = { id: number; label: string; option_values?: Record<string, string>; sku?: string | null; status?: number };
export type HokoProduct = {
  id: number; name?: string; reference?: string; variants?: HokoVariant[]; variant_options?: { name: string; values: string[] }[] | null;
  stock?: HokoStock[]; gallery?: unknown[];
};
export type HokoCellar = { id: number; name?: string; address?: string; city_id?: number; city_name?: string };

export const VARIANT_DIMENSION = 'Presentación';
export const norm = (s: unknown) => String(s ?? '').normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');

export type ProductData = {
  name: string; reference: string; description?: string;
  length: number; width: number; height: number; weight: number; price: number;
};

/** Peso en kg con hasta 3 decimales (la bodega lo admite) y nunca 0. */
export const kg = (grams: number) => Math.max(0.01, Math.round(grams) / 1000);

const productFields = (p: ProductData) => ({
  name: p.name.slice(0, 250),
  reference: p.reference.slice(0, 255),
  description: (p.description || p.name).slice(0, 2000),
  height: p.height, width: p.width, length: p.length, weight: p.weight,
  minimal_price: p.price, price_dropshipping: p.price, price_by_unit: p.price,
});

export const productDetail = (sb: SupabaseClient, id: number) =>
  hoko<HokoProduct>(sb, 'GET', `/member/product/detail?id=${encodeURIComponent(String(id))}`);

export async function cellars(sb: SupabaseClient): Promise<HokoCellar[]> {
  const data = await hoko<{ cellars?: HokoCellar[] }>(sb, 'GET', '/member/cellar/list');
  return Array.isArray(data?.cellars) ? data.cellars : [];
}

export const firstStockId = (p: HokoProduct) => {
  const s = (p.stock ?? [])[0];
  const id = Number(s?.stock_id ?? s?.id);
  return Number.isFinite(id) && id > 0 ? id : null;
};

/** Ingreso (in), Salida (out) o Conteo (count) por stock. Devuelve el resultado por línea. */
export async function inventoryMovement(sb: SupabaseClient, m: {
  cellarId: number; mode: 'in' | 'out' | 'count'; reason: string; note?: string; lines: { stock_id: number; quantity: number }[];
}) {
  const r = await hoko<{ results?: { stock_id: number; ok: boolean; skipped?: boolean; message?: string }[] }>(sb, 'POST', '/member/inventory/movements', {
    cellar_id: m.cellarId, mode: m.mode, reason: m.reason, note: m.note?.slice(0, 120), lines: m.lines.slice(0, 200),
  }, true);
  const bad = (r?.results ?? []).filter((x) => !x.ok && !x.skipped);
  if (bad.length) throw new HokoError(`Movimiento de inventario: ${bad.map((b) => `${b.stock_id} ${b.message ?? ''}`).join('; ')}`);
  return r?.results ?? [];
}

/** Deja en 0 los stocks dados (Conteo). */
export const zeroStocks = (sb: SupabaseClient, cellarId: number, stockIds: number[]) =>
  stockIds.length ? inventoryMovement(sb, { cellarId, mode: 'count', reason: 'count', lines: stockIds.map((stock_id) => ({ stock_id, quantity: 0 })) }) : Promise.resolve([]);

/** Producto simple: se crea con 1 unidad (la bodega no acepta 0) y se deja en 0 con un Conteo. */
export async function createSimpleProduct(sb: SupabaseClient, p: ProductData): Promise<{ id: number; stockId: number; cellarId: number }> {
  const data = await hoko<{ product_id?: number; id?: number }>(sb, 'POST', '/member/product/create', { ...productFields(p), stock: 1 }, true);
  const id = Number(data?.product_id ?? data?.id);
  if (!Number.isFinite(id) || id <= 0) throw new HokoError('La bodega no devolvió el ID del producto creado.');
  const d = await productDetail(sb, id);
  const st = (d.stock ?? [])[0];
  const stockId = Number(st?.id ?? st?.stock_id), cellarId = Number(st?.cellar_id);
  if (!stockId || !cellarId) throw new HokoError(`La bodega creó el producto #${id} sin stock en bodega.`);
  await zeroStocks(sb, cellarId, [stockId]);
  return { id, stockId, cellarId };
}

/** Variantes de un producto con su stock (stock_id por variante). */
export function variantStocks(d: HokoProduct) {
  return (d.variants ?? []).map((v) => {
    const st = (d.stock ?? []).find((s) => Number(s.product_variant_id) === Number(v.id));
    return { variantId: Number(v.id), label: v.label, status: v.status ?? 1, stockId: st ? Number(st.id ?? st.stock_id) : null, cellarId: st ? Number(st.cellar_id) : null };
  });
}

/** UN producto con una variante por presentación; cada stock arranca en 0. SKU propio por variante. */
export async function createProductWithVariants(sb: SupabaseClient, p: ProductData, variants: { name: string; sku: string }[]) {
  const data = await hoko<{ product_id?: number; id?: number }>(sb, 'POST', '/member/product/create', {
    ...productFields(p),
    variant_options: [{ name: VARIANT_DIMENSION, values: variants.map((v) => v.name) }],
    stocks: variants.map((v) => ({ label: v.name, amount: 0, sku: v.sku.slice(0, 60) })),
  }, true);
  const id = Number(data?.product_id ?? data?.id);
  if (!Number.isFinite(id) || id <= 0) throw new HokoError('La bodega no devolvió el ID del producto creado.');
  return { id, detail: await productDetail(sb, id) };
}

/** Actualiza la ficha (update reemplaza todo: se mandan siempre todos los campos). */
export async function updateProduct(sb: SupabaseClient, id: number, p: ProductData) {
  const q = new URLSearchParams(Object.entries({ product_id: id, ...productFields(p) }).map(([k, v]) => [k, String(v)]));
  await hoko(sb, 'GET', `/member/product/update?${q}`);
}

export const activateVariants = (sb: SupabaseClient, id: number, names: string[], legacy: Record<string, string>) =>
  hoko<{ variants?: HokoVariant[] }>(sb, 'POST', `/member/product/${id}/variants`, { options: [{ name: VARIANT_DIMENSION, values: names }], legacy }, true);
export const addVariantValue = (sb: SupabaseClient, id: number, value: string) =>
  hoko<{ variants?: HokoVariant[] }>(sb, 'POST', `/member/product/${id}/variants/values`, { dimension: VARIANT_DIMENSION, value }, true);
export const renameVariantValue = (sb: SupabaseClient, id: number, from: string, to: string) =>
  hoko<{ variants?: HokoVariant[] }>(sb, 'PUT', `/member/product/${id}/variants/values`, { dimension: VARIANT_DIMENSION, from, to }, true);
export const patchVariant = (sb: SupabaseClient, id: number, variantId: number, body: { status?: 0 | 1; sku?: string | null }) =>
  hoko<{ variants?: HokoVariant[] }>(sb, 'PATCH', `/member/product/${id}/variants/${variantId}`, body, true);
export const createVariantStocks = (sb: SupabaseClient, id: number, cellarId: number, variantIds: number[]) =>
  hoko<{ stocks?: { stock_id: number; product_variant_id: number | null }[] }>(sb, 'POST', `/member/product/${id}/stocks`, {
    cellar_id: cellarId, amounts: Object.fromEntries(variantIds.map((v) => [String(v), 0])),
  }, true);

export type HokoImage = { id: number; url: string; order?: number };
export async function listImages(sb: SupabaseClient, id: number): Promise<HokoImage[]> {
  const r = await hoko<{ images?: HokoImage[] }>(sb, 'GET', `/member/product/${id}/images`);
  return r?.images ?? [];
}
export const deleteImage = (sb: SupabaseClient, id: number, mediaId: number) => hoko(sb, 'DELETE', `/member/product/${id}/images/${mediaId}`);

/** Sube una imagen descargándola de su URL pública (la bodega solo acepta archivos). */
export async function uploadImageFromUrl(sb: SupabaseClient, id: number, url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`No se pudo descargar la foto (${res.status}): ${url}`);
  const blob = await res.blob();
  const ext = (url.split('?')[0].match(/\.(jpe?g|png|webp)$/i)?.[1] ?? 'webp').toLowerCase();
  const type = blob.type && blob.type.startsWith('image/') ? blob.type : `image/${ext === 'jpg' ? 'jpeg' : ext}`;
  const form = new FormData();
  form.set('image', new Blob([await blob.arrayBuffer()], { type }), `foto.${ext}`);
  return hoko<{ image?: HokoImage }>(sb, 'POST', `/member/product/${id}/images`, form);
}

/** Borra el producto en la bodega. Si tiene unidades (HAS_UNITS) se dejan en 0 antes, solo si quien llama lo permite. */
export async function deleteProduct(sb: SupabaseClient, id: number, opts: { zeroUnits?: boolean } = {}): Promise<'borrado' | 'no existía'> {
  const del = () => hoko(sb, 'DELETE', `/member/product/delete?product_id=${encodeURIComponent(String(id))}`);
  try {
    await del();
    return 'borrado';
  } catch (e) {
    if (!(e instanceof HokoError)) throw e;
    if (e.status === 404 || e.code === 'NOT_FOUND' || /no se encontr|no existe/i.test(e.message)) return 'no existía';
    if (e.code === 'HAS_UNITS' && opts.zeroUnits) {
      const d = await productDetail(sb, id);
      const byCellar = new Map<number, number[]>();
      for (const s of d.stock ?? []) {
        const c = Number(s.cellar_id), sid = Number(s.id ?? s.stock_id);
        if (c && sid) byCellar.set(c, [...(byCellar.get(c) ?? []), sid]);
      }
      for (const [c, ids] of byCellar) await zeroStocks(sb, c, ids);
      await del();
      return 'borrado';
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Órdenes (despacho desde la bodega)
//   · POST /member/order/create                -> order_id
//   · POST /member/order/generate-guide/{id}   -> solicitud encolada (asíncrona)
//   · GET  /member/order/{id}                  -> orden con su guía (máx. 60/min)
//   · POST /member/order/cancel/{id}           -> solo sin guía o con guía en estado 1 o 18
// ---------------------------------------------------------------------------

export type HokoOrderDetail = {
  id: number; delivery_state?: string | null; courier_id?: number;
  guide?: { id?: number; number?: string; state?: number | string; total_freight_store?: number } | null;
  guide_pdf?: string | null; guide_sticker_pdf?: string | null;
};

export async function createOrder(sb: SupabaseClient, o: {
  customer: { name: string; email: string; identification?: string; phone: string; address: string; city_id: number };
  stocks: Record<string, { amount: number; price: number }>;
  courierId: number; contain: string; declaredValue: number; externalId: string;
  measures: { height: number; width: number; length: number; weight: number };
}): Promise<number> {
  const m = o.measures;
  const data = await hoko<{ order_id?: number }>(sb, 'POST', '/member/order/create', {
    customer: JSON.stringify(o.customer),
    stocks: JSON.stringify(o.stocks),
    payment: 1,
    courier_id: o.courierId,
    contain: o.contain.slice(0, 39),
    measures: JSON.stringify({ height: String(m.height), width: String(m.width), length: String(m.length), weight: String(m.weight) }),
    declared_value: Math.max(10000, Math.round(o.declaredValue)),
    external_id: o.externalId.slice(0, 24),
  });
  const id = Number(data?.order_id);
  if (!Number.isFinite(id) || id <= 0) throw new HokoError('La bodega no devolvió el ID de la orden.');
  return id;
}

export const generateGuide = (sb: SupabaseClient, orderId: number) =>
  hoko(sb, 'POST', `/member/order/generate-guide/${orderId}`, {});

export const orderDetail = (sb: SupabaseClient, orderId: number) =>
  hoko<HokoOrderDetail>(sb, 'GET', `/member/order/${orderId}`);

export const cancelOrder = (sb: SupabaseClient, orderId: number) =>
  hoko(sb, 'POST', `/member/order/cancel/${orderId}`, {});

// ---------------------------------------------------------------------------
// Stock REAL. Ojo: /member/product/detail y /member/product/list-with-stock devuelven el
// "amount" guardado al crear el producto y NO reflejan los movimientos de inventario
// (ingresos, salidas, conteos). El valor real ("calculado") está en los endpoints de stock.
// ---------------------------------------------------------------------------
type StockRow = { id: number; product_id?: number; amount?: number | string };

/** Stocks con unidades (la bodega no lista los que están en 0). Paginado de a 20. */
export async function listStocks(sb: SupabaseClient): Promise<StockRow[]> {
  const out: StockRow[] = [];
  for (let page = 1; page <= 100; page++) {
    const r = await hoko<{ data?: StockRow[]; last_page?: number }>(sb, 'POST', `/member/stock/list?page=${page}`, { sortBy: 1 });
    out.push(...(r?.data ?? []));
    if (!r?.last_page || page >= r.last_page) break;
  }
  return out;
}

export async function stockAmount(sb: SupabaseClient, stockId: number): Promise<number> {
  const d = await hoko<{ amount?: number | string }>(sb, 'GET', `/member/stock/detail?id=${encodeURIComponent(String(stockId))}`);
  return Math.max(0, Math.floor(Number(d?.amount) || 0));
}
