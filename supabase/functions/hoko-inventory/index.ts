// POST /functions/v1/hoko-inventory — inventario en la bodega.
//   { action: 'create_inbound', product_id, variant_id?, quantity, boxes, length_cm, width_cm, height_cm, weight_g, notes? }
//       (embajador dueño del producto o admin) Crea el producto en la bodega si aún no existe
//       (stock 0) y una remisión con la cantidad que se va a enviar. Devuelve { id, code }.
//   { action: 'sync' }
//       Lee el stock en la bodega y aplica los aumentos (hoko_apply_amounts). La llama pg_cron
//       cada 20 min con Authorization: Bearer <EMAIL_CRON_SECRET>, y también el admin o un
//       embajador con el botón "Actualizar" (máx. una vez por minuto).
import { admin, cors, fail, json, sessionUser, siteUrl } from '../_shared/http.ts';
import {
  activateVariants, addVariantValue, cellars, createProductWithVariants, createSimpleProduct, createVariantStocks, deleteImage,
  deleteProduct, firstStockId, HokoError, hokoConfigured, kg, listImages, listStocks, norm, patchVariant, productDetail,
  type ProductData, renameVariantValue, stockAmount, updateProduct, uploadImageFromUrl, variantStocks,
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

  if (!hokoConfigured()) return fail(req, 'La conexión con la bodega aún no está configurada. Avísale a Mercado Origen.', 503);

  try {
    if (body.action === 'sync') {
      if (fromCron) return json(req, await sync(sb));
      const user = await sessionUser(req, sb);
      if (!user) return fail(req, 'Inicia sesión.', 401);
      const { data: me } = await sb.from('profiles').select('role, is_active').eq('id', user.id).single();
      if (!me?.is_active || !['admin', 'embajador'].includes(me.role)) return fail(req, 'No tienes permiso para esto.', 403);
      // la bodega pide no consultar en bucle: desde el panel, máximo una vez por minuto.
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
      // Cola de productos (crear/borrar en la bodega). Solo pg_cron o un admin.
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
      return fail(req, `La bodega respondió con un error: ${e.message}. Inténtalo de nuevo en unos minutos.`, 502);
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
    sb.from('products').select('id, ambassador_id, sku, name, short_description, price, status, inventory_source, length_cm, ambassador:ambassadors (id, code, brand_name, status, profile_id, municipality:municipalities (name))')
      .eq('id', productId).maybeSingle(),
  ]);
  if (!product) return fail(req, 'No encontramos ese producto.', 404);
  const amb = product.ambassador as unknown as { id: string; code: string; brand_name: string; status: string; profile_id: string | null; municipality?: { name?: string } };
  const isAdmin = me?.role === 'admin' && me.is_active;
  if (!isAdmin && amb?.profile_id !== userId) return fail(req, 'Ese producto no es tuyo.', 403);
  if (!isAdmin && amb.status !== 'activo') return fail(req, 'Tu tienda no está activa.', 403);
  if (product.inventory_source !== 'hoko') {
    return fail(req, 'El inventario de este producto lo manejas tú directamente. Si quieres pasarlo a la bodega, escríbele a Mercado Origen.', 422);
  }
  if (!['pendiente', 'aprobado', 'inactivo'].includes(product.status)) {
    return fail(req, product.status === 'rechazado'
      ? 'Corrige el producto y reenvíalo a revisión antes de mandar unidades a la bodega.'
      : 'Primero envía el producto a revisión; después podrás mandar unidades a la bodega.', 422);
  }

  // Variante (cada presentación es un producto distinto en la bodega)
  const { data: variants } = await sb.from('product_variants').select('id, sku, name, price_override, is_active, attributes').eq('product_id', productId);
  let variant: { id: string; sku: string; name: string; price_override: number | null; attributes: Record<string, unknown> | null } | null = null;
  if (variants?.length) {
    variant = variants.find((v) => v.id === variantId) ?? null;
    if (!variant) return fail(req, 'Elige la presentación que vas a enviar.', 422, { fields: { variant_id: 'Elige la presentación.' } });
  }

  // Medidas y peso de una unidad: quedan guardados para próximas remisiones y cotizaciones.
  // Con presentaciones, en la que se envía (las del producto son las de la más grande).
  if (variant) {
    const attributes = { ...variant.attributes, depth_cm: dims.length, width_cm: dims.width, height_cm: dims.height, weight_g: weightG };
    const { error: vErr } = await sb.from('product_variants').update({ attributes }).eq('id', variant.id);
    if (vErr) throw vErr;
  }
  if (!variant || !product.length_cm) await sb.from('products').update({ length_cm: dims.length, width_cm: dims.width, height_cm: dims.height, weight_grams: weightG }).eq('id', productId);

  // Producto en la bodega: normalmente ya existe (se crea solo al crear el producto); si no, se crea ahora.
  const findItem = () => {
    const q = sb.from('hoko_items').select('*').eq('product_id', productId);
    return (variant ? q.eq('variant_id', variant.id) : q.is('variant_id', null)).maybeSingle();
  };
  let { data: item } = await findItem();
  if (!item) {
    const { data: set } = await sb.from('shipping_settings').select('default_item_weight_g').maybeSingle();
    await ensureProduct(sb, productId, set?.default_item_weight_g || 500);
    item = (await findItem()).data;
    if (!item) return fail(req, 'No pudimos crear el producto en la bodega. Inténtalo de nuevo en unos minutos.', 502);
  }

  // Bodega de destino (la primera de la tienda: ahí crea la bodega el stock)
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
    // Si no aparece (la bodega no lista los stocks en 0) y antes tenía unidades, se confirma con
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


/** URLs públicas de las fotos del producto (máx. 10, en orden), para mandarlas al crearlo en la bodega. */
async function imageUrls(sb: SupabaseClient, productId: string): Promise<string[]> {
  const { data } = await sb.from('product_images').select('url').eq('product_id', productId).order('sort_order').limit(10);
  // El dominio sin www redirige; se usa la URL final para que la bodega no dependa de la redirección.
  const base = siteUrl().replace('://mercado-origen.com', '://www.mercado-origen.com');
  return (data ?? []).map((i) => (/^https?:\/\//.test(i.url) ? i.url : base + i.url));
}

// ---------------------------------------------------------------------------
// Cola hoko_product_queue (pg_cron cada minuto):
//   ensure      -> deja el producto igual en la bodega (ficha, variantes, fotos)
//   discontinue -> descontinúa una variante (la bodega no borra variantes)
//   delete      -> borra el producto en la bodega cuando ya nadie lo usa
// Pocos trabajos por llamado: La bodega admite 30 subidas de fotos por minuto.
async function processProducts(sb: SupabaseClient) {
  const { data: jobs, error } = await sb.from('hoko_product_queue').select('*')
    .is('done_at', null).lte('next_attempt_at', new Date().toISOString())
    .order('id').limit(3);
  if (error) throw error;
  const { data: set } = await sb.from('shipping_settings').select('default_item_weight_g').maybeSingle();
  const results: string[] = [];
  for (const job of jobs ?? []) {
    try {
      const msg = job.action === 'delete' ? await deleteIfUnused(sb, job.hoko_product_id)
        : job.action === 'discontinue' ? await discontinue(sb, job.hoko_product_id, job.hoko_variant_id)
        : await ensureProduct(sb, job.product_id, set?.default_item_weight_g || 500);
      await sb.from('hoko_product_queue').update({ done_at: new Date().toISOString(), last_error: msg.slice(0, 500) }).eq('id', job.id);
      results.push(msg);
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      console.error('hoko product queue', job.id, msg);
      if (e instanceof HokoError && e.status === 429) {
        // Cupo de la bodega: se reintenta en un minuto sin gastar intentos.
        await sb.from('hoko_product_queue').update({ next_attempt_at: new Date(Date.now() + 70_000).toISOString(), last_error: msg.slice(0, 500) }).eq('id', job.id);
        results.push(`en espera (cupo de la bodega): ${msg}`);
        break;
      }
      const attempts = (job.attempts ?? 0) + 1;
      // 6 intentos con espera creciente; después queda para revisión (last_error, sin done_at).
      await sb.from('hoko_product_queue').update({
        attempts, last_error: msg.slice(0, 500),
        next_attempt_at: new Date(Date.now() + (attempts >= 6 ? 7 * 24 * 3600_000 : Math.min(60, 2 ** attempts) * 60_000)).toISOString(),
      }).eq('id', job.id);
      results.push(`error: ${msg}`);
      if (e instanceof HokoError && [401, 403].includes(e.status)) break;
    }
  }
  return { processed: jobs?.length ?? 0, results };
}

/** Borra el producto en la bodega si ya ningún vínculo lo usa. Las unidades de alta se dejan en 0 antes. */
async function deleteIfUnused(sb: SupabaseClient, hokoProductId: number): Promise<string> {
  const { count } = await sb.from('hoko_items').select('id', { count: 'exact', head: true }).eq('hoko_product_id', hokoProductId);
  if (count) return `Bodega #${hokoProductId}: sigue en uso, no se borra`;
  // Sin vínculos no puede tener remisiones (la base no deja borrar un producto con remisiones),
  // así que cualquier unidad que quede es la del alta.
  return `Bodega #${hokoProductId}: ${await deleteProduct(sb, hokoProductId, { zeroUnits: true })}`;
}

async function discontinue(sb: SupabaseClient, hokoProductId: number, hokoVariantId: number | null): Promise<string> {
  if (!hokoVariantId) return `Bodega #${hokoProductId}: variante sin ID; la próxima sincronización la descontinúa`;
  try {
    await patchVariant(sb, hokoProductId, hokoVariantId, { status: 0 });
  } catch (e) {
    if (e instanceof HokoError && (e.status === 404 || /no se encontr/i.test(e.message))) return `Bodega #${hokoProductId}: ya no existe`;
    throw e;
  }
  return `Bodega #${hokoProductId}: variante ${hokoVariantId} descontinuada`;
}

type Row = { id?: string; variant_id: string | null; hoko_product_id: number; hoko_stock_id: number | null; hoko_variant_id: number | null; hoko_reference: string; last_amount: number };

/** Crea el producto en la bodega desde cero (simple o con variantes) y devuelve los vínculos. */
async function createInHoko(sb: SupabaseClient, data: ProductData, variants: any[]): Promise<{ id: number; rows: Row[] }> {
  if (!variants.length) {
    const r = await createSimpleProduct(sb, data);
    return { id: r.id, rows: [{ variant_id: null, hoko_product_id: r.id, hoko_stock_id: r.stockId, hoko_variant_id: null, hoko_reference: data.reference, last_amount: 0 }] };
  }
  const r = await createProductWithVariants(sb, data, variants.map((v) => ({ name: v.name, sku: v.sku })));
  const vs = variantStocks(r.detail);
  const rows = variants.map((v) => {
    const hv = vs.find((x) => norm(x.label) === norm(v.name));
    if (!hv?.stockId) throw new HokoError(`La bodega creó el producto #${r.id} pero no encontramos el stock de «${v.name}».`);
    return { variant_id: v.id, hoko_product_id: r.id, hoko_stock_id: hv.stockId, hoko_variant_id: hv.variantId, hoko_reference: data.reference, last_amount: 0 };
  });
  return { id: r.id, rows };
}

/** Galería en la bodega = fotos del producto (si el número no coincide, se rehace). */
async function syncImages(sb: SupabaseClient, productId: string, hokoId: number): Promise<string> {
  const ours = await imageUrls(sb, productId);
  const theirs = await listImages(sb, hokoId);
  if (theirs.length === ours.length) return `${ours.length} fotos`;
  for (const img of theirs) await deleteImage(sb, hokoId, img.id);
  let ok = 0;
  const failed: string[] = [];
  for (const url of ours) {
    try {
      await uploadImageFromUrl(sb, hokoId, url);
      ok++;
    } catch (e) {
      if (e instanceof HokoError && e.status === 429) throw e;   // se reintenta todo el trabajo luego
      failed.push(`${url.split('/').pop()}: ${(e as Error).message}`);
    }
  }
  return `${ok}/${ours.length} fotos subidas${failed.length ? ` (fallaron: ${failed.join('; ')})` : ''}`;
}

/**
 * Deja en la bodega lo que corresponde al producto: ficha al día, una variante por presentación
 * (las nuevas se agregan con stock 0, las renombradas se renombran, las que ya no están se
 * descontinúan) y sus fotos. Los productos de antes que estaban partidos en varios productos
 * de la bodega se rehacen como uno solo, si no tienen remisiones.
 */
async function ensureProduct(sb: SupabaseClient, productId: string, defaultWeight: number): Promise<string> {
  const { data: p } = await sb.from('products')
    .select('id, sku, name, short_description, price, weight_grams, length_cm, width_cm, height_cm, package, inventory_source, ambassador:ambassadors (brand_name), variants:product_variants (id, sku, name, sort_order)')
    .eq('id', productId).maybeSingle();
  if (!p) return 'el producto ya no existe';
  if (p.inventory_source !== 'hoko') return 'inventario propio: no va a la bodega';
  const variants = [...((p.variants ?? []) as any[])].sort((a, b) => a.sort_order - b.sort_order);
  const empaque = String((p.package as any)?.format ?? '').trim();
  const data: ProductData = {
    name: p.name,
    reference: p.sku.replace(/[^A-Za-z0-9]/g, '').toUpperCase(),
    description: (p.short_description ?? `${p.name} — ${(p.ambassador as any)?.brand_name ?? 'Mercado Origen'} (Mercado Origen)`)
      + (empaque ? ` · Empaque: ${empaque}` : ''),
    length: Number(p.length_cm) || 10, width: Number(p.width_cm) || 10, height: Number(p.height_cm) || 10,
    weight: kg(p.weight_grams || defaultWeight),
    price: p.price,   // en la bodega el precio es del producto: las variantes lo heredan
  };
  const { data: items } = await sb.from('hoko_items').select('id, variant_id, hoko_product_id, hoko_stock_id, hoko_variant_id').eq('product_id', productId);
  const current = items ?? [];
  const hokoIds = [...new Set(current.map((i) => i.hoko_product_id))];
  const hasInbounds = async () => {
    if (!current.length) return false;
    const { count } = await sb.from('hoko_inbounds').select('id', { count: 'exact', head: true }).in('hoko_item_id', current.map((i) => i.id));
    return !!count;
  };

  // Rehacer desde cero: nunca estuvo en la bodega, estaba partido en varios productos, o pasó de
  // tener presentaciones a no tenerlas (la bodega no quita variantes).
  const rebuild = !current.length || hokoIds.length > 1 || (!variants.length && current.some((i) => i.variant_id));
  if (rebuild) {
    if (await hasInbounds()) throw new Error(`${p.sku}: hay que rehacerlo en la bodega pero ya tiene remisiones; ajustarlo a mano.`);
    const r = await createInHoko(sb, data, variants);
    if (current.length) await sb.from('hoko_items').delete().in('id', current.map((i) => i.id));   // encola el borrado de los anteriores
    const { error } = await sb.from('hoko_items').insert(r.rows.map((row) => ({ ...row, product_id: p.id })));
    if (error) {
      await sb.from('hoko_product_queue').insert({ action: 'delete', hoko_product_id: r.id });
      throw new Error(`Creado en la bodega (#${r.id}) pero no se guardó aquí: ${error.message}`);
    }
    const fotos = await syncImages(sb, p.id, r.id);
    return `${p.sku} → bodega #${r.id}${variants.length ? ` con ${variants.length} variantes` : ''}${hokoIds.length ? ` (reemplaza ${hokoIds.map((x) => '#' + x).join(', ')})` : ''} · ${fotos}`;
  }

  // Ya existe como un solo producto en la bodega: actualizar.
  const H = hokoIds[0];
  const out: string[] = [];
  await updateProduct(sb, H, data);
  let d = await productDetail(sb, H);
  const cellarId = Number((d.stock ?? [])[0]?.cellar_id) || (await cellars(sb))[0]?.id;

  if (variants.length) {
    // De producto simple a producto con presentaciones: el stock que tenía pasa a la primera.
    const simple = current.find((i) => i.variant_id === null);
    if (simple) {
      const r = await activateVariants(sb, H, variants.map((v) => v.name), { [String(simple.hoko_stock_id)]: variants[0].name });
      const first = (r.variants ?? []).find((v) => norm(v.label) === norm(variants[0].name));
      await sb.from('hoko_items').update({ variant_id: variants[0].id, hoko_variant_id: first?.id ?? null }).eq('id', simple.id);
      simple.variant_id = variants[0].id;
      out.push('variantes activadas');
      d = await productDetail(sb, H);
    }

    let hv = variantStocks(d);
    const used = new Set<number>();
    for (const v of variants) {
      const item = current.find((i) => i.variant_id === v.id);
      if (item) {
        const mine = hv.find((x) => x.stockId === item.hoko_stock_id) ?? hv.find((x) => x.variantId === item.hoko_variant_id);
        if (!mine) continue;
        used.add(mine.variantId);
        if (!item.hoko_variant_id) await sb.from('hoko_items').update({ hoko_variant_id: mine.variantId }).eq('id', item.id);
        if (norm(mine.label) !== norm(v.name)) { await renameVariantValue(sb, H, mine.label, v.name); out.push(`renombrada «${v.name}»`); }
        if (mine.status === 0) { await patchVariant(sb, H, mine.variantId, { status: 1 }); out.push(`reactivada «${v.name}»`); }
        continue;
      }
      // Presentación nueva: reutiliza una variante descontinuada con el mismo nombre, o agrega una.
      let target = hv.find((x) => norm(x.label) === norm(v.name) && !used.has(x.variantId));
      if (target && target.status === 0) await patchVariant(sb, H, target.variantId, { status: 1 });
      if (!target) {
        const r = await addVariantValue(sb, H, v.name);
        const nv = (r.variants ?? []).find((x) => norm(x.label) === norm(v.name));
        if (!nv) throw new HokoError(`La bodega no devolvió la variante «${v.name}».`);
        target = { variantId: Number(nv.id), label: nv.label, status: 1, stockId: null, cellarId: null };
      }
      let stockId = target.stockId;
      if (!stockId) {
        const s = await createVariantStocks(sb, H, cellarId, [target.variantId]);
        stockId = Number((s.stocks ?? []).find((x) => Number(x.product_variant_id) === target!.variantId)?.stock_id) || null;
        if (!stockId) throw new HokoError(`La bodega no creó el stock de «${v.name}».`);
      }
      await patchVariant(sb, H, target.variantId, { sku: v.sku.slice(0, 60) }).catch((e) => console.error('hoko sku variante', e));
      const { error } = await sb.from('hoko_items').insert({
        product_id: p.id, variant_id: v.id, hoko_product_id: H, hoko_stock_id: stockId, hoko_variant_id: target.variantId,
        hoko_reference: data.reference, last_amount: await stockAmount(sb, stockId),
      });
      if (error) throw new Error(`Variante «${v.name}» creada en la bodega pero no se guardó aquí: ${error.message}`);
      used.add(target.variantId);
      out.push(`agregada «${v.name}»`);
    }
    // Variantes activas en la bodega que ya no son presentaciones del producto: se descontinúan.
    hv = variantStocks(await productDetail(sb, H));
    for (const x of hv) {
      if (x.status !== 0 && !used.has(x.variantId)) {
        await patchVariant(sb, H, x.variantId, { status: 0 });
        out.push(`descontinuada «${x.label}»`);
      }
    }
  }

  out.push(await syncImages(sb, p.id, H));
  return `${p.sku}: Bodega #${H} al día · ${out.join(' · ')}`;
}
