import React, { useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { AppearanceMode, applyAppearance, readStoredAppearance } from '../../utils/theme';

export interface AppearanceToggleProps {
  compact?: boolean;
  className?: string;
}

export const AppearanceToggle: React.FC<AppearanceToggleProps> = ({
  compact = false,
  className = ''
}) => {
  const [mode, setMode] = useState<AppearanceMode>('light');

  useEffect(() => {
    setMode(readStoredAppearance());
  }, []);

  const handleToggle = () => {
    const next: AppearanceMode = mode === 'dark' ? 'light' : 'dark';
    setMode(next);
    applyAppearance(next);
  };

  return (
    <button
      type="button"
      onClick={handleToggle}
      aria-label={mode === 'dark' ? 'Switch to Light mode' : 'Switch to Dark mode'}
      aria-pressed={mode === 'dark'}
      title={mode === 'dark' ? 'Light mode' : 'Dark mode'}
      className={`inline-flex items-center justify-center gap-2 min-h-[40px] px-3 rounded-lg border border-outline-variant bg-surface-container-lowest text-sm font-medium text-on-surface hover:bg-surface-container-low transition-colors ${className}`}
    >
      {mode === 'dark' ? (
        <Sun className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
      ) : (
        <Moon className="w-4 h-4 text-on-surface-variant shrink-0" aria-hidden="true" />
      )}
      {!compact && <span>{mode === 'dark' ? 'Light' : 'Dark'}</span>}
    </button>
  );
};
