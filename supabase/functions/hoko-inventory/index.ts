// POST /functions/v1/hoko-inventory — inventario en la bodega de Hoko.
//   { action: 'create_inbound', product_id, variant_id?, quantity, boxes, length_cm, width_cm, height_cm, weight_g, notes? }
//       (embajador dueño del producto o admin) Crea el producto en Hoko si aún no existe
//       (stock 0) y una remisión con la cantidad que se va a enviar. Devuelve { id, code }.
//   { action: 'sync' }
//       Lee el stock en Hoko y aplica los aumentos (hoko_apply_amounts). La llama pg_cron
//       cada 20 min con Authorization: Bearer <EMAIL_CRON_SECRET>, y también el admin o un
//       embajador con el botón "Actualizar" (máx. una vez por minuto).
import { admin, cors, fail, json, sessionUser } from '../_shared/http.ts';
import {
  cellars, createProduct, firstStockId, HokoError, hokoConfigured, listWithStock, productDetail, totalAmount,
} from '../_shared/hoko.ts';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

const int = (v: unknown) => (typeof v === 'number' || typeof v === 'string') && /^\s*\d+\s*$/.test(String(v)) ? Number(v) : NaN;
const num = (v: unknown) => (typeof v === 'number' || typeof v === 'string') && /^\s*\d+([.,]\d+)?\s*$/.test(String(v)) ? Number(String(v).replace(',', '.')) : NaN;
const between = (v: number, a: number, b: number) => Number.isFinite(v) && v >= a && v <= b;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) });
  if (req.method !== 'POST') return fail(req, 'Método no permitido', 405);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return fail(req, 'Solicitud inválida.');
  }
  if (JSON.stringify(body).length > 10_000) return fail(req, 'Solicitud demasiado grande.', 413);

  const sb = admin();
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  const cronSecret = Deno.env.get('EMAIL_CRON_SECRET');
  const fromCron = !!token && (token === cronSecret || token === Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'));

  if (!hokoConfigured()) return fail(req, 'La conexión con Hoko aún no está configurada. Avísale a Mercado Origen.', 503);

  try {
    if (body.action === 'sync') {
      if (fromCron) return json(req, await sync(sb));
      const user = await sessionUser(req, sb);
      if (!user) return fail(req, 'Inicia sesión.', 401);
      const { data: me } = await sb.from('profiles').select('role, is_active').eq('id', user.id).single();
      if (!me?.is_active || !['admin', 'embajador'].includes(me.role)) return fail(req, 'No tienes permiso para esto.', 403);
      // Hoko pide no consultar en bucle: desde el panel, máximo una vez por minuto.
      const { data: last } = await sb.from('hoko_items').select('synced_at').not('synced_at', 'is', null)
        .order('synced_at', { ascending: false }).limit(1).maybeSingle();
      if (last?.synced_at && Date.now() - new Date(last.synced_at).getTime() < 60_000) {
        return json(req, { skipped: true, synced_at: last.synced_at });
      }
      const res = await sync(sb);
      if (me.role === 'admin') {
        await sb.from('audit_log').insert({ actor_id: user.id, action: 'hoko_inventory_sync', entity: 'hoko_items', entity_id: 'all', payload: res });
      }
      return json(req, res);
    }

    if (body.action === 'create_inbound') {
      const user = await sessionUser(req, sb);
      if (!user) return fail(req, 'Inicia sesión.', 401);
      return await createInbound(req, sb, user.id, body);
    }
  } catch (e) {
    if (e instanceof HokoError) {
      console.error('hoko-inventory', body.action, e);
      return fail(req, `Hoko respondió con un error: ${e.message}. Inténtalo de nuevo en unos minutos.`, 502);
    }
    console.error('hoko-inventory', body.action, e);
    return fail(req, 'No pudimos completar la operación. Inténtalo de nuevo.', 500);
  }

  return fail(req, 'Acción desconocida.');
});

// ---------------------------------------------------------------------------
async function createInbound(req: Request, sb: SupabaseClient, userId: string, b: Record<string, unknown>) {
  const productId = String(b.product_id ?? '');
  const variantId = b.variant_id ? String(b.variant_id) : null;
  const quantity = int(b.quantity);
  const boxes = int(b.boxes ?? 1);
  const dims = { length: num(b.length_cm), width: num(b.width_cm), height: num(b.height_cm) };
  const weightG = int(b.weight_g);
  const notes = String(b.notes ?? '').trim().slice(0, 500) || null;

  const errors: Record<string, string> = {};
  if (!between(quantity, 1, 100000)) errors.quantity = 'Escribe cuántas unidades vas a enviar.';
  if (!between(boxes, 1, 50)) errors.boxes = 'Escribe en cuántas cajas va (de 1 a 50).';
  for (const k of ['length', 'width', 'height'] as const) {
    if (!between(dims[k], 0.5, 300)) errors[`${k}_cm`] = 'Escribe la medida en cm.';
  }
  if (!between(weightG, 1, 100000)) errors.weight_g = 'Escribe el peso de una unidad en gramos.';
  if (Object.keys(errors).length) return fail(req, 'Revisa los campos marcados.', 422, { fields: errors });

  const [{ data: me }, { data: product }] = await Promise.all([
    sb.from('profiles').select('role, is_active').eq('id', userId).single(),
    sb.from('products').select('id, ambassador_id, sku, name, short_description, price, status, inventory_source, ambassador:ambassadors (id, code, brand_name, status, profile_id, municipality:municipalities (name))')
      .eq('id', productId).maybeSingle(),
  ]);
  if (!product) return fail(req, 'No encontramos ese producto.', 404);
  const amb = product.ambassador as unknown as { id: string; code: string; brand_name: string; status: string; profile_id: string | null; municipality?: { name?: string } };
  const isAdmin = me?.role === 'admin' && me.is_active;
  if (!isAdmin && amb?.profile_id !== userId) return fail(req, 'Ese producto no es tuyo.', 403);
  if (!isAdmin && amb.status !== 'activo') return fail(req, 'Tu tienda no está activa.', 403);
  if (product.inventory_source !== 'hoko') {
    return fail(req, 'El inventario de este producto lo manejas tú directamente. Si quieres pasarlo a la bodega de Hoko, escríbele a Mercado Origen.', 422);
  }
  if (!['pendiente', 'aprobado', 'inactivo'].includes(product.status)) {
    return fail(req, product.status === 'rechazado'
      ? 'Corrige el producto y reenvíalo a revisión antes de mandar unidades a Hoko.'
      : 'Primero envía el producto a revisión; después podrás mandar unidades a Hoko.', 422);
  }

  // Variante (cada presentación es un producto distinto en Hoko)
  const { data: variants } = await sb.from('product_variants').select('id, sku, name, price_override, is_active').eq('product_id', productId);
  let variant: { id: string; sku: string; name: string; price_override: number | null } | null = null;
  if (variants?.length) {
    variant = variants.find((v) => v.id === variantId) ?? null;
    if (!variant) return fail(req, 'Elige la presentación que vas a enviar.', 422, { fields: { variant_id: 'Elige la presentación.' } });
  }

  // Medidas y peso de una unidad: quedan en el producto para próximas remisiones y cotizaciones.
  await sb.from('products').update({ length_cm: dims.length, width_cm: dims.width, height_cm: dims.height, weight_grams: weightG }).eq('id', productId);

  // Producto en Hoko (se crea una sola vez, con stock 0: el stock lo sube Hoko al recibir)
  const findItem = () => {
    const q = sb.from('hoko_items').select('*').eq('product_id', productId);
    return (variant ? q.eq('variant_id', variant.id) : q.is('variant_id', null)).maybeSingle();
  };
  let { data: item } = await findItem();
  if (!item) {
    const sku = variant?.sku ?? product.sku;
    const reference = sku.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    const hokoId = await createProduct(sb, {
      name: variant ? `${product.name} · ${variant.name}` : product.name,
      reference,
      description: product.short_description ?? `${product.name} — ${amb.brand_name} (Mercado Origen)`,
      ...dims,
      weight: Math.max(0.01, Math.round(weightG / 10) / 100),
      price: variant?.price_override ?? product.price,
      stock: 0,
    });
    let stockId: number | null = null;
    try {
      stockId = firstStockId(await productDetail(sb, hokoId));
    } catch (e) {
      console.error('hoko productDetail', hokoId, e);   // la sincronización lo completa después
    }
    const ins = await sb.from('hoko_items').insert({
      product_id: productId, variant_id: variant?.id ?? null, hoko_product_id: hokoId, hoko_stock_id: stockId, hoko_reference: reference,
    }).select('*').single();
    if (ins.error) {
      // Otra solicitud lo creó al mismo tiempo: se usa el que quedó guardado.
      console.error('hoko_items insert', ins.error, 'hoko_product_id huérfano:', hokoId);
      const again = await findItem();
      if (!again.data) throw ins.error;
      item = again.data;
    } else {
      item = ins.data;
    }
    await sb.from('audit_log').insert({ actor_id: userId, action: 'hoko_product_create', entity: 'products', entity_id: productId, payload: { hoko_product_id: hokoId, reference, variant_id: variant?.id ?? null } });
  }

  // Bodega de destino (la primera de la tienda: ahí crea Hoko el stock)
  let cellar: Record<string, unknown> | null = null;
  try {
    const c = (await cellars(sb))[0];
    if (c) cellar = { id: c.id, name: c.name ?? null, address: c.address ?? null, city: c.city_name ?? null };
  } catch (e) {
    console.error('hoko cellars', e);
  }

  const { data: priv } = await sb.from('ambassador_private').select('legal_name, id_type, id_number, phone, email').eq('ambassador_id', amb.id).maybeSingle();

  const snapshot = {
    product: {
      name: product.name, variant: variant?.name ?? null, sku: variant?.sku ?? product.sku,
      hoko_reference: item.hoko_reference, hoko_product_id: item.hoko_product_id, hoko_stock_id: item.hoko_stock_id,
      length_cm: dims.length, width_cm: dims.width, height_cm: dims.height, weight_g: weightG,
    },
    sender: {
      code: amb.code, brand_name: amb.brand_name, municipality: amb.municipality?.name ?? null,
      legal_name: priv?.legal_name ?? null, id_type: priv?.id_type ?? null, id_number: priv?.id_number ?? null,
      phone: priv?.phone ?? null, email: priv?.email ?? null,
    },
    cellar,
  };

  const { data: inbound, error } = await sb.from('hoko_inbounds').insert({
    code: 'pendiente', ambassador_id: amb.id, product_id: productId, variant_id: variant?.id ?? null, hoko_item_id: item.id,
    quantity, boxes, notes, snapshot, created_by: userId,
  }).select('id, code').single();
  if (error) throw error;
  return json(req, inbound);
}

// ---------------------------------------------------------------------------
async function sync(sb: SupabaseClient) {
  const { data: items, error } = await sb.from('hoko_items').select('id, hoko_product_id, hoko_stock_id, last_amount');
  if (error) throw error;
  if (!items?.length) return { received: 0, unassigned: 0, inbounds: 0, items: 0 };

  const listed = new Map((await listWithStock(sb)).map((p) => [Number(p.id), p]));
  const rows: { hoko_product_id: number; amount: number }[] = [];

  for (const it of items) {
    let p = listed.get(it.hoko_product_id);
    // Si no aparece en el listado (Hoko solo lista los que tienen stock) y antes tenía
    // unidades, se confirma con el detalle antes de dejarlo en 0: un 0 por error haría
    // que en la próxima lectura se sumaran otra vez todas sus unidades.
    if (!p && it.last_amount > 0) {
      try {
        p = await productDetail(sb, it.hoko_product_id);
      } catch (e) {
        console.error('hoko sync detail', it.hoko_product_id, e);
        continue;
      }
    }
    rows.push({ hoko_product_id: it.hoko_product_id, amount: p ? totalAmount(p) : 0 });
    if (!it.hoko_stock_id && p) {
      const sid = firstStockId(p);
      if (sid) await sb.from('hoko_items').update({ hoko_stock_id: sid }).eq('id', it.id);
    }
  }

  const { data, error: e2 } = await sb.rpc('hoko_apply_amounts', { p_rows: rows });
  if (e2) throw e2;
  return { ...(data as Record<string, number>), items: rows.length };
}
