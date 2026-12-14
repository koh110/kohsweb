import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

let deployment
try {
  deployment = await import('../scripts/deploy-worker.mts')
} catch {
  deployment = {}
}
const releaseEligibility =
  await import('../scripts/merged-release-eligibility.mjs')

const requireFunction = (name) =>
  assert.equal(
    typeof deployment[name],
    'function',
    `deployment helper must export ${name}`
  )
const temporaryDirectory = () =>
  mkdtempSync(
    path.join(process.env.TMPDIR ?? os.tmpdir(), 'kohsweb-deploy-test-')
  )
const configText = (main = '.open-next/worker.js') => `{
  // JSONC comments and trailing commas are accepted.
  "$schema": "node_modules/wrangler/config-schema.json",
  "main": ${JSON.stringify(main)},
  "name": "kohsweb-worker",
  "compatibility_date": "2025-04-02",
  "compatibility_flags": ["nodejs_compat", "global_fetch_strictly_public",],
  "assets": { "directory": ".open-next/assets", "binding": "ASSETS", },
  "routes": [{ "pattern": "koh.dev", "custom_domain": true, }],
  "vars": { "ENV": "production", },
}`

function createBuildFixture(root) {
  const buildDir = path.join(root, '.open-next')
  mkdirSync(path.join(buildDir, 'assets'), { recursive: true })
  writeFileSync(
    path.join(buildDir, 'worker.js'),
    'export default { fetch() { return new Response("ok") } }\n'
  )
}

test('deploy scripts keep the Worker build inside the guarded release wrapper', () => {
  const packageJson = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8')
  )
  assert.equal(packageJson.scripts.dev, 'vite dev')
  assert.equal(packageJson.scripts.build, 'vite build')
  assert.equal(packageJson.scripts['build:worker'], 'vite build')
  const deploymentSource = readFileSync(
    new URL('../scripts/deploy-worker.mts', import.meta.url),
    'utf8'
  )
  const releaseFlow = deploymentSource.slice(
    deploymentSource.indexOf('async function runGuardedDeployment'),
    deploymentSource.indexOf('async function cliMain')
  )
  assert.match(releaseFlow, /verifyPinnedCf\(repoRoot\)/)
  assert.match(releaseFlow, /validateCfBuildOutput\(repoRoot\)/)
  assert.match(releaseFlow, /runCf\(/)
  assert.match(releaseFlow, /'workers',\s*'versions',\s*'create'/)
  assert.match(releaseFlow, /'workers',\s*'deployments',\s*'create'/)
  assert.doesNotMatch(
    releaseFlow,
    /Wrangler|wrangler|runWrangler|verifyPinnedWrangler/
  )
  assert.equal(packageJson.scripts['deploy:vinext'], undefined)
  assert.equal(packageJson.scripts.predeploy, undefined)
  assert.equal(packageJson.scripts.deploy, undefined)
  assert.equal(
    packageJson.scripts['deploy:merged'],
    'node scripts/deploy-worker.mts --merged-release'
  )
  assert.equal(
    packageJson.scripts['deploy:dry-run'],
    'node scripts/deploy-worker.mts --dry-run'
  )
  assert.deepEqual(packageJson.allowScripts, {
    'esbuild@0.28.2': true,
    'workerd@1.20261118.1': true,
    'workerd@1.20261208.1': true,
    'workerd@1.20261201.1': true
  })
  const npmrc = readFileSync(new URL('../.npmrc', import.meta.url), 'utf8')
  assert.match(npmrc, /^min-release-age=7$/m)
  assert.match(npmrc, /^strict-allow-scripts=true$/m)
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          new URL('../scripts/deploy-worker.mts', import.meta.url).pathname,
          '--release'
        ],
        { cwd: new URL('..', import.meta.url).pathname, stdio: 'ignore' }
      ),
    (error) => error.status !== 0
  )
})

test('CI validates pull requests on the Node.js 26 toolchain without audit gates', () => {
  const ci = readFileSync(
    new URL('../.github/workflows/ci.yaml', import.meta.url),
    'utf8'
  )
  assert.match(ci, /pull_request:/)
  assert.doesNotMatch(ci, /^\s*push:$/m)
  assert.match(ci, /persist-credentials:\s*false/)
  assert.match(ci, /node-version:\s*26/)
  assert.match(ci, /run: npm ci/)
  assert.match(ci, /Check formatting/)
  assert.doesNotMatch(ci, /--check[^\n]*next-env\.d\.ts/)
  assert.match(ci, /npm run build:tsc/)
  assert.match(ci, /npm run test:deploy/)
  assert.match(ci, /Build Vinext Cloudflare Worker/)
  assert.ok(
    ci.indexOf('Build Vinext Cloudflare Worker') <
      ci.indexOf('npm run test:deploy'),
    'Worker build must precede deploy tests that use cf --prebuilt fixtures'
  )
  assert.doesNotMatch(ci, /Build Next\.js application/)
  // 依存audit gateは持たない。install policyは.npmrcのmin-release-ageとstrict-allow-scriptsで制御する。
  assert.doesNotMatch(
    ci,
    /npm audit|--audit-level|Audit locked dependencies|npm-bootstrap-audit|kohsweb-npm-toolchain/
  )
  // CIにproduction deployのcredential・environment・deploy実行コマンドを出さない。
  assert.doesNotMatch(ci, /CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID/)
  assert.doesNotMatch(ci, /run: node scripts\/deploy-worker\.mts/)
  assert.doesNotMatch(ci, /^ {4}environment:$/m)
})

test('CD deploys an authorized merged release on main push without re-running audits', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/cd.yaml', import.meta.url),
    'utf8'
  )
  assert.match(workflow, /push:/)
  assert.doesNotMatch(workflow, /pull_request:/)
  assert.doesNotMatch(workflow, /^ {2}validate:$/m)
  assert.doesNotMatch(
    workflow,
    /npm audit|npm-bootstrap-audit|Audit locked dependencies|--audit-level/
  )
  assert.match(workflow, /group: kohsweb-cloudflare-production/)
  assert.match(workflow, /cancel-in-progress:\s*false/)
  assert.match(workflow, /persist-credentials:\s*false/)
  assert.match(workflow, /git switch --create "verify\/\$\{GITHUB_SHA\}"/)
  assert.match(workflow, /run: npm ci/)
  assert.match(
    workflow,
    /run: node scripts\/deploy-worker\.mts --merged-release/
  )
  // toolchainはNode.js 26同梱のnpm。deploy前の監査はci.yamlが担い、CDはdeployだけを行う。
  assert.match(workflow, /node-version:\s*26/)
  assert.doesNotMatch(
    workflow,
    /npm-bootstrap-audit|kohsweb-npm-toolchain|tools\/npm-bootstrap|12\.2\.3|node-version:\s*22/
  )
  const deploySetup = workflow
    .split('  deploy:')[1]
    .split('      - name: Deploy through')[0]
  assert.doesNotMatch(deploySetup, /CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID/)
  assert.match(workflow, /release-eligibility:/)
  assert.match(
    workflow,
    /needs\.release-eligibility\.outputs\.eligible == 'true'/
  )
  assert.match(
    workflow,
    /Resolve associated pull requests without deployment credentials/
  )
  const eligibilityJob = workflow
    .split('  release-eligibility:')[1]
    .split('\n  deploy:')[0]
  assert.doesNotMatch(
    eligibilityJob,
    /CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID/
  )
  assert.match(
    workflow,
    /pull-requests: read # Read-only association lookup for authorized PR #12/
  )
  assert.match(workflow, /Publish sanitized release outcome/)
  assert.match(workflow, /KOH_RELEASE_SHA:\s*\$\{\{\s*github\.sha\s*\}\}/)
  assert.match(workflow, /GH_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/)
  assert.doesNotMatch(workflow, /cloudflare\/wrangler-action/)
})

test('the pinned npm bootstrap toolchain and audit gate files are removed', () => {
  const ci = readFileSync(
    new URL('../.github/workflows/ci.yaml', import.meta.url),
    'utf8'
  )
  const cd = readFileSync(
    new URL('../.github/workflows/cd.yaml', import.meta.url),
    'utf8'
  )
  for (const workflow of [ci, cd]) {
    assert.match(workflow, /node-version:\s*26/)
    assert.doesNotMatch(
      workflow,
      /tools\/npm-bootstrap|kohsweb-npm-toolchain|npm-bootstrap-audit/
    )
  }
  const packageJson = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8')
  )
  assert.doesNotMatch(packageJson.scripts['test:deploy'], /npm-bootstrap-audit/)
  for (const removed of [
    '../tools/npm-bootstrap',
    '../scripts/npm-bootstrap-audit.mjs',
    '../scripts/npm-bootstrap-audit.test.mjs'
  ]) {
    assert.equal(
      existsSync(new URL(removed, import.meta.url)),
      false,
      `${removed} must not exist`
    )
  }
})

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

test('strict JSONC parsing accepts comments but rejects duplicate keys', () => {
  requireFunction('parseStrictJsonc')
  const parsed = deployment.parseStrictJsonc(
    '{\n // comment\n "name": "kohsweb-worker",\n "flag": true,\n}'
  )
  assert.equal(parsed.name, 'kohsweb-worker')
  assert.throws(
    () => deployment.parseStrictJsonc('{"name":"one","name":"two"}'),
    /duplicate/i
  )
})

test('pull-request guard requires the exact open unmerged Draft PR and head', () => {
  requireFunction('parsePullRequest')
  const sha = 'a'.repeat(40)
  const pullRequest = {
    number: 12,
    draft: true,
    state: 'open',
    merged_at: null,
    base: { ref: 'main', repo: { full_name: 'koh110/kohsweb' } },
    head: {
      ref: 'fix/worker-exposure-baseline',
      sha,
      repo: { full_name: 'koh110/kohsweb' }
    }
  }
  assert.equal(deployment.parsePullRequest(pullRequest, sha, 12).headSha, sha)
  assert.throws(
    () => deployment.parsePullRequest({ ...pullRequest, number: 8 }, sha, 12),
    /Draft|requested/i
  )
  assert.throws(
    () =>
      deployment.parsePullRequest({ ...pullRequest, draft: false }, sha, 12),
    /Draft/i
  )
  assert.throws(
    () =>
      deployment.parsePullRequest(
        { ...pullRequest, head: { ...pullRequest.head, sha: 'b'.repeat(40) } },
        sha,
        9
      ),
    /Draft|release SHA/i
  )
  assert.throws(
    () =>
      deployment.parsePullRequest(
        { ...pullRequest, base: { ...pullRequest.base, ref: 'develop' } },
        sha,
        9
      ),
    /requested Draft/i
  )
})

test('merged release guard derives one exact same-repository main PR from the release SHA', () => {
  requireFunction('parseMergedPullRequest')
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
  requireFunction('validateMergedReleaseEvent')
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

test('release account must match the independently read-back target', () => {
  requireFunction('validateReleaseAccountId')
  const accountId = 'a'.repeat(32)
  assert.equal(
    deployment.validateReleaseAccountId(accountId, accountId),
    accountId
  )
  assert.throws(
    () => deployment.validateReleaseAccountId(accountId, 'b'.repeat(32)),
    /independently read-back expected account/i
  )
  assert.throws(
    () => deployment.validateReleaseAccountId(accountId, 'invalid'),
    /valid 32-character/i
  )
})

test('release wrapper pins the authorized PR number to #12', () => {
  requireFunction('parseReleasePullRequestNumber')
  assert.equal(deployment.parseReleasePullRequestNumber(undefined), 12)
  assert.equal(deployment.parseReleasePullRequestNumber('12'), 12)
  assert.throws(
    () => deployment.parseReleasePullRequestNumber('10'),
    /pinned to pull request #12/i
  )
  assert.throws(
    () => deployment.parseReleasePullRequestNumber('8'),
    /pinned to pull request #12/i
  )
  assert.throws(
    () => deployment.parseReleasePullRequestNumber('07'),
    /pinned to pull request #12/i
  )
})

test('live Worker exposure uses Wrangler API and disables public Version URLs', async () => {
  requireFunction('parseWorkerSubdomainResponse')
  requireFunction('readWorkerSubdomainState')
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

  requireFunction('ensureWorkerPreviewUrlsDisabled')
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

test('post-disable exposure state is the baseline for promotion checks', () => {
  requireFunction('capturePostDisableWorkerExposure')
  requireFunction('verifyWorkerExposureAfterUpload')
  requireFunction('assertWorkerExposureMatches')

  const before = { workersDev: false, previewsEnabled: true }
  const afterDisable = { workersDev: false, previewsEnabled: false }
  const baseline = deployment.verifyWorkerExposureAfterUpload(
    before,
    afterDisable,
    afterDisable
  )

  assert.deepEqual(baseline, afterDisable)
  assert.notDeepEqual(baseline, before)
  assert.doesNotThrow(() =>
    deployment.assertWorkerExposureMatches(baseline, afterDisable)
  )
  assert.throws(
    () =>
      deployment.verifyWorkerExposureAfterUpload(before, afterDisable, before),
    /Worker exposure changed after upload/i
  )
  assert.throws(
    () =>
      deployment.capturePostDisableWorkerExposure(before, {
        workersDev: true,
        previewsEnabled: false
      }),
    /workers\.dev/i
  )
  assert.throws(
    () =>
      deployment.capturePostDisableWorkerExposure(before, {
        workersDev: false,
        previewsEnabled: true
      }),
    /remained enabled/i
  )
})

test('production routing read-back binds koh.dev to the expected Worker and zone', async () => {
  requireFunction('parseWorkerRoutingState')
  requireFunction('readWorkerRoutingState')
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

test('Worker build environment excludes deployment and GitHub credentials', () => {
  requireFunction('createWorkerBuildEnvironment')
  const root = temporaryDirectory()
  try {
    const env = deployment.createWorkerBuildEnvironment({
      evidencePath: root,
      sourceEnv: {
        PATH: '/usr/bin',
        LANG: 'C.UTF-8',
        CLOUDFLARE_API_TOKEN: 'token-should-not-propagate',
        GH_TOKEN: 'github-token-should-not-propagate',
        KOH_RELEASE_PR: '11'
      }
    })
    assert.equal(env.PATH, '/usr/bin')
    assert.equal(env.CLOUDFLARE_API_TOKEN, undefined)
    assert.equal(env.GH_TOKEN, undefined)
    assert.equal(env.KOH_RELEASE_PR, undefined)
    assert.equal(env.NODE_ENV, 'production')
    assert.equal(env.NEXT_TELEMETRY_DISABLED, '1')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('version upload parser accepts only pinned Wrangler records with exact Worker identity', () => {
  requireFunction('parseVersionUploadOutput')
  const timestamp = '2026-11-27T00:00:00.000Z'
  const session = {
    type: 'wrangler-session',
    version: 1,
    wrangler_version: '4.171.0',
    command_line_args: [],
    log_file_path: '/private/log',
    timestamp
  }
  const upload = {
    type: 'version-upload',
    version: 1,
    worker_name: 'kohsweb-worker',
    worker_tag: null,
    version_id: 'v-123',
    preview_url: null,
    preview_alias_url: null,
    wrangler_environment: null,
    worker_name_overridden: false,
    bundle_size: { raw_bytes: 100, gzip_bytes: 50 },
    timestamp
  }
  const output = `${JSON.stringify(session)}\n${JSON.stringify(upload)}\n`
  assert.equal(
    deployment.parseVersionUploadOutput(output, {
      workerName: 'kohsweb-worker',
      dryRun: false
    }).versionId,
    'v-123'
  )
  const optionalFieldsOmitted = { ...upload }
  delete optionalFieldsOmitted.preview_url
  delete optionalFieldsOmitted.preview_alias_url
  delete optionalFieldsOmitted.wrangler_environment
  assert.equal(
    deployment.parseVersionUploadOutput(
      `${JSON.stringify(session)}\n${JSON.stringify(optionalFieldsOmitted)}`,
      { workerName: 'kohsweb-worker', dryRun: false }
    ).versionId,
    'v-123'
  )
  const overriddenButExact = { ...upload, worker_name_overridden: true }
  const overriddenOutput = [
    JSON.stringify(session),
    JSON.stringify(overriddenButExact)
  ].join(String.fromCharCode(10))
  assert.throws(
    () =>
      deployment.parseVersionUploadOutput(overriddenOutput, {
        workerName: 'kohsweb-worker',
        dryRun: false
      }),
    /worker_name_overridden/
  )
  const workerTagOmitted = { ...upload }
  delete workerTagOmitted.worker_tag
  const omittedTagOutput = [
    JSON.stringify(session),
    JSON.stringify(workerTagOmitted)
  ].join(String.fromCharCode(10))
  assert.equal(
    deployment.parseVersionUploadOutput(omittedTagOutput, {
      workerName: 'kohsweb-worker',
      dryRun: false
    }).versionId,
    'v-123'
  )
  assert.throws(
    () =>
      deployment.parseVersionUploadOutput(
        `${JSON.stringify(session)}\n${JSON.stringify({ ...upload, worker_name: 'other-worker' })}`,
        { workerName: 'kohsweb-worker', dryRun: false }
      ),
    (error) => {
      assert.match(error.message, /worker_name/)
      assert.doesNotMatch(error.message, /other-worker/)
      return true
    }
  )
  for (const field of ['preview_url', 'preview_alias_url']) {
    assert.throws(
      () =>
        deployment.parseVersionUploadOutput(
          `${JSON.stringify(session)}\n${JSON.stringify({ ...upload, [field]: 'https://preview.invalid' })}`,
          { workerName: 'kohsweb-worker', dryRun: false }
        ),
      /invalid version-upload/i
    )
  }
  assert.equal(
    deployment.parseVersionUploadOutput(
      `${JSON.stringify(session)}\n${JSON.stringify({ ...upload, version_id: null })}`,
      { workerName: 'kohsweb-worker', dryRun: true }
    ).versionId,
    null
  )
  assert.throws(
    () =>
      deployment.parseVersionUploadOutput(
        `${output}${JSON.stringify({ type: 'future-event', version: 1 })}`,
        { workerName: 'kohsweb-worker', dryRun: false }
      ),
    /unknown|record/i
  )
  assert.throws(
    () =>
      deployment.parseVersionUploadOutput(
        `${output}${JSON.stringify(upload)}`,
        { workerName: 'kohsweb-worker', dryRun: false }
      ),
    /exactly one|duplicate/i
  )
  assert.throws(
    () =>
      deployment.parseVersionUploadOutput(output, {
        workerName: 'other-worker',
        dryRun: false
      }),
    /worker/i
  )
})

test('version upload parser identifies invalid fields without including their values', () => {
  const timestamp = '2026-11-27T00:00:00.000Z'
  const session = {
    type: 'wrangler-session',
    version: 1,
    wrangler_version: '4.171.0',
    command_line_args: [],
    timestamp
  }
  const upload = {
    type: 'version-upload',
    version: 1,
    worker_name: 'other-worker',
    worker_tag: null,
    version_id: 'v-123',
    preview_url: null,
    preview_alias_url: null,
    wrangler_environment: null,
    worker_name_overridden: false,
    timestamp
  }
  const output = [JSON.stringify(session), JSON.stringify(upload)].join(
    String.fromCharCode(10)
  )
  assert.throws(
    () =>
      deployment.parseVersionUploadOutput(output, {
        workerName: 'kohsweb-worker',
        dryRun: false
      }),
    (error) => {
      assert.match(error.message, /worker_name/)
      assert.doesNotMatch(error.message, /other-worker/)
      return true
    }
  )
})

test('version read-back verifies full-SHA annotation and returns binding names only', () => {
  requireFunction('parseVersionViewOutput')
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
  requireFunction('parseDeploymentStatusOutput')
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

test('cf runtime guard matches the pinned CLI engines in supported ranges only', () => {
  requireFunction('isCfNodeVersionSupported')
  for (const supported of [
    '22.23.0',
    '22.99.99',
    '24.22.0',
    '26.12.0',
    '26.15.0'
  ])
    assert.equal(
      deployment.isCfNodeVersionSupported(supported),
      true,
      supported
    )
  for (const unsupported of [
    '22.22.99',
    '23.0.0',
    '24.21.99',
    '25.0.0',
    '26.11.99',
    '27.0.0',
    'v26.15.0',
    '26.15'
  ]) {
    assert.equal(
      deployment.isCfNodeVersionSupported(unsupported),
      false,
      unsupported
    )
  }
})

test('cf Version create output contains exactly one canonical Version ID', () => {
  requireFunction('parseVersionCreateOutput')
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

test('cf Version create dry-run output parses upload sizes and rejects malformed sizes', () => {
  requireFunction('parseVersionCreateDryRunOutput')
  assert.deepEqual(
    deployment.parseVersionCreateDryRunOutput(
      'Total Upload: 1,166.98 KiB / gzip: 361.07 KiB\n--dry-run: exiting now.\n'
    ),
    { rawBytes: 1194988, gzipBytes: 369736 }
  )
  for (const invalid of [
    'Upload complete',
    'Total Upload: 0 KiB / gzip: 1 KiB',
    'Total Upload: 1 KiB / gzip: NaN KiB'
  ]) {
    assert.throws(
      () => deployment.parseVersionCreateDryRunOutput(invalid),
      /upload size/i
    )
  }
})

test('cf deployments list read-back selects the active-first exact 100 percent deployment', () => {
  requireFunction('parseDeploymentListOutput')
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
    JSON.stringify({ deployments: [] }),
    JSON.stringify({ deployments: [active], result_info: { page: 1 } })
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
  requireFunction('parseProductionCareerPageResponse')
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
  requireFunction('classifyPromotionRecovery')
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
  requireFunction('runBoundedProcess')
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

test('route-free config can be prepared before build artifacts exist', () => {
  requireFunction('buildRouteFreeConfig')
  const root = temporaryDirectory()
  try {
    const config = deployment.buildRouteFreeConfig({
      sourceText: configText(),
      repoRoot: root,
      accountId: 'a'.repeat(32),
      workersDev: false,
      validateArtifacts: false
    })
    assert.equal(config.main, path.join(root, '.open-next', 'worker.js'))
    assert.equal(
      config.assets.directory,
      path.join(root, '.open-next', 'assets')
    )
    createBuildFixture(root)
    const validated = deployment.buildRouteFreeConfig({
      sourceText: configText(),
      repoRoot: root,
      accountId: 'a'.repeat(32),
      workersDev: false
    })
    assert.equal(validated.main, config.main)
    assert.equal(validated.assets.directory, config.assets.directory)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('route-free config preserves Worker settings and injects explicit target identity', () => {
  requireFunction('buildRouteFreeConfig')
  const root = temporaryDirectory()
  try {
    createBuildFixture(root)
    const config = deployment.buildRouteFreeConfig({
      sourceText: configText(),
      repoRoot: root,
      accountId: 'a'.repeat(32),
      workersDev: false
    })
    assert.equal(config.name, 'kohsweb-worker')
    assert.equal(config.account_id, 'a'.repeat(32))
    assert.equal(config.workers_dev, false)
    assert.equal(config.preview_urls, false)
    assert.equal(config.vars.ENV, 'production')
    assert.equal(config.assets.binding, 'ASSETS')
    assert.equal(config.main, path.join(root, '.open-next', 'worker.js'))
    assert.equal(
      config.assets.directory,
      path.join(root, '.open-next', 'assets')
    )
    assert.equal(Object.hasOwn(config, 'routes'), false)
    assert.equal(Object.hasOwn(config, 'route'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('route-free config rejects nested routing keys and missing explicit target settings', () => {
  requireFunction('buildRouteFreeConfig')
  const root = temporaryDirectory()
  try {
    createBuildFixture(root)
    const nested = configText().replace(
      '"vars":',
      '"env": { "production": { "routes": [] } },\n  "vars":'
    )
    assert.throws(
      () =>
        deployment.buildRouteFreeConfig({
          sourceText: nested,
          repoRoot: root,
          accountId: 'a'.repeat(32),
          workersDev: false
        }),
      /route/i
    )
    assert.throws(
      () =>
        deployment.buildRouteFreeConfig({
          sourceText: configText(),
          repoRoot: root,
          accountId: 'a'.repeat(32)
        }),
      /workersDev/i
    )
    assert.throws(
      () =>
        deployment.buildRouteFreeConfig({
          sourceText: configText(),
          repoRoot: root,
          workersDev: false
        }),
      /accountId/i
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('route-free config rejects account drift and escaping symlinks', () => {
  requireFunction('buildRouteFreeConfig')
  const root = temporaryDirectory()
  const outside = temporaryDirectory()
  try {
    createBuildFixture(root)
    const configuredAccount = configText().replace(
      '"name": "kohsweb-worker",',
      `"account_id": "${'b'.repeat(32)}",\n  "name": "kohsweb-worker",`
    )
    assert.throws(
      () =>
        deployment.buildRouteFreeConfig({
          sourceText: configuredAccount,
          repoRoot: root,
          accountId: 'a'.repeat(32),
          workersDev: false
        }),
      /account/i
    )
    writeFileSync(path.join(outside, 'worker.js'), 'outside')
    symlinkSync(
      path.join(outside, 'worker.js'),
      path.join(root, '.open-next', 'escaped.js')
    )
    assert.throws(
      () =>
        deployment.buildRouteFreeConfig({
          sourceText: configText('.open-next/escaped.js'),
          repoRoot: root,
          accountId: 'a'.repeat(32),
          workersDev: false
        }),
      /symlink|escape|regular/i
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('release tree verifier requires a clean exact commit and normal index flags', () => {
  requireFunction('verifyCleanReleaseTree')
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
  requireFunction('verifyPinnedCf')
  requireFunction('runCf')
  requireFunction('parseVersionCreateOutput')
  requireFunction('parseDeploymentListOutput')

  const repoRoot = new URL('..', import.meta.url).pathname
  const cfBinary = deployment.verifyPinnedCf(repoRoot)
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
    const run = (label, args) =>
      deployment.runCf({
        binary: cfBinary,
        repoRoot,
        evidencePath: evidence,
        label,
        args,
        accountId,
        apiToken: token,
        apiBaseUrl,
        timeoutMs: 30_000,
        abortSignal: new AbortController().signal,
        persistStdout: false
      })

    const upload = await run('fixture-version-create', [
      'workers',
      'versions',
      'create',
      '--prebuilt',
      '--worker',
      workerName,
      '--message',
      message
    ])
    assert.equal(upload.code, 0, upload.stderr)
    const versionId = deployment.parseVersionCreateOutput(upload.stderr)
    assert.equal(versionId, candidateVersionId)

    const versionReadback = await run('fixture-version-get', [
      'workers',
      'versions',
      'get',
      versionId,
      '--worker',
      workerName
    ])
    assert.equal(versionReadback.code, 0, versionReadback.stderr)
    const version = deployment.parseVersionViewOutput(versionReadback.stdout, {
      versionId,
      message
    })
    assert.deepEqual(version.bindings, [
      { name: 'ASSETS', type: 'assets' },
      { name: 'ENV', type: 'plain_text' }
    ])

    const list = (label) =>
      run(label, [
        'workers',
        'deployments',
        'list',
        '--worker',
        workerName,
        '--page',
        '1',
        '--per-page',
        '1'
      ])
    const beforePromotionRun = await list('fixture-before-promotion')
    assert.equal(beforePromotionRun.code, 0, beforePromotionRun.stderr)
    const beforePromotion = deployment.parseDeploymentListOutput(
      beforePromotionRun.stdout,
      {}
    )
    assert.equal(beforePromotion.id, previousDeploymentId)

    const promotionBody = JSON.stringify({
      strategy: 'percentage',
      versions: [{ version_id: versionId, percentage: 100 }],
      annotations: { 'workers/message': message }
    })
    const promotion = await run('fixture-promotion', [
      'workers',
      'deployments',
      'create',
      '--worker',
      workerName,
      '--body',
      promotionBody
    ])
    assert.equal(promotion.code, 0, promotion.stderr)
    const afterPromotionRun = await list('fixture-after-promotion')
    assert.equal(afterPromotionRun.code, 0, afterPromotionRun.stderr)
    const afterPromotion = deployment.parseDeploymentListOutput(
      afterPromotionRun.stdout,
      { versionId, message }
    )
    assert.equal(afterPromotion.id, promotedDeploymentId)

    const writesBeforeFailure = deploymentPostCount
    failNextActivation = true
    const failedPromotion = await run('fixture-ambiguous-promotion', [
      'workers',
      'deployments',
      'create',
      '--worker',
      workerName,
      '--body',
      promotionBody
    ])
    assert.notEqual(failedPromotion.code, 0)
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

test('cf Build Output validation binds committed config, exact identity, exposure, bindings, and regular artifacts', () => {
  requireFunction('validateCfBuildOutput')
  const root = temporaryDirectory()
  const outputRoot = path.join(root, '.cloudflare/output/v1')
  const output = path.join(outputRoot, 'workers/default')
  const bundle = path.join(output, 'bundle')
  const assets = path.join(output, 'assets')
  const buildMetadata = {
    producer: { name: '@cloudflare/vite-plugin', version: '2.0.3' },
    buildContext: { isPreview: false, mode: 'production' }
  }
  const workerConfig = {
    name: 'kohsweb-worker',
    compatibilityDate: '2025-06-01',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    assets: {
      htmlHandling: 'none',
      notFoundHandling: 'none',
      runWorkerFirst: ['/*', '!/_next/static/*', '!/*/_next/static/*']
    },
    domains: ['koh.dev'],
    workersDev: false,
    previewUrls: false,
    env: {
      ASSETS: { type: 'assets' },
      ENV: { type: 'text', value: 'production' }
    },
    manifest: { type: 'partial', mainModule: 'index.js', modules: {} }
  }
  const writeFixture = (config = workerConfig) => {
    mkdirSync(bundle, { recursive: true })
    mkdirSync(assets, { recursive: true })
    writeFileSync(
      path.join(root, 'cloudflare.config.ts'),
      'export default {}\n'
    )
    writeFileSync(path.join(bundle, 'index.js'), 'export default {}\n')
    writeFileSync(path.join(assets, 'index.html'), '<main>fixture</main>\n')
    writeFileSync(
      path.join(outputRoot, 'config.json'),
      JSON.stringify(buildMetadata)
    )
    writeFileSync(
      path.join(output, 'worker.config.json'),
      JSON.stringify(config)
    )
  }

  try {
    writeFixture()
    const first = deployment.validateCfBuildOutput(root)
    assert.match(first, /^[a-f0-9]{64}$/)
    writeFileSync(
      path.join(root, 'cloudflare.config.ts'),
      'export default { worker: true }\n'
    )
    assert.notEqual(deployment.validateCfBuildOutput(root), first)

    writeFixture()
    writeFileSync(
      path.join(outputRoot, 'config.json'),
      JSON.stringify({
        ...buildMetadata,
        buildContext: { isPreview: true, mode: 'production' }
      })
    )
    assert.throws(
      () => deployment.validateCfBuildOutput(root),
      /build|preview/i
    )

    for (const invalid of [
      { ...workerConfig, name: 'other-worker' },
      { ...workerConfig, compatibilityDate: '2025-04-02' },
      { ...workerConfig, domains: ['other.example'] },
      { ...workerConfig, workersDev: true },
      { ...workerConfig, previewUrls: true },
      {
        ...workerConfig,
        env: { ...workerConfig.env, EXTRA: { type: 'text' } }
      },
      {
        ...workerConfig,
        env: { ...workerConfig.env, ENV: { type: 'text', value: 'other' } }
      }
    ]) {
      writeFixture(invalid)
      assert.throws(() => deployment.validateCfBuildOutput(root))
    }

    writeFixture()
    const outside = temporaryDirectory()
    writeFileSync(path.join(outside, 'escape.js'), 'outside')
    rmSync(path.join(bundle, 'index.js'))
    symlinkSync(path.join(outside, 'escape.js'), path.join(bundle, 'index.js'))
    assert.throws(
      () => deployment.validateCfBuildOutput(root),
      /symlink|regular/i
    )
    rmSync(outside, { recursive: true, force: true })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
