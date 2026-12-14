import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import * as deployment from './deploy-worker.mts'
import * as releaseEligibility from './merged-release-eligibility.mjs'
const temporaryDirectory = () =>
  mkdtempSync(
    path.join(process.env.TMPDIR ?? os.tmpdir(), 'kohsweb-deploy-test-')
  )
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

test('merged release guard derives one exact same-repository main PR from the release SHA', () => {
  const releaseSha = 'b'.repeat(40)
  const pullRequest = {
    number: 12,
    draft: false,
    state: 'closed',
    merged_at: '2026-11-28T00:00:00Z',
    merge_commit_sha: releaseSha,
    base: { ref: 'main', repo: { full_name: 'koh110/kohsweb' } },
    head: {
      ref: 'fix/worker-exposure-baseline',
      sha: 'a'.repeat(40),
      repo: { full_name: 'koh110/kohsweb' }
    }
  }
  assert.deepEqual(
    deployment.parseMergedPullRequest([pullRequest], releaseSha),
    {
      number: 12,
      headRef: 'fix/worker-exposure-baseline',
      headSha: 'a'.repeat(40),
      baseRef: 'main',
      mergeCommitSha: releaseSha
    }
  )
  assert.throws(
    () => deployment.parseMergedPullRequest([], releaseSha),
    /PR #12/i
  )
  assert.throws(
    () =>
      deployment.parseMergedPullRequest(
        [{ ...pullRequest, merged_at: null }],
        releaseSha
      ),
    /PR #12/i
  )
  assert.throws(
    () =>
      deployment.parseMergedPullRequest(
        [
          {
            ...pullRequest,
            base: { ref: 'other', repo: { full_name: 'koh110/kohsweb' } }
          }
        ],
        releaseSha
      ),
    /PR #12/i
  )
  assert.throws(
    () =>
      deployment.parseMergedPullRequest(
        [
          {
            ...pullRequest,
            head: {
              ...pullRequest.head,
              repo: { full_name: 'attacker/fork' }
            }
          }
        ],
        releaseSha
      ),
    /PR #12/i
  )
  assert.equal(
    deployment.parseMergedPullRequest(
      [pullRequest, { ...pullRequest, number: 8 }],
      releaseSha
    ).number,
    12
  )
  assert.throws(
    () =>
      deployment.parseMergedPullRequest(
        [{ ...pullRequest, number: 8 }],
        releaseSha
      ),
    /PR #12/i
  )
})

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

test('merged release guard requires the exact GitHub Actions main push event', () => {
  const releaseSha = 'c'.repeat(40)
  const environment = {
    GITHUB_ACTIONS: 'true',
    CI: 'true',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: releaseSha,
    GITHUB_REPOSITORY: 'koh110/kohsweb'
  }
  assert.doesNotThrow(() =>
    deployment.validateMergedReleaseEvent(releaseSha, environment)
  )
  for (const [key, value] of [
    ['GITHUB_ACTIONS', 'false'],
    ['CI', 'false'],
    ['GITHUB_EVENT_NAME', 'workflow_dispatch'],
    ['GITHUB_REF', 'refs/heads/feature'],
    ['GITHUB_SHA', 'd'.repeat(40)],
    ['GITHUB_REPOSITORY', 'other/repo']
  ]) {
    assert.throws(
      () =>
        deployment.validateMergedReleaseEvent(releaseSha, {
          ...environment,
          [key]: value
        }),
      /GitHub Actions push of the exact main SHA/i
    )
  }
})

test('live Worker exposure uses Cloudflare API and disables public Version URLs', async () => {
  const accountId = 'a'.repeat(32)
  const workerName = 'kohsweb-worker'
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/workers/${workerName}`
  const enabledBody = {
    success: true,
    result: {
      name: workerName,
      subdomain: { enabled: false, previews_enabled: true }
    }
  }
  const disabledBody = {
    success: true,
    result: {
      name: workerName,
      subdomain: { enabled: false, previews_enabled: false }
    }
  }

  assert.deepEqual(
    deployment.parseWorkerSubdomainResponse(enabledBody, false, workerName),
    {
      workersDev: false,
      previewsEnabled: true
    }
  )
  assert.deepEqual(
    deployment.parseWorkerSubdomainResponse(disabledBody, false, workerName),
    {
      workersDev: false,
      previewsEnabled: false
    }
  )
  assert.throws(
    () =>
      deployment.parseWorkerSubdomainResponse(disabledBody, true, workerName),
    /does not match/i
  )
  assert.throws(
    () =>
      deployment.parseWorkerSubdomainResponse(
        {
          ...enabledBody,
          result: { ...enabledBody.result, name: 'unexpected-worker' }
        },
        false,
        workerName
      ),
    /requested Worker/i
  )
  const omittedExposureFlags = {
    success: true,
    result: { name: workerName, subdomain: {} }
  }
  assert.deepEqual(
    deployment.parseWorkerSubdomainResponse(
      omittedExposureFlags,
      false,
      workerName
    ),
    { workersDev: false, previewsEnabled: false }
  )
  assert.deepEqual(
    deployment.parseWorkerSubdomainResponse(
      {
        success: true,
        result: {
          name: workerName,
          subdomain: { enabled: null, previews_enabled: null }
        }
      },
      false,
      workerName
    ),
    { workersDev: false, previewsEnabled: false }
  )
  assert.throws(
    () =>
      deployment.parseWorkerSubdomainResponse(
        {
          success: true,
          result: {
            name: workerName,
            subdomain: { enabled: false, previews_enabled: 'false' }
          }
        },
        false,
        workerName
      ),
    /preview setting is invalid/i
  )

  const calls = []
  const responses = [enabledBody, { success: true }, disabledBody]
  const exposure = await deployment.ensureWorkerPreviewUrlsDisabled({
    accountId,
    workerName,
    apiToken: 'fake-token',
    expectedWorkersDev: false,
    timeoutMs: 1000,
    abortSignal: new AbortController().signal,
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options })
      const body = responses.shift()
      return { ok: true, status: 200, json: async () => body }
    }
  })
  assert.deepEqual(exposure, { workersDev: false, previewsEnabled: false })
  assert.deepEqual(
    calls.map(({ url, options }) => [url, options.method]),
    [
      [endpoint, 'GET'],
      [endpoint, 'PATCH'],
      [endpoint, 'GET']
    ]
  )
  assert.equal(calls[0].options.headers.Authorization, 'Bearer fake-token')
  assert.equal(calls[1].options.headers.Authorization, 'Bearer fake-token')
  assert.equal(calls[1].options.headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    subdomain: { previews_enabled: false }
  })

  let noOpCalls = 0
  const unchanged = await deployment.ensureWorkerPreviewUrlsDisabled({
    accountId,
    workerName,
    apiToken: 'fake-token',
    expectedWorkersDev: false,
    timeoutMs: 1000,
    abortSignal: new AbortController().signal,
    fetchImpl: async () => {
      noOpCalls += 1
      return { ok: true, status: 200, json: async () => disabledBody }
    }
  })
  assert.equal(noOpCalls, 1)
  assert.deepEqual(unchanged, { workersDev: false, previewsEnabled: false })

  await assert.rejects(
    deployment.ensureWorkerPreviewUrlsDisabled({
      accountId,
      workerName,
      apiToken: 'fake-token',
      expectedWorkersDev: true,
      timeoutMs: 1000,
      abortSignal: new AbortController().signal,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => disabledBody
      })
    }),
    /does not match/i
  )
})

test('production routing read-back binds koh.dev to the expected Worker and zone', async () => {
  const accountId = 'a'.repeat(32)
  const zoneId = 'c'.repeat(32)
  const zoneResponse = {
    success: true,
    result: [{ id: zoneId, name: 'koh.dev', account: { id: accountId } }]
  }
  const routesResponse = { success: true, result: [] }
  const domainsResponse = {
    success: true,
    result: [
      {
        hostname: 'koh.dev',
        service: 'kohsweb-worker',
        zone_id: zoneId,
        zone_name: 'koh.dev'
      }
    ]
  }
  const input = {
    zoneResponse,
    routesResponse,
    domainsResponse,
    accountId,
    workerName: 'kohsweb-worker',
    hostname: 'koh.dev'
  }
  assert.deepEqual(deployment.parseWorkerRoutingState(input), {
    hostname: 'koh.dev',
    worker: 'kohsweb-worker',
    zoneId,
    routeCount: 0
  })
  assert.throws(
    () =>
      deployment.parseWorkerRoutingState({
        ...input,
        zoneResponse: {
          ...zoneResponse,
          result: [
            { ...zoneResponse.result[0], account: { id: 'b'.repeat(32) } }
          ]
        }
      }),
    /does not own the expected production zone/i
  )
  assert.throws(
    () =>
      deployment.parseWorkerRoutingState({
        ...input,
        routesResponse: {
          success: true,
          result: [{ pattern: 'koh.dev/*', script: 'other-worker' }]
        }
      }),
    /unexpected Worker routes/i
  )
  assert.throws(
    () =>
      deployment.parseWorkerRoutingState({
        ...input,
        domainsResponse: {
          success: true,
          result: [{ ...domainsResponse.result[0], service: 'other-worker' }]
        }
      }),
    /not mapped to the expected Worker/i
  )

  const calls = []
  const responses = [zoneResponse, routesResponse, domainsResponse]
  const state = await deployment.readWorkerRoutingState({
    accountId,
    workerName: 'kohsweb-worker',
    hostname: 'koh.dev',
    apiToken: 'fake-token',
    timeoutMs: 1000,
    abortSignal: new AbortController().signal,
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options })
      const body = responses[calls.length - 1]
      return { ok: true, status: 200, json: async () => body }
    }
  })
  assert.deepEqual(state, {
    hostname: 'koh.dev',
    worker: 'kohsweb-worker',
    zoneId,
    routeCount: 0
  })
  assert.equal(calls.length, 3)
  assert.equal(new URL(calls[0].url).searchParams.get('account.id'), accountId)
  assert.equal(calls[1].url.endsWith(`/zones/${zoneId}/workers/routes`), true)
  assert.equal(
    calls[2].url.endsWith(
      `/accounts/${accountId}/workers/domains?hostname=koh.dev`
    ),
    true
  )
  for (const call of calls)
    assert.equal(call.options.headers.Authorization, 'Bearer fake-token')
})

test('public production smoke requires the exact HTTPS About marker and response type', () => {
  const response = {
    status: 200,
    contentType: 'text/html; charset=utf-8',
    finalUrl: 'https://koh.dev/?koh-release-check=abc',
    redirected: false,
    body: '<main><h3>職務経歴</h3></main>'
  }
  assert.deepEqual(deployment.parseProductionCareerPageResponse(response), {
    hostname: 'koh.dev',
    status: 200,
    bodyBytes: Buffer.byteLength(response.body),
    marker: '職務経歴'
  })
  for (const invalid of [
    { ...response, status: 503 },
    { ...response, contentType: 'application/json' },
    { ...response, finalUrl: 'https://other.example/' },
    { ...response, redirected: true },
    { ...response, body: '<main>old release</main>' }
  ]) {
    assert.throws(
      () => deployment.parseProductionCareerPageResponse(invalid),
      /HTTP smoke|About-page/i
    )
  }
})

test('bounded subprocess runner captures output and kills timed-out or overflowing process groups', async () => {
  const evidence = temporaryDirectory()
  const env = { PATH: process.env.PATH, HOME: evidence, NODE_ENV: 'test' }
  const run = (label, code, timeoutMs = 10_000) =>
    deployment.runBoundedProcess({
      command: process.execPath,
      args: ['-e', code],
      cwd: process.cwd(),
      env,
      evidencePath: evidence,
      label,
      timeoutMs,
      abortSignal: new AbortController().signal
    })
  try {
    const success = await run('success', 'process.stdout.write("ok")')
    assert.equal(success.code, 0)
    assert.equal(success.stdout, 'ok')
    await assert.rejects(
      run('timeout', 'setInterval(() => {}, 1000)', 50),
      /timed out/
    )
    const timeoutEvidence = JSON.parse(
      readFileSync(path.join(evidence, 'timeout-result.json'), 'utf8')
    )
    assert.equal(timeoutEvidence.outcome, 'timeout')
    await assert.rejects(
      run(
        'overflow',
        'process.stdout.write(Buffer.alloc(8 * 1024 * 1024 + 1))'
      ),
      /output limit/
    )
    const overflowEvidence = JSON.parse(
      readFileSync(path.join(evidence, 'overflow-result.json'), 'utf8')
    )
    assert.equal(overflowEvidence.stdout_truncated, true)
  } finally {
    rmSync(evidence, { recursive: true, force: true })
  }
})

test('release tree verifier requires a clean exact commit and normal index flags', () => {
  const root = temporaryDirectory()
  try {
    execFileSync('git', ['init', '--quiet', root])
    execFileSync('git', ['-C', root, 'config', 'user.email', 'test-user'])
    execFileSync('git', ['-C', root, 'config', 'user.name', 'Test'])
    writeFileSync(path.join(root, 'tracked.txt'), 'stable\n')
    execFileSync('git', ['-C', root, 'add', 'tracked.txt'])
    execFileSync('git', ['-C', root, 'commit', '--quiet', '-m', 'fixture'])
    execFileSync('git', [
      '-C',
      root,
      'switch',
      '--quiet',
      '--create',
      'verify/test'
    ])
    const sha = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
      encoding: 'utf8'
    }).trim()
    assert.equal(
      deployment.verifyCleanReleaseTree({ repoRoot: root, expectedSha: sha }),
      sha
    )
    assert.throws(
      () =>
        deployment.verifyCleanReleaseTree({
          repoRoot: root,
          expectedSha: '0'.repeat(40)
        }),
      /sha/i
    )
    writeFileSync(path.join(root, 'tracked.txt'), 'changed\n')
    assert.throws(
      () =>
        deployment.verifyCleanReleaseTree({ repoRoot: root, expectedSha: sha }),
      /dirty|changed/i
    )
    writeFileSync(path.join(root, 'tracked.txt'), 'stable\n')
    execFileSync('git', [
      '-C',
      root,
      'update-index',
      '--assume-unchanged',
      'tracked.txt'
    ])
    assert.throws(
      () =>
        deployment.verifyCleanReleaseTree({ repoRoot: root, expectedSha: sha }),
      /assume|skip|flag/i
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('production deploy runs the pinned cf once with the prebuilt bundle', async () => {
  const root = temporaryDirectory()
  try {
    const bin = path.join(root, 'node_modules/cf/bin')
    const evidencePath = path.join(root, 'evidence')
    mkdirSync(bin, { recursive: true })
    mkdirSync(evidencePath, { mode: 0o700 })
    writeFileSync(
      path.join(bin, 'cf'),
      "const fs = require('node:fs'); fs.appendFileSync('cf-calls', JSON.stringify(process.argv.slice(2)) + '\\n')"
    )
    await deployment.deployPrebuilt(
      {
        repoRoot: root,
        evidencePath,
        accountId: 'a'.repeat(32),
        apiToken: 'fixture-only',
        timeoutMs: 10000,
        abortSignal: AbortSignal.timeout(10000)
      },
      'release fixture'
    )
    assert.deepEqual(
      readFileSync(path.join(root, 'cf-calls'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
      [
        [
          'deploy',
          '--prebuilt',
          '--worker',
          'kohsweb-worker',
          '--message',
          'release fixture'
        ]
      ]
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
