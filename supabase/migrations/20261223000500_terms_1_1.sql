-- Términos y Condiciones 1.1: la inscripción de embajadores es abierta, sin
-- aprobación previa (secciones 2.2 y 5.1). Va con TERMS_VERSION en
-- src/content/terms.js; a quien solo aceptó la 1.0 se le vuelve a pedir.
create or replace function public.current_terms_version()
returns text language sql immutable
set search_path = ''
as $$ select '1.1' $$;
