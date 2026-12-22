-- La zona Oriente pasa a llamarse Centro (nombre y dirección /zona/centro).
-- Los municipios y embajadores siguen ligados por id; /zona/oriente redirige en vercel.json.
update public.subregions set name = 'Centro', slug = 'centro' where slug = 'oriente';
