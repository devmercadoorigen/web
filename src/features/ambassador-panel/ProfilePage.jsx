import { useEffect, useRef, useState } from 'react';
import { useOutletContext } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import Cropper from 'react-easy-crop';
import { supabase } from '../../lib/supabase.js';
import { friendlyError } from '../../lib/errors.js';
import { longDate } from '../../lib/format.js';
import { useTitle } from '../../lib/useTitle.js';
import { Icon } from '../../components/ui.jsx';
import { useToast } from '../../components/Toast.jsx';
import { useAuth } from '../auth/AuthProvider.jsx';
import { Field, FormNotice } from '../auth/AuthShell.jsx';
import { waNumber, useSite } from '../site/SiteProvider.jsx';
import { CoverSlideshow } from '../../components/CoverSlideshow.jsx';
import { cropToBlob, newName, pathFromPublicUrl, uploadPublic } from './images.js';
import { CoverManager, DocumentsSection, PayoutAccountSection, VideoSection } from './ProfileSections.jsx';
import { missingSteps, profileSteps } from './profileStatus.js';

const CIRCLE = 200; // px del círculo de encuadre: cabe en cualquier celular
const isUrl = (v) => !v || /^https?:\/\/[^\s.]+\.[^\s]{2,}$/i.test(v.trim());

/** Encuadre circular del logo. Se puede alejar para que quepa completo, sobre fondo blanco. */
function LogoCropper({ src, onCancel, onDone }) {
  const [crop, setCrop] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [fit, setFit] = useState(1); // zoom con el que el logo cabe completo en el círculo
  const [area, setArea] = useState(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef(null);
  useEffect(() => {
    dialog.current?.showModal?.();
  }, []);
  return (
    <dialog ref={dialog} className="crop-dialog" onCancel={(e) => { e.preventDefault(); onCancel(); }} aria-label="Encuadrar el logo">
      <div className="crop-area crop-logo">
        <Cropper image={src} crop={crop} zoom={zoom} minZoom={fit * 0.5} maxZoom={fit * 4} cropSize={{ width: CIRCLE, height: CIRCLE }} restrictPosition={false} aspect={1} cropShape="round" showGrid={false}
          onMediaLoaded={(m) => {
            const whole = CIRCLE / Math.max(m.width, m.height);
            setFit(whole);
            setZoom(whole);
          }}
          onCropChange={setCrop} onZoomChange={setZoom} onCropComplete={(_, px) => setArea(px)} />
      </div>
      <label className="crop-zoom">
        <span>Tamaño</span>
        <input type="range" min={fit * 0.5} max={fit * 4} step={0.01} value={zoom} onChange={(e) => setZoom(Number(e.target.value))} />
      </label>
      <div className="form-actions">
        <button type="button" className="btn btn-green" disabled={!area || busy} onClick={async () => { setBusy(true); await onDone(area); setBusy(false); }}>
          {busy ? 'Guardando…' : 'Usar este logo'}
        </button>
        <button type="button" className="btn btn-outline" onClick={onCancel}>Cancelar</button>
      </div>
    </dialog>
  );
}

export default function ProfilePage() {
  useTitle('Mi perfil de embajador');
  const { amb } = useOutletContext();
  const { user, refreshProfile } = useAuth();
  const { notify } = useToast();
  const { contact } = useSite();
  const qc = useQueryClient();
  const [f, setF] = useState({
    brand_name: amb.brand_name || '', short_description: amb.short_description || '',
    story_origin: amb.story_origin || '', story_present: amb.story_present || '', story_future: amb.story_future || '',
    instagram: amb.instagram || '', facebook: amb.facebook || '', website: amb.website || '', whatsapp: amb.whatsapp || '',
  });
  const [errors, setErrors] = useState({});
  const [general, setGeneral] = useState('');
  const [busy, setBusy] = useState(false);
  const [cropSrc, setCropSrc] = useState(null);
  const avatarInput = useRef(null);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['catalog'] });
    qc.invalidateQueries({ queryKey: ['site'] });
    qc.invalidateQueries({ queryKey: ['ambassador-page'] });
    return qc.invalidateQueries({ queryKey: ['my-ambassador'] });
  };
  const set = (k) => (e) => setF((s) => ({ ...s, [k]: e.target.value }));
  const errProps = (k) => ({ 'aria-invalid': !!errors[k] || undefined, 'aria-describedby': errors[k] ? `pf-${k}-err` : undefined });

  const save = async (e) => {
    e.preventDefault();
    const er = {};
    if (f.brand_name.trim().length < 2) er.brand_name = 'Escribe el nombre de tu marca.';
    if (!f.short_description.trim()) er.short_description = 'Escribe la frase corta de tu marca.';
    if (!f.story_origin.trim()) er.story_origin = 'Cuenta cómo empezó tu marca.';
    if (!f.story_present.trim()) er.story_present = 'Cuenta en qué va tu marca hoy.';
    if (!f.story_future.trim()) er.story_future = 'Cuenta qué sueñas para tu marca.';
    ['instagram', 'facebook', 'website'].forEach((k) => { if (!isUrl(f[k])) er[k] = 'Pega el enlace completo, empezando por https://'; });
    if (f.whatsapp && !/^\+?[\d\s-]{7,15}$/.test(f.whatsapp)) er.whatsapp = 'Escribe un número válido, por ejemplo 300 123 4567.';
    setErrors(er);
    if (Object.keys(er).length) return setGeneral('Completa los campos marcados para guardar tu perfil.');
    setBusy(true);
    setGeneral('');
    const row = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim() || null]));
    const { error } = await supabase.from('ambassadors').update(row).eq('id', amb.id);
    setBusy(false);
    if (error) return setGeneral(friendlyError(error));
    refresh();
    notify('Tu perfil quedó actualizado');
  };

  const pickAvatar = (file) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) return notify('Elige tu logo en JPG, PNG o WebP.', 'error');
    setCropSrc(URL.createObjectURL(file));
  };

  const saveAvatar = async (area) => {
    try {
      const blob = await cropToBlob(cropSrc, area, 512);
      const url = await uploadPublic('avatars', `${user.id}/${newName(blob, '-avatar')}`, blob);
      const old = pathFromPublicUrl(amb.avatar_url, 'avatars');
      const { error } = await supabase.from('ambassadors').update({ avatar_url: url }).eq('id', amb.id);
      if (error) throw error;
      await supabase.from('profiles').update({ avatar_url: url }).eq('id', user.id);
      if (old) supabase.storage.from('avatars').remove([old]);
      refresh();
      refreshProfile();
      notify('Logo actualizado');
      URL.revokeObjectURL(cropSrc);
      setCropSrc(null);
    } catch (err) {
      notify(err.message || friendlyError(err), 'error');
    }
  };

  const steps = profileSteps(amb);
  const missing = missingSteps(amb);
  const wa = `https://wa.me/${waNumber(contact)}?text=${encodeURIComponent(`Hola, soy ${amb.brand_name} (${amb.code}). Quiero corregir el municipio donde produzco.`)}`;

  return (
    <div className="pn-stack">
      <header className="pn-head">
        <h1>Mi perfil</h1>
        <p className="muted">Así te presentamos en tu página de embajador. Cuenta tu historia: es lo que conecta a los clientes con tu producto.</p>
      </header>

      {missing.length > 0 && (
        <section className="panel pf-todo" aria-labelledby="pf-todo-h">
          <div className="pf-todo-head">
            <h2 id="pf-todo-h">{missing.length === 1 ? 'Te falta un paso' : `Te faltan ${missing.length} pasos`} para completar tu perfil</h2>
            <span>{steps.length - missing.length} de {steps.length}</span>
          </div>
          <progress max={steps.length} value={steps.length - missing.length} aria-label="Avance de tu perfil" />
          <p className="muted">Mientras falte alguno no puedes publicar productos nuevos, pero sí guardarlos como borrador.</p>
          <ul>{missing.map((x) => <li key={x.label}><a href={x.href}>{x.label}</a></li>)}</ul>
        </section>
      )}

      <section className="panel profile-visual pf-anchor" id="pf-imagen">
        <div className="pv-banner">{amb.cover_urls?.length > 0 && <CoverSlideshow images={amb.cover_urls} />}</div>
        <div className="pv-row">
          <button type="button" className="pv-avatar" onClick={() => avatarInput.current?.click()} aria-label={amb.avatar_url ? 'Cambiar el logo' : 'Subir el logo'}>
            {amb.avatar_url ? <img src={amb.avatar_url} alt="" width="112" height="112" /> : <span>{amb.initials}</span>}
            <em>{amb.avatar_url ? 'Cambiar' : 'Subir logo'}</em>
          </button>
          <input ref={avatarInput} type="file" accept="image/*" hidden onChange={(e) => { pickAvatar(e.target.files[0]); e.target.value = ''; }} />
          <dl className="pv-facts">
            <div><dt>Código</dt><dd className="sku">{amb.code}</dd></div>
            <div><dt>Comisión</dt><dd>Según el precio del producto (25 % a 48 %)</dd></div>
            <div><dt>Embajador desde</dt><dd>{longDate(amb.joined_at)}</dd></div>
            {amb.badges?.length > 0 && <div><dt>Insignias</dt><dd>{amb.badges.map((b) => <span key={b.label} className="tag">{b.label}</span>)}</dd></div>}
          </dl>
        </div>
        <p className="muted small">Tu foto de perfil es siempre el logo de tu marca. Para mostrarte a ti, a tu equipo o tu finca, usa la portada y el video.</p>
        <CoverManager amb={amb} userId={user.id} onSaved={refresh} />
      </section>

      <section className="panel pf-place" aria-labelledby="pf-place-h">
        <Icon name="pin" size={30} />
        <div>
          <h2 id="pf-place-h">Produces en {amb.municipality?.name}, Huila</h2>
          <p>Zona {amb.municipality?.subregion?.name}. Aquí deben quedar tu cultivo, taller o fábrica: así te encuentran en el mapa y así se presenta el origen de tus productos.</p>
          <a className="link" href={wa} target="_blank" rel="noreferrer">¿No es este municipio? Escríbenos para corregirlo</a>
        </div>
      </section>

      <form className="panel form pf-anchor" id="pf-marca" onSubmit={save} noValidate>
        <h2 className="panel-title">Tu marca</h2>
        <p className="muted small">Todos los campos son obligatorios, menos tus redes, tu página web y tu WhatsApp.</p>
        <FormNotice>{general}</FormNotice>
        <Field id="pf-brand_name" label="Nombre comercial" error={errors.brand_name}>
          <input id="pf-brand_name" value={f.brand_name} onChange={set('brand_name')} maxLength={80} {...errProps('brand_name')} />
        </Field>
        <Field id="pf-short_description" label="Frase corta" hint={`Aparece en tu tarjeta de embajador · ${f.short_description.length}/280`} error={errors.short_description}>
          <input id="pf-short_description" value={f.short_description} onChange={set('short_description')} maxLength={280} {...errProps('short_description')} />
        </Field>
        <Field id="pf-story_origin" label="Cómo empezó todo" error={errors.story_origin}>
          <textarea id="pf-story_origin" rows={5} value={f.story_origin} onChange={set('story_origin')} {...errProps('story_origin')} />
        </Field>
        <Field id="pf-story_present" label="Dónde estás hoy" error={errors.story_present}>
          <textarea id="pf-story_present" rows={5} value={f.story_present} onChange={set('story_present')} {...errProps('story_present')} />
        </Field>
        <Field id="pf-story_future" label="Lo que sueñas" error={errors.story_future}>
          <textarea id="pf-story_future" rows={4} value={f.story_future} onChange={set('story_future')} {...errProps('story_future')} />
        </Field>

        <h2 className="panel-title">Redes y contacto</h2>
        <div className="form-2">
          <Field id="pf-instagram" label="Instagram" optional error={errors.instagram}>
            <input id="pf-instagram" type="url" inputMode="url" placeholder="https://www.instagram.com/tu-marca" value={f.instagram} onChange={set('instagram')} {...errProps('instagram')} />
          </Field>
          <Field id="pf-facebook" label="Facebook" optional error={errors.facebook}>
            <input id="pf-facebook" type="url" inputMode="url" value={f.facebook} onChange={set('facebook')} {...errProps('facebook')} />
          </Field>
          <Field id="pf-website" label="Página web" optional error={errors.website}>
            <input id="pf-website" type="url" inputMode="url" value={f.website} onChange={set('website')} {...errProps('website')} />
          </Field>
          <Field id="pf-whatsapp" label="WhatsApp público" optional hint="Se mostrará en tu página para que los clientes te escriban. Déjalo vacío si prefieres no publicarlo." error={errors.whatsapp}>
            <input id="pf-whatsapp" type="tel" inputMode="tel" value={f.whatsapp} onChange={set('whatsapp')} {...errProps('whatsapp')} />
          </Field>
        </div>
        <div className="form-actions">
          <button type="submit" className="btn btn-green" disabled={busy}>{busy ? 'Guardando…' : 'Guardar perfil'}</button>
        </div>
      </form>

      <VideoSection amb={amb} onSaved={refresh} />
      <DocumentsSection amb={amb} onSaved={refresh} />
      <PayoutAccountSection amb={amb} onSaved={refresh} />

      {cropSrc && <LogoCropper src={cropSrc} onCancel={() => { URL.revokeObjectURL(cropSrc); setCropSrc(null); }} onDone={saveAvatar} />}
    </div>
  );
}
