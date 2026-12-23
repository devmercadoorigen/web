import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { supabase } from '../lib/supabase.js';
import { useSite } from '../features/site/SiteProvider.jsx';

/**
 * Opiniones de compradores en la portada: las reseñas verificadas (pedido entregado) más
 * recientes con comentario. Se moderan en /admin/resenas. El botón de Google aparece
 * cuando el admin guarda el enlace en Contenido → Textos y envíos → Contacto.
 */
export function Testimonials() {
  const { contact } = useSite();
  const q = useQuery({
    queryKey: ['reviews', 'home'],
    staleTime: 10 * 60_000,
    queryFn: async () => {
      const { data, error } = await supabase.from('reviews')
        .select('id, rating, comment, author_name, product:products (name, slug)')
        .eq('is_visible', true).not('comment', 'is', null)
        .order('created_at', { ascending: false }).limit(6);
      if (error) throw error;
      return data;
    },
  });
  const list = q.data || [];
  const google = /^https:\/\//.test(contact.google_reviews || '') ? contact.google_reviews : null;
  return (
    <section className="testi" id="opiniones" aria-labelledby="testi-title">
      <div className="wrap">
        <div className="sec-head">
          <span className="kicker">Opiniones</span>
          <h2 id="testi-title">{list.length ? 'Lo que dicen nuestros compradores' : 'Cuéntanos cómo te fue'}</h2>
          <p>{list.length ? 'Reseñas de personas que ya recibieron su pedido.' : '¿Ya recibiste tu pedido? Califica tus productos: tu opinión ayuda a los productores del Huila.'}</p>
        </div>
        {list.length > 0 && (
          <ul className="reviews">
            {list.map((r) => (
              <li key={r.id}>
                <span className="stars" role="img" aria-label={`${r.rating} de 5`}>{'★'.repeat(r.rating)}{'☆'.repeat(5 - r.rating)}</span>
                <p>{r.comment}</p>
                <div><b>{r.author_name || 'Cliente'}</b>{r.product && <span className="muted small">sobre <Link className="link" to={`/producto/${r.product.slug}`}>{r.product.name}</Link></span>}</div>
              </li>
            ))}
          </ul>
        )}
        <div className="testi-cta">
          <Link className="btn btn-green" to="/cuenta/pedidos">Calificar mi compra</Link>
          {google && <a className="btn btn-outline" href={google} target="_blank" rel="noreferrer">Opinar en Google</a>}
        </div>
      </div>
    </section>
  );
}
