import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

// pinned npm toolchainのbootstrap treeを監査し、review済み例外でのみhigh/criticalを許容するgate。
// npmの同梱依存はnpm自身がpatched versionを同梱するまで固定versionでは修正できない。
// audit levelを下げると新規advisoryまで通過するため、GHSA単位でreviewした例外だけを通過させ、
// 期限切れ・例外外のhigh/critical・npm配布物配下以外の依存は常に遮断する。

export const GHSA_EXACT = /^GHSA(-[a-z0-9]{4}){3}$/
export const GHSA_EXTRACT = /GHSA(-[a-z0-9]{4}){3}/
export const BLOCKING_SEVERITIES = new Set(['high', 'critical'])
export const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const REQUIRED_FLAGS = ['--audit-json', '--toolchain-dir', '--exceptions']
const REQUIRED_OPTIONS = [
  ['--audit-json', 'auditJsonPath'],
  ['--toolchain-dir', 'toolchainDir'],
  ['--exceptions', 'exceptionsPath']
]

export function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (!REQUIRED_FLAGS.includes(flag) && flag !== '--today') {
      throw new Error(`Unknown flag: ${flag}`)
    }
    if (typeof value !== 'string') throw new Error(`Missing value for ${flag}`)
    if (flag === '--audit-json') options.auditJsonPath = value
    if (flag === '--toolchain-dir') options.toolchainDir = value
    if (flag === '--exceptions') options.exceptionsPath = value
    if (flag === '--today') options.today = value
  }
  for (const [flag, key] of REQUIRED_OPTIONS) {
    if (!options[key]) throw new Error(`Missing required flag ${flag}`)
  }
  if (options.today !== undefined && !DATE_PATTERN.test(options.today)) {
    throw new Error('--today must be an ISO date (YYYY-MM-DD)')
  }
  return options
}

function readJson(filePath, label) {
  let text
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    throw new Error(`Cannot read ${label} at ${filePath}`)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${label} is not valid JSON: ${filePath}`)
  }
}

export function readInstalledToolchain(toolchainDir) {
  const npmRoot = path.join(toolchainDir, 'node_modules', 'npm')
  const pkg = readJson(
    path.join(npmRoot, 'package.json'),
    'installed npm package.json'
  )
  if (pkg.name !== 'npm' || typeof pkg.version !== 'string') {
    throw new Error(`Installed npm toolchain is missing at ${npmRoot}`)
  }
  const distributions = new Map([['npm', [pkg.version]]])
  const stack = [{ dir: npmRoot, depth: 0 }]
  let visited = 0
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()
    if (depth > 4 || visited > 4000) continue
    let children = []
    try {
      children = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      if (!child.isDirectory() || child.name === '.bin') continue
      const childPath = path.join(dir, child.name)
      if (child.name === 'node_modules') {
        stack.push({ dir: childPath, depth })
        continue
      }
      visited += 1
      const manifestPath = path.join(childPath, 'package.json')
      let manifest
      try {
        manifest = readJson(manifestPath, 'package.json')
      } catch {
        // @scope のような namespace dir は package.json を持たないため同じdepthで潜る
        stack.push({ dir: childPath, depth })
        continue
      }
      if (
        typeof manifest.name !== 'string' ||
        typeof manifest.version !== 'string'
      ) {
        stack.push({ dir: childPath, depth })
        continue
      }
      const versions = distributions.get(manifest.name) ?? []
      if (!versions.includes(manifest.version)) versions.push(manifest.version)
      distributions.set(manifest.name, versions)
      stack.push({ dir: childPath, depth: depth + 1 })
    }
  }
  return { npmVersion: pkg.version, distributions }
}

export function readExceptions(exceptionsPath) {
  const raw = readJson(exceptionsPath, 'audit exceptions file')
  if (
    typeof raw.applies_to_npm !== 'string' ||
    !DATE_PATTERN.test(String(raw.reviewed_on)) ||
    !DATE_PATTERN.test(String(raw.expires_on)) ||
    !Array.isArray(raw.exceptions)
  ) {
    throw new Error(
      'Audit exceptions file must declare applies_to_npm, reviewed_on, expires_on and exceptions[]'
    )
  }
  const exceptions = raw.exceptions.map((entry) => {
    if (
      !entry ||
      typeof entry.ghsa !== 'string' ||
      !GHSA_EXACT.test(entry.ghsa) ||
      typeof entry.package !== 'string' ||
      typeof entry.severity !== 'string' ||
      !BLOCKING_SEVERITIES.has(entry.severity)
    ) {
      throw new Error(
        'Each audit exception needs a GHSA id, package and a high/critical severity'
      )
    }
    return entry
  })
  const keys = exceptions.map((entry) => `${entry.ghsa}|${entry.package}`)
  if (new Set(keys).size !== keys.length) {
    throw new Error('Audit exceptions contain a duplicated GHSA/package pair')
  }
  return { ...raw, exceptions }
}

export function describeEntry(entry, name) {
  if (!entry || typeof entry !== 'object') {
    throw new Error(`Vulnerability entry for ${name} is malformed`)
  }
  const direct = []
  const depends = []
  for (const via of Array.isArray(entry.via) ? entry.via : []) {
    if (typeof via === 'string') {
      depends.push(via.replace(/^depends:/, ''))
      continue
    }
    if (!via || typeof via !== 'object') continue
    const match = GHSA_EXTRACT.exec(String(via.url ?? via.ghsa ?? ''))
    direct.push({
      ghsa: match ? match[0] : `source:${String(via.source ?? 'unknown')}`,
      severity: String(via.severity ?? 'unknown'),
      range: String(via.range ?? ''),
      title: String(via.title ?? '')
    })
  }
  return {
    name,
    severity: String(entry.severity ?? 'unknown'),
    range: String(entry.range ?? ''),
    fixAvailable: entry.fixAvailable,
    direct,
    depends
  }
}

function hasFixWithoutMajorBreak(fixAvailable) {
  if (
    fixAvailable === false ||
    fixAvailable === null ||
    fixAvailable === undefined
  ) {
    return false
  }
  if (fixAvailable === true) return true
  return typeof fixAvailable === 'object' && fixAvailable.isSemVerMajor !== true
}

export function evaluateAuditReport({ report, exceptions, toolchain, today }) {
  const problems = []
  if (
    !report ||
    typeof report !== 'object' ||
    typeof report.vulnerabilities !== 'object' ||
    report.vulnerabilities === null
  ) {
    return {
      problems: ['npm audit JSON is missing a vulnerabilities object'],
      tolerated: [],
      summary: []
    }
  }

  if (exceptions.applies_to_npm !== toolchain.npmVersion) {
    problems.push(
      `Audit exceptions were reviewed for npm ${exceptions.applies_to_npm} but npm ${toolchain.npmVersion} is installed`
    )
  }
  if (today && exceptions.expires_on < today) {
    problems.push(
      `Audit exceptions expired on ${exceptions.expires_on} (today ${today}); re-review the npm toolchain`
    )
  }

  const entries = new Map()
  for (const [name, raw] of Object.entries(report.vulnerabilities)) {
    const described = describeEntry(raw, name)
    entries.set(name, described)
    if (!toolchain.distributions.has(name)) {
      problems.push(
        `${name} is vulnerable but is not part of the pinned npm distribution; keep the bootstrap tree limited to npm itself`
      )
    }
  }

  const exceptionByKey = new Map()
  for (const entry of exceptions.exceptions) {
    exceptionByKey.set(`${entry.ghsa}|${entry.package}`, entry)
  }
  const usedExceptionKeys = new Set()
  const tolerated = []

  const blockingDirectOf = (entry) =>
    entry.direct.filter((advisory) =>
      BLOCKING_SEVERITIES.has(advisory.severity)
    )

  const explainedCache = new Map()
  const explained = (name, seen) => {
    if (explainedCache.has(name)) return explainedCache.get(name)
    const entry = entries.get(name)
    if (!entry) return false
    const blockingDirect = blockingDirectOf(entry)
    let result = false
    if (blockingDirect.length > 0) {
      result = blockingDirect.every((advisory) =>
        exceptionByKey.has(`${advisory.ghsa}|${entry.name}`)
      )
    } else if (!seen.has(name)) {
      seen.add(name)
      result = entry.depends.some(
        (dep) =>
          entries.get(dep) &&
          BLOCKING_SEVERITIES.has(entries.get(dep).severity) &&
          explained(dep, seen)
      )
    }
    explainedCache.set(name, result)
    return result
  }

  let blockingEntries = 0
  for (const entry of entries.values()) {
    if (!BLOCKING_SEVERITIES.has(entry.severity)) continue
    blockingEntries += 1
    const entryProblems = []
    for (const advisory of blockingDirectOf(entry)) {
      const key = `${advisory.ghsa}|${entry.name}`
      if (!exceptionByKey.has(key)) {
        entryProblems.push(
          `unreviewed ${advisory.severity} advisory on ${entry.name}: ${advisory.ghsa} ${advisory.range} ${advisory.title}`.trim()
        )
        continue
      }
      usedExceptionKeys.add(key)
      if (hasFixWithoutMajorBreak(entry.fixAvailable)) {
        entryProblems.push(
          `${entry.name} ${advisory.ghsa} is fixable without a semver-major toolchain change; bump the pinned npm instead of keeping the exception`
        )
      }
    }
    if (!explained(entry.name, new Set())) {
      entryProblems.push(
        `${entry.name} is reported ${entry.severity} but no reviewed exception explains that severity`
      )
    }
    if (entryProblems.length > 0) {
      problems.push(...entryProblems)
      continue
    }
    tolerated.push(
      `${entry.name}@${entry.range || 'unknown range'} <- ${
        blockingDirectOf(entry)
          .map((advisory) => advisory.ghsa)
          .join(', ') || 'reviewed exceptions in the npm distribution'
      }`
    )
  }

  for (const exception of exceptions.exceptions) {
    const key = `${exception.ghsa}|${exception.package}`
    if (!usedExceptionKeys.has(key)) {
      problems.push(
        `Audit exception ${exception.ghsa} for ${exception.package} no longer matches a reported advisory; drop it`
      )
    }
  }

  const summary = [
    `npm bootstrap監査 npm@${toolchain.npmVersion}: npm配布物 package ${toolchain.distributions.size} / audit findings ${entries.size} package`,
    `blocking(high/critical) ${blockingEntries} package: review済み例外で許容 ${tolerated.length} / 遮断 ${blockingEntries - tolerated.length}`,
    `npm audit metadata: ${JSON.stringify(report.metadata?.vulnerabilities ?? {})}`,
    `exceptions applies_to_npm=${exceptions.applies_to_npm} reviewed_on=${exceptions.reviewed_on} expires_on=${exceptions.expires_on}`
  ]
  return { problems, tolerated, summary }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const options = parseArgs(process.argv.slice(2))
    const today = options.today ?? new Date().toISOString().slice(0, 10)
    const toolchain = readInstalledToolchain(options.toolchainDir)
    const exceptions = readExceptions(options.exceptionsPath)
    const report = readJson(options.auditJsonPath, 'npm audit JSON')
    const result = evaluateAuditReport({ report, exceptions, toolchain, today })
    for (const line of result.summary) {
      process.stdout.write(`${line}\n`)
    }
    for (const line of result.tolerated) {
      process.stdout.write(`  許容: ${line}\n`)
    }
    if (result.problems.length > 0) {
      for (const problem of result.problems) {
        process.stderr.write(`  NG: ${problem}\n`)
      }
      process.stderr.write(
        `npm bootstrap監査: ${result.problems.length} problem(s)\n`
      )
      process.exitCode = 1
    } else {
      process.stdout.write(
        'npm bootstrap監査: OK (high/criticalはreview済み例外のみ、他は遮断)\n'
      )
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error'
    process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`)
    process.exitCode = 1
  }
}
