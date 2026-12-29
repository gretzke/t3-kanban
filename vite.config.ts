import preact from '@preact/preset-vite'
import { defineConfig } from 'vite'

// `npm run dev` sets the port of its board server.
const target = `http://127.0.0.1:${process.env.KANBAN_DEV_PORT ?? 4180}`

/** The board server accepts changes only from its own origin, so the dev proxy sends that one. */
const proxy = { target, changeOrigin: true, headers: { origin: target } }

export default defineConfig({
  root: 'web',
  plugins: [preact()],
  build: { outDir: '../dist/web', emptyOutDir: true },
  server: { host: '127.0.0.1', port: 5180, strictPort: true, proxy: { '/api/': proxy, '/media/': proxy } },
})
