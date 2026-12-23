import { useState } from 'react';
import { parseYouTube } from '../lib/youtube.js';

/** Video de YouTube: muestra la miniatura y solo carga el reproductor al tocar "play". */
export function YouTubeVideo({ url, title }) {
  const [playing, setPlaying] = useState(false);
  const v = parseYouTube(url);
  if (!v) return null;
  return (
    <div className={`yt${v.vertical ? ' yt-vertical' : ''}`}>
      {playing ? (
        <iframe
          src={`https://www.youtube-nocookie.com/embed/${v.id}?autoplay=1&rel=0&playsinline=1`}
          title={title}
          allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
          referrerPolicy="strict-origin-when-cross-origin"
          allowFullScreen
        />
      ) : (
        <button type="button" onClick={() => setPlaying(true)} aria-label={`Reproducir: ${title}`}>
          <img src={`https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`} alt="" loading="lazy" />
          <span className="yt-play" aria-hidden="true"><svg viewBox="0 0 24 24" width="30" height="30"><path d="M8 5v14l11-7z" fill="currentColor" /></svg></span>
        </button>
      )}
    </div>
  );
}
