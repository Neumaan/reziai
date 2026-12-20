import { defineConfig } from 'vite'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  base: '/app/',
  plugins: [tailwindcss()],
  build: {
    license: { fileName: 'third-party-licenses.md' },
  },
})
