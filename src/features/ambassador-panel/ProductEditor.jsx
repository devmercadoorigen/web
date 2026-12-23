import { useEffect, useState } from 'react';
import { Link, useNavigate, useOutletContext, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '../../lib/supabase.js';
import { friendlyError } from '../../lib/errors.js';
import { money } from '../../lib/format.js';
import { useTitle } from '../../lib/useTitle.js';
import { Icon } from '../../components/ui.jsx';
import { useToast } from '../../components/Toast.jsx';
import { Field, FormNotice } from '../auth/AuthShell.jsx';
import { ImageManager, MAX_PHOTOS } from './ImageManager.jsx';
import { PhotoGuide, PhotoGuideButton } from './PhotoGuide.jsx';
import { CommissionButton, CommissionTable } from './Commission.jsx';
import { EMPTY_MEASURES, MEASURES, MeasureFields, fromMeasures, largest, measure, toMeasures } from './Measures.jsx';
import { newName, pathFromPublicUrl, uploadPublic } from './images.js';
import { PRODUCT_STATUS, ProductStatus } from './usePanel.jsx';
import { missingSteps } from './profileStatus.js';

const EMPTY = {
  name: '', category_id: '', short_description: '', description: '', price: '', compare_at_price: '',
  stock: '', package_format: '', ...EMPTY_MEASURES, is_age_restricted: false, inventory_source: 'hoko',
};

const toInt = (v) => (v === '' || v === null || v === undefined ? null : Math.round(Number(String(v).replace(/[^\d]/g, ''))));

/** Código de la variante a partir de su presentación: «1 kg» → 1KG, «Café 500 g» → CAFE500G. */
const suffixFrom = (name) => name.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'V';

/**
 * Asigna el código (sufijo del SKU) automáticamente. Las variantes ya guardadas
 * conservan el suyo para que su SKU no cambie (la bodega y los pedidos lo usan).
 */
export function withAutoSuffixes(variants) {
  const used = new Set(variants.filter((v) => v.id && v.sku_suffix).map((v) => v.sku_suffix.toUpperCase()));
  return variants.map((v) => {
    if (v.id && v.sku_suffix) return v;
    const base = suffixFrom(v.name);
    let code = base;
    for (let n = 2; used.has(code); n++) code = base.slice(0, 12 - String(n).length) + n;
    used.add(code);
    return { ...v, sku_suffix: code };
  });
}

/** Validación del formulario (mensajes en español, mismas reglas que la base). */
export function validateProduct(f, images, variants, hasMockup = false) {
  const e = {};
  if (f.name.trim().length < 3) e.name = 'Escribe un nombre de al menos 3 letras.';
  else if (f.name.trim().length > 160) e.name = 'Máximo 160 caracteres.';
  if (!f.category_id) e.category_id = 'Elige la categoría.';
  if (!f.short_description.trim()) e.short_description = 'Escribe el resumen del producto.';
  else if (f.short_description.length > 280) e.short_description = 'Máximo 280 caracteres.';
  if (!f.description.trim()) e.description = 'Escribe la descripción del producto.';
  if (f.package_format.trim().length < 3) e.package_format = 'Describe el empaque de cada unidad.';
  if (!variants.length) MEASURES.forEach((m) => { if (measure(m.key, f[m.key]) === null) e[m.key] = m.error; });
  const price = toInt(f.price);
  if (!price || price < 500) e.price = 'Escribe el precio en pesos (mínimo $500).';
  const compare = toInt(f.compare_at_price);
  if (compare !== null && compare <= (price || 0)) e.compare_at_price = 'El precio antes de descuento debe ser mayor al precio de venta.';
  const stock = toInt(f.stock);
  if (f.inventory_source !== 'hoko' && (stock === null || stock < 0)) e.stock = 'Escribe cuántas unidades tienes (puede ser 0).';
  // Los productos del catálogo inicial usan la ilustración del empaque mientras llega la foto real.
  if (!images.length && !hasMockup) e.images = 'Sube al menos una foto del producto.';
  const names = new Set();
  variants.forEach((v, i) => {
    const key = v.name.trim().toLowerCase();
    if (!key) e[`v${i}`] = 'Escribe el nombre de la variante.';
    else if (names.has(key)) e[`v${i}`] = 'Esa presentación está repetida.';
    names.add(key);
    MEASURES.forEach((m) => { if (measure(m.key, v[m.key]) === null) e[`v${i}_${m.key}`] = m.error; });
  });
  return e;
}

const NOTICE = {
  borrador: ['mute', 'Borrador: solo tú lo ves. Publícalo cuando esté listo.'],
  pendiente: ['ocre', 'Publicando tu producto…'],
  aprobado: ['verde', 'Publicado. Los cambios que guardes se ven en la tienda de una vez.'],
  inactivo: ['mute', 'Deshabilitado: no aparece en la tienda. Al habilitarlo se publica de nuevo con tus cambios.'],
};

/** Ruta del panel del embajador. */
export default function ProductEditor() {
  const { id } = useParams();
  const { amb } = useOutletContext();
  return <ProductForm amb={amb} id={id} backTo="/panel/productos" />;
}

const parseBadges = (s) => s.split(',').map((b) => b.trim()).filter(Boolean).slice(0, 4);

/**
 * Formulario de producto. Lo usan el embajador (sus productos) y el admin
 * (cualquier producto, con estado, insignias, destacado y SKU).
 */
export function ProductForm({ amb, id, backTo, admin = false }) {
  const isNew = !id;
  useTitle(isNew ? 'Subir producto' : 'Editar producto');
  const { notify } = useToast();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [adminF, setAdminF] = useState({ status: 'aprobado', rejection_reason: '', badges: '', is_featured: false });

  const [f, setF] = useState(EMPTY);
  const [images, setImages] = useState([]);
  const [variants, setVariants] = useState([]);
  const [original, setOriginal] = useState({ images: [], variants: [] });
  const [errors, setErrors] = useState({});
  const [general, setGeneral] = useState('');
  const [busy, setBusy] = useState(false);
  const [showCommission, setShowCommission] = useState(false);
  const [showPhotoGuide, setShowPhotoGuide] = useState(false);

  const categories = useQuery({
    queryKey: ['categories-all'],
    staleTime: 10 * 60_000,
    queryFn: async () => {
      const { data, error } = await supabase.from('categories').select('id, name, code').order('sort_order');
      if (error) throw error;
      return data;
    },
  });

  const product = useQuery({
    queryKey: ['my-product', id],
    enabled: !isNew,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('products')
        .select('*, images:product_images (id, url, thumb_url, alt, width, height, sort_order), variants:product_variants (id, sku, sku_suffix, name, attributes, price_override, stock, sort_order)')
        .eq('id', id)
        .eq('ambassador_id', amb.id)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  useEffect(() => {
    const p = product.data;
    if (!p) return;
    const byOrder = [...p.variants].sort((a, b) => a.sort_order - b.sort_order);
    const own = { height_cm: p.height_cm ?? p.package?.height_cm, width_cm: p.width_cm ?? p.package?.width_cm, depth_cm: p.length_cm ?? p.package?.depth_cm, weight_g: p.weight_grams ?? p.package?.weight_g };
    setF({
      name: p.name, category_id: p.category_id, short_description: p.short_description || '', description: p.description || '',
      price: String(p.price), compare_at_price: p.compare_at_price ? String(p.compare_at_price) : '', stock: String(p.stock),
      package_format: p.package?.format || byOrder.find((v) => v.attributes?.format)?.attributes.format || '', ...fromMeasures(own), is_age_restricted: p.is_age_restricted, inventory_source: p.inventory_source,
    });
    const imgs = [...p.images].sort((a, b) => a.sort_order - b.sort_order).map((i) => ({ ...i, key: i.id }));
    const vars = byOrder.map((v) => ({ ...v, ...fromMeasures(v.attributes), key: v.id, price_override: v.price_override ? String(v.price_override) : '', stock: String(v.stock) }));
    setImages(imgs);
    setVariants(vars);
    setOriginal({ images: imgs, variants: vars });
    setAdminF({ status: p.status, rejection_reason: p.rejection_reason || '', badges: (p.badges || []).join(', '), is_featured: p.is_featured });
  }, [product.data]);

  if (!isNew && product.isLoading) return <div className="skeleton" style={{ height: 480 }} />;
  if (!isNew && !product.data) {
    return (
      <div className="empty">
        <Icon name="bag" size={40} stroke={1.6} />
        <b>No encontramos este producto</b>
        <Link to={backTo} className="btn btn-green">Volver a los productos</Link>
      </div>
    );
  }

  const regenerateSku = async () => {
    if (!window.confirm('¿Regenerar el SKU? El anterior deja de servir para buscar este producto (queda en la auditoría).')) return;
    const { data, error } = await supabase.rpc('admin_regenerate_sku', { p_product_id: id });
    if (error) return notify(friendlyError(error), 'error');
    qc.invalidateQueries({ queryKey: ['my-product', id] });
    notify(`Nuevo SKU: ${data}`);
  };

  // Solo el admin elimina (la base no deja a los embajadores). Si está en un kit o
  // tiene remisiones a la bodega, la base lo impide: se deshabilita en su lugar.
  const removeProduct = async () => {
    if (!window.confirm(`¿Eliminar "${product.data?.name}"? También se borra de la bodega. No se puede deshacer.`)) return;
    setBusy(true);
    const { error, count } = await supabase.from('products').delete({ count: 'exact' }).eq('id', id);
    setBusy(false);
    if (error) {
      return notify(error.code === '23503' ? 'Está en un kit o tiene remisiones a la bodega: deshabilítalo en vez de eliminarlo.' : friendlyError(error), 'error');
    }
    if (!count) return notify('No se pudo eliminar el producto.', 'error');
    const imgs = product.data?.images || [];
    const paths = imgs.flatMap((i) => [pathFromPublicUrl(i.url, 'product-images'), pathFromPublicUrl(i.thumb_url, 'product-images')]).filter(Boolean);
    if (paths.length) await supabase.storage.from('product-images').remove(paths);
    qc.invalidateQueries({ queryKey: ['catalog'] });
    qc.invalidateQueries({ queryKey: ['admin'] });
    notify('Producto eliminado');
    navigate(backTo);
  };

  const status = product.data?.status ?? 'borrador';
  const hoko = f.inventory_source === 'hoko';
  // Sin perfil completo solo se guardan borradores (la base también lo impide).
  const missing = !admin && ['borrador', 'rechazado'].includes(status) ? missingSteps(amb) : [];
  const manageStock = !hoko || admin;
  // Al corregir un campo, su error desaparece de inmediato.
  const clearError = (k) => setErrors((er) => {
    if (!er[k]) return er;
    const { [k]: _gone, ...rest } = er;
    return rest;
  });
  const set = (k) => (e) => {
    setF((s) => ({ ...s, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
    clearError(k);
  };
  const errProps = (k) => ({ 'aria-invalid': !!errors[k] || undefined, 'aria-describedby': errors[k] ? `pe-${k}-err` : undefined });

  /** mode: 'draft' (guardar borrador) | 'submit' (publicar; la base lo aprueba sola) | 'save' (guardar cambios) */
  const save = async (mode) => {
    setGeneral('');
    if (mode === 'submit' && missing.length) return setGeneral(<>Para publicar, <Link className="link" to="/panel/perfil">completa tu perfil</Link>. Mientras tanto, guarda este producto como borrador.</>);
    const e = validateProduct(f, images, variants, !!product.data?.mockup);
    // Un borrador puede guardarse incompleto, salvo lo mínimo para crearlo.
    if (admin && adminF.status === 'rechazado' && !adminF.rejection_reason.trim()) e.rejection_reason = 'Escribe el motivo para que el embajador sepa qué corregir.';
    // El admin también puede rechazar o deshabilitar un producto incompleto.
    const partial = mode === 'draft' || (admin && ['borrador', 'rechazado', 'inactivo'].includes(adminF.status));
    const blocking = partial ? Object.fromEntries(Object.entries(e).filter(([k]) => ['name', 'category_id', 'price', 'stock', 'rejection_reason'].includes(k))) : e;
    setErrors(blocking);
    if (Object.keys(blocking).length) {
      // Al primer campo por corregir, en el orden de la pantalla (cuando ya se pintaron los errores).
      setTimeout(() => {
        const first = document.querySelector('.pe-grid .field-error');
        first?.closest('.field')?.querySelector('input, select, textarea')?.focus({ preventScroll: true });
        first?.scrollIntoView({ block: 'center' });
      });
      return setGeneral('Falta información: completa los campos marcados en rojo.');
    }
    setBusy(true);
    try {
      const measures = variants.length ? largest(variants.map(toMeasures)) : toMeasures(f);
      const row = {
        name: f.name.trim(), category_id: f.category_id, short_description: f.short_description.trim() || null,
        description: f.description.trim() || null, price: toInt(f.price), compare_at_price: toInt(f.compare_at_price),
        weight_grams: measures.weight_g, length_cm: measures.depth_cm, width_cm: measures.width_cm, height_cm: measures.height_cm,
        package: { ...product.data?.package, ...measures, format: f.package_format.trim() || null }, is_age_restricted: f.is_age_restricted,
        // Con inventario en la bodega el stock solo lo cambia la sincronización (o el admin).
        ...(manageStock ? { stock: toInt(f.stock) ?? 0 } : {}),
      };
      if (admin) {
        Object.assign(row, {
          badges: parseBadges(adminF.badges),
          is_featured: adminF.is_featured,
          status: adminF.status,
          rejection_reason: adminF.status === 'rechazado' ? adminF.rejection_reason.trim() : null,
          inventory_source: f.inventory_source,
        });
      }
      let productId = id;
      if (isNew) {
        const { data, error } = await supabase.from('products')
          .insert({ status: mode === 'submit' ? 'pendiente' : 'borrador', ...row, ambassador_id: amb.id })
          .select('id').single();
        if (error) throw error;
        productId = data.id;
      } else {
        const next = !admin && mode === 'submit' && ['borrador', 'rechazado'].includes(status) ? { status: 'pendiente' } : {};
        const { error } = await supabase.from('products').update({ ...row, ...next }).eq('id', id);
        if (error) throw error;
      }

      // Fotos: borrar las quitadas, subir las nuevas, guardar el orden
      const keep = new Set(images.filter((i) => i.id).map((i) => i.id));
      const removed = original.images.filter((i) => !keep.has(i.id));
      if (removed.length) {
        await supabase.from('product_images').delete().in('id', removed.map((i) => i.id));
        const paths = removed.flatMap((i) => [pathFromPublicUrl(i.url, 'product-images'), pathFromPublicUrl(i.thumb_url, 'product-images')]).filter(Boolean);
        if (paths.length) await supabase.storage.from('product-images').remove(paths);
      }
      for (const [i, img] of images.entries()) {
        if (img.blob) {
          const base = `${amb.id}/${productId}`;
          const url = await uploadPublic('product-images', `${base}/${newName(img.blob)}`, img.blob);
          const thumb = await uploadPublic('product-images', `${base}/${newName(img.thumbBlob, '-thumb')}`, img.thumbBlob);
          const { error } = await supabase.from('product_images').insert({ product_id: productId, url, thumb_url: thumb, alt: f.name.trim(), width: img.width, height: img.height, sort_order: i });
          if (error) throw error;
        } else if (original.images.findIndex((o) => o.id === img.id) !== i) {
          await supabase.from('product_images').update({ sort_order: i }).eq('id', img.id);
        }
      }

      // Variantes
      const keepV = new Set(variants.filter((v) => v.id).map((v) => v.id));
      const removedV = original.variants.filter((v) => !keepV.has(v.id));
      if (removedV.length) await supabase.from('product_variants').delete().in('id', removedV.map((v) => v.id));
      for (const [i, v] of withAutoSuffixes(variants).entries()) {
        const vr = { name: v.name.trim(), sku_suffix: v.sku_suffix.toUpperCase(), price_override: null, sort_order: i, attributes: { ...v.attributes, ...toMeasures(v) }, ...(manageStock ? { stock: toInt(v.stock) ?? 0 } : {}) };
        const { error } = v.id
          ? await supabase.from('product_variants').update(vr).eq('id', v.id)
          : await supabase.from('product_variants').insert({ ...vr, product_id: productId });
        if (error) throw error;
      }

      const { data: after } = await supabase.from('products').select('status').eq('id', productId).single();
      qc.invalidateQueries({ queryKey: ['my-products'] });
      qc.invalidateQueries({ queryKey: ['admin'] });
      qc.invalidateQueries({ queryKey: ['my-product', productId] });
      qc.invalidateQueries({ queryKey: ['amb-dashboard'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      // Sin revisión previa: la base publica al instante lo que el embajador envía (products_zz_auto_approve).
      const published = !admin && mode === 'submit' && after?.status === 'aprobado';
      notify(
        published ? 'Listo: tu producto ya está publicado'
        : after?.status === 'borrador' ? 'Borrador guardado'
        : 'Cambios guardados'
      );
      // Producto nuevo publicado: el siguiente paso es decir cuántas unidades van a la bodega.
      if (published && isNew && hoko) navigate(`/panel/bodega/nueva?producto=${productId}`);
      else navigate(backTo);
    } catch (err) {
      setGeneral(err.message && !err.code ? err.message : friendlyError(err));
    } finally {
      setBusy(false);
    }
  };

  const notice = NOTICE[status];
  const price = toInt(f.price);
  const compare = toInt(f.compare_at_price);

  return (
    <div className="pn-stack">
      <Link to={backTo} className="back-link"><Icon name="arrow" size={16} stroke={2.4} /> {admin ? 'Productos' : 'Mis productos'}</Link>
      <header className="pn-head pn-head-row">
        <div>
          <h1>{isNew ? 'Subir producto' : f.name || 'Editar producto'}</h1>
          {!isNew && <p className="prod-meta"><span className="sku">{product.data.sku}</span><ProductStatus status={status} /></p>}
        </div>
        {!isNew && (
          <a href={`/producto/${product.data.slug}`} target="_blank" rel="noreferrer" className="btn btn-outline">
            <Icon name="eye" size={18} />{status === 'aprobado' ? 'Ver en la tienda' : 'Vista previa'}
          </a>
        )}
      </header>

      {status === 'rechazado' ? (
        <div className="notice notice-error"><Icon name="close" size={18} stroke={2.4} /><div><b>Mercado Origen pidió cambios:</b> {product.data.rejection_reason} <br />Corrige y vuelve a publicarlo.</div></div>
      ) : notice && !isNew ? (
        <div className={`notice notice-${notice[0] === 'verde' ? 'ok' : 'mute'}`}><Icon name="leaf" size={18} /><div>{notice[1]}</div></div>
      ) : null}

      {missing.length > 0 && (
        <Link to="/panel/perfil" className="pn-callout">
          <Icon name="user" size={24} />
          <div>
            <b>Para publicar, primero completa tu perfil</b>
            <span>Te falta: {missing.map((s) => s.label).join(' · ')}. Este producto lo puedes guardar como borrador.</span>
          </div>
          <Icon name="arrow" size={20} stroke={2.4} />
        </Link>
      )}

      <form className="pe-grid" noValidate onSubmit={(e) => { e.preventDefault(); save(!admin && (isNew || ['borrador', 'rechazado'].includes(status)) ? 'submit' : 'save'); }}>
        <div className="pe-main">
          <section className="panel form">
            <div className="field-head">
              <h2 className="panel-title">Fotos</h2>
              <PhotoGuideButton open={showPhotoGuide} onToggle={() => setShowPhotoGuide((v) => !v)} />
            </div>
            {showPhotoGuide && <PhotoGuide count={images.length} max={MAX_PHOTOS} />}
            <ImageManager images={images} onChange={(v) => { setImages(v); clearError('images'); }} onError={(m) => notify(m, 'error')} />
            {errors.images && <span className="field-error" role="alert">{errors.images}</span>}
          </section>

          <section className="panel form">
            <h2 className="panel-title">Información</h2>
            <Field id="pe-name" label="Nombre del producto" hint="Qué es, presentación y lo que lo hace único. Ej.: Chocolate de mesa 100% cacao · 500 g" error={errors.name}>
              <input id="pe-name" value={f.name} onChange={set('name')} maxLength={160} {...errProps('name')} />
            </Field>
            <Field id="pe-category_id" label="Categoría" error={errors.category_id}>
              <select id="pe-category_id" value={f.category_id} onChange={set('category_id')} {...errProps('category_id')}>
                <option value="">Elige…</option>
                {(categories.data || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
            <Field id="pe-short_description" label="Resumen" hint={`Aparece en la tarjeta del producto · ${f.short_description.length}/280`} error={errors.short_description}>
              <input id="pe-short_description" value={f.short_description} onChange={set('short_description')} maxLength={280} {...errProps('short_description')} />
            </Field>
            <Field id="pe-description" label="Descripción" hint="Ingredientes, proceso, cómo se usa, de qué finca o taller viene." error={errors.description}>
              <textarea id="pe-description" rows={6} value={f.description} onChange={set('description')} {...errProps('description')} />
            </Field>
          </section>

          <section className="panel form">
            <h2 className="panel-title">Empaque y medidas</h2>
            <p className="muted small">Son de <b>una unidad ya empacada</b>. Con el peso y las medidas se calcula el costo del envío: si no son reales, el flete sale mal cobrado.</p>
            <Field id="pe-package_format" label="Empaque de cada unidad" hint="Material y tipo. Ej.: caja plástica transparente, bolsa plástica con cierre ziploc, frasco de vidrio con tapa." error={errors.package_format}>
              <input id="pe-package_format" value={f.package_format} onChange={set('package_format')} maxLength={160} {...errProps('package_format')} />
            </Field>
            {variants.length > 0 ? (
              <p className="notice notice-mute small"><Icon name="box" size={18} /><span>Tu producto tiene variantes: escribe el alto, ancho, fondo y peso de cada una abajo, en <b>Variantes</b>.</span></p>
            ) : (
              <MeasureFields idPrefix="pe" values={f} errors={errors} onChange={(k, value) => { setF((s) => ({ ...s, [k]: value })); clearError(k); }} />
            )}
          </section>

          <section className="panel form">
            <h2 className="panel-title">Variantes</h2>
            <p className="muted small">Agrégalas solo si tu producto viene en varias presentaciones; cada una lleva sus propias medidas. Úsalas para opciones del mismo producto <b>al mismo precio</b>, por ejemplo en grano o molido. Si un tamaño cuesta distinto (250 g y 500 g), súbelo como otro producto con su precio. El SKU de cada variante se crea automáticamente.</p>
            {variants.map((v, i) => (
              <div key={v.key} className={`variant-row${manageStock ? '' : ' variant-row-nostock'}`}>
                <Field id={`pv-name-${i}`} label="Presentación"><input id={`pv-name-${i}`} value={v.name} placeholder="1 kg en bolitas" onChange={(e) => { setVariants((vs) => vs.map((x, j) => (j === i ? { ...x, name: e.target.value } : x))); clearError(`v${i}`); }} /></Field>
                {manageStock && (
                  <Field id={`pv-stock-${i}`} label="Stock"><input id={`pv-stock-${i}`} inputMode="numeric" value={v.stock} onChange={(e) => setVariants((vs) => vs.map((x, j) => (j === i ? { ...x, stock: e.target.value } : x)))} /></Field>
                )}
                <button type="button" className="icon-btn" aria-label="Quitar variante" onClick={() => { setVariants((vs) => vs.filter((_, j) => j !== i)); setErrors((er) => Object.fromEntries(Object.entries(er).filter(([k]) => !/^v\d/.test(k)))); }}><Icon name="close" size={18} /></button>
                <div className="variant-measures">
                  <MeasureFields
                    idPrefix={`pv-${i}`}
                    values={v}
                    errors={errors}
                    errorKey={(k) => `v${i}_${k}`}
                    onChange={(k, value) => { setVariants((vs) => vs.map((x, j) => (j === i ? { ...x, [k]: value } : x))); clearError(`v${i}_${k}`); }}
                  />
                </div>
                {errors[`v${i}`] && <span className="field-error variant-err" role="alert">{errors[`v${i}`]}</span>}
                {v.sku && <span className="sku variant-sku">{v.sku}</span>}
              </div>
            ))}
            <button type="button" className="btn btn-outline btn-sm" onClick={() => setVariants((vs) => [...vs, { ...EMPTY_MEASURES, ...(vs.length ? {} : fromMeasures(f)), key: crypto.randomUUID(), name: '', sku_suffix: '', price_override: '', stock: '0' }])}>
              Agregar variante
            </button>
          </section>
        </div>

        <aside className="pe-side">
          <section className="panel form">
            <h2 className="panel-title">{manageStock ? 'Precio y stock' : 'Precio'}</h2>
            <Field
              id="pe-price"
              label="Precio de venta (COP)"
              error={errors.price}
              aside={<CommissionButton open={showCommission} onToggle={() => setShowCommission((v) => !v)} />}
            >
              <input id="pe-price" inputMode="numeric" value={f.price} onChange={set('price')} placeholder="25000" {...errProps('price')} />
            </Field>
            {showCommission && <CommissionTable price={price} />}
            <Field id="pe-compare_at_price" label="Precio antes de descuento" optional hint="Solo si está en oferta: se muestra tachado junto al precio de venta." error={errors.compare_at_price}>
              <input id="pe-compare_at_price" inputMode="numeric" value={f.compare_at_price} onChange={set('compare_at_price')} {...errProps('compare_at_price')} />
            </Field>
            {price > 0 && <p className="price-preview">{compare > price && <s>{money(compare)}</s>} <b>{money(price)}</b></p>}
            {manageStock && (
                <Field id="pe-stock" label="Unidades" hint={hoko ? 'Admin: normalmente lo pone la sincronización con la bodega.' : undefined} error={errors.stock}>
                  <input id="pe-stock" inputMode="numeric" value={f.stock} onChange={set('stock')} {...errProps('stock')} />
                </Field>
            )}
            {hoko && !admin && (
              <p className="notice notice-mute small">
                <Icon name="truck" size={18} />
                <span>
                  Tu inventario se guarda en la bodega. {isNew
                    ? 'Después de publicar el producto te pediremos cuántas unidades mandas.'
                    : <>Para sumar unidades <Link to={`/panel/bodega/nueva?producto=${id}`}>crea un envío a la bodega</Link>.</>}
                </span>
              </p>
            )}
            <label className="check">
              <input type="checkbox" checked={f.is_age_restricted} onChange={set('is_age_restricted')} disabled={!admin && product.data?.is_age_restricted} />
              <span>Es una bebida alcohólica (solo para mayores de 18)</span>
            </label>
            {product.data?.badges?.length > 0 && (
              <p className="small muted">Insignias de Mercado Origen: {product.data.badges.join(' · ')}</p>
            )}
          </section>

          {admin && (
            <section className="panel form admin-box">
              <h2 className="panel-title">Control de Mercado Origen</h2>
              <Field id="pe-status" label="Estado">
                <select id="pe-status" value={adminF.status} onChange={(e) => setAdminF((a) => ({ ...a, status: e.target.value }))}>
                  {Object.entries(PRODUCT_STATUS).map(([v, s]) => <option key={v} value={v}>{s.label}</option>)}
                </select>
              </Field>
              {adminF.status === 'rechazado' && (
                <Field id="pe-rejection_reason" label="Motivo del rechazo" hint="El embajador lo verá en su panel." error={errors.rejection_reason}>
                  <textarea id="pe-rejection_reason" rows={3} value={adminF.rejection_reason} onChange={(e) => setAdminF((a) => ({ ...a, rejection_reason: e.target.value }))} />
                </Field>
              )}
              <Field id="pe-inventory_source" label="Inventario" hint={hoko ? 'El stock sube cuando la bodega registra la mercancía de una remisión.' : 'El stock lo escribe el embajador (productos de antes de la bodega).'}>
                <select id="pe-inventory_source" value={f.inventory_source} onChange={set('inventory_source')}>
                  <option value="hoko">Bodega</option>
                  <option value="propio">Propio del embajador</option>
                </select>
              </Field>
              <Field id="pe-badges" label="Insignias" optional hint="Separadas por coma (máx. 4): Ganador FICCA 2024, Más vendido">
                <input id="pe-badges" value={adminF.badges} onChange={(e) => setAdminF((a) => ({ ...a, badges: e.target.value }))} />
              </Field>
              <label className="check">
                <input type="checkbox" checked={adminF.is_featured} onChange={(e) => setAdminF((a) => ({ ...a, is_featured: e.target.checked }))} />
                <span>Destacar en el inicio (tarjetas del hero)</span>
              </label>
              {!isNew && <button type="button" className="btn btn-outline btn-sm" onClick={regenerateSku}>Regenerar SKU</button>}
              {!isNew && <button type="button" className="link-btn danger" disabled={busy} onClick={removeProduct}>Eliminar producto</button>}
            </section>
          )}

          <div className="pe-actions">
            <FormNotice>{general}</FormNotice>
            {!admin && (isNew || ['borrador', 'rechazado'].includes(status)) ? (
              <>
                <button type="submit" className="btn btn-green btn-block" disabled={busy}>{busy ? 'Guardando…' : status === 'rechazado' ? 'Publicar de nuevo' : 'Publicar'}</button>
                <button type="button" className="btn btn-outline btn-block" disabled={busy} onClick={() => save('draft')}>Guardar borrador</button>
              </>
            ) : (
              <button type="submit" className="btn btn-green btn-block" disabled={busy}>{busy ? 'Guardando…' : 'Guardar cambios'}</button>
            )}
          </div>
        </aside>
      </form>
    </div>
  );
}
