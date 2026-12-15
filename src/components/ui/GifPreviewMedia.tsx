import React, { useState, useEffect } from 'react';
import { sanitizeSafeMediaUrl, sanitizeSafeExternalUrl } from '../../utils/urlSanitizer.ts';

interface GifPreviewMediaProps {
  url: string;
  alt?: string;
  onClick?: () => void;
  compact?: boolean;
}

const gifMediaMetaCache = new Map<string, { loaded: boolean; aspectRatio?: number }>();

export const GifPreviewMedia: React.FC<GifPreviewMediaProps> = ({
  url,
  alt = 'GIF',
  onClick,
  compact = false,
}) => {
  const cleanUrl =
    sanitizeSafeMediaUrl(url, {
      allowDataImage: true,
      allowDataVideo: true,
      allowRelativeApiMedia: true,
    }) || '';
  const cachedMeta = cleanUrl ? gifMediaMetaCache.get(cleanUrl) : undefined;

  const [loaded, setLoaded] = useState(() => Boolean(cachedMeta?.loaded));
  const [cachedAspectRatio, setCachedAspectRatio] = useState<number | undefined>(
    () => cachedMeta?.aspectRatio
  );
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    const meta = cleanUrl ? gifMediaMetaCache.get(cleanUrl) : undefined;
    setLoaded(Boolean(meta?.loaded));
    setCachedAspectRatio(meta?.aspectRatio);
    setHasError(false);
  }, [cleanUrl]);

  const recordLoadedDimensions = (width?: number, height?: number) => {
    setLoaded(true);
    if (!cleanUrl) return;
    let ratio = cachedAspectRatio;
    if (width && height && width > 0 && height > 0) {
      ratio = Number((width / height).toFixed(4));
      setCachedAspectRatio(ratio);
    }
    gifMediaMetaCache.set(cleanUrl, { loaded: true, aspectRatio: ratio });
  };

  const externalHref = sanitizeSafeExternalUrl(cleanUrl);
  const isMp4 = /\.(mp4|webm)(\?|$)/i.test(cleanUrl);

  if (!cleanUrl) return null;

  return (
    <div
      onClick={onClick}
      style={
        !hasError && cachedAspectRatio
          ? { aspectRatio: String(cachedAspectRatio) }
          : undefined
      }
      className={`relative block overflow-hidden rounded-2xl border border-black/10 dark:border-[#262036] bg-[#FAF9FC] dark:bg-[#171322] ${
        compact
          ? 'w-[200px] sm:w-[232px] max-w-full max-h-48'
          : 'w-[240px] sm:w-[290px] max-w-full max-h-64'
      } ${!loaded && !hasError && !cachedAspectRatio ? 'min-h-[120px]' : ''} ${
        onClick ? 'cursor-pointer hover:opacity-95 transition-opacity' : ''
      }`}
    >
      {!loaded && !hasError && (
        <div className="absolute inset-0 animate-pulse bg-[#EAE6F0]/60 dark:bg-[#231C33]" />
      )}

      {hasError ? (
        externalHref ? (
          <a
            href={externalHref}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="flex flex-col items-center justify-center gap-1 px-4 py-6 text-center text-xs text-[#706B7D] dark:text-[#9E97B3] hover:text-[#5420F5] dark:hover:text-[#B9A4FF]"
          >
            <span className="px-2 py-0.5 rounded-md bg-[#F0EBFF] dark:bg-[#231A45] text-[#5420F5] dark:text-[#B9A4FF] text-[10px] font-black uppercase tracking-wider">
              GIF
            </span>
            <span className="font-semibold">Tap to view GIF</span>
          </a>
        ) : (
          <div className="flex flex-col items-center justify-center gap-1 px-4 py-6 text-center text-xs text-[#706B7D] dark:text-[#9E97B3]">
            <span className="px-2 py-0.5 rounded-md bg-[#F0EBFF] dark:bg-[#231A45] text-[#5420F5] dark:text-[#B9A4FF] text-[10px] font-black uppercase tracking-wider">
              GIF
            </span>
            <span className="font-semibold">GIF unavailable</span>
          </div>
        )
      ) : isMp4 ? (
        <video
          src={cleanUrl}
          autoPlay
          loop
          muted
          playsInline
          onLoadedData={(e) =>
            recordLoadedDimensions(e.currentTarget.videoWidth, e.currentTarget.videoHeight)
          }
          onError={() => setHasError(true)}
          className={`block w-full ${compact ? 'max-h-48' : 'max-h-64'} object-cover rounded-2xl transition-opacity duration-200 ${
            loaded ? 'opacity-100' : 'opacity-0'
          }`}
        />
      ) : (
        <img
          src={cleanUrl}
          alt={alt}
          loading="eager"
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={(e) =>
            recordLoadedDimensions(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)
          }
          onError={() => setHasError(true)}
          className={`block w-full ${compact ? 'max-h-48' : 'max-h-64'} object-cover rounded-2xl transition-opacity duration-200 ${
            loaded ? 'opacity-100' : 'opacity-0'
          }`}
        />
      )}

      {!hasError && (
        <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded-md bg-black/65 text-white text-[9px] font-black tracking-wider uppercase pointer-events-none">
          GIF
        </span>
      )}
    </div>
  );
};
