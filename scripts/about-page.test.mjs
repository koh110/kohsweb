import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('About page keeps education and verified teaching details separate from employment', () => {
  const about = readFileSync(
    new URL('../app/(commonLayout)/_components/index.tsx', import.meta.url),
    'utf8'
  )
  const history = readFileSync(
    new URL(
      '../app/(commonLayout)/_components/History/index.tsx',
      import.meta.url
    ),
    'utf8'
  )
  const log = readFileSync(
    new URL('../app/(commonLayout)/log/_components/index.tsx', import.meta.url),
    'utf8'
  )
  const careerIndex = about.indexOf('id="career-history-heading">職務経歴</h3>')
  const educationIndex = about.indexOf('id="education-heading">学歴</h3>')
  const activityIndex = about.indexOf(
    'id="writing-teaching-heading">執筆・教育活動</h3>'
  )
  assert.ok(careerIndex >= 0 && careerIndex < educationIndex)
  assert.ok(educationIndex < activityIndex)
  assert.match(history, /export function Education\(\)/)
  assert.doesNotMatch(
    history.split('export function Education()')[0],
    /法政大学情報科学部|HAL東京夜間ゲーム学科/
  )
  assert.match(
    log,
    /Webサーバー開発に必要なNode\.js・JavaScriptの基礎を学び、演習で簡単なWebシステムを構築する講義/
  )
  assert.doesNotMatch(log, /スタートアップの立ち上げや新規事業の企画/)
})
