import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

test('version read-back verifies full-SHA annotation and returns binding names only', () => {
  const message = `kohsweb-worker release ${'a'.repeat(40)}`
  const version = {
    id: 'v-123',
    metadata: { created_on: '2026-11-27T00:00:00.000Z' },
    annotations: { 'workers/message': message },
    resources: {
      bindings: [
        { name: 'ASSETS', type: 'assets' },
        { name: 'TOKEN', type: 'secret_text', value: 'never return this' }
      ]
    }
  }
  const summary = deployment.parseVersionViewOutput(JSON.stringify(version), {
    versionId: 'v-123',
    message
  })
  assert.deepEqual(summary.bindings, [
    { name: 'ASSETS', type: 'assets' },
    { name: 'TOKEN', type: 'secret_text' }
  ])
  assert.throws(
    () =>
      deployment.parseVersionViewOutput(JSON.stringify(version), {
        versionId: 'v-123',
        message: 'wrong'
      }),
    /annotation|message/i
  )
  assert.throws(
    () =>
      deployment.parseVersionViewOutput(
        JSON.stringify({
          ...version,
          resources: {
            bindings: [
              { name: 'TOKEN', type: 'secret_text' },
              { name: 'TOKEN', type: 'secret_text' }
            ]
          }
        }),
        { versionId: 'v-123', message }
      ),
    /duplicate|binding/i
  )
})

test('deployment status read-back requires the exact version at 100 percent', () => {
  const message = `kohsweb-worker release ${'a'.repeat(40)}`
  const status = {
    id: 'd-123',
    created_on: '2026-11-27T00:00:00.000Z',
    annotations: { 'workers/message': message },
    versions: [{ version_id: 'v-123', percentage: 100 }]
  }
  assert.equal(
    deployment.parseDeploymentStatusOutput(JSON.stringify(status), {
      versionId: 'v-123',
      message
    }).id,
    'd-123'
  )
  assert.throws(
    () =>
      deployment.parseDeploymentStatusOutput(
        JSON.stringify({
          ...status,
          versions: [{ version_id: 'v-123', percentage: 50 }]
        }),
        { versionId: 'v-123', message }
      ),
    /100|active|version/i
  )
  assert.throws(
    () =>
      deployment.parseDeploymentStatusOutput(
        JSON.stringify({ ...status, annotations: {} }),
        { versionId: 'v-123', message }
      ),
    /annotation|message/i
  )
})

test('cf Version create output contains exactly one canonical Version ID', () => {
  const versionId = '11111111-1111-4111-8111-111111111111'
  assert.equal(
    deployment.parseVersionCreateOutput(`Version created: ${versionId}\n`),
    versionId
  )
  assert.throws(
    () =>
      deployment.parseVersionCreateOutput(
        `Version created: ${versionId}\nAlso: 22222222-2222-4222-8222-222222222222\n`
      ),
    /exactly one|Version ID/i
  )
  assert.throws(
    () => deployment.parseVersionCreateOutput('Version created successfully'),
    /exactly one|Version ID/i
  )
})

test('cf deployments list read-back selects the active-first exact 100 percent deployment', () => {
  const message = `kohsweb-worker release ${'a'.repeat(40)}`
  const active = {
    id: 'd-active',
    created_on: '2026-11-27T00:00:00.000Z',
    annotations: { 'workers/message': message },
    versions: [{ version_id: 'v-active', percentage: 100 }]
  }
  const older = {
    id: 'd-old',
    created_on: '2026-11-26T00:00:00.000Z',
    annotations: {},
    versions: [{ version_id: 'v-old', percentage: 100 }]
  }
  assert.deepEqual(
    deployment.parseDeploymentListOutput(
      JSON.stringify({ deployments: [active, older] }),
      { versionId: 'v-active', message }
    ),
    {
      id: 'd-active',
      message,
      createdOn: active.created_on,
      versions: [{ versionId: 'v-active', percentage: 100 }]
    }
  )
  for (const invalid of [
    JSON.stringify([active]),
    JSON.stringify({ result: { deployments: [active] } }),
    JSON.stringify({ deployments: [] })
  ]) {
    assert.throws(
      () => deployment.parseDeploymentListOutput(invalid, {}),
      /deployment|field|object/i
    )
  }
  assert.throws(
    () =>
      deployment.parseDeploymentListOutput(
        JSON.stringify({
          deployments: [
            {
              ...active,
              versions: [{ version_id: 'v-active', percentage: 50 }]
            }
          ]
        }),
        {}
      ),
    /100|active/i
  )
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

test('failed-promotion recovery only marks the candidate for manual rollback when it owns traffic', () => {
  const status = (versionId) => ({
    id: 'deployment-1',
    message: null,
    createdOn: '2026-11-28T00:00:00.000Z',
    versions: [{ versionId, percentage: 100 }]
  })
  assert.deepEqual(
    deployment.classifyPromotionRecovery(
      status('previous-v'),
      'previous-v',
      'candidate-v'
    ),
    {
      outcome: 'previous-version-still-active',
      activeVersionId: 'previous-v'
    }
  )
  assert.deepEqual(
    deployment.classifyPromotionRecovery(
      status('candidate-v'),
      'previous-v',
      'candidate-v'
    ),
    {
      outcome: 'candidate-active-manual-rollback-required',
      activeVersionId: 'candidate-v'
    }
  )
  assert.deepEqual(
    deployment.classifyPromotionRecovery(
      status('other-v'),
      'previous-v',
      'candidate-v'
    ),
    {
      outcome: 'unexpected-version-active-manual-review',
      activeVersionId: 'other-v'
    }
  )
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

test('pinned cf upload and 100% activation use only the localhost API fixture', async () => {
  const repoRoot = new URL('..', import.meta.url).pathname
  const evidence = temporaryDirectory()
  const accountId = 'a'.repeat(32)
  const workerName = 'kohsweb-worker'
  const sha = 'c'.repeat(40)
  const message = `${workerName} release ${sha}`
  const token = 'synthetic-cf-fixture-token-only'
  const candidateVersionId = '11111111-1111-4111-8111-111111111111'
  const previousVersionId = '22222222-2222-4222-8222-222222222222'
  const previousDeploymentId = '33333333-3333-4333-8333-333333333333'
  const promotedDeploymentId = '44444444-4444-4444-8444-444444444444'
  const fixedTime = '2026-12-14T00:00:00.000Z'
  const apiPrefix = `/client/v4/accounts/${accountId}`
  const events = []
  const unexpectedRequests = []
  let fixtureError
  let versionPostCount = 0
  let deploymentPostCount = 0
  let failNextActivation = false
  let uploadMetadata
  let activeDeployment = {
    id: previousDeploymentId,
    created_on: fixedTime,
    annotations: { 'workers/message': `${workerName} prior release` },
    versions: [{ version_id: previousVersionId, percentage: 100 }]
  }
  const json = (response, status, value) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(value))
  }
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1')
      const chunks = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks)
      events.push({
        method: request.method,
        path: url.pathname,
        search: url.search
      })
      assert.equal(request.headers.authorization, `Bearer ${token}`)

      if (
        request.method === 'GET' &&
        url.pathname === `${apiPrefix}/workers/services/${workerName}`
      ) {
        json(response, 200, {
          success: true,
          result: { default_environment: { script: workerName } }
        })
        return
      }
      if (
        request.method === 'GET' &&
        url.pathname === `${apiPrefix}/workers/scripts/${workerName}/secrets`
      ) {
        json(response, 200, { success: true, result: [] })
        return
      }
      if (
        request.method === 'POST' &&
        url.pathname ===
          `${apiPrefix}/workers/scripts/${workerName}/assets-upload-session`
      ) {
        const session = JSON.parse(body.toString('utf8'))
        assert.deepEqual(Object.keys(session).sort(), ['manifest'])
        json(response, 200, {
          success: true,
          result: { jwt: 'a.b.c', buckets: [] }
        })
        return
      }
      if (
        request.method === 'GET' &&
        url.pathname === `${apiPrefix}/workers/scripts/${workerName}/settings`
      ) {
        json(response, 200, {
          success: true,
          result: { preview_urls: false }
        })
        return
      }
      if (
        request.method === 'POST' &&
        url.pathname === `${apiPrefix}/workers/scripts/${workerName}/versions`
      ) {
        assert.equal(url.search, '?bindings_inherit=strict')
        const boundary = /boundary=([^;]+)/.exec(
          String(request.headers['content-type'])
        )?.[1]
        assert.ok(boundary, 'version upload must use multipart metadata')
        const multipart = body.toString('latin1')
        const metadataPart = multipart
          .split(`--${boundary}`)
          .find((part) => /name="metadata"/.test(part))
        assert.ok(metadataPart, 'version upload metadata part is required')
        const divider = metadataPart.indexOf('\r\n\r\n')
        assert.ok(divider >= 0, 'multipart metadata headers are required')
        const metadataText = metadataPart
          .slice(divider + 4)
          .replace(/\r\n$/, '')
        uploadMetadata = JSON.parse(metadataText)
        assert.equal(uploadMetadata.annotations['workers/message'], message)
        assert.deepEqual(
          uploadMetadata.bindings
            .map(({ name, type }) => ({ name, type }))
            .sort((left, right) => left.name.localeCompare(right.name)),
          [
            { name: 'ASSETS', type: 'assets' },
            { name: 'ENV', type: 'plain_text' }
          ]
        )
        versionPostCount += 1
        if (versionPostCount === 1) {
          json(response, 503, { success: false, errors: [{ code: 1000 }] })
          return
        }
        json(response, 200, {
          success: true,
          result: {
            id: candidateVersionId,
            metadata: { has_preview: false, startup_time_ms: 1 }
          }
        })
        return
      }
      if (
        request.method === 'GET' &&
        url.pathname ===
          `${apiPrefix}/workers/workers/${workerName}/versions/${candidateVersionId}`
      ) {
        json(response, 200, {
          success: true,
          result: {
            id: candidateVersionId,
            metadata: { created_on: fixedTime },
            annotations: { 'workers/message': message },
            resources: { bindings: uploadMetadata?.bindings ?? [] }
          }
        })
        return
      }
      if (
        request.method === 'GET' &&
        url.pathname ===
          `${apiPrefix}/workers/scripts/${workerName}/deployments`
      ) {
        json(response, 200, {
          success: true,
          result: { deployments: [activeDeployment] },
          result_info: {
            page: Number(url.searchParams.get('page') ?? 1),
            per_page: Number(url.searchParams.get('per_page') ?? 1),
            count: 1,
            total_count: 1,
            total_pages: 1
          }
        })
        return
      }
      if (
        request.method === 'POST' &&
        url.pathname ===
          `${apiPrefix}/workers/scripts/${workerName}/deployments`
      ) {
        deploymentPostCount += 1
        const bodyJson = JSON.parse(body.toString('utf8'))
        assert.deepEqual(Object.keys(bodyJson).sort(), [
          'annotations',
          'strategy',
          'versions'
        ])
        assert.equal(bodyJson.strategy, 'percentage')
        assert.deepEqual(bodyJson.versions, [
          { version_id: candidateVersionId, percentage: 100 }
        ])
        assert.deepEqual(bodyJson.annotations, { 'workers/message': message })
        if (failNextActivation) {
          failNextActivation = false
          json(response, 503, { success: false, errors: [{ code: 1000 }] })
          return
        }
        activeDeployment = {
          id: promotedDeploymentId,
          created_on: fixedTime,
          annotations: { 'workers/message': message },
          versions: [{ version_id: candidateVersionId, percentage: 100 }]
        }
        json(response, 200, { success: true, result: activeDeployment })
        return
      }

      unexpectedRequests.push(`${request.method} ${url.pathname}${url.search}`)
      json(response, 500, { success: false, errors: [{ code: 1001 }] })
    } catch (error) {
      fixtureError = error instanceof Error ? error.message : 'fixture failure'
      json(response, 500, { success: false, errors: [{ code: 1002 }] })
    }
  })

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const apiBaseUrl = `http://127.0.0.1:${address.port}/client/v4`
    const worker = deployment.workerVersions(
      {
        repoRoot,
        evidencePath: evidence,
        accountId,
        apiToken: token,
        apiBaseUrl,
        timeoutMs: 30_000,
        abortSignal: new AbortController().signal
      },
      message
    )
    const upload = await worker.upload()
    const versionId = deployment.parseVersionCreateOutput(upload.stderr)
    assert.equal(versionId, candidateVersionId)
    const version = await worker.version(
      'fixture-version-get',
      versionId,
      message
    )
    assert.deepEqual(version.bindings, [
      { name: 'ASSETS', type: 'assets' },
      { name: 'ENV', type: 'plain_text' }
    ])
    const before = await worker.active('fixture-before-promotion')
    assert.equal(before.id, previousDeploymentId)
    await worker.promote(versionId)
    const after = await worker.active('fixture-after-promotion', versionId)
    assert.equal(after.id, promotedDeploymentId)
    const writesBeforeFailure = deploymentPostCount
    failNextActivation = true
    await assert.rejects(
      worker.promote(versionId, 'fixture-ambiguous-promotion'),
      /failed with exit/
    )
    assert.equal(deploymentPostCount, writesBeforeFailure + 1)

    assert.equal(fixtureError, undefined, fixtureError)
    assert.deepEqual(unexpectedRequests, [])
    assert.equal(
      versionPostCount,
      2,
      'cf retries an inactive version upload once'
    )
    assert.equal(deploymentPostCount, 2, 'cf does not retry activation POSTs')
    const writes = events.filter(({ method }) => method !== 'GET')
    assert.deepEqual(
      writes.map(({ method, path, search }) => [method, path, search]),
      [
        [
          'POST',
          `${apiPrefix}/workers/scripts/${workerName}/assets-upload-session`,
          ''
        ],
        [
          'POST',
          `${apiPrefix}/workers/scripts/${workerName}/versions`,
          '?bindings_inherit=strict'
        ],
        [
          'POST',
          `${apiPrefix}/workers/scripts/${workerName}/versions`,
          '?bindings_inherit=strict'
        ],
        ['POST', `${apiPrefix}/workers/scripts/${workerName}/deployments`, ''],
        ['POST', `${apiPrefix}/workers/scripts/${workerName}/deployments`, '']
      ]
    )
    assert.equal(uploadMetadata.annotations['workers/message'], message)
    assert.deepEqual(Object.keys(uploadMetadata).sort(), [
      'annotations',
      'assets',
      'bindings',
      'compatibility_date',
      'compatibility_flags',
      'keep_bindings',
      'main_module',
      'package_dependencies'
    ])
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(evidence, { recursive: true, force: true })
  }
})
