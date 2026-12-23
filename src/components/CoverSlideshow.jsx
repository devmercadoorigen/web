import { useEffect, useState } from 'react';

const SECONDS = 4;

/**
 * Carrete de fotos de portada: corre solo cada 4 segundos. Va como fondo del
 * bloque que lo contiene. Con "reducir movimiento" activado no avanza solo.
 */
export function CoverSlideshow({ images }) {
  const [{ cur, prev, reached }, setPos] = useState({ cur: 0, prev: null, reached: 0 });
  const [paused, setPaused] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const n = images.length;
  const active = cur < n ? cur : 0; // si se quitan fotos, vuelve a la primera
  const go = (to) => setPos((s) => (to === s.cur ? s : { cur: to, prev: s.cur, reached: Math.max(s.reached, to) }));

  useEffect(() => {
    if (paused || n < 2) return undefined;
    const t = setTimeout(() => go((active + 1) % n), SECONDS * 1000);
    return () => clearTimeout(t);
  }, [active, paused, n]);

  return (
    <>
      <div className="covers" aria-hidden="true">
        {images.map((src, i) => (
          // La siguiente foto se descarga antes de que le toque entrar; las demás esperan.
          <div key={src} className={`cover${i === active ? ' is-on' : i === prev ? ' is-out' : ''}${prev !== null ? ' moves' : ''}`}
            style={i <= Math.max(reached, active) + 1 ? { backgroundImage: `url("${src}")` } : undefined} />
        ))}
      </div>
      {n > 1 && (
        <div className="cover-nav" role="group" aria-label="Fotos de portada">
          {images.map((src, i) => (
            <button key={src} type="button" className={i === active ? 'on' : ''} aria-label={`Ver foto ${i + 1} de ${n}`} aria-current={i === active || undefined} onClick={() => go(i)} />
          ))}
          <button type="button" className="cover-pause" aria-label={paused ? 'Reanudar el carrete' : 'Pausar el carrete'} onClick={() => setPaused((p) => !p)}>
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d={paused ? 'M8 5v14l11-7z' : 'M7 5h4v14H7zM13 5h4v14h-4z'} fill="currentColor" /></svg>
          </button>
        </div>
      )}
    </>
  );
}
