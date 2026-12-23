export const MAX_COVERS = 5;
const filled = (v) => !!v?.trim();

/**
 * Lo que debe tener un perfil completo para publicar productos. La regla la aplica la
 * base con my_profile_missing(): si cambia aquí, cámbiala allá. Solo las redes, la página web y el
 * WhatsApp son opcionales. `href` lleva a la sección de Mi perfil donde se llena.
 */
export function profileSteps(amb) {
  const doc = (k) => amb.documents?.some((d) => d.kind === k);
  return [
    { label: 'Logo de tu marca', href: '#pf-imagen', done: filled(amb.avatar_url) },
    { label: 'Fotos de portada', href: '#pf-imagen', done: amb.cover_urls?.length > 0 },
    { label: 'Frase corta', href: '#pf-marca', done: filled(amb.short_description) },
    { label: 'Tu historia', href: '#pf-marca', done: filled(amb.story_origin) && filled(amb.story_present) && filled(amb.story_future) },
    { label: 'Video de presentación', href: '#pf-video', done: filled(amb.video_url) },
    { label: 'Certificado de Cámara de Comercio', href: '#pf-documentos', done: doc('camara_comercio') },
    { label: 'RUT', href: '#pf-documentos', done: doc('rut') },
    { label: 'Cuenta para tus pagos', href: '#pf-pagos', done: filled(amb.private?.bank_info?.numero) },
  ];
}

export const missingSteps = (amb) => profileSteps(amb).filter((s) => !s.done);
