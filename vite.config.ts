import { resolve } from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/**
 * Renderer-only Vite config.
 *
 * Electron used `electron.vite.config.ts` with three builds (main, preload,
 * renderer). Tauri has no Node entry points: Rust is the backend, so only the
 * renderer is bundled, straight into `dist/` where `tauri.conf.json` points.
 */

const root = resolve(__dirname, 'src/renderer')

/**
 * `debug.html` is a second entry only when asked for by name.
 *
 * A packaged debug build needs the page inside `dist`, because Tauri embeds
 * those assets at compile time and the debugger window cannot reach the Vite
 * server there. Every other build, release included, must emit `index.html`
 * alone so the debugger page is not there to be loaded. Opt in with
 * `CROWN_DEBUGGER=1`, which `tauri build --debug` inherits for
 * `beforeBuildCommand`.
 */
const debuggerEntry = process.env.CROWN_DEBUGGER === '1'

export default defineConfig({
  root,
  resolve: {
    alias: {
      '@renderer': resolve(__dirname, 'src/renderer/src'),
      '@': resolve(__dirname, 'src/renderer/src'),
      '@shared': resolve(__dirname, 'src/shared')
    }
  },
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true
  },
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
    target: 'chrome110',
    rollupOptions: debuggerEntry
      ? {
          input: {
            index: resolve(root, 'index.html'),
            debug: resolve(root, 'debug.html')
          }
        }
      : {}
  }
})
