import { defineConfig } from 'vite'
import vinext from 'vinext'
import { createHash } from 'node:crypto'
import { patchCssModules } from 'vite-css-modules'
import path from 'node:path'

// defineConfig は vite から import する。vite-plus の defineConfig は同梱する別の vite コアを使うため、
// この vite と型が衝突し build:tsc が失敗する。
// fmt は vp fmt（Oxfmt）が読む設定で、UserConfig の型に含まれない。リテラルへ直接書くと型エラーになるため、
// 型注釈のない変数を経由して渡す。
const config = {
  // Oxfmt の既定値（printWidth 100、package.json のキー並べ替えが有効）と異なるため、
  // 従来の書式（幅80、セミコロンなし、シングルクォート、末尾カンマなし）を明示する。
  // next-env.d.ts は生成物、dist/ はビルド出力のため整形対象から外す。
  fmt: {
    ignorePatterns: ['next-env.d.ts', 'dist/**'],
    printWidth: 80,
    tabWidth: 2,
    semi: false,
    singleQuote: true,
    trailingComma: 'none',
    sortPackageJson: false
  },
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
}

export default defineConfig(config)
