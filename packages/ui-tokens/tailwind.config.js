/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: [
    './apps/buyer-web/**/*.{js,ts,jsx,tsx}',
    './apps/seller-web/**/*.{js,ts,jsx,tsx}',
    './packages/**/*.{js,ts,jsx,tsx}'
  ],
  theme: {
    extend: {
      colors: {
        surface: 'var(--surface, #f7f8f6)',
        'surface-dim': 'var(--surface-dim, #e7ece8)',
        'surface-bright': 'var(--surface-bright, #ffffff)',
        'surface-container-lowest': 'var(--surface-container-lowest, #ffffff)',
        'surface-container-low': 'var(--surface-container-low, #f0f3ef)',
        'surface-container': 'var(--surface-container, #e6ebe7)',
        'surface-container-high': 'var(--surface-container-high, #dbe2dc)',
        'surface-container-highest': 'var(--surface-container-highest, #cfd8d1)',
        'surface-variant': 'var(--surface-variant, #e3e8e4)',
        'on-surface': 'var(--on-surface, #121815)',
        'on-surface-variant': 'var(--on-surface-variant, #4a5750)',
        'inverse-surface': 'var(--inverse-surface, #1b221e)',
        'inverse-on-surface': 'var(--inverse-on-surface, #f3f5f4)',
        outline: 'var(--outline, #64726b)',
        'outline-variant': 'var(--outline-variant, #d0d8d2)',
        primary: 'var(--primary, #047857)',
        'on-primary': 'var(--on-primary, #ffffff)',
        'primary-container': 'var(--primary-container, #065f46)',
        'on-primary-container': 'var(--on-primary-container, #ecfdf5)',
        secondary: 'var(--secondary, #15803d)',
        'on-secondary': 'var(--on-secondary, #ffffff)',
        'secondary-container': 'var(--secondary-container, #dcfce7)',
        'on-secondary-container': 'var(--on-secondary-container, #14532d)',
        tertiary: 'var(--tertiary, #b45309)',
        'on-tertiary': 'var(--on-tertiary, #ffffff)',
        'tertiary-container': 'var(--tertiary-container, #fef3c7)',
        'on-tertiary-container': 'var(--on-tertiary-container, #78350f)',
        error: 'var(--error, #b91c1c)',
        'on-error': 'var(--on-error, #ffffff)',
        'error-container': 'var(--error-container, #fee2e2)',
        'on-error-container': 'var(--on-error-container, #7f1d1d)',
        background: 'var(--background, #f7f8f6)',
        'on-background': 'var(--on-background, #121815)'
      },
      fontFamily: {
        display: ["'Plus Jakarta Sans'", 'sans-serif'],
        sans: ["'Inter'", 'system-ui', '-apple-system', 'sans-serif']
      }
    }
  },
  plugins: []
};
