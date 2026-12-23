/**
 * Lee cualquier enlace de YouTube (watch, youtu.be, shorts, embed, live) y devuelve
 * { id, vertical, url } con el enlace en la forma que guarda la base, o null.
 */
export function parseYouTube(value) {
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(value?.trim()) ? value.trim() : `https://${value?.trim()}`);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m)\./, '');
  const [first, second] = u.pathname.split('/').filter(Boolean);
  let id;
  if (host === 'youtu.be') id = first;
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') id = ['shorts', 'embed', 'live'].includes(first) ? second : u.searchParams.get('v');
  if (!/^[\w-]{11}$/.test(id || '')) return null;
  const vertical = first === 'shorts';
  return { id, vertical, url: `https://www.youtube.com/${vertical ? 'shorts/' : 'watch?v='}${id}` };
}
