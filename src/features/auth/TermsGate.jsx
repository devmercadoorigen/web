import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '../../lib/supabase.js';
import { friendlyError } from '../../lib/errors.js';
import { TERMS_VERSION } from '../../content/terms.js';
import { FormNotice } from './AuthShell.jsx';
import { useAuth } from './AuthProvider.jsx';

/** Registra que el usuario de la sesión acepta la versión vigente (fecha y hora las pone el servidor). */
export async function acceptTerms() {
  const { error } = await supabase.rpc('accept_terms', { p_version: TERMS_VERSION, p_user_agent: navigator.userAgent });
  if (error) throw error;
}

/** ¿El usuario de la sesión ya aceptó la versión vigente? */
export function useTermsAccepted() {
  const { user } = useAuth();
  return useQuery({
    queryKey: ['terms-accepted', user?.id, TERMS_VERSION],
    enabled: !!user,
    staleTime: Infinity,
    queryFn: async () => {
      const { data, error } = await supabase.from('terms_acceptances').select('accepted_at')
        .eq('user_id', user.id).eq('terms_version', TERMS_VERSION).maybeSingle();
      if (error) throw error;
      return !!data;
    },
  });
}

/**
 * Popup obligatorio: quien no ha aceptado la versión vigente de los términos
 * no puede usar el panel hasta aceptarlos (o sale de la cuenta).
 */
export function TermsGate() {
  const { user, signOut } = useAuth();
  const qc = useQueryClient();
  const accepted = useTermsAccepted();
  const ref = useRef(null);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const open = accepted.data === false;

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  const accept = async () => {
    if (!checked) return setErr('Marca la casilla para continuar.');
    setBusy(true);
    setErr('');
    try {
      await acceptTerms();
      qc.setQueryData(['terms-accepted', user.id, TERMS_VERSION], true);
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog ref={ref} className="consent-gate" aria-labelledby="terms-title" onCancel={(e) => e.preventDefault()}>
      {open && (
        <div className="consent-body">
          <h2 id="terms-title">Términos y condiciones</h2>
          <p>
            Para seguir usando tu panel de embajador necesitamos que leas y aceptes los términos y condiciones de
            Mercado Origen (versión {TERMS_VERSION}). Explican cómo funciona la tienda, tus responsabilidades como
            vendedor, las comisiones, la bodega, las garantías y el uso de los datos de los compradores.
          </p>
          <Link to="/terminos-y-condiciones" target="_blank" className="btn btn-outline">Leer los términos y condiciones</Link>
          <label className="check">
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
            <span>He leído y acepto los <Link to="/terminos-y-condiciones" target="_blank" className="link">términos y condiciones</Link> de Mercado Origen.</span>
          </label>
          <FormNotice>{err}</FormNotice>
          <div className="consent-actions">
            <button type="button" className="btn btn-outline" disabled={busy} onClick={() => signOut()}>No acepto, salir</button>
            <button type="button" className="btn btn-green" disabled={busy || !checked} onClick={accept}>{busy ? 'Guardando…' : 'Aceptar y continuar'}</button>
          </div>
        </div>
      )}
    </dialog>
  );
}
