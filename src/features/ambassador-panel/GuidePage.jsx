import { useEffect, useRef, useState } from 'react';
import { useTitle } from '../../lib/useTitle.js';
import { Icon } from '../../components/ui.jsx';

// La guía es una página estática (public/guia-embajador.html, se arma con
// `node scripts/build-guia.mjs`). Aquí se muestra a todo lo alto del panel:
// el iframe toma la altura de su contenido para que no haya doble scroll.
export default function GuidePage() {
  useTitle('Guía del embajador');
  const frame = useRef(null);
  const [height, setHeight] = useState(1600);

  useEffect(() => {
    const el = frame.current;
    let ro;
    const fit = () => {
      const doc = el?.contentDocument?.documentElement;
      if (!doc) return;
      setHeight(doc.scrollHeight);
      ro?.disconnect();
      ro = new ResizeObserver(() => setHeight(doc.scrollHeight));
      ro.observe(doc);
    };
    el?.addEventListener('load', fit);
    if (el?.contentDocument?.readyState === 'complete') fit();
    return () => { el?.removeEventListener('load', fit); ro?.disconnect(); };
  }, []);

  return (
    <div className="pn-stack">
      <header className="pn-head pn-head-row">
        <div>
          <h1>Guía del embajador</h1>
          <p className="muted">Cómo subir tus productos, mandar mercancía a la bodega con su hoja impresa y entender tu panel.</p>
        </div>
        <div className="form-actions">
          <a href="/guia-embajador.pdf" download="Guia-embajador-Mercado-Origen.pdf" className="btn btn-green"><Icon name="box" size={18} />Descargar PDF</a>
          <a href="/guia-embajador.html" target="_blank" rel="noreferrer" className="btn btn-outline"><Icon name="eye" size={18} />Abrir en otra pestaña</a>
        </div>
      </header>
      <iframe ref={frame} src="/guia-embajador.html" title="Guía del embajador" className="pn-guide" style={{ height }} />
    </div>
  );
}
