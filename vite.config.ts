import { defineConfig } from 'vite'
import vinext from 'vinext'
import { createHash } from 'node:crypto'
import { patchCssModules } from 'vite-css-modules'
import path from 'node:path'

export default defineConfig({
  plugins: [patchCssModules({ exportMode: 'default' }), vinext()],
  css: {
    modules: {
      generateScopedName(name: string, filename: string) {
        const relativePath = path
          .relative(import.meta.dirname, filename.replace(/\?.*$/, ''))
          .replace(/\\/g, '/')
        return `_${name}_${createHash('sha256').update(relativePath).digest('hex').slice(0, 7)}`
      }
    }
  }
})
