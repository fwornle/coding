// The align review page (align-ui/main.tsx): one entry, relative asset paths
// (the align server serves it at /), output dist-align/. Run from the viewer
// directory so tailwind and postcss find their configs: npm run build:align
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  root: path.resolve(__dirname),
  base: './',
  plugins: [react()],
  resolve: { alias: { '@': path.resolve(__dirname, '../src') } },
  build: {
    outDir: path.resolve(__dirname, '../dist-align'),
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 2000,
  },
})
