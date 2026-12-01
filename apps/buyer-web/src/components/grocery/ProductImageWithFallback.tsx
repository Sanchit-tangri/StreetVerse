import React, { useEffect, useState } from 'react';

export interface ProductImageWithFallbackProps {
  src: string | null | undefined;
  alt: string;
  fallbackIcon?: string;
  fallbackLabel?: string | null;
  className?: string;
  iconClassName?: string;
}

/**
 * Renders a product or listing image with deterministic reset when `src` changes
 * and clean Material Symbols icon fallback if the URL is absent or fails to load.
 */
export const ProductImageWithFallback: React.FC<ProductImageWithFallbackProps> = ({
  src,
  alt,
  fallbackIcon = 'shopping_basket',
  fallbackLabel = null,
  className = 'w-full h-full object-cover',
  iconClassName = 'text-2xl'
}) => {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const trimmed = typeof src === 'string' ? src.trim() : '';
  if (!trimmed || failed) {
    return (
      <div className="flex flex-col items-center justify-center gap-1 text-outline p-2 text-center select-none">
        <span className={`material-symbols-outlined ${iconClassName}`}>{fallbackIcon}</span>
        {fallbackLabel && <span className="text-[11px] font-medium leading-tight">{fallbackLabel}</span>}
      </div>
    );
  }

  return (
    <img
      src={trimmed}
      alt={alt}
      loading="lazy"
      onError={() => setFailed(true)}
      className={className}
    />
  );
};
