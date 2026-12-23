// Despacho de pedidos desde la bodega.
//   POST /functions/v1/hoko-orders  { action: 'process' }
//       Procesa la cola hoko_orders: crea la orden en la bodega, pide la guía y sigue su estado.
//       La llama pg_cron cada minuto (Authorization: Bearer <EMAIL_CRON_SECRET>) o un admin.
//   POST /functions/v1/hoko-orders?key=<HOKO_WEBHOOK_SECRET>
//       Webhook de la bodega «Reportar actualización de la guía». Se configura en la bodega:
//       Configuraciones > Tienda > Webhooks > Crear Webhook.
import { admin, cors, fail, json, sessionUser } from '../_shared/http.ts';
import {
  cancelOrder, createOrder, firstStockId, generateGuide, HokoError, hokoConfigured, orderDetail, productDetail, quotation,
} from '../_shared/hoko.ts';
import { boxFor, pickCourier } from '../_shared/shipping.ts';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

const MAX_ATTEMPTS = 6;
const BATCH = 10;
const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();
const digits = (s: unknown) => String(s ?? '').replace(/\D/g, '');

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) });
  if (req.method !== 'POST') return fail(req, 'Método no permitido', 405);
  const sb = admin();

  // ---- Webhook de la bodega
  const key = new URL(req.url).searchParams.get('key');
  if (key !== null) {
    const secret = Deno.env.get('HOKO_WEBHOOK_SECRET');
    if (!secret || key !== secret) return new Response('No autorizado', { status: 401 });
    const raw = await req.text();
    const check = await verifySignature(req, raw);
    if (!check.ok) {
      console.error('hoko webhook firma rechazada', JSON.stringify(check));
      return new Response('Firma inválida', { status: 401 });
    }
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(raw); } catch { /* cuerpo vacío */ }
    try {
      await onWebhook(sb, body);
    } catch (e) {
      console.error('hoko webhook', e);   // se responde 200 igual: la consulta de respaldo lo corrige
    }
    return new Response('ok');
  }

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* sin cuerpo */ }

  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  const fromCron = !!token && [Deno.env.get('EMAIL_CRON_SECRET'), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')].includes(token);
  if (!fromCron) {
    const user = await sessionUser(req, sb);
    if (!user) return fail(req, 'Inicia sesión.', 401);
    const { data: me } = await sb.from('profiles').select('role, is_active').eq('id', user.id).single();
    if (me?.role !== 'admin' || !me.is_active) return fail(req, 'Solo los administradores pueden hacer esto.', 403);
  }
  if (!hokoConfigured()) return fail(req, 'Faltan los secretos HOKO_EMAIL y HOKO_PASSWORD en Supabase.', 503);
  if ((body.action ?? 'process') !== 'process') return fail(req, 'Acción desconocida.');

  const { data: due, error } = await sb.from('hoko_orders').select('*')
    .lte('next_attempt_at', new Date().toISOString())
    .or('status.in.(pendiente,creada,guia_solicitada,con_guia),cancel_requested.eq.true')
    .order('next_attempt_at').limit(BATCH);
  if (error) return fail(req, 'No pudimos leer la cola.', 500);

  const results: Record<string, string> = {};
  for (const row of due ?? []) {
    try {
      results[row.id] = await step(sb, row);
    } catch (e) {
      const msg = e instanceof HokoError ? e.message : (e as Error)?.message ?? String(e);
      console.error('hoko-orders', row.id, e);
      await failed(sb, row, msg);
      results[row.id] = `error: ${msg}`;
    }
  }
  return json(req, { processed: due?.length ?? 0, results });
});

type Row = Record<string, any>;

/** Error: se reintenta con espera creciente; al agotar intentos queda para el admin. */
async function failed(sb: SupabaseClient, row: Row, msg: string) {
  const attempts = (row.attempts ?? 0) + 1;
  const giveUp = attempts >= MAX_ATTEMPTS;
  await sb.from('hoko_orders').update({
    attempts, last_error: msg.slice(0, 500),
    status: giveUp && ['pendiente', 'creada', 'guia_solicitada'].includes(row.status) ? 'error' : row.status,
    next_attempt_at: minutes(Math.min(60, 2 ** attempts)),
    cancel_requested: giveUp ? false : row.cancel_requested,
  }).eq('id', row.id);
  if (giveUp) {
    await sb.from('orders').update({ needs_review: true, review_reason: `Despacho desde la bodega: ${msg}`.slice(0, 300) }).eq('id', row.order_id);
  }
}

async function step(sb: SupabaseClient, row: Row): Promise<string> {
  if (row.cancel_requested) {
    await cancelOrder(sb, row.hoko_order_id);
    await sb.from('hoko_orders').update({ status: 'cancelada', cancel_requested: false, last_error: null }).eq('id', row.id);
    return 'cancelada';
  }
  if (row.status === 'pendiente') {
    const created = await create(sb, row);
    if (created.status === 'cancelada') return 'pedido cancelado antes de despachar';
    row = { ...row, ...created };
  }
  if (row.status === 'creada') {
    await generateGuide(sb, row.hoko_order_id);
    await sb.from('hoko_orders').update({ status: 'guia_solicitada', attempts: 0, last_error: null, next_attempt_at: minutes(2) }).eq('id', row.id);
    return 'guía solicitada';
  }
  // guia_solicitada | con_guia: consultar la guía
  const d = await orderDetail(sb, row.hoko_order_id);
  const g = d?.guide;
  if (g && (g.number || g.id)) {
    await sb.rpc('hoko_order_apply_guide', {
      p_id: row.id, p_guide_id: g.id ?? null, p_number: g.number ?? null,
      p_state: g.state === undefined || g.state === null ? null : Number(g.state), p_state_name: null, p_courier: row.courier_name ?? null,
    });
    return `guía ${g.number ?? g.id} (estado ${g.state})`;
  }
  if (d?.delivery_state === '5') {
    await sb.from('hoko_orders').update({ status: 'cancelada' }).eq('id', row.id);
    await sb.from('orders').update({ needs_review: true, review_reason: 'Despacho desde la bodega: la orden aparece cancelada en la bodega.' }).eq('id', row.order_id);
    return 'cancelada en la bodega';
  }
  // La guía se genera en cola: se vuelve a mirar en 2 minutos (máx. ~30 min).
  const waits = (row.attempts ?? 0) + 1;
  if (waits >= 15) throw new HokoError('La bodega no generó la guía. Revisa el saldo de la wallet de la bodega y la orden en su panel.');
  await sb.from('hoko_orders').update({ attempts: waits, next_attempt_at: minutes(2) }).eq('id', row.id);
  return 'esperando guía';
}

/** Arma y crea la orden en la bodega con los stock_id reales del pedido. */
async function create(sb: SupabaseClient, row: Row): Promise<Row> {
  const [{ data: order }, { data: lines }, { data: set }] = await Promise.all([
    sb.from('orders').select('id, order_number, email, customer_name, customer_phone, customer_document, shipping_address, status, environment').eq('id', row.order_id).single(),
    sb.from('order_items').select('id, product_id, variant_id, name, quantity, unit_price, product:products (weight_grams, length_cm, width_cm, height_cm), variant:product_variants (attributes)')
      .eq('order_id', row.order_id).eq('fulfillment', 'hoko'),
    sb.from('shipping_settings').select('box_weight_g, default_item_weight_g').maybeSingle(),
  ]);
  if (!order) throw new Error('El pedido ya no existe.');
  if (['cancelado', 'reembolsado'].includes(order.status)) {
    await sb.from('hoko_orders').update({ status: 'cancelada' }).eq('id', row.id);
    return { status: 'cancelada' };
  }
  if (!lines?.length) throw new Error('El pedido no tiene productos para despachar desde la bodega.');

  // stock_id de cada línea
  const { data: items } = await sb.from('hoko_items').select('id, product_id, variant_id, hoko_product_id, hoko_stock_id')
    .in('product_id', [...new Set(lines.map((l) => l.product_id))]);
  const stocks: Record<string, { amount: number; price: number }> = {};
  let grams = 0, volume = 0, declared = 0;
  for (const l of lines) {
    const it = (items ?? []).find((i) => i.product_id === l.product_id && (i.variant_id ?? null) === (l.variant_id ?? null));
    if (!it) throw new Error(`«${l.name}» aún no existe en la bodega: el embajador debe crear su envío a la bodega.`);
    let stockId = it.hoko_stock_id as number | null;
    if (!stockId) {
      stockId = firstStockId(await productDetail(sb, it.hoko_product_id));
      if (!stockId) throw new Error(`«${l.name}» no tiene stock en la bodega.`);
      await sb.from('hoko_items').update({ hoko_stock_id: stockId }).eq('id', it.id);
    }
    const key = String(stockId);
    stocks[key] = { amount: (stocks[key]?.amount ?? 0) + l.quantity, price: Math.max(stocks[key]?.price ?? 0, l.unit_price) };
    const p = (l.product ?? {}) as { weight_grams?: number; length_cm?: number; width_cm?: number; height_cm?: number };
    // Con presentación, sus medidas (las mismas con las que checkout_build cotizó el envío).
    const a = ((l.variant as { attributes?: Record<string, unknown> } | null)?.attributes ?? {});
    const variantVolume = (Number(a.height_cm) * Number(a.width_cm) * Number(a.depth_cm)) || 0;
    const w = Number(a.weight_g) || p.weight_grams || set?.default_item_weight_g || 500;
    grams += w * l.quantity;
    volume += (variantVolume ? variantVolume : p.length_cm && p.width_cm && p.height_cm ? p.length_cm * p.width_cm * p.height_cm : w * 2) * l.quantity;
    declared += l.unit_price * l.quantity;
  }

  const addr = (order.shipping_address ?? {}) as Record<string, string>;
  const { data: cityId } = await sb.rpc('hoko_find_city', { p_city: addr.city ?? '', p_department: addr.department ?? '' });
  if (!cityId) throw new Error(`No encontramos «${addr.city}, ${addr.department}» entre las ciudades de la bodega.`);

  const box = boxFor({ weight_g: grams, volume_cm3: volume, declared_value: declared }, set?.box_weight_g ?? 300);
  const options = await quotation(sb, { stockIds: Object.keys(stocks).join(','), cityTo: cityId as number, payment: 1, declaredValue: Math.max(10000, declared), ...box });
  const best = pickCourier(options);
  if (!best) throw new Error('Ninguna transportadora llega a esa ciudad desde la bodega.');

  const phone = digits(addr.phone || order.customer_phone).slice(-10);
  const customer = {
    name: (addr.recipient || order.customer_name || '').slice(0, 100),
    email: order.email,
    identification: digits(order.customer_document) || undefined,
    phone,
    address: [addr.address_line, addr.notes].filter(Boolean).join(' · ').slice(0, 250),
    city_id: cityId as number,
  };
  const contain = lines.length === 1 ? lines[0].name : `Productos Mercado Origen (${lines.length})`;
  const request = { customer, stocks, courier_id: best.courier_id, contain: contain.slice(0, 39), declared_value: declared, measures: box, external_id: order.order_number };
  await sb.from('hoko_orders').update({ request }).eq('id', row.id);

  const hokoOrderId = await createOrder(sb, {
    customer, stocks, courierId: best.courier_id, contain, declaredValue: declared, externalId: order.order_number, measures: box,
  });
  const patch = {
    hoko_order_id: hokoOrderId, courier_id: best.courier_id, courier_name: best.courier_name,
    freight: Math.round(best.freight), status: 'creada', attempts: 0, last_error: null, next_attempt_at: new Date().toISOString(),
  };
  const { error } = await sb.from('hoko_orders').update(patch).eq('id', row.id);
  if (error) console.error('hoko_orders update tras crear', hokoOrderId, error);
  await sb.rpc('hoko_order_created', { p_id: row.id });
  return patch;
}

/** Aviso de la bodega: se confirma consultando la orden (la fuente de verdad) y se aplica. */
async function onWebhook(sb: SupabaseClient, body: Record<string, unknown>) {
  const hokoOrderId = Number(body.order_id);
  if (!Number.isFinite(hokoOrderId)) return;
  const { data: row } = await sb.from('hoko_orders').select('id, courier_name').eq('hoko_order_id', hokoOrderId).maybeSingle();
  if (!row) return;   // una orden que no salió de Mercado Origen

  let state = body.last_state === undefined || body.last_state === null ? null : Number(body.last_state);
  let number = body.number ? String(body.number) : null;
  let guideId = body.guide_id ? Number(body.guide_id) : null;
  try {
    const d = await orderDetail(sb, hokoOrderId);
    if (d?.guide) {
      state = d.guide.state === undefined || d.guide.state === null ? state : Number(d.guide.state);
      number = d.guide.number ?? number;
      guideId = d.guide.id ?? guideId;
    }
  } catch (e) {
    console.error('hoko webhook detail', hokoOrderId, e);
  }
  await sb.rpc('hoko_order_apply_guide', {
    p_id: row.id, p_guide_id: guideId, p_number: number, p_state: state,
    p_state_name: typeof body.last_state_name === 'string' ? body.last_state_name : null, p_courier: row.courier_name ?? null,
  });
}

/**
 * Firma de los avisos de la bodega (confirmada por la bodega, dic. 2026):
 *   X-Hoko-Signature: sha256=<hex>, X-Hoko-Timestamp: segundos Unix, X-Hoko-Event-Id.
 *   HMAC-SHA256 con la firma secreta sobre "{timestamp}.{cuerpo crudo}".
 * Se compara en tiempo constante y se rechazan avisos con más de 5 minutos de diferencia.
 * Sin HOKO_WEBHOOK_SIGNING_SECRET configurado solo protege la clave de la URL.
 */
async function verifySignature(req: Request, raw: string): Promise<{ ok: boolean; reason?: string; event?: string | null; encabezados?: string[] }> {
  const secret = Deno.env.get('HOKO_WEBHOOK_SIGNING_SECRET');
  if (!secret) return { ok: true, reason: 'sin secreto configurado' };
  const event = req.headers.get('X-Hoko-Event-Id');
  const sig = (req.headers.get('X-Hoko-Signature') ?? '').trim().replace(/^sha256=/i, '').toLowerCase();
  const ts = (req.headers.get('X-Hoko-Timestamp') ?? '').trim();
  if (!sig || !/^\d+$/.test(ts)) {
    const names: string[] = [];
    req.headers.forEach((_v, n) => names.push(n));
    return { ok: false, reason: 'faltan X-Hoko-Signature o X-Hoko-Timestamp', event, encabezados: names };
  }
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return { ok: false, reason: 'timestamp con más de 5 minutos de diferencia', event };
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}.${raw}`)));
  const expected = [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
  // Comparación en tiempo constante.
  let diff = expected.length ^ sig.length;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ (sig.charCodeAt(i) || 0);
  return diff === 0 ? { ok: true, event } : { ok: false, reason: 'firma no coincide', event };
}
