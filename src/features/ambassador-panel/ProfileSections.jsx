import { useRef, useState } from 'react';
import { supabase } from '../../lib/supabase.js';
import { friendlyError } from '../../lib/errors.js';
import { longDate } from '../../lib/format.js';
import { parseYouTube } from '../../lib/youtube.js';
import { Icon } from '../../components/ui.jsx';
import { YouTubeVideo } from '../../components/YouTubeVideo.jsx';
import { useToast } from '../../components/Toast.jsx';
import { Field, FormNotice } from '../auth/AuthShell.jsx';
import { compressImage, newName, pathFromPublicUrl, uploadPublic } from './images.js';
import { MAX_COVERS } from './profileStatus.js';

/* ------------------------------------------------------------ Portadas */
export function CoverManager({ amb, userId, onSaved }) {
  const { notify } = useToast();
  const input = useRef(null);
  const [busy, setBusy] = useState(false);
  const covers = amb.cover_urls || [];

  const store = async (next, message) => {
    const { error } = await supabase.from('ambassadors').update({ cover_urls: next }).eq('id', amb.id);
    if (error) throw error;
    await onSaved();
    notify(message);
  };
  const run = async (fn) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      notify(err.code ? friendlyError(err) : err.message || friendlyError(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const add = (files) => run(async () => {
    const room = MAX_COVERS - covers.length;
    const picked = [...files].slice(0, room);
    if (!picked.length) return;
    const uploaded = [];
    let failed;
    for (const file of picked) {
      try {
        const { blob } = await compressImage(file, { max: 1600, quality: 0.8 });
        uploaded.push(await uploadPublic('avatars', `${userId}/${newName(blob, '-banner')}`, blob));
      } catch (err) {
        failed = err; // las que sí subieron se guardan
      }
    }
    if (uploaded.length) await store([...covers, ...uploaded], files.length > room ? `Solo caben ${MAX_COVERS} fotos: guardamos las primeras` : 'Portada actualizada');
    if (failed) throw failed;
  });
  const remove = (url) => run(async () => {
    await store(covers.filter((c) => c !== url), 'Foto quitada de la portada');
    const old = pathFromPublicUrl(url, 'avatars');
    if (old) supabase.storage.from('avatars').remove([old]);
  });
  const move = (i) => run(async () => {
    const next = [...covers];
    [next[i - 1], next[i]] = [next[i], next[i - 1]];
    await store(next, 'Orden actualizado');
  });

  return (
    <div className="cv">
      <div>
        <h3>Fotos de portada · {covers.length} de {MAX_COVERS}</h3>
        <p className="muted small">Pasan solas cada 4 segundos en tu página. Usa fotos horizontales de tu finca, taller, proceso o equipo. La primera es la que se ve al compartir tu perfil.</p>
      </div>
      <ul className="cv-list">
        {covers.map((url, i) => (
          <li key={url}>
            <img src={url} alt={`Portada ${i + 1}`} />
            <div>
              {i > 0 && <button type="button" className="icon-btn cv-prev" disabled={busy} onClick={() => move(i)} aria-label={`Mover la foto ${i + 1} antes`}><Icon name="arrow" size={18} /></button>}
              <button type="button" className="icon-btn" disabled={busy} onClick={() => remove(url)} aria-label={`Quitar la foto ${i + 1}`}><Icon name="close" size={18} /></button>
            </div>
          </li>
        ))}
        {covers.length < MAX_COVERS && (
          <li><button type="button" className="cv-add" disabled={busy} onClick={() => input.current?.click()}><Icon name="mountain" size={24} />{busy ? 'Guardando…' : 'Agregar fotos'}</button></li>
        )}
      </ul>
      <input ref={input} type="file" accept="image/*" multiple hidden onChange={(e) => { add([...e.target.files]); e.target.value = ''; }} />
    </div>
  );
}

/* ------------------------------------------------------------ Video */
export function VideoSection({ amb, onSaved }) {
  const { notify } = useToast();
  const [url, setUrl] = useState(amb.video_url || '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const video = parseYouTube(url);

  const save = async (e) => {
    e.preventDefault();
    if (!video) return setError(url.trim() ? 'Ese enlace no es de un video de YouTube. En YouTube toca Compartir y copia el enlace.' : 'Pega el enlace de tu video.');
    setError('');
    setBusy(true);
    const { error: er } = await supabase.from('ambassadors').update({ video_url: video.url }).eq('id', amb.id);
    setBusy(false);
    if (er) return setError(friendlyError(er));
    setUrl(video.url);
    onSaved();
    notify('Tu video ya está en tu página');
  };

  return (
    <form className="panel form pf-anchor" id="pf-video" onSubmit={save} noValidate>
      <h2 className="panel-title">Tu video de presentación</h2>
      <p className="muted">Es lo que nos hace diferentes: quien compra te ve y te escucha. En uno o dos minutos cuenta quién eres, dónde produces y qué hace especial tu producto.</p>
      <Field id="pf-video_url" label="Enlace del video en YouTube" error={error} hint="Súbelo a YouTube como “Público” o “No listado”, toca Compartir y pega aquí el enlace.">
        <input id="pf-video_url" type="url" inputMode="url" required placeholder="https://youtu.be/…" value={url} onChange={(e) => setUrl(e.target.value)} aria-invalid={!!error || undefined} aria-describedby={error ? 'pf-video_url-err' : 'pf-video_url-hint'} />
      </Field>
      {video && <YouTubeVideo key={video.id} url={video.url} title={`Video de ${amb.brand_name}`} />}
      <div className="form-actions"><button type="submit" className="btn btn-green" disabled={busy}>{busy ? 'Guardando…' : 'Guardar video'}</button></div>
    </form>
  );
}

/* ------------------------------------------------------------ Documentos */
const bogotaDay = (daysAgo = 0) => new Date(Date.now() - daysAgo * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });

function DocumentRow({ amb, kind, title, hint, dated, onSaved }) {
  const { notify } = useToast();
  const input = useRef(null);
  const doc = amb.documents?.find((d) => d.kind === kind);
  const [date, setDate] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const pick = () => {
    if (dated) {
      if (!date) return setError('Primero escribe la fecha de expedición que aparece en el certificado.');
      if (date > bogotaDay()) return setError('La fecha de expedición no puede ser futura.');
      if (date < bogotaDay(60)) return setError('El certificado tiene más de 60 días. Descarga uno reciente en la Cámara de Comercio.');
    }
    setError('');
    input.current?.click();
  };

  const upload = async (file) => {
    if (!file) return;
    setBusy(true);
    setError('');
    const bucket = supabase.storage.from('ambassador-docs');
    try {
      const isPdf = file.type === 'application/pdf';
      if (isPdf && file.size > 10 * 1024 * 1024) throw new Error('El PDF pesa más de 10 MB.');
      if (!isPdf && !file.type.startsWith('image/')) throw new Error('Sube el documento en PDF o una foto.');
      const blob = isPdf ? file : (await compressImage(file, { max: 2400, quality: 0.85 })).blob;
      const path = `${amb.id}/${kind}-${isPdf ? `${crypto.randomUUID()}.pdf` : newName(blob)}`;
      const { error: up } = await bucket.upload(path, blob, { contentType: blob.type });
      if (up) throw new Error('No pudimos subir el documento. Revisa tu conexión.');
      const { error: er } = await supabase.rpc('ambassador_save_document', { p_kind: kind, p_path: path, p_issued_at: dated ? date : null });
      if (er) {
        bucket.remove([path]);
        throw new Error(friendlyError(er));
      }
      if (doc) bucket.remove([doc.path]);
      await onSaved();
      setDate('');
      notify('Documento guardado');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const open = async () => {
    const { data, error: er } = await supabase.storage.from('ambassador-docs').createSignedUrl(doc.path, 60);
    if (er) return notify(friendlyError(er), 'error');
    window.open(data.signedUrl, '_blank', 'noopener');
  };

  return (
    <li className="doc-row">
      <div>
        <b>{title}</b>
        <span className="muted small">{hint}</span>
        {doc && (
          <span className="small doc-ok"><Icon name="check" size={16} stroke={2.6} />
            Recibido el {longDate(doc.uploaded_at)}{doc.issued_at && ` · expedido el ${longDate(`${doc.issued_at}T12:00:00`)}`}
            <button type="button" className="link-btn" onClick={open}>Ver</button>
          </span>
        )}
      </div>
      <div className="doc-act">
        {dated && (
          <label className="doc-date">Fecha de expedición
            <input type="date" min={bogotaDay(60)} max={bogotaDay()} value={date} onChange={(e) => { setDate(e.target.value); setError(''); }} aria-invalid={!!error || undefined} aria-describedby={error ? `doc-${kind}-err` : undefined} />
          </label>
        )}
        <button type="button" className={`btn btn-sm ${doc ? 'btn-outline' : 'btn-green'}`} disabled={busy} onClick={pick} aria-label={`${doc ? 'Reemplazar' : 'Subir'} ${title}`}>{busy ? 'Subiendo…' : doc ? 'Reemplazar' : 'Subir archivo'}</button>
        <input ref={input} type="file" accept="application/pdf,image/*" hidden onChange={(e) => { upload(e.target.files[0]); e.target.value = ''; }} />
      </div>
      {error && <span className="field-error" id={`doc-${kind}-err`} role="alert">{error}</span>}
    </li>
  );
}

export function DocumentsSection({ amb, onSaved }) {
  return (
    <section className="panel form pf-anchor" id="pf-documentos">
      <h2 className="panel-title">Documentos de tu empresa</h2>
      <p className="notice notice-mute"><Icon name="lock" size={18} />Son privados: solo los ves tú y el equipo de Mercado Origen. Sube un PDF o una foto donde se lea todo.</p>
      <ul className="doc-list">
        <DocumentRow amb={amb} kind="camara_comercio" dated onSaved={onSaved} title="Certificado de registro mercantil" hint="Lo expide la Cámara de Comercio. No puede tener más de 60 días." />
        <DocumentRow amb={amb} kind="rut" onSaved={onSaved} title="RUT" hint="El de tu empresa o emprendimiento, descargado de la DIAN." />
      </ul>
    </section>
  );
}

/* ------------------------------------------------------------ Cuenta para pagos */
const METHODS = [['cuenta', 'Cuenta bancaria'], ['nequi', 'Nequi'], ['llave', 'Llave (Bre-B)']];
const NUMBER = {
  cuenta: { label: 'Número de cuenta', inputMode: 'numeric' },
  nequi: { label: 'Celular de Nequi', inputMode: 'tel', placeholder: '300 123 4567' },
  llave: { label: 'Tu llave', placeholder: 'Celular, documento, correo o @alias' },
};
const methodOf = (b) => (b.banco === 'Nequi' ? 'nequi' : b.tipo_cuenta === 'Llave' ? 'llave' : 'cuenta');

export function PayoutAccountSection({ amb, onSaved }) {
  const { notify } = useToast();
  const b = amb.private?.bank_info || {};
  const [method, setMethod] = useState(methodOf(b));
  const [f, setF] = useState({
    bank: methodOf(b) === 'cuenta' ? b.banco || '' : '', type: b.tipo_cuenta === 'Corriente' ? 'Corriente' : 'Ahorros',
    number: b.numero || '', holder: b.titular || '', doc: b.documento_titular || '',
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF((s) => ({ ...s, [k]: e.target.value }));
  const pickMethod = (m) => {
    setMethod(m);
    setError('');
    setF((s) => ({ ...s, number: m === methodOf(b) ? b.numero || '' : '' })); // un número de cuenta no sirve como celular o llave
  };

  // La base valida cada dato y responde en español.
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    const { error: er } = await supabase.rpc('ambassador_save_payout_account', {
      p_method: method, p_number: f.number, p_holder: f.holder, p_holder_doc: f.doc,
      p_bank: method === 'cuenta' ? f.bank : null, p_account_type: method === 'cuenta' ? f.type : null,
    });
    setBusy(false);
    if (er) return setError(friendlyError(er));
    onSaved();
    notify('Guardamos la cuenta para tus pagos');
  };

  return (
    <form className="panel form pf-anchor" id="pf-pagos" onSubmit={save} noValidate>
      <h2 className="panel-title">¿Dónde te pagamos?</h2>
      <p className="notice notice-mute"><Icon name="lock" size={18} />A esta cuenta te transferimos tus ventas. Es privada y no aparece en tu página.</p>
      <FormNotice>{error}</FormNotice>
      <div className="chips" role="group" aria-label="Forma de pago">
        {METHODS.map(([v, l]) => <button key={v} type="button" className={method === v ? 'on' : ''} aria-pressed={method === v} onClick={() => pickMethod(v)}>{l}</button>)}
      </div>
      <div className="form-2">
        {method === 'cuenta' && (
          <>
            <Field id="pa-bank" label="Banco"><input id="pa-bank" required maxLength={60} placeholder="Bancolombia, Davivienda…" value={f.bank} onChange={set('bank')} /></Field>
            <Field id="pa-type" label="Tipo de cuenta"><select id="pa-type" value={f.type} onChange={set('type')}><option>Ahorros</option><option>Corriente</option></select></Field>
          </>
        )}
        <Field id="pa-number" label={NUMBER[method].label}>
          <input id="pa-number" required maxLength={100} autoComplete="off" inputMode={NUMBER[method].inputMode} placeholder={NUMBER[method].placeholder} value={f.number} onChange={set('number')} />
        </Field>
        <Field id="pa-holder" label="Nombre del titular"><input id="pa-holder" required maxLength={120} value={f.holder} onChange={set('holder')} /></Field>
        <Field id="pa-doc" label="Cédula o NIT del titular"><input id="pa-doc" required maxLength={20} value={f.doc} onChange={set('doc')} /></Field>
      </div>
      <div className="form-actions"><button type="submit" className="btn btn-green" disabled={busy}>{busy ? 'Guardando…' : 'Guardar cuenta'}</button></div>
    </form>
  );
}
