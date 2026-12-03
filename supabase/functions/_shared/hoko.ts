// Cliente de la API de Hoko (transportadora). Docs: https://hoko.com.co/api-documentation
// (OpenAPI en https://hoko.com.co/api-docs/openapi.yaml).
//   · POST /login                   -> token Bearer (se guarda en hoko_session y se reutiliza)
//   · GET  /member/get-cities       -> ciudades (id = city_to)
//   · GET  /member/get-states       -> departamentos
//   · POST /member/stock/quotation  -> transportadoras disponibles con su flete
// Todas las peticiones van en multipart/form-data, como pide Hoko.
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
  if (!res.ok || !body?.token) throw new HokoError(`Hoko login: ${body?.message ?? res.status}`, res.status);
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
export async function hoko<T = unknown>(sb: SupabaseClient, method: 'GET' | 'POST' | 'DELETE', path: string, fields?: Record<string, unknown>, asJson = false): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const t = await token(sb, attempt > 0);
    let body: FormData | string | undefined;
    const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${t}` };
    if (fields && asJson) {
      // JSON conserva los números (Hoko rechaza un stock "0" enviado como texto de formulario).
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
      throw new HokoError(`Hoko ${path}: ${data?.message ?? data?.msg ?? res.status}`, res.status, data?.code);
    }
    return data as T;
  }
  throw new HokoError('Hoko: sesión rechazada.', 401);
}

export type HokoQuotation = { courier_id: number; courier_name: string; freight: number; days: string; payment: number };

/** Transportadoras disponibles para el stock hacia la ciudad (payment 1 = crédito: pagado por la tienda). */
export async function quotation(sb: SupabaseClient, q: {
  stockIds: string; cityTo: number; payment: 0 | 1; declaredValue: number;
  weight: number; length: number; width: number; height: number;
}): Promise<HokoQuotation[]> {
  const data = await hoko<{ quotations?: HokoQuotation[] }>(sb, 'POST', '/member/stock/quotation', {
    stock_ids: q.stockIds,
    city_to: q.cityTo,
    payment: q.payment,
    declared_value: q.declaredValue,
    weight: q.weight,
    length: q.length,
    width: q.width,
    height: q.height,
  });
  return (data?.quotations ?? []).filter((x) => Number.isFinite(Number(x.freight)));
}

/** Copia las ciudades de Hoko en hoko_cities. Devuelve cuántas quedaron. */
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
// Inventario (productos propios en la bodega de Hoko)
//   · POST /member/product/create          -> product_id (con su stock inicial)
//   · GET  /member/product/detail?id=      -> producto con sus stocks (id = stock_id, amount)
//   · GET  /member/product/list-with-stock -> productos con stock > 0 (stock_id, amount)
//   · GET  /member/cellar/list             -> bodegas de la tienda
// ---------------------------------------------------------------------------

export type HokoStock = { id?: number; stock_id?: number; cellar_id?: number; amount?: number | string };
export type HokoProduct = { id: number; name?: string; reference?: string; images?: string[] | null; stock?: HokoStock[] };
export type HokoCellar = { id: number; name?: string; address?: string; city_id?: number; city_name?: string };

/** Crea el producto en Hoko y devuelve su product_id. Las medidas van en cm y el peso en kg. */
export async function createProduct(sb: SupabaseClient, p: {
  name: string; reference: string; description?: string;
  length: number; width: number; height: number; weight: number;
  price: number; stock: number; images?: string[];
}): Promise<number> {
  const body: Record<string, unknown> = {
    name: p.name.slice(0, 250),
    reference: p.reference.slice(0, 255),
    description: p.description?.slice(0, 2000),
    height: p.height,
    width: p.width,
    length: p.length,
    weight: p.weight,
    minimal_price: p.price,
    price_dropshipping: p.price,
    price_by_unit: p.price,
    tax: 0,
    stock: p.stock,
  };
  // Hoko no documenta cómo subir imágenes por la API: se envían las URLs (la respuesta de
  // Hoko trae "images" como lista de URLs). Si las rechaza, el producto se crea sin ellas.
  let data: { product_id?: number; id?: number };
  if (p.images?.length) {
    try {
      data = await hoko(sb, 'POST', '/member/product/create', { ...body, images: p.images.slice(0, 10) }, true);
    } catch (e) {
      if (!(e instanceof HokoError) || !/imag/i.test(e.message)) throw e;
      console.error('hoko create: imágenes rechazadas, se crea sin ellas', e.message);
      data = await hoko(sb, 'POST', '/member/product/create', body, true);
    }
  } else {
    data = await hoko(sb, 'POST', '/member/product/create', body, true);
  }
  const id = Number(data?.product_id ?? data?.id);
  if (!Number.isFinite(id) || id <= 0) throw new HokoError('Hoko no devolvió el ID del producto creado.');
  return id;
}

export const productDetail = (sb: SupabaseClient, id: number) =>
  hoko<HokoProduct>(sb, 'GET', `/member/product/detail?id=${encodeURIComponent(String(id))}`);

/** Productos con stock > 0. Hoko responde error cuando la tienda no tiene productos: eso es una lista vacía. */
export async function listWithStock(sb: SupabaseClient): Promise<HokoProduct[]> {
  try {
    const data = await hoko<HokoProduct[] | { data?: HokoProduct[] }>(sb, 'GET', '/member/product/list-with-stock');
    if (Array.isArray(data)) return data;
    if (Array.isArray((data as { data?: HokoProduct[] })?.data)) return (data as { data: HokoProduct[] }).data;
    throw new HokoError('Hoko devolvió un listado de productos que no entendemos.');
  } catch (e) {
    if (e instanceof HokoError && /no tienes productos/i.test(e.message)) return [];
    throw e;
  }
}

export async function cellars(sb: SupabaseClient): Promise<HokoCellar[]> {
  const data = await hoko<{ cellars?: HokoCellar[] }>(sb, 'GET', '/member/cellar/list');
  return Array.isArray(data?.cellars) ? data.cellars : [];
}

/** Unidades de un producto sumando todas sus bodegas. */
export const totalAmount = (p: HokoProduct) =>
  (p.stock ?? []).reduce((s, x) => s + Math.max(0, Math.floor(Number(x.amount) || 0)), 0);

export const firstStockId = (p: HokoProduct) => {
  const s = (p.stock ?? [])[0];
  const id = Number(s?.stock_id ?? s?.id);
  return Number.isFinite(id) && id > 0 ? id : null;
};

// ---------------------------------------------------------------------------
// Órdenes (despacho desde la bodega de Hoko)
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
  if (!Number.isFinite(id) || id <= 0) throw new HokoError('Hoko no devolvió el ID de la orden.');
  return id;
}

export const generateGuide = (sb: SupabaseClient, orderId: number) =>
  hoko(sb, 'POST', `/member/order/generate-guide/${orderId}`, {});

export const orderDetail = (sb: SupabaseClient, orderId: number) =>
  hoko<HokoOrderDetail>(sb, 'GET', `/member/order/${orderId}`);

export const cancelOrder = (sb: SupabaseClient, orderId: number) =>
  hoko(sb, 'POST', `/member/order/cancel/${orderId}`, {});

/**
 * Crea el producto en Hoko. Hoko exige stock > 0 al crear (toma el 0 como vacío) y su API no
 * permite bajarlo después: se crea con 1 unidad y esa unidad se deja en 0 con un "Conteo" en el
 * panel de Hoko (Inventario de la bodega). Devuelve las unidades que Hoko dice tener: quien llama
 * las guarda como last_amount para que la sincronización no las cuente como recibidas.
 */
export async function createProductEmpty(sb: SupabaseClient, p: {
  name: string; reference: string; description?: string;
  length: number; width: number; height: number; weight: number; price: number; images?: string[];
}): Promise<{ id: number; stockId: number | null; amount: number; images: number; warning?: string }> {
  const id = await createProduct(sb, { ...p, stock: 1 });
  let warning: string | undefined;
  let stockId: number | null = null;
  let amount = 1;
  let images = 0;
  try {
    const d = await productDetail(sb, id);
    stockId = firstStockId(d);
    images = Array.isArray(d.images) ? d.images.length : 0;
    if (p.images?.length) console.log('hoko create imágenes', JSON.stringify({ id, enviadas: p.images.length, en_hoko: images }));
    if (stockId) amount = await stockAmount(sb, stockId);
  } catch (e) {
    console.error('hoko detail tras crear', id, e);
  }
  if (amount > 0) warning = `queda con ${amount} u. en Hoko hasta el conteo en 0`;
  return { id, stockId, amount, images, warning };
}

// ---------------------------------------------------------------------------
// Stock REAL. Ojo: /member/product/detail y /member/product/list-with-stock devuelven el
// "amount" guardado al crear el producto y NO reflejan los movimientos de inventario
// (ingresos, salidas, conteos). El valor real ("calculado") está en los endpoints de stock.
// ---------------------------------------------------------------------------
type StockRow = { id: number; product_id?: number; amount?: number | string };

/** Stocks con unidades (Hoko no lista los que están en 0). Paginado de a 20. */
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

/** Borra el producto en Hoko (irreversible). Si ya no existe allá, se da por borrado. */
export async function deleteProduct(sb: SupabaseClient, id: number): Promise<'borrado' | 'no existía'> {
  try {
    await hoko(sb, 'DELETE', `/member/product/delete?product_id=${encodeURIComponent(String(id))}`);
    return 'borrado';
  } catch (e) {
    if (e instanceof HokoError && (e.status === 404 || /no existe|not found|no encontrado/i.test(e.message))) return 'no existía';
    throw e;
  }
}

const norm = (s: unknown) => String(s ?? '').normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Crea UN producto con variantes ("Presentación": una por nombre). Cada variante nace con
 * su propio stock en 0 (con variantes Hoko ignora el stock inicial). Devuelve el stock_id
 * de cada presentación, emparejado por nombre.
 */
export async function createProductWithVariants(sb: SupabaseClient, p: {
  name: string; reference: string; description?: string;
  length: number; width: number; height: number; weight: number; price: number; images?: string[];
}, names: string[]): Promise<{ id: number; stocks: { name: string; stockId: number; amount: number }[] }> {
  const body: Record<string, unknown> = {
    name: p.name.slice(0, 250),
    reference: p.reference.slice(0, 255),
    description: p.description?.slice(0, 2000),
    height: p.height, width: p.width, length: p.length, weight: p.weight,
    minimal_price: p.price, price_dropshipping: p.price, price_by_unit: p.price,
    tax: 0,
    stock: 1,   // Hoko lo exige pero con variantes lo ignora
    variant_options: [{ name: 'Presentación', values: names }],
  };
  if (p.images?.length) body.images = p.images.slice(0, 10);
  const data = await hoko<{ product_id?: number; id?: number }>(sb, 'POST', '/member/product/create', body, true);
  const id = Number(data?.product_id ?? data?.id);
  if (!Number.isFinite(id) || id <= 0) throw new HokoError('Hoko no devolvió el ID del producto creado.');

  const d = await productDetail(sb, id);
  const stocks: { name: string; stockId: number; amount: number }[] = [];
  for (const name of names) {
    const st = (d.stock ?? []).find((s: any) =>
      norm(s.variant_label) === norm(name) || norm(s.variant_option_values?.['Presentación']) === norm(name));
    const stockId = Number(st?.id ?? st?.stock_id);
    if (!st || !Number.isFinite(stockId)) {
      throw new HokoError(`Hoko creó el producto #${id} pero no encontramos el stock de «${name}».`);
    }
    stocks.push({ name, stockId, amount: await stockAmount(sb, stockId) });
  }
  return { id, stocks };
}
