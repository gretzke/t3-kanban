import { cpSync } from 'node:fs'
import { build } from 'esbuild'
import { build as buildWeb } from 'vite'

await build({
  entryPoints: { server: 'src/server/main.ts', cli: 'src/cli/main.ts', prs: 'src/checks/prs.ts' },
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
})
cpSync('licenses', 'dist/licenses', { recursive: true })
await buildWeb()
