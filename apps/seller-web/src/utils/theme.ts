export type AppearanceMode = 'light' | 'dark';

export const APPEARANCE_STORAGE_KEY = 'streetverse_theme';

export function readStoredAppearance(): AppearanceMode {
  if (typeof window === 'undefined') return 'light';
  try {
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
  } catch {
    // Ignore storage restriction errors
  }
}
