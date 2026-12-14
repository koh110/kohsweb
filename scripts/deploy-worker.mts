#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import {
  isEligibleMergedReleasePullRequest,
  REPOSITORY,
  RELEASE_PULL_REQUEST_NUMBER
} from './merged-release-eligibility.mjs'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function environmentForLocalGit(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    NODE_ENV: process.env.NODE_ENV,
    GIT_TERMINAL_PROMPT: '0'
  }
  if (process.env.XDG_CONFIG_HOME !== undefined)
    env.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME
  return env
}

function environmentForGitHubCli(): NodeJS.ProcessEnv {
  return {
    ...environmentForLocalGit(),
    GH_TOKEN: process.env.GH_TOKEN,
    GH_PAGER: 'cat'
  }
}

function runGit(repoRoot: string, args: string[]): Buffer {
  return execFileSync(
    'git',
    [
      '-C',
      repoRoot,
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.untrackedCache=false',
      '-c',
      'core.fileMode=true',
      ...args
    ],
    {
      env: environmentForLocalGit(),
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000
    }
  )
}

export function verifyCleanReleaseTree({
  repoRoot,
  expectedSha
}: {
  repoRoot: string
  expectedSha: string
}): string {
  const git = (...args: string[]) => runGit(repoRoot, args).toString('utf8')
  const head = git('rev-parse', '--verify', 'HEAD^{commit}').trim()
  if (head !== expectedSha) throw new Error('Release SHA mismatch')
  if (!git('branch', '--show-current').startsWith('verify/'))
    throw new Error('Release checkout must use a verify/ branch')
  if (
    git('ls-files', '-v', '--stage', '-z')
      .split('\0')
      .some((entry) => entry && !/^H 100(?:644|755) /.test(entry))
  )
    throw new Error('Unsupported tracked file or index flag')
  if (git('status', '--porcelain=v1', '-z', '--untracked-files=all'))
    throw new Error('Release tree is dirty or contains untracked files')
  return head
}

function decodeUtf8(buffer: Buffer, description: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    throw new Error(`${description} is not valid UTF-8`)
  }
}

export function parseProductionCareerPageResponse({
  status,
  contentType,
  finalUrl,
  redirected,
  body
}: {
  status: number
  contentType: string | null
  finalUrl: string
  redirected: boolean
  body: string
}): { hostname: string; status: number; bodyBytes: number; marker: string } {
  const responseUrl = new URL(finalUrl)
  if (
    status !== 200 ||
    contentType === null ||
    !/^text\/html(?:;|$)/i.test(contentType) ||
    responseUrl.protocol !== 'https:' ||
    responseUrl.hostname !== RELEASE_HOSTNAME ||
    redirected ||
    !body.includes('職務経歴')
  ) {
    throw new Error(
      'Production HTTP smoke did not return the expected About-page release marker'
    )
  }
  return {
    hostname: responseUrl.hostname,
    status,
    bodyBytes: Buffer.byteLength(body),
    marker: '職務経歴'
  }
}

const WORKER_NAME = 'kohsweb-worker'
const RELEASE_HOSTNAME = 'koh.dev'
const MAX_CHILD_OUTPUT_BYTES = 8 * 1024 * 1024
const DEFAULT_CHILD_TIMEOUT_MS = 5 * 60 * 1000
const MAX_CHILD_TIMEOUT_MS = 10 * 60 * 1000

function requireString(value: unknown, description: string): string {
  if (typeof value !== 'string' || value.length === 0)
    throw new Error(`${description} is required`)
  return value
}

function requireRecord(
  value: unknown,
  description: string
): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${description} must be an object`)
  return value
}

interface FileIdentity {
  dev: number
  ino: number
}

function fileIdentity(pathname: string): FileIdentity {
  const stat = lstatSync(pathname)
  if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))
    throw new Error(`Unexpected filesystem entry: ${pathname}`)
  return { dev: stat.dev, ino: stat.ino }
}

function assertSameIdentity(
  pathname: string,
  expected: FileIdentity,
  description: string
): void {
  const actual = fileIdentity(pathname)
  if (actual.dev !== expected.dev || actual.ino !== expected.ino)
    throw new Error(`${description} identity changed`)
}

function createPrivateDirectory(pathname: string): FileIdentity {
  mkdirSync(pathname, { mode: 0o700 })
  chmodSync(pathname, 0o700)
  const stat = lstatSync(pathname)
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o777) !== 0o700
  ) {
    throw new Error(`Could not create a private directory: ${pathname}`)
  }
  return { dev: stat.dev, ino: stat.ino }
}

function writeNoClobber(pathname: string, contents: string | Buffer) {
  writeFileSync(pathname, contents, { flag: 'wx', mode: 0o600, flush: true })
}

function createEvidenceDirectory(requestedPath: string) {
  if (!path.isAbsolute(requestedPath))
    throw new Error('KOH_RELEASE_EVIDENCE_DIR must be absolute')
  const directory = path.resolve(requestedPath)
  if (realpathSync(path.dirname(directory)) !== path.dirname(directory))
    throw new Error(
      'Evidence directory parent must not contain symlink aliases'
    )
  return { path: directory, identity: createPrivateDirectory(directory) }
}

function validateEvidenceTree(
  evidencePath: string,
  rootIdentity: FileIdentity
): void {
  assertSameIdentity(evidencePath, rootIdentity, 'Evidence directory')
  const rootStat = lstatSync(evidencePath)
  if ((rootStat.mode & 0o777) !== 0o700)
    throw new Error('Evidence directory permissions changed')
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const child = path.join(directory, entry.name)
      const stat = lstatSync(child)
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()))
        throw new Error(`Unsafe evidence entry: ${child}`)
      if ((stat.mode & 0o077) !== 0)
        throw new Error(
          `Evidence entry is accessible by group or others: ${child}`
        )
      if (stat.isDirectory()) visit(child)
    }
  }
  visit(evidencePath)
}

interface ProcessResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    if (isRecord(error) && error.code === 'ESRCH') return false
    if (isRecord(error) && error.code === 'EPERM') return true
    throw error
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (isRecord(error) && error.code === 'ESRCH') return
    throw error
  }
}

async function waitForProcessGroupExit(
  pid: number,
  timeoutMs: number
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processGroupExists(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return !processGroupExists(pid)
}

async function terminateProcessGroup(pid: number): Promise<void> {
  signalProcessGroup(pid, 'SIGTERM')
  if (await waitForProcessGroupExit(pid, 1_500)) return
  signalProcessGroup(pid, 'SIGKILL')
  if (!(await waitForProcessGroupExit(pid, 2_500))) {
    throw new Error(
      'Could not verify that the subprocess group terminated; evidence must be retained'
    )
  }
}

function createProcessResultFile(
  evidencePath: string,
  label: string,
  value: Record<string, unknown>
): void {
  const pathname = path.join(evidencePath, `${label}.json`)
  writeNoClobber(pathname, `${JSON.stringify(value, null, 2)}\n`)
}

export async function runBoundedProcess({
  command,
  args,
  cwd,
  env,
  evidencePath,
  label,
  timeoutMs,
  abortSignal,
  persistStdout = true,
  persistStderr = true
}: {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  evidencePath: string
  label: string
  timeoutMs: number
  abortSignal: AbortSignal
  persistStdout?: boolean
  persistStderr?: boolean
}): Promise<ProcessResult> {
  if (process.platform !== 'linux')
    throw new Error(
      'Deployment subprocess containment currently requires Linux process groups'
    )
  if (!/^[a-z0-9-]+$/.test(label))
    throw new Error('Invalid private evidence label')

  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
    windowsHide: true
  })
  let pid = child.pid
  let spawnError: Error | undefined
  let closeResult:
    { code: number | null; signal: NodeJS.Signals | null } | undefined
  const closePromise = new Promise<{
    code: number | null
    signal: NodeJS.Signals | null
  }>((resolve) => {
    child.once('close', (code, signal) => {
      closeResult = { code, signal }
      resolve({ code, signal })
    })
  })
  child.once('error', (error) => {
    spawnError = error
  })

  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  let stdoutBytes = 0
  let stderrBytes = 0
  let stdoutTruncated = false
  let stderrTruncated = false
  let signalOverflow: (() => void) | undefined
  const overflowPromise = new Promise<void>((resolve) => {
    signalOverflow = resolve
  })
  const acceptChunk = (
    chunk: Buffer,
    target: Buffer[],
    which: 'stdout' | 'stderr'
  ): void => {
    const current = which === 'stdout' ? stdoutBytes : stderrBytes
    const room = Math.max(0, MAX_CHILD_OUTPUT_BYTES - current)
    if (room > 0) {
      target.push(Buffer.from(chunk.subarray(0, room)))
      if (which === 'stdout') stdoutBytes += Math.min(chunk.length, room)
      else stderrBytes += Math.min(chunk.length, room)
    }
    if (chunk.length > room) {
      if (which === 'stdout') stdoutTruncated = true
      else stderrTruncated = true
      signalOverflow?.()
      signalOverflow = undefined
    }
  }
  child.stdout.on('data', (chunk: Buffer) =>
    acceptChunk(chunk, stdoutChunks, 'stdout')
  )
  child.stderr.on('data', (chunk: Buffer) =>
    acceptChunk(chunk, stderrChunks, 'stderr')
  )

  const spawnPromise = new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', (error) => reject(error))
  })
  try {
    await spawnPromise
  } catch (error) {
    throw new Error(`Could not start ${path.basename(command)}`, {
      cause: error
    })
  }
  pid = child.pid
  if (pid === undefined)
    throw new Error(
      `Could not establish process identity for ${path.basename(command)}`
    )

  let timeoutHandle: NodeJS.Timeout | undefined
  let abortHandler: (() => void) | undefined
  let resolveAbort: (() => void) | undefined
  const abortPromise = new Promise<void>((resolve) => {
    resolveAbort = resolve
  })
  abortHandler = () => resolveAbort?.()
  if (abortSignal.aborted) abortHandler()
  else abortSignal.addEventListener('abort', abortHandler, { once: true })
  const timeoutPromise = new Promise<void>((resolve) => {
    timeoutHandle = setTimeout(resolve, timeoutMs)
  })
  const result = await Promise.race([
    closePromise.then((closed) => ({ kind: 'closed' as const, closed })),
    timeoutPromise.then(() => ({ kind: 'timeout' as const })),
    abortPromise.then(() => ({ kind: 'abort' as const })),
    overflowPromise.then(() => ({ kind: 'overflow' as const }))
  ])
  if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
  if (abortHandler !== undefined)
    abortSignal.removeEventListener('abort', abortHandler)

  const persistOutcome = (
    code: number | null,
    signal: NodeJS.Signals | null,
    outcome: string
  ): void => {
    const stdoutBuffer = Buffer.concat(stdoutChunks)
    const stderrBuffer = Buffer.concat(stderrChunks)
    if (persistStdout && stdoutBuffer.length > 0)
      writeNoClobber(
        path.join(evidencePath, `${label}.stdout.log`),
        stdoutBuffer
      )
    if (persistStderr && stderrBuffer.length > 0)
      writeNoClobber(
        path.join(evidencePath, `${label}.stderr.log`),
        stderrBuffer
      )
    createProcessResultFile(evidencePath, `${label}-result`, {
      command: path.basename(command),
      arguments: args,
      outcome,
      exit_code: code,
      signal,
      stdout_bytes: stdoutBytes,
      stderr_bytes: stderrBytes,
      stdout_truncated: stdoutTruncated,
      stderr_truncated: stderrTruncated
    })
  }

  if (result.kind !== 'closed') {
    await terminateProcessGroup(pid)
    const didClose =
      closeResult !== undefined ||
      (await Promise.race([
        closePromise.then(() => true),
        new Promise<boolean>((resolve) =>
          setTimeout(() => resolve(false), 1_000)
        )
      ]))
    if (!didClose)
      throw new Error(
        'Subprocess group terminated but direct child exit was not observed; evidence must be retained'
      )
    persistOutcome(
      closeResult?.code ?? null,
      closeResult?.signal ?? null,
      result.kind
    )
    const reason =
      result.kind === 'timeout'
        ? 'timed out'
        : result.kind === 'abort'
          ? 'was interrupted'
          : 'exceeded the output limit'
    throw new Error(`${path.basename(command)} ${reason}`)
  }

  if (processGroupExists(pid)) await terminateProcessGroup(pid)
  if (spawnError !== undefined) {
    persistOutcome(result.closed.code, result.closed.signal, 'spawn-error')
    throw new Error(`${path.basename(command)} could not be launched`, {
      cause: spawnError
    })
  }
  const stdoutBuffer = Buffer.concat(stdoutChunks)
  const stderrBuffer = Buffer.concat(stderrChunks)
  persistOutcome(result.closed.code, result.closed.signal, 'closed')
  if (stdoutTruncated || stderrTruncated)
    throw new Error(
      `${path.basename(command)} exceeded the bounded output limit`
    )
  const stdout = decodeUtf8(stdoutBuffer, `${path.basename(command)} stdout`)
  const stderr = decodeUtf8(stderrBuffer, `${path.basename(command)} stderr`)
  return {
    code: result.closed.code,
    signal: result.closed.signal,
    stdout,
    stderr
  }
}

function parseTimeout(value: string | undefined): number {
  if (value === undefined) return DEFAULT_CHILD_TIMEOUT_MS
  if (!/^[1-9][0-9]*$/.test(value))
    throw new Error('KOH_DEPLOY_TIMEOUT_MS must be a positive integer')
  const timeout = Number(value)
  if (!Number.isSafeInteger(timeout) || timeout > MAX_CHILD_TIMEOUT_MS) {
    throw new Error(
      `KOH_DEPLOY_TIMEOUT_MS must not exceed ${MAX_CHILD_TIMEOUT_MS}`
    )
  }
  return timeout
}

export function parseMergedPullRequest(value: unknown, expectedSha: string) {
  if (
    !Array.isArray(value) ||
    !isEligibleMergedReleasePullRequest(value, expectedSha, REPOSITORY)
  )
    throw new Error(
      `Expected the exact release SHA to be associated with merged PR #${RELEASE_PULL_REQUEST_NUMBER}`
    )
  const pr = value
    .flat(Infinity)
    .find((item) => item.number === RELEASE_PULL_REQUEST_NUMBER)
  if (
    Number.isNaN(Date.parse(pr.merged_at)) ||
    typeof pr.head.ref !== 'string' ||
    typeof pr.head.sha !== 'string' ||
    !/^[a-f0-9]{40}$/.test(pr.head.sha)
  )
    throw new Error('Merged GitHub PR has malformed identity fields')
  return {
    number: pr.number,
    headRef: pr.head.ref,
    headSha: pr.head.sha,
    baseRef: pr.base.ref,
    mergeCommitSha: pr.merge_commit_sha
  }
}

async function verifyMergedPullRequest({
  repoRoot,
  expectedSha,
  evidencePath,
  label,
  timeoutMs,
  abortSignal
}: {
  repoRoot: string
  expectedSha: string
  evidencePath: string
  label: string
  timeoutMs: number
  abortSignal: AbortSignal
}): Promise<{
  number: number
  headRef: string
  headSha: string
  baseRef: string
  mergeCommitSha: string
}> {
  const origin = decodeUtf8(
    runGit(repoRoot, ['remote', 'get-url', 'origin']),
    'Git origin'
  ).trim()
  if (
    ![
      `https://github.com/${REPOSITORY}`,
      `https://github.com/${REPOSITORY}.git`
    ].includes(origin)
  )
    throw new Error(`Git origin must be ${REPOSITORY}`)

  const gh = async (action: string, endpoint: string, ...flags: string[]) => {
    const result = await runBoundedProcess({
      command: 'gh',
      args: ['api', `repos/${REPOSITORY}/${endpoint}`, ...flags],
      cwd: repoRoot,
      env: environmentForGitHubCli(),
      evidencePath,
      label: `${label}-${action}`,
      timeoutMs,
      abortSignal,
      persistStdout: false
    })
    checkCommandSucceeded(result, 'GitHub ' + action)
    return result.stdout
  }
  const associated = await gh(
    'associated-pr-api',
    `commits/${expectedSha}/pulls?per_page=100`,
    '--paginate',
    '--slurp'
  )
  const verified = parseMergedPullRequest(JSON.parse(associated), expectedSha)
  if (
    (
      await gh('remote-main', 'git/ref/heads/main', '--jq', '.object.sha')
    ).trim() !== expectedSha
  )
    throw new Error('Release SHA is no longer the exact origin/main tip')
  createProcessResultFile(evidencePath, `${label}-verified-pr`, {
    repository: REPOSITORY,
    pull_request: verified.number,
    state: 'closed',
    merged: true,
    ...verified
  })
  return verified
}

function checkCommandSucceeded(
  result: ProcessResult,
  description: string
): void {
  if (result.code !== 0 || result.signal !== null) {
    throw new Error(
      `${description} failed with exit=${String(result.code)} signal=${String(result.signal)}`
    )
  }
}

function createCfEnvironment({
  evidencePath,
  accountId,
  apiToken
}: {
  evidencePath: string
  accountId: string
  apiToken?: string
}): NodeJS.ProcessEnv {
  if (!/^[a-f0-9]{32}$/.test(accountId))
    throw new Error('A valid Cloudflare account ID is required for cf')
  if (
    apiToken !== undefined &&
    (apiToken.length === 0 || apiToken.startsWith('op://'))
  )
    throw new Error('cf requires a resolved Cloudflare API token')
  const home = path.join(evidencePath, 'cf-home')
  const xdg = path.join(evidencePath, 'cf-xdg')
  const temp = path.join(evidencePath, 'cf-tmp')
  for (const directory of [home, xdg, temp]) {
    if (!lstatSync(evidencePath).isDirectory())
      throw new Error('Evidence root changed before cf launch')
    try {
      createPrivateDirectory(directory)
    } catch (error) {
      if (!isRecord(error) || error.code !== 'EEXIST') throw error
      const stat = lstatSync(directory)
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        (stat.mode & 0o777) !== 0o700
      ) {
        throw new Error(`Unsafe cf directory: ${directory}`)
      }
    }
  }
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    LANG: process.env.LANG ?? 'C.UTF-8',
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    CI: 'true',
    NODE_ENV: 'production',
    NO_UPDATE_NOTIFIER: '1',
    DO_NOT_TRACK: '1',
    NO_PROXY: '*',
    no_proxy: '*',
    CLOUDFLARE_ACCOUNT_ID: accountId
  }
  if (apiToken !== undefined) env.CLOUDFLARE_API_TOKEN = apiToken
  return env
}

export async function deployPrebuilt(
  context: {
    repoRoot: string
    evidencePath: string
    accountId: string
    apiToken: string
    timeoutMs: number
    abortSignal: AbortSignal
  },
  message: string
) {
  const { repoRoot, evidencePath, timeoutMs, abortSignal } = context
  const result = await runBoundedProcess({
    command: process.execPath,
    cwd: repoRoot,
    env: createCfEnvironment(context),
    evidencePath,
    label: 'cf-deploy',
    args: [
      path.join(repoRoot, 'node_modules/cf/bin/cf'),
      'deploy',
      '--prebuilt',
      '--worker',
      WORKER_NAME,
      '--message',
      message
    ],
    timeoutMs,
    abortSignal,
    persistStdout: false
  })
  checkCommandSucceeded(result, 'cf deploy')
}

export function parseWorkerSubdomainResponse(
  value: unknown,
  expectedWorkersDev: boolean,
  expectedWorkerName: string
): { workersDev: boolean; previewsEnabled: boolean } {
  const envelope = requireRecord(value, 'Cloudflare Worker response')
  if (envelope.success !== true)
    throw new Error('Cloudflare Worker exposure read-back was not successful')
  const result = requireRecord(envelope.result, 'Cloudflare Worker result')
  const workerName = requireString(result.name, 'Cloudflare Worker name')
  if (workerName !== expectedWorkerName)
    throw new Error(
      'Cloudflare Worker response name does not match the requested Worker'
    )
  const subdomain = requireRecord(
    result.subdomain,
    'Cloudflare Worker subdomain settings'
  )
  const workersDev = subdomain.enabled ?? false
  const previewsEnabled = subdomain.previews_enabled ?? false
  if (typeof workersDev !== 'boolean')
    throw new Error('Cloudflare Worker subdomain enabled value is invalid')
  if (typeof previewsEnabled !== 'boolean')
    throw new Error('Cloudflare Worker preview setting is invalid')
  if (workersDev !== expectedWorkersDev)
    throw new Error(
      'Live workers.dev setting does not match the requested exposure-preserving release'
    )
  return {
    workersDev,
    previewsEnabled
  }
}

interface Remote {
  accountId: string
  workerName: string
  apiToken: string
  expectedWorkersDev: boolean
  hostname: string
  timeoutMs: number
  abortSignal: AbortSignal
  fetchImpl?: typeof fetch
}

async function cloudflare(options: Remote, endpoint: string, body?: unknown) {
  const { fetchImpl = fetch, apiToken, timeoutMs, abortSignal } = options
  const response = await fetchImpl(
    'https://api.cloudflare.com/client/v4' + endpoint,
    {
      method: body === undefined ? 'GET' : 'PATCH',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${apiToken}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([abortSignal, AbortSignal.timeout(timeoutMs)])
    }
  )
  if (!response.ok)
    throw new Error(`Cloudflare request failed: HTTP ${response.status}`)
  return response.json()
}

function workerEndpoint({ accountId, workerName }: Remote) {
  return `/accounts/${encodeURIComponent(accountId)}/workers/workers/${encodeURIComponent(workerName)}`
}

export async function readWorkerSubdomainState(options: Remote) {
  return parseWorkerSubdomainResponse(
    await cloudflare(options, workerEndpoint(options)),
    options.expectedWorkersDev,
    options.workerName
  )
}

export async function ensureWorkerPreviewUrlsDisabled(options: Remote) {
  const before = await readWorkerSubdomainState(options)
  if (!before.previewsEnabled) return before
  const result = await cloudflare(options, workerEndpoint(options), {
    subdomain: { previews_enabled: false }
  })
  if (result?.success !== true)
    throw new Error('Cloudflare Worker preview URL disable was not accepted')
  const after = await readWorkerSubdomainState(options)
  if (after.previewsEnabled)
    throw new Error(
      'Cloudflare Worker preview URLs remained enabled after update'
    )
  return after
}

export function assertWorkerExposureMatches(
  expected: { workersDev: boolean; previewsEnabled: boolean },
  actual: { workersDev: boolean; previewsEnabled: boolean },
  phase = 'after deploy'
): void {
  if (
    expected.workersDev !== actual.workersDev ||
    expected.previewsEnabled !== actual.previewsEnabled
  ) {
    throw new Error(`Worker exposure changed ${phase}`)
  }
}

function readZoneId(
  zoneResponse: unknown,
  hostname: string,
  accountId: string
) {
  const zoneEnvelope = requireRecord(zoneResponse, 'Cloudflare zone response')
  if (zoneEnvelope.success !== true)
    throw new Error('Cloudflare production zone read-back was not successful')
  if (!Array.isArray(zoneEnvelope.result) || zoneEnvelope.result.length !== 1)
    throw new Error(
      'Cloudflare account must own exactly one active production zone'
    )
  const zone = requireRecord(zoneEnvelope.result[0], 'Cloudflare zone result')
  const zoneId = requireString(zone.id, 'Cloudflare production zone ID')
  const zoneAccount = requireRecord(zone.account, 'Cloudflare zone account')
  if (
    !/^[a-f0-9]{32}$/.test(zoneId) ||
    zone.name !== hostname ||
    zoneAccount.id !== accountId
  ) {
    throw new Error(
      'Cloudflare target account does not own the expected production zone'
    )
  }
  return zoneId
}

export function parseWorkerRoutingState({
  zoneResponse,
  routesResponse,
  domainsResponse,
  accountId,
  workerName,
  hostname
}: {
  zoneResponse: unknown
  routesResponse: unknown
  domainsResponse: unknown
  accountId: string
  workerName: string
  hostname: string
}): { hostname: string; worker: string; zoneId: string; routeCount: 0 } {
  const zoneId = readZoneId(zoneResponse, hostname, accountId)
  const routesEnvelope = requireRecord(
    routesResponse,
    'Cloudflare Worker routes response'
  )
  if (routesEnvelope.success !== true)
    throw new Error('Cloudflare Worker routes read-back was not successful')
  if (!Array.isArray(routesEnvelope.result))
    throw new Error('Cloudflare Worker routes response is missing its result')
  if (routesEnvelope.result.length !== 0)
    throw new Error(
      'Unexpected Worker routes exist in the production zone; refusing release'
    )

  const domainsEnvelope = requireRecord(
    domainsResponse,
    'Cloudflare Worker domains response'
  )
  if (domainsEnvelope.success !== true)
    throw new Error('Cloudflare Worker domain read-back was not successful')
  if (!Array.isArray(domainsEnvelope.result))
    throw new Error('Cloudflare Worker domain response is missing its result')
  const matchingDomains = domainsEnvelope.result.filter(
    (value) => isRecord(value) && value.hostname === hostname
  )
  if (matchingDomains.length !== 1)
    throw new Error(
      'Expected exactly one production custom-domain mapping for the hostname'
    )
  const domain = requireRecord(
    matchingDomains[0],
    'Cloudflare production Worker domain'
  )
  if (
    domain.service !== workerName ||
    domain.zone_id !== zoneId ||
    domain.zone_name !== hostname
  ) {
    throw new Error(
      'Production custom domain is not mapped to the expected Worker and zone'
    )
  }
  return { hostname, worker: workerName, zoneId, routeCount: 0 }
}

export async function readWorkerRoutingState(options: Remote) {
  const { hostname, accountId, workerName } = options
  const query = new URLSearchParams({
    name: hostname,
    status: 'active',
    'account.id': accountId
  })
  const zoneResponse = await cloudflare(options, '/zones?' + query)
  const zoneId = readZoneId(zoneResponse, hostname, accountId)
  const routesResponse = await cloudflare(
    options,
    `/zones/${zoneId}/workers/routes`
  )
  const domainsResponse = await cloudflare(
    options,
    `/accounts/${encodeURIComponent(accountId)}/workers/domains?hostname=${encodeURIComponent(hostname)}`
  )
  return parseWorkerRoutingState({
    zoneResponse,
    routesResponse,
    domainsResponse,
    accountId,
    workerName,
    hostname
  })
}

export function validateMergedReleaseEvent(
  releaseSha: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (
    !/^[a-f0-9]{40}$/.test(releaseSha) ||
    env.GITHUB_ACTIONS !== 'true' ||
    env.CI !== 'true' ||
    env.GITHUB_EVENT_NAME !== 'push' ||
    env.GITHUB_REF !== 'refs/heads/main' ||
    env.GITHUB_SHA !== releaseSha ||
    env.GITHUB_REPOSITORY !== REPOSITORY
  ) {
    throw new Error(
      'Merged release requires the GitHub Actions push of the exact main SHA'
    )
  }
}

async function verifyProductionCareerPage(
  releaseSha: string,
  timeoutMs: number
): Promise<ReturnType<typeof parseProductionCareerPageResponse>> {
  const url = new URL(`https://${RELEASE_HOSTNAME}/`)
  url.searchParams.set('koh-release-check', releaseSha)
  url.searchParams.set(
    'nonce',
    createHash('sha256')
      .update(`${releaseSha}:${process.pid}:${Date.now()}`)
      .digest('hex')
  )
  const response = await fetch(url, {
    method: 'GET',
    cache: 'no-store',
    headers: {
      accept: 'text/html',
      'cache-control': 'no-cache, no-store',
      pragma: 'no-cache'
    },
    signal: AbortSignal.timeout(Math.min(timeoutMs, 60_000))
  })
  const body = await response.text()
  return parseProductionCareerPageResponse({
    status: response.status,
    contentType: response.headers.get('content-type'),
    finalUrl: response.url,
    redirected: response.redirected,
    body
  })
}

async function runGuardedDeployment(abortSignal: AbortSignal) {
  const {
    KOH_RELEASE_SHA: releaseSha,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    CLOUDFLARE_API_TOKEN: apiToken,
    KOH_RELEASE_EVIDENCE_DIR: directory
  } = process.env
  if (!releaseSha) throw new Error('A release SHA is required')
  validateMergedReleaseEvent(releaseSha)
  if (process.env.KOH_RELEASE_PR !== undefined)
    throw new Error('The authorized PR cannot be overridden')
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0')
    throw new Error('TLS verification is required')
  if (
    !accountId ||
    !/^[a-f0-9]{32}$/.test(accountId) ||
    !apiToken ||
    apiToken.startsWith('op://')
  )
    throw new Error('A Cloudflare account and resolved API token are required')
  const repoRoot = path.resolve(import.meta.dirname, '..')
  const clean = () =>
    verifyCleanReleaseTree({ repoRoot, expectedSha: releaseSha })
  clean()
  const timeoutMs = parseTimeout(process.env.KOH_DEPLOY_TIMEOUT_MS)
  const evidence = createEvidenceDirectory(
    requireString(directory, 'KOH_RELEASE_EVIDENCE_DIR')
  )
  const evidencePath = evidence.path
  const checkEvidence = () =>
    validateEvidenceTree(evidencePath, evidence.identity)
  const context = { repoRoot, evidencePath, timeoutMs, abortSignal }
  const remote = {
    accountId,
    apiToken,
    timeoutMs,
    abortSignal,
    workerName: WORKER_NAME,
    hostname: RELEASE_HOSTNAME,
    expectedWorkersDev: false
  }
  const message = `${WORKER_NAME} release ${releaseSha}`
  const record = {
    repository: REPOSITORY,
    pull_request: RELEASE_PULL_REQUEST_NUMBER,
    release_sha: releaseSha,
    worker: WORKER_NAME
  }
  let stage = 'preflight'
  let deployAttempted = false
  try {
    const pr = await verifyMergedPullRequest({
      ...context,
      label: 'before-deploy',
      expectedSha: releaseSha
    })
    const routing = await readWorkerRoutingState(remote)
    const exposure = await ensureWorkerPreviewUrlsDisabled(remote)
    clean()
    checkEvidence()
    stage = 'cf-deploy'
    deployAttempted = true
    await deployPrebuilt({ ...context, accountId, apiToken }, message)

    stage = 'post-deploy-read-back'
    assertWorkerExposureMatches(
      exposure,
      await readWorkerSubdomainState(remote)
    )
    const liveRouting = await readWorkerRoutingState(remote)
    if (liveRouting.zoneId !== routing.zoneId)
      throw new Error('Production zone changed during deploy')

    stage = 'post-deploy-http-smoke'
    const smoke = await verifyProductionCareerPage(releaseSha, timeoutMs)
    const result = {
      ...record,
      ok: true,
      phase: 'deployed',
      pull_request_merge_commit: pr.mergeCommitSha,
      workers_dev: exposure.workersDev,
      preview_urls: exposure.previewsEnabled,
      production_hostname: liveRouting.hostname,
      production_zone_id: liveRouting.zoneId,
      production_route_count: liveRouting.routeCount,
      live_http_smoke: smoke,
      evidence_directory: evidencePath
    }
    checkEvidence()
    createProcessResultFile(evidencePath, 'release-record', result)
    return result
  } catch (error) {
    checkEvidence()
    createProcessResultFile(evidencePath, 'release-record', {
      ...record,
      ok: false,
      stage,
      recovery: deployAttempted
        ? 'Check live traffic before any manual rollback or retry.'
        : 'Deploy was not requested.'
    })
    throw error
  }
}

if (import.meta.main) {
  const abortController = new AbortController()
  const stop = (): void => abortController.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    if (process.argv.length !== 3 || process.argv[2] !== '--production')
      throw new Error('Use the approved merged-release workflow')
    process.umask(0o077)
    const result = await runGuardedDeployment(abortController.signal)
    process.stdout.write(JSON.stringify(result) + '\n')
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error'
    process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`)
    process.exitCode = 1
  }
}
