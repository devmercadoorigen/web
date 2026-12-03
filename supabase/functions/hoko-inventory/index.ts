// POST /functions/v1/hoko-inventory — inventario en la bodega de Hoko.
//   { action: 'create_inbound', product_id, variant_id?, quantity, boxes, length_cm, width_cm, height_cm, weight_g, notes? }
//       (embajador dueño del producto o admin) Crea el producto en Hoko si aún no existe
//       (stock 0) y una remisión con la cantidad que se va a enviar. Devuelve { id, code }.
//   { action: 'sync' }
//       Lee el stock en Hoko y aplica los aumentos (hoko_apply_amounts). La llama pg_cron
//       cada 20 min con Authorization: Bearer <EMAIL_CRON_SECRET>, y también el admin o un
//       embajador con el botón "Actualizar" (máx. una vez por minuto).
import { admin, cors, fail, json, sessionUser, siteUrl } from '../_shared/http.ts';
import {
  cellars, createProductEmpty, createProductWithVariants, deleteProduct, firstStockId, HokoError, hokoConfigured, listStocks, productDetail, stockAmount,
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

    if (body.action === 'process_products') {
      // Cola de productos (crear/borrar en Hoko). Solo pg_cron o un admin.
      if (!fromCron) {
        const user = await sessionUser(req, sb);
        const { data: me } = user ? await sb.from('profiles').select('role, is_active').eq('id', user.id).single() : { data: null };
        if (me?.role !== 'admin' || !me.is_active) return fail(req, 'Solo los administradores pueden hacer esto.', 403);
      }
      return json(req, await processProducts(sb));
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

  // Producto en Hoko: normalmente ya existe (se crea solo al crear el producto); si no, se crea ahora.
  const findItem = () => {
    const q = sb.from('hoko_items').select('*').eq('product_id', productId);
    return (variant ? q.eq('variant_id', variant.id) : q.is('variant_id', null)).maybeSingle();
  };
  let { data: item } = await findItem();
  if (!item) {
    const { data: set } = await sb.from('shipping_settings').select('default_item_weight_g').maybeSingle();
    await ensureProduct(sb, productId, set?.default_item_weight_g || 500);
    item = (await findItem()).data;
    if (!item) return fail(req, 'No pudimos crear el producto en Hoko. Inténtalo de nuevo en unos minutos.', 502);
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

  // Stock real por stock_id (los endpoints de producto no ven los movimientos de inventario).
  const listed = new Map<number, number>();
  for (const st of await listStocks(sb)) listed.set(Number(st.id), (listed.get(Number(st.id)) ?? 0) + Math.max(0, Math.floor(Number(st.amount) || 0)));
  const rows: { hoko_stock_id: number; amount: number }[] = [];

  for (const it of items) {
    let stockId = it.hoko_stock_id as number | null;
    if (!stockId) {
      try {
        stockId = firstStockId(await productDetail(sb, it.hoko_product_id));
        if (stockId) await sb.from('hoko_items').update({ hoko_stock_id: stockId }).eq('id', it.id);
      } catch (e) {
        console.error('hoko sync stock_id', it.hoko_product_id, e);
      }
      if (!stockId) continue;
    }
    let amount = listed.get(stockId);
    // Si no aparece (Hoko no lista los stocks en 0) y antes tenía unidades, se confirma con
    // el detalle del stock antes de dejarlo en 0: un 0 por error haría que en la próxima
    // lectura se sumaran otra vez todas sus unidades.
    if (amount === undefined) {
      if (it.last_amount > 0) {
        try {
          amount = await stockAmount(sb, stockId);
        } catch (e) {
          console.error('hoko sync stock detail', stockId, e);
          continue;
        }
      } else {
        amount = 0;
      }
    }
    rows.push({ hoko_stock_id: stockId, amount });
  }

  const { data, error: e2 } = await sb.rpc('hoko_apply_amounts', { p_rows: rows });
  if (e2) throw e2;
  return { ...(data as Record<string, number>), items: rows.length };
}


/** URLs públicas de las fotos del producto (máx. 10, en orden), para mandarlas al crearlo en Hoko. */
async function imageUrls(sb: SupabaseClient, productId: string): Promise<string[]> {
  const { data } = await sb.from('product_images').select('url').eq('product_id', productId).order('sort_order').limit(10);
  // El dominio sin www redirige; se usa la URL final para que Hoko no dependa de la redirección.
  const base = siteUrl().replace('://mercado-origen.com', '://www.mercado-origen.com');
  return (data ?? []).map((i) => (/^https?:\/\//.test(i.url) ? i.url : base + i.url));
}

// ---------------------------------------------------------------------------
// Cola hoko_product_queue: "ensure" deja en Hoko exactamente lo que debe existir para el
// producto (uno por presentación, o uno solo si no tiene); "delete" borra en Hoko.
async function processProducts(sb: SupabaseClient) {
  const { data: jobs, error } = await sb.from('hoko_product_queue').select('*')
    .is('done_at', null).lte('next_attempt_at', new Date().toISOString())
    .order('id').limit(10);
  if (error) throw error;
  const { data: set } = await sb.from('shipping_settings').select('default_item_weight_g').maybeSingle();
  const results: string[] = [];
  for (const job of jobs ?? []) {
    try {
      const msg = job.action === 'delete'
        ? await deleteIfUnused(sb, job.hoko_product_id)
        : await ensureProduct(sb, job.product_id, set?.default_item_weight_g || 500);
      await sb.from('hoko_product_queue').update({ done_at: new Date().toISOString(), last_error: null }).eq('id', job.id);
      results.push(msg);
    } catch (e) {
      const attempts = (job.attempts ?? 0) + 1;
      const msg = (e as Error).message ?? String(e);
      console.error('hoko product queue', job.id, msg);
      // 6 intentos con espera creciente; después queda para revisión (last_error, sin done_at).
      await sb.from('hoko_product_queue').update({
        attempts, last_error: msg.slice(0, 500),
        next_attempt_at: new Date(Date.now() + (attempts >= 6 ? 7 * 24 * 3600_000 : Math.min(60, 2 ** attempts) * 60_000)).toISOString(),
      }).eq('id', job.id);
      results.push(`error: ${msg}`);
      if (e instanceof HokoError && [401, 403, 429].includes(e.status)) break;
    }
  }
  return { processed: jobs?.length ?? 0, results };
}

async function deleteIfUnused(sb: SupabaseClient, hokoProductId: number): Promise<string> {
  const { count } = await sb.from('hoko_items').select('id', { count: 'exact', head: true }).eq('hoko_product_id', hokoProductId);
  if (count) return `Hoko #${hokoProductId}: sigue en uso, no se borra`;
  return `Hoko #${hokoProductId}: ${await deleteProduct(sb, hokoProductId)}`;
}

/**
 * Deja en Hoko lo que corresponde al producto: un producto simple, o UN producto con una
 * variante por presentación. La API de Hoko no permite agregar ni quitar variantes, así que
 * si cambian las presentaciones se crea el producto de nuevo y se borra el anterior; solo si
 * nunca tuvo remisiones (con remisiones el stock en Hoko es mercancía real).
 */
async function ensureProduct(sb: SupabaseClient, productId: string, defaultWeight: number): Promise<string> {
  const { data: p } = await sb.from('products')
    .select('id, sku, name, short_description, price, weight_grams, length_cm, width_cm, height_cm, inventory_source, ambassador:ambassadors (brand_name), variants:product_variants (id, sku, name, sort_order)')
    .eq('id', productId).maybeSingle();
  if (!p) return 'el producto ya no existe';
  if (p.inventory_source !== 'hoko') return 'inventario propio: no va a Hoko';
  const { data: items } = await sb.from('hoko_items').select('id, variant_id, hoko_product_id').eq('product_id', productId);
  const variants = [...((p.variants ?? []) as any[])].sort((a, b) => a.sort_order - b.sort_order);

  const current = items ?? [];
  const sameProduct = new Set(current.map((i) => i.hoko_product_id)).size === 1;
  const ok = variants.length
    ? current.length === variants.length && sameProduct && variants.every((v) => current.some((i) => i.variant_id === v.id))
    : current.length === 1 && current[0].variant_id === null;
  if (ok) return `${p.sku}: ya está en Hoko (#${current[0].hoko_product_id})`;

  if (current.length) {
    const { count } = await sb.from('hoko_inbounds').select('id', { count: 'exact', head: true }).in('hoko_item_id', current.map((i) => i.id));
    if (count) throw new Error(`${p.sku}: cambiaron las presentaciones pero ya tiene remisiones a Hoko; hay que ajustarlo a mano en Hoko.`);
  }

  const grams = p.weight_grams || defaultWeight;
  const base = {
    name: p.name,
    reference: p.sku.replace(/[^A-Za-z0-9]/g, '').toUpperCase(),
    description: p.short_description ?? `${p.name} — ${(p.ambassador as any)?.brand_name ?? 'Mercado Origen'} (Mercado Origen)`,
    length: Number(p.length_cm) || 10, width: Number(p.width_cm) || 10, height: Number(p.height_cm) || 10,
    weight: Math.max(1, Math.ceil(grams / 1000)),
    price: p.price,   // en Hoko el precio es del producto: las variantes lo heredan
    images: await imageUrls(sb, productId),
  };

  // 1. Crear el nuevo en Hoko (si falla, lo anterior queda intacto).
  let rows: { variant_id: string | null; hoko_product_id: number; hoko_stock_id: number | null; hoko_reference: string; last_amount: number }[];
  let created: string;
  if (variants.length) {
    const r = await createProductWithVariants(sb, base, variants.map((v) => v.name));
    rows = variants.map((v, i) => ({ variant_id: v.id, hoko_product_id: r.id, hoko_stock_id: r.stocks[i].stockId, hoko_reference: base.reference, last_amount: r.stocks[i].amount }));
    created = `${p.sku} → Hoko #${r.id} con ${variants.length} variantes`;
  } else {
    const r = await createProductEmpty(sb, base);
    rows = [{ variant_id: null, hoko_product_id: r.id, hoko_stock_id: r.stockId, hoko_reference: base.reference, last_amount: r.amount }];
    created = `${p.sku} → Hoko #${r.id}${r.amount ? ` (queda con ${r.amount} u. en Hoko hasta un conteo en 0)` : ''}`;
  }

  // 2. Quitar los vínculos anteriores (su trigger encola el borrado en Hoko) y guardar los nuevos.
  if (current.length) await sb.from('hoko_items').delete().in('id', current.map((i) => i.id));
  const { error } = await sb.from('hoko_items').insert(rows.map((r) => ({ ...r, product_id: p.id })));
  if (error) {
    await sb.from('hoko_product_queue').insert({ action: 'delete', hoko_product_id: rows[0].hoko_product_id });
    throw new Error(`Creado en Hoko (#${rows[0].hoko_product_id}) pero no se guardó aquí: ${error.message}`);
  }
  const old = [...new Set(current.map((i) => i.hoko_product_id))].map((x) => '#' + x).join(', ');
  return current.length ? `${created} (reemplaza ${old})` : created;
}
