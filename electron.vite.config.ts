import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    // `remote-frontend`: the iPhone network frontend, `load-dispatcher`: the queue of heavy commands. Each in its own utility process.
    build: { rollupOptions: { external: ['original-fs'], input: { index: resolve(__dirname, 'src/main/index.ts'), 'remote-frontend': resolve(__dirname, 'iphone/mac/src/frontend-entry.ts'), 'load-dispatcher': resolve(__dirname, 'src/main/loadManager/dispatcher-entry.ts') } } }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/preload/index.ts') } } }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react()],
    build: { minify: true, rollupOptions: { input: { index: resolve(__dirname, 'src/renderer/index.html') } } }
  }
})
