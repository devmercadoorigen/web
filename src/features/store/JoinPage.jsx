import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { supabase } from '../../lib/supabase.js';
import { friendlyError } from '../../lib/errors.js';
import { useTitle } from '../../lib/useTitle.js';
import { TERMS_VERSION } from '../../content/terms.js';
import { Icon } from '../../components/ui.jsx';
import { useToast } from '../../components/Toast.jsx';
import { useAuth } from '../auth/AuthProvider.jsx';
import { Field, FormNotice, PasswordInput, isEmail, passwordProblem } from '../auth/AuthShell.jsx';
import { GoogleButton } from '../auth/GoogleButton.jsx';
import { useSite } from '../site/SiteProvider.jsx';

const PATH = '/quiero-ser-embajador';
const ID_TYPES = ['Cédula de Ciudadanía', 'Cédula de Extranjería', 'NIT'];
const LINKS = ['instagram', 'facebook', 'website'];
const EMPTY = {
  email: '', password: '', name: '', phone: '', brand_name: '', municipality_id: '', category_id: '',
  short_description: '', story: '', story_present: '', story_future: '', instagram: '', facebook: '', website: '', public_whatsapp: false,
  id_type: ID_TYPES[0], id_number: '', consent: false, hp: '',
};
const isUrl = (v) => !v.trim() || /^https?:\/\/[^\s.]+\.[^\s]{2,}$/i.test(v.trim());

/**
 * Popup "este correo ya tiene cuenta". Sin sesión pide la contraseña (o Google):
 * es la prueba de que la cuenta es de quien se está registrando.
 */
function LinkAccountDialog({ email, hasSession, onLink, onOther }) {
  const { signIn } = useAuth();
  const ref = useRef(null);
  const [step, setStep] = useState('ask');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!ref.current.open) ref.current.showModal();
  }, []);

  const other = async () => {
    setBusy(true);
    await onOther();
  };
  const login = async (e) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      await signIn(email, password);
      onLink();
    } catch (er) {
      setErr(friendlyError(er));
      setBusy(false);
    }
  };

  return (
    <dialog ref={ref} className="consent-gate" aria-labelledby="jn-link-title" onCancel={(e) => { e.preventDefault(); if (!busy) other(); }}>
      {step === 'ask' ? (
        <div className="consent-body">
          <h2 id="jn-link-title">Este correo ya está asociado a una cuenta</h2>
          <p><b className="join-mail">{email}</b> ya tiene una cuenta en Mercado Origen. ¿Quieres asociarla a tu cuenta de embajador? Conservas tus pedidos, favoritos y direcciones.</p>
          <div className="consent-actions">
            <button type="button" className="btn btn-outline" disabled={busy} onClick={other}>Usar otro correo</button>
            <button type="button" className="btn btn-green" disabled={busy} onClick={() => (hasSession ? onLink() : setStep('login'))}>Sí, asociarla</button>
          </div>
        </div>
      ) : (
        <form className="consent-body" onSubmit={login} noValidate>
          <h2 id="jn-link-title">Confirma que la cuenta es tuya</h2>
          <p>Escribe la contraseña con la que entras a Mercado Origen con <b className="join-mail">{email}</b>.</p>
          <FormNotice>{err}</FormNotice>
          <Field id="jn-link-pass" label="Contraseña" aside={<Link to={`/recuperar?email=${encodeURIComponent(email)}`} className="link">¿La olvidaste?</Link>}>
            <PasswordInput id="jn-link-pass" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <div className="consent-actions">
            <button type="button" className="btn btn-outline" disabled={busy} onClick={other}>Usar otro correo</button>
            <button type="submit" className="btn btn-green" disabled={busy || !password}>{busy ? 'Entrando…' : 'Entrar y continuar'}</button>
          </div>
          <GoogleButton next={PATH} />
        </form>
      )}
    </dialog>
  );
}

/**
 * "Quiero ser embajador": registro directo, sin aprobación.
 * Con sesión, become_ambassador() convierte la cuenta; sin sesión, se crea la
 * cuenta y la base crea el embajador cuando se confirma el correo.
 */
export default function JoinPage() {
  useTitle('Quiero ser embajador');
  const site = useSite();
  const { ready, user, profile, profileLoading, role, signUp, signOut, resendConfirmation, refreshProfile } = useAuth();
  const { notify } = useToast();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [f, setF] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const [general, setGeneral] = useState('');
  const [busy, setBusy] = useState(false);
  const [sentTo, setSentTo] = useState('');
  const [linked, setLinked] = useState(false); // ya aceptó asociar la cuenta existente
  const [existing, setExisting] = useState(''); // correo escrito que ya tiene cuenta
  const checked = useRef({}); // correos ya consultados
  const set = (k) => (e) => setF((s) => ({ ...s, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));

  // Con sesión, lo que ya sabemos de la persona llega escrito.
  useEffect(() => {
    if (!profile) return;
    setF((s) => ({ ...s, name: s.name || profile.full_name || '', phone: s.phone || profile.phone || '' }));
  }, [profile]);

  /** ¿El correo ya tiene cuenta? Si no se puede saber, el registro lo detecta al enviarse. */
  const checkEmail = async () => {
    const email = f.email.trim().toLowerCase();
    if (user || !isEmail(email)) return false;
    if (!(email in checked.current)) {
      const { data, error } = await supabase.rpc('email_has_account', { p_email: email });
      if (error || data === null) return false;
      checked.current[email] = data;
    }
    if (checked.current[email]) setExisting(email);
    return checked.current[email];
  };

  const chooseOther = async () => {
    if (user) await signOut();
    setExisting('');
    setLinked(false);
    setF((s) => ({ ...s, email: '', password: '', ...(user ? { name: '', phone: '' } : {}) }));
  };

  const validate = () => {
    const er = {};
    if (!user) {
      if (!isEmail(f.email)) er.email = 'Escribe un correo válido, por ejemplo nombre@correo.com.';
      const pp = passwordProblem(f.password);
      if (pp) er.password = pp;
    }
    if (f.name.trim().length < 3) er.name = 'Escribe tu nombre completo.';
    if (!/^\+?[\d -]{7,15}$/.test(f.phone.trim())) er.phone = 'Escribe un celular válido, por ejemplo 300 123 4567.';
    if (f.brand_name.trim().length < 2 || !/[a-z0-9]/i.test(f.brand_name)) er.brand_name = 'Escribe el nombre de tu marca.';
    if (!f.municipality_id) er.municipality_id = 'Elige tu municipio.';
    if (!f.category_id) er.category_id = 'Elige qué produces.';
    if (!f.short_description.trim()) er.short_description = 'Escribe la frase corta de tu marca.';
    if (!f.story.trim()) er.story = 'Cuenta cómo empezó tu marca.';
    if (!f.story_present.trim()) er.story_present = 'Cuenta en qué va tu marca hoy.';
    if (!f.story_future.trim()) er.story_future = 'Cuenta qué sueñas para tu marca.';
    if (!f.id_number.trim()) er.id_number = 'Escribe tu número de documento.';
    LINKS.forEach((k) => { if (!isUrl(f[k])) er[k] = 'Pega el enlace completo, empezando por https://'; });
    if (!f.consent) er.consent = 'Para crear tu cuenta, acepta los términos y autoriza el uso de tus datos.';
    setErrors(er);
    return !Object.keys(er).length;
  };

  const submit = async (e) => {
    e.preventDefault();
    if (f.hp) return; // trampa para robots: un humano no ve este campo
    if (!validate()) return setGeneral('Revisa los campos marcados.');
    setBusy(true);
    setGeneral('');
    const { email, password, consent, hp, ...data } = f;
    const payload = { ...data, terms_version: TERMS_VERSION, user_agent: navigator.userAgent };
    try {
      if (!user) {
        if (await checkEmail()) return;
        const r = await signUp({ email, password, fullName: f.name, phone: f.phone, ambassador: payload });
        if (r.exists) return setExisting(email.trim().toLowerCase());
        if (r.needsConfirmation) {
          setSentTo(email.trim());
          window.scrollTo(0, 0);
          return;
        }
      } else {
        const { error } = await supabase.rpc('become_ambassador', { p_data: payload });
        if (error) throw error;
      }
      qc.invalidateQueries({ queryKey: ['site'] });
      qc.invalidateQueries({ queryKey: ['my-ambassador'] });
      qc.invalidateQueries({ queryKey: ['terms-accepted'] });
      await refreshProfile();
      notify('¡Ya eres embajador de Mercado Origen!');
      navigate('/panel');
    } catch (err) {
      if (['user_already_exists', 'email_exists'].includes(err.code)) setExisting(email.trim().toLowerCase());
      else setGeneral(friendlyError(err));
    } finally {
      setBusy(false);
    }
  };

  const err = (k) => ({ 'aria-invalid': !!errors[k] || undefined, 'aria-describedby': errors[k] ? `jn-${k}-err` : undefined });
  const isClient = !!user && role === 'cliente' && !!profile;
  // Quien llegó con Google primero autoriza sus datos (ConsentGate); después sale este popup.
  const needsConsent = isClient && !profile.data_policy_accepted_at && user.app_metadata?.provider !== 'email';
  const dialogEmail = user ? (isClient && !linked && !needsConsent ? user.email : '') : existing;

  const card = () => {
    if (!ready || profileLoading) return <div className="skeleton" style={{ height: 420 }} />;
    if (user && role !== 'cliente') {
      const amb = role === 'embajador';
      return (
        <div className="join-sent">
          <span className="result-ico"><Icon name={amb ? 'check' : 'shield'} size={30} stroke={2.4} /></span>
          <h2>{amb ? 'Ya eres embajador' : 'Esta es una cuenta de administrador'}</h2>
          <p>{amb ? 'Tu cuenta ya está activa. Entra a tu panel para subir productos y ver tus ventas.' : 'Para ser embajador, cierra sesión y regístrate con otro correo.'}</p>
          <Link to={amb ? '/panel' : '/admin'} className="btn btn-green">{amb ? 'Ir a mi panel' : 'Ir a administración'}</Link>
        </div>
      );
    }
    if (sentTo && !user) {
      return (
        <div className="join-sent">
          <span className="result-ico"><Icon name="mail" size={30} stroke={2} /></span>
          <h2>Confirma tu correo</h2>
          <p>Te enviamos un enlace a <b className="join-mail">{sentTo}</b>. Al abrirlo, tu cuenta de embajador queda activa y entras a tu panel.</p>
          <p className="muted">¿No llegó? Revisa la carpeta de spam o pide otro.</p>
          <button type="button" className="btn btn-outline" onClick={() => resendConfirmation(sentTo, '/panel').then(() => notify('Te lo enviamos de nuevo')).catch((er) => notify(friendlyError(er), 'error'))}>Reenviar correo</button>
        </div>
      );
    }
    return (
      <form className="form" onSubmit={submit} noValidate>
        <h2 className="panel-title">Crea tu cuenta de embajador</h2>
        <p className="muted small">Tu panel se activa al registrarte. Los campos sin “(opcional)” son obligatorios.</p>
        <FormNotice>{general}</FormNotice>

        <h3 className="join-sub">Tu cuenta</h3>
        {user ? (
          <Field id="jn-email" label="Correo" hint="Tu cuenta de embajador usará este correo.">
            <input id="jn-email" type="email" value={user.email} readOnly aria-describedby="jn-email-hint" />
          </Field>
        ) : (
          <div className="form-2">
            <Field id="jn-email" label="Correo" error={errors.email}><input id="jn-email" type="email" inputMode="email" autoComplete="email" value={f.email} onChange={set('email')} onBlur={checkEmail} {...err('email')} /></Field>
            <Field id="jn-password" label="Crea una contraseña" hint="Mínimo 8 caracteres, con letras y números." error={errors.password}>
              <PasswordInput id="jn-password" autoComplete="new-password" value={f.password} onChange={set('password')} invalid={!!errors.password} describedBy={errors.password ? 'jn-password-err' : 'jn-password-hint'} />
            </Field>
          </div>
        )}
        <div className="form-2">
          <Field id="jn-name" label="Tu nombre completo" error={errors.name}><input id="jn-name" autoComplete="name" maxLength={120} value={f.name} onChange={set('name')} {...err('name')} /></Field>
          <Field id="jn-phone" label="Celular (WhatsApp)" error={errors.phone}><input id="jn-phone" type="tel" inputMode="tel" autoComplete="tel" value={f.phone} onChange={set('phone')} {...err('phone')} /></Field>
        </div>

        <h3 className="join-sub">Tu marca</h3>
        <Field id="jn-brand_name" label="Nombre de tu marca" error={errors.brand_name}><input id="jn-brand_name" autoComplete="organization" maxLength={80} value={f.brand_name} onChange={set('brand_name')} {...err('brand_name')} /></Field>
        <div className="form-2">
          <Field id="jn-municipality_id" label="¿Dónde produces?" error={errors.municipality_id}>
            <select id="jn-municipality_id" value={f.municipality_id} onChange={set('municipality_id')} {...err('municipality_id')}>
              <option value="">Elige tu municipio…</option>
              {site.zones.map((z) => (
                <optgroup key={z.slug} label={`Zona ${z.name}`}>
                  {z.municipalities.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                </optgroup>
              ))}
            </select>
          </Field>
          <Field id="jn-category_id" label="¿Qué produces?" error={errors.category_id}>
            <select id="jn-category_id" value={f.category_id} onChange={set('category_id')} {...err('category_id')}>
              <option value="">Elige una categoría…</option>
              {site.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
        </div>

        <h3 className="join-sub">Cuéntanos más</h3>
        <p className="muted small">Así te presentamos a los clientes. Luego, en tu panel, agregas el logo, las fotos, tu video, los documentos de tu empresa y la cuenta para tus pagos: los necesitas para publicar productos.</p>
        <Field id="jn-short_description" label="Frase corta" hint="Aparece en tu tarjeta de embajador." error={errors.short_description}>
          <input id="jn-short_description" maxLength={280} value={f.short_description} onChange={set('short_description')} {...err('short_description')} />
        </Field>
        <Field id="jn-story" label="Cómo empezó todo" hint="Qué haces, desde cuándo y qué lo hace especial." error={errors.story}>
          <textarea id="jn-story" rows={4} maxLength={3000} value={f.story} onChange={set('story')} {...err('story')} />
        </Field>
        <Field id="jn-story_present" label="Dónde estás hoy" error={errors.story_present}>
          <textarea id="jn-story_present" rows={4} maxLength={3000} value={f.story_present} onChange={set('story_present')} {...err('story_present')} />
        </Field>
        <Field id="jn-story_future" label="Lo que sueñas" error={errors.story_future}>
          <textarea id="jn-story_future" rows={4} maxLength={3000} value={f.story_future} onChange={set('story_future')} {...err('story_future')} />
        </Field>
        <div className="form-2">
          <Field id="jn-instagram" label="Instagram" optional error={errors.instagram}><input id="jn-instagram" type="url" inputMode="url" maxLength={300} placeholder="https://www.instagram.com/tu-marca" value={f.instagram} onChange={set('instagram')} {...err('instagram')} /></Field>
          <Field id="jn-facebook" label="Facebook" optional error={errors.facebook}><input id="jn-facebook" type="url" inputMode="url" maxLength={300} value={f.facebook} onChange={set('facebook')} {...err('facebook')} /></Field>
        </div>
        <Field id="jn-website" label="Página web" optional error={errors.website}><input id="jn-website" type="url" inputMode="url" maxLength={300} value={f.website} onChange={set('website')} {...err('website')} /></Field>
        <div className="form-2">
          <Field id="jn-id_type" label="Tipo de documento">
            <select id="jn-id_type" value={f.id_type} onChange={set('id_type')}>{ID_TYPES.map((t) => <option key={t}>{t}</option>)}</select>
          </Field>
          <Field id="jn-id_number" label="Número de documento" hint="Es privado: lo usamos para tus pagos." error={errors.id_number}><input id="jn-id_number" maxLength={30} value={f.id_number} onChange={set('id_number')} {...err('id_number')} /></Field>
        </div>
        <label className="check">
          <input type="checkbox" checked={f.public_whatsapp} onChange={set('public_whatsapp')} />
          <span>Mostrar mi celular en mi página para que los clientes me escriban por WhatsApp (opcional).</span>
        </label>

        <input className="hp" type="text" name="hp" tabIndex={-1} autoComplete="off" value={f.hp} onChange={set('hp')} aria-hidden="true" />
        <label className={`check${errors.consent ? ' has-error' : ''}`}>
          <input type="checkbox" checked={f.consent} onChange={set('consent')} aria-describedby={errors.consent ? 'jn-consent-err' : undefined} />
          <span>Acepto los <Link to="/terminos-y-condiciones" target="_blank" className="link">términos y condiciones</Link> y autorizo a Mercado Origen a tratar mis datos personales según la <Link to="/tratamiento-de-datos" className="link" target="_blank">política de tratamiento de datos</Link> (Ley 1581 de 2012).</span>
        </label>
        {errors.consent && <span className="field-error" id="jn-consent-err" role="alert">{errors.consent}</span>}
        <button type="submit" className="btn btn-green btn-block" disabled={busy}>{busy ? 'Creando tu cuenta…' : 'Crear mi cuenta de embajador'}</button>
        {!user && <GoogleButton next={PATH} />}
      </form>
    );
  };

  return (
    <section className="store join">
      <div className="wrap join-grid">
        <div className="join-copy">
          <span className="kicker">Embajadores del Huila</span>
          <h1>Vende lo que haces en el Huila a todo el país</h1>
          <p className="pdp-lead">Mercado Origen reúne a productores de los {site.counts.municipalities || 37} municipios en una sola tienda. Tú haces el producto; nosotros nos encargamos del pago, la consolidación y el envío.</p>
          <ul className="join-list">
            <li><Icon name="card" size={22} /><div><b>Cobramos por ti</b><span>El cliente paga con PSE, Nequi o tarjeta y te transferimos tu parte.</span></div></li>
            <li><Icon name="box" size={22} /><div><b>Recogemos en tu taller</b><span>Marcas el pedido como listo y lo llevamos a la bodega del Huila.</span></div></li>
            <li><Icon name="award" size={22} /><div><b>Tu historia, en primer plano</b><span>Tienes tu propia página con fotos, historia y redes.</span></div></li>
            <li><Icon name="leaf" size={22} /><div><b>Tu panel</b><span>Subes productos, ves tus ventas y tus pagos desde el celular.</span></div></li>
          </ul>
        </div>
        <div className="panel join-card">{card()}</div>
      </div>
      {ready && !profileLoading && dialogEmail && (
        <LinkAccountDialog key={dialogEmail} email={dialogEmail} hasSession={!!user} onLink={() => { setLinked(true); setExisting(''); }} onOther={chooseOther} />
      )}
    </section>
  );
}
