/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    borderRadius: {
      none: '0px',
      DEFAULT: '0px',
    },
    extend: {
      colors: {
        carbon: {
          primary: '#0f62fe',
          'blue-60': '#0043ce',
          'blue-80': '#002d9c',
          'blue-hover': '#0050e6',
          ink: '#161616',
          'ink-muted': '#525252',
          'ink-subtle': '#6f6f6f',
          canvas: '#ffffff',
          'surface-1': '#f4f4f4',
          'surface-2': '#e0e0e0',
          hairline: '#e0e0e0',
          'hairline-strong': '#161616',
          inverse: '#161616',
          'inverse-surface': '#262626',
          'inverse-ink': '#ffffff',
          'inverse-muted': '#c6c6c6',
          success: '#198038',
          warning: '#f1c21b',
          error: '#da1e28',
          info: '#0f62fe',
        },
      },
      fontFamily: {
        sans: ["'IBM Plex Sans KR'", "'IBM Plex Sans'", "'Malgun Gothic'", 'sans-serif'],
        mono: ["'IBM Plex Mono'", 'ui-monospace', 'SFMono-Regular', 'Consolas', 'monospace'],
      },
    },
  },
  plugins: [],
};
