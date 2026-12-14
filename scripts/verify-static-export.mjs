import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const root = new URL('../dist/client/', import.meta.url)
for (const file of ['index.html', 'log.html', 'work.html', 'contact.html']) {
  const html = await readFile(new URL(file, root), 'utf8')
  assert.match(html, /<html\b/i, `Expected a rendered page in ${file}`)
  if (file === 'index.html') assert.match(html, /職務経歴/u)
}
