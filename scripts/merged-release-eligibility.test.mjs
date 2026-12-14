import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import * as releaseEligibility from './merged-release-eligibility.mjs'

const temporaryDirectory = () =>
  mkdtempSync(
    path.join(process.env.TMPDIR ?? os.tmpdir(), 'kohsweb-deploy-test-')
  )
test('pre-deploy eligibility safely skips every commit except the exact merged PR #12', () => {
  const releaseSha = 'd'.repeat(40)
  const pullRequest = {
    number: 12,
    state: 'closed',
    merged_at: '2026-11-28T00:00:00Z',
    merge_commit_sha: releaseSha,
    base: { ref: 'main', repo: { full_name: 'koh110/kohsweb' } },
    head: { repo: { full_name: 'koh110/kohsweb' } }
  }
  assert.equal(
    releaseEligibility.isEligibleMergedReleasePullRequest(
      [[pullRequest]],
      releaseSha
    ),
    true
  )
  for (const outOfScope of [
    [],
    [{ ...pullRequest, number: 8 }],
    [{ ...pullRequest, merge_commit_sha: 'e'.repeat(40) }],
    [{ ...pullRequest, base: { ...pullRequest.base, ref: 'develop' } }],
    [{ ...pullRequest, head: { repo: { full_name: 'fork/kohsweb' } } }],
    [{ ...pullRequest, merged_at: null }]
  ]) {
    assert.equal(
      releaseEligibility.isEligibleMergedReleasePullRequest(
        outOfScope,
        releaseSha
      ),
      false
    )
  }
  assert.throws(
    () => releaseEligibility.isEligibleMergedReleasePullRequest({}, releaseSha),
    /array/i
  )
  assert.throws(
    () =>
      releaseEligibility.isEligibleMergedReleasePullRequest(
        [pullRequest, pullRequest],
        releaseSha
      ),
    /more than one/i
  )
})

test('eligibility CLI emits one workflow boolean and skips a direct main push', () => {
  const directory = temporaryDirectory()
  const scriptPath = new URL(
    '../scripts/merged-release-eligibility.mjs',
    import.meta.url
  ).pathname
  const releaseSha = 'f'.repeat(40)
  const pullRequest = {
    number: 12,
    state: 'closed',
    merged_at: '2026-11-28T00:00:00Z',
    merge_commit_sha: releaseSha,
    base: { ref: 'main', repo: { full_name: 'koh110/kohsweb' } },
    head: { repo: { full_name: 'koh110/kohsweb' } }
  }
  try {
    const eligiblePath = path.join(directory, 'eligible.json')
    writeFileSync(eligiblePath, JSON.stringify([[pullRequest]]))
    const env = {
      ...process.env,
      GITHUB_SHA: releaseSha,
      GITHUB_REPOSITORY: 'koh110/kohsweb'
    }
    assert.equal(
      execFileSync(process.execPath, [scriptPath, eligiblePath], {
        env,
        encoding: 'utf8'
      }).trim(),
      'true'
    )
    const directPushPath = path.join(directory, 'direct-push.json')
    writeFileSync(directPushPath, JSON.stringify([[]]))
    assert.equal(
      execFileSync(process.execPath, [scriptPath, directPushPath], {
        env,
        encoding: 'utf8'
      }).trim(),
      'false'
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
