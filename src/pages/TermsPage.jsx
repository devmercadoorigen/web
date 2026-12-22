import { Link } from 'react-router';
import { useTitle } from '../lib/useTitle.js';
import source from '../content/terminos.md?raw';
import { TERMS_VERSION as VERSION } from '../content/terms.js';

// El texto vive en src/content/terminos.md: "## " título de sección, "### " subtítulo, "- " viñeta; lo demás, párrafos.
const slug = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const SECTIONS = source.replace(/\r/g, '').trim().split(/^## /m).filter(Boolean).map((part) => {
  const [title, ...blocks] = part.trim().split(/\n{2,}/);
  return { id: slug(title), title, blocks };
});

/** Convierte en enlaces los correos y la dirección de la política de datos. */
function Linked({ text }) {
  return text.split(/(https:\/\/www\.mercado-origen\.com\/[\w-]+|[\w.-]+@[\w-]+(?:\.[\w-]+)+)/).map((s, i) => {
    if (i % 2 === 0) return s;
    if (s.includes('@')) return <a key={i} className="link" href={`mailto:${s}`}>{s}</a>;
    return <Link key={i} className="link" to={new URL(s).pathname}>{s}</Link>;
  });
}

function Block({ text }) {
  if (text.startsWith('### ')) return <h3>{text.slice(4)}</h3>;
  if (text.startsWith('- ')) return <ul>{text.split('\n').map((l) => <li key={l}><Linked text={l.slice(2)} /></li>)}</ul>;
  return <p><Linked text={text} /></p>;
}

export default function TermsPage() {
  useTitle('Términos y condiciones', { description: 'Términos y condiciones de uso y comercialización de Mercado Origen: compras, envíos, retracto, garantías y reglas para embajadores.' });
  return (
    <section className="legal">
      <div className="wrap legal-wrap">
        <span className="kicker">Legal</span>
        <h1>Términos y condiciones de uso y comercialización</h1>
        <p className="muted">Versión {VERSION}</p>

        <details className="legal-toc">
          <summary>Contenido</summary>
          <ul>{SECTIONS.map((s) => <li key={s.id}><a href={`#${s.id}`}>{s.title}</a></li>)}</ul>
        </details>

        {SECTIONS.map((s) => (
          <section key={s.id} id={s.id} className="legal-sec" aria-labelledby={`${s.id}-t`}>
            <h2 id={`${s.id}-t`}>{s.title}</h2>
            {s.blocks.map((b, i) => <Block key={i} text={b} />)}
          </section>
        ))}
      </div>
    </section>
  );
}
