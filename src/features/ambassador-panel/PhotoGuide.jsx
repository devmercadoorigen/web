import { Icon } from '../../components/ui.jsx';

/** Secuencia recomendada: cada foto responde la siguiente duda de quien compra. */
export const PHOTO_SHOTS = [
  { name: 'Portada', show: 'El producto solo, de frente y completo, sobre fondo claro y sin textos encima.', why: 'Gana el clic: es la que sale en la tienda y al compartir el enlace.' },
  { name: 'Detalle', show: 'Un primer plano de la textura, el grano, el tejido o el acabado.', why: 'Despierta el antojo y deja ver la calidad.' },
  { name: 'En uso', show: 'La taza servida, el plato listo o la prenda puesta.', why: 'Ayuda a imaginarse disfrutándolo.' },
  { name: 'Tamaño real', show: 'El producto en la mano o junto a un objeto conocido.', why: 'Aclara cuánto recibe y evita reclamos.' },
  { name: 'Etiqueta', show: 'El reverso, enfocado y legible: ingredientes, contenido, materiales o cuidados.', why: 'Da confianza y resuelve dudas antes de pagar.' },
  { name: 'Origen', show: 'Tus manos trabajando, tu finca o tu taller.', why: 'Es lo que nadie puede copiarte: muestra quién está detrás.' },
];

const SPECS = [
  ['Formato', 'Cuadrada (1:1). La tienda recorta los bordes de las demás.'],
  ['Tamaño', '1600 × 1600 px ideal; mínimo 1200 × 1200.'],
  ['Archivo', 'JPG, PNG o WebP, hasta 25 MB. Nosotros la optimizamos.'],
  ['Encuadre', 'Producto centrado, ocupa cerca del 80% y con aire alrededor.'],
  ['Luz', 'Natural, junto a una ventana, sin flash ni filtros.'],
];

export function PhotoGuideButton({ open, onToggle }) {
  return (
    <button
      type="button"
      className={`commission-btn${open ? ' is-open' : ''}`}
      onClick={onToggle}
      aria-expanded={open}
      aria-controls="photo-guide"
      aria-label="Ver cómo deben ser las fotos del producto"
      title="Cómo tomar fotos que venden"
    >
      <Icon name="alert" size={20} />
    </button>
  );
}

export function PhotoGuide({ count, max }) {
  const goal = PHOTO_SHOTS.length;
  const left = goal - count;
  return (
    <div className="photo-guide" id="photo-guide" role="region" aria-label="Recomendaciones para las fotos">
      <div>
        <p className="photo-guide-title">Tu cliente no puede tocarlo: tus fotos lo hacen por él</p>
        <p className="muted small">Sube {goal} fotos en este orden. Cada una resuelve una duda antes de comprar.</p>
      </div>

      <div className="photo-guide-progress">
        <progress max={goal} value={Math.min(count, goal)} aria-label="Fotos subidas de las recomendadas" />
        <span aria-live="polite">
          {left > 0
            ? <><b>{count} de {goal}</b> · {left === 1 ? 'te falta 1 foto' : `te faltan ${left} fotos`}</>
            : <><b>{count} fotos</b> · ya tienes la cantidad recomendada</>}
        </span>
      </div>

      <ol className="photo-guide-shots">
        {PHOTO_SHOTS.map((s) => (
          <li key={s.name}>
            <b>{s.name}</b>
            <span>{s.show}</span>
            <small>{s.why}</small>
          </li>
        ))}
      </ol>
      <p className="muted small">¿Te queda espacio? Puedes subir hasta {max}: agrega el empaque listo para regalo o tus variantes.</p>

      <div>
        <p className="photo-guide-title">Ficha técnica</p>
        <dl className="photo-guide-specs">
          {SPECS.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
        </dl>
      </div>
      <p className="photo-guide-avoid"><b>Evita:</b> fotos borrosas, capturas de pantalla, collages, marcas de agua, precios sobre la imagen y fotos tomadas de internet.</p>
    </div>
  );
}
