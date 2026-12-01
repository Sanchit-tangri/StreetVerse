export type AppearanceMode = 'light' | 'dark';

export const APPEARANCE_STORAGE_KEY = 'streetverse_theme';
const LEGACY_BUYER_THEME_KEY = 'streetverse_buyer_theme';

export function readStoredAppearance(): AppearanceMode {
  if (typeof window === 'undefined') return 'light';
  try {
    window.localStorage.removeItem(LEGACY_BUYER_THEME_KEY);
    const saved = window.localStorage.getItem(APPEARANCE_STORAGE_KEY);
    return saved === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export function applyAppearance(mode: AppearanceMode): void {
  if (typeof document === 'undefined') return;
  const html = document.documentElement;
  const body = document.body;
  html.classList.toggle('dark', mode === 'dark');
  body.classList.remove('theme-warm-beige', 'theme-sky-blue');
  body.classList.toggle('dark', mode === 'dark');
  try {
    window.localStorage.setItem(APPEARANCE_STORAGE_KEY, mode);
    window.localStorage.removeItem(LEGACY_BUYER_THEME_KEY);
  } catch {
    // Ignore storage restriction errors
  }
}
