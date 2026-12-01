import React from 'react';

export interface BrandLogoProps {
  subtitle?: string;
  size?: 'sm' | 'md' | 'lg';
}

export const BrandLogo: React.FC<BrandLogoProps> = ({ subtitle, size = 'md' }) => {
  const iconBox =
    size === 'lg' ? 'w-11 h-11 rounded-xl' : size === 'sm' ? 'w-8 h-8 rounded-lg' : 'w-9 h-9 rounded-lg';
  const titleSize =
    size === 'lg' ? 'text-xl' : size === 'sm' ? 'text-base' : 'text-lg';

  return (
    <span className="inline-flex items-center gap-2.5 min-w-0 select-none">
      <span
        className={`${iconBox} bg-primary text-on-primary flex items-center justify-center shrink-0 shadow-xs`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 9l1.5-5h15L21 9" />
          <path d="M3 9a3 3 0 0 0 6 0 3 3 0 0 0 6 0 3 3 0 0 0 6 0" />
          <path d="M5 12v8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-8" />
          <path d="M9.5 21v-5.5h5V21" />
        </svg>
      </span>
      <span className="flex flex-col min-w-0 text-left">
        <span className={`font-display ${titleSize} font-bold tracking-tight text-on-surface leading-tight truncate`}>
          StreetVerse
        </span>
        {subtitle && (
          <span className="text-xs font-medium text-on-surface-variant leading-tight truncate">
            {subtitle}
          </span>
        )}
      </span>
    </span>
  );
};
