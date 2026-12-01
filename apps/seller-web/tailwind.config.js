/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: [
    './src/pages/**/*.{js,ts,jsx,tsx,mdx}',
    './src/components/**/*.{js,ts,jsx,tsx,mdx}',
    './src/app/**/*.{js,ts,jsx,tsx,mdx}'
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
        'surface-tint': 'var(--primary, #047857)',
        primary: 'var(--primary, #047857)',
        'on-primary': 'var(--on-primary, #ffffff)',
        'primary-container': 'var(--primary-container, #065f46)',
        'on-primary-container': 'var(--on-primary-container, #ecfdf5)',
        'primary-fixed': '#d1fae5',
        'primary-fixed-dim': '#6ee7b7',
        'inverse-primary': '#34d399',
        secondary: 'var(--secondary, #15803d)',
        'on-secondary': 'var(--on-secondary, #ffffff)',
        'secondary-container': 'var(--secondary-container, #dcfce7)',
        'on-secondary-container': 'var(--on-secondary-container, #14532d)',
        'secondary-fixed': '#dcfce7',
        'secondary-fixed-dim': '#86efac',
        tertiary: 'var(--tertiary, #b45309)',
        'on-tertiary': 'var(--on-tertiary, #ffffff)',
        'tertiary-container': 'var(--tertiary-container, #fef3c7)',
        'on-tertiary-container': 'var(--on-tertiary-container, #78350f)',
        'tertiary-fixed': '#fef3c7',
        'tertiary-fixed-dim': '#fcd34d',
        error: 'var(--error, #b91c1c)',
        'on-error': 'var(--on-error, #ffffff)',
        'error-container': 'var(--error-container, #fee2e2)',
        'on-error-container': 'var(--on-error-container, #7f1d1d)',
        background: 'var(--background, #f7f8f6)',
        'on-background': 'var(--on-background, #121815)'
      },
      borderRadius: {
        DEFAULT: '0.5rem',
        sm: '0.375rem',
        md: '0.5rem',
        lg: '0.75rem',
        xl: '1rem',
        '2xl': '1.25rem',
        full: '9999px'
      },
      spacing: {
        'space-2xs': '0.125rem',
        'space-xs': '0.25rem',
        'space-sm': '0.5rem',
        'space-md': '1rem',
        'space-lg': '1.5rem',
        'space-xl': '2rem',
        'space-2xl': '3rem',
        'space-3xl': '4.5rem',
        margin: '2rem',
        'margin-mobile': '1rem',
        gutter: '1.5rem',
        'gutter-mobile': '0.75rem'
      },
      fontFamily: {
        display: ["'Plus Jakarta Sans'", 'sans-serif'],
        'headline-lg': ["'Plus Jakarta Sans'", 'sans-serif'],
        'headline-md': ["'Plus Jakarta Sans'", 'sans-serif'],
        'headline-sm': ["'Plus Jakarta Sans'", 'sans-serif'],
        'body-lg': ["'Inter'", 'sans-serif'],
        'body-md': ["'Inter'", 'sans-serif'],
        'body-sm': ["'Inter'", 'sans-serif'],
        'label-lg': ["'Inter'", 'sans-serif'],
        'label-md': ["'Inter'", 'sans-serif'],
        'label-sm': ["'Inter'", 'sans-serif']
      }
    }
  },
  plugins: []
};
