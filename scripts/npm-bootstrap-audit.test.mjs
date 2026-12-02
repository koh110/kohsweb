import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const scriptPath = fileURLToPath(
  new URL('./npm-bootstrap-audit.mjs', import.meta.url)
)
const repoRoot = path.resolve(path.dirname(scriptPath), '..')
const realExceptionsPath = path.join(
  repoRoot,
  'tools',
  'npm-bootstrap',
  'audit-exceptions.json'
)

function runAudit(args) {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    return { status: 0, stdout, stderr: '' }
  } catch (error) {
    return {
      status: typeof error.status === 'number' ? error.status : -1,
      stdout: typeof error.stdout === 'string' ? error.stdout : '',
      stderr:
        typeof error.stderr === 'string' ? error.stderr : String(error.message)
    }
  }
}

function bundledPackage(name, version) {
  return { name, version }
}

function writeFixture({
  npmVersion = '12.2.3',
  bundled = [
    bundledPackage('tar', '7.5.4'),
    bundledPackage('brace-expansion', '1.1.12'),
    bundledPackage('@npmcli/arborist', '9.0.0')
  ],
  vulnerabilities,
  exceptions = {
    applies_to_npm: npmVersion,
    reviewed_on: '2026-12-02',
    expires_on: '2099-01-01',
    exceptions: []
  }
}) {
  const dir = mkdtempSync(
    path.join(process.env.TMPDIR || os.tmpdir(), 'npm-bootstrap-audit-')
  )
  const npmDir = path.join(dir, 'node_modules', 'npm')
  mkdirSync(path.join(npmDir, 'node_modules'), { recursive: true })
  writeFileSync(
    path.join(npmDir, 'package.json'),
    JSON.stringify({
      name: 'npm',
      version: npmVersion,
      bundleDependencies: bundled.map((entry) => entry.name)
    })
  )
  for (const entry of bundled) {
    const target = path.join(npmDir, 'node_modules', ...entry.name.split('/'))
    mkdirSync(target, { recursive: true })
    writeFileSync(
      path.join(target, 'package.json'),
      JSON.stringify({ name: entry.name, version: entry.version })
    )
  }
  writeFileSync(
    path.join(dir, 'audit.json'),
    JSON.stringify({
      auditReportVersion: 2,
      vulnerabilities,
      metadata: {
        vulnerabilities: {
          info: 0,
          low: 0,
          moderate: 0,
          high: 0,
          critical: 0,
          total: Object.keys(vulnerabilities).length
        }
      }
    })
  )
  writeFileSync(path.join(dir, 'exceptions.json'), JSON.stringify(exceptions))
  return dir
}

function advisory(ghsa, severity, title = 'test advisory') {
  return {
    source: 1,
    name: 'placeholder',
    dependency: 'placeholder',
    title,
    url: `https://github.com/advisories/${ghsa}`,
    severity,
    range: '<=9.9.9'
  }
}

test('npm bootstrap audit keeps moderate findings tolerated', () => {
  const dir = writeFixture({
    vulnerabilities: {
      'brace-expansion': {
        name: 'brace-expansion',
        severity: 'moderate',
        range: '<=1.1.14',
        fixAvailable: false,
        via: [advisory('GHSA-aaaa-bbbb-cccc', 'moderate')]
      }
    }
  })
  const result = runAudit([
    '--audit-json',
    path.join(dir, 'audit.json'),
    '--toolchain-dir',
    dir,
    '--exceptions',
    path.join(dir, 'exceptions.json')
  ])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /OK/)
})

test('npm bootstrap audit blocks an unreviewed high advisory', () => {
  const dir = writeFixture({
    vulnerabilities: {
      tar: {
        name: 'tar',
        severity: 'high',
        range: '<=7.5.24',
        fixAvailable: { name: 'npm', version: '9.6.2', isSemVerMajor: true },
        via: [
          advisory('GHSA-aaaa-bbbb-cccc', 'high'),
          advisory('GHSA-dddd-eeee-ffff', 'high', 'brand new advisory')
        ]
      },
      npm: {
        name: 'npm',
        severity: 'high',
        range: '>=9.0.0-pre.0',
        fixAvailable: false,
        via: ['depends:tar']
      }
    },
    exceptions: {
      applies_to_npm: '12.2.3',
      reviewed_on: '2026-12-02',
      expires_on: '2099-01-01',
      exceptions: [
        { ghsa: 'GHSA-aaaa-bbbb-cccc', package: 'tar', severity: 'high' }
      ]
    }
  })
  const result = runAudit([
    '--audit-json',
    path.join(dir, 'audit.json'),
    '--toolchain-dir',
    dir,
    '--exceptions',
    path.join(dir, 'exceptions.json')
  ])
  assert.equal(result.status, 1)
  assert.match(
    result.stderr,
    /unreviewed high advisory on tar: GHSA-dddd-eeee-ffff/
  )
})

test('npm bootstrap audit rejects a stale expiry date', () => {
  const dir = writeFixture({
    vulnerabilities: {
      tar: {
        name: 'tar',
        severity: 'high',
        range: '<=7.5.24',
        fixAvailable: { name: 'npm', version: '9.6.2', isSemVerMajor: true },
        via: [advisory('GHSA-aaaa-bbbb-cccc', 'high')]
      }
    },
    exceptions: {
      applies_to_npm: '12.2.3',
      reviewed_on: '2026-12-02',
      expires_on: '2026-12-01',
      exceptions: [
        { ghsa: 'GHSA-aaaa-bbbb-cccc', package: 'tar', severity: 'high' }
      ]
    }
  })
  const result = runAudit([
    '--audit-json',
    path.join(dir, 'audit.json'),
    '--toolchain-dir',
    dir,
    '--exceptions',
    path.join(dir, 'exceptions.json'),
    '--today',
    '2026-12-02'
  ])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Audit exceptions expired on 2026-12-01/)
})

test('npm bootstrap audit rejects a toolchain pinned to another npm', () => {
  const dir = writeFixture({
    npmVersion: '11.19.0',
    vulnerabilities: {
      tar: {
        name: 'tar',
        severity: 'high',
        range: '<=7.5.24',
        fixAvailable: false,
        via: [advisory('GHSA-aaaa-bbbb-cccc', 'high')]
      }
    },
    exceptions: {
      applies_to_npm: '12.2.3',
      reviewed_on: '2026-12-02',
      expires_on: '2099-01-01',
      exceptions: [
        { ghsa: 'GHSA-aaaa-bbbb-cccc', package: 'tar', severity: 'high' }
      ]
    }
  })
  const result = runAudit([
    '--audit-json',
    path.join(dir, 'audit.json'),
    '--toolchain-dir',
    dir,
    '--exceptions',
    path.join(dir, 'exceptions.json')
  ])
  assert.equal(result.status, 1)
  assert.match(
    result.stderr,
    /reviewed for npm 12\.2\.3 but npm 11\.19\.0 is installed/
  )
})

test('npm bootstrap audit rejects a vulnerability outside the npm distribution', () => {
  const dir = writeFixture({
    vulnerabilities: {
      'left-pad': {
        name: 'left-pad',
        severity: 'moderate',
        range: '<=1.3.0',
        fixAvailable: false,
        via: [advisory('GHSA-aaaa-bbbb-cccc', 'moderate')]
      }
    }
  })
  const result = runAudit([
    '--audit-json',
    path.join(dir, 'audit.json'),
    '--toolchain-dir',
    dir,
    '--exceptions',
    path.join(dir, 'exceptions.json')
  ])
  assert.equal(result.status, 1)
  assert.match(
    result.stderr,
    /left-pad is vulnerable but is not part of the pinned npm distribution/
  )
})

test('npm bootstrap audit rejects an exception for an advisory that is fixable in place', () => {
  const dir = writeFixture({
    vulnerabilities: {
      tar: {
        name: 'tar',
        severity: 'high',
        range: '<=7.5.24',
        fixAvailable: { name: 'tar', version: '7.5.25', isSemVerMajor: false },
        via: [advisory('GHSA-aaaa-bbbb-cccc', 'high')]
      }
    },
    exceptions: {
      applies_to_npm: '12.2.3',
      reviewed_on: '2026-12-02',
      expires_on: '2099-01-01',
      exceptions: [
        { ghsa: 'GHSA-aaaa-bbbb-cccc', package: 'tar', severity: 'high' }
      ]
    }
  })
  const result = runAudit([
    '--audit-json',
    path.join(dir, 'audit.json'),
    '--toolchain-dir',
    dir,
    '--exceptions',
    path.join(dir, 'exceptions.json')
  ])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /fixable without a semver-major toolchain change/)
})

test('npm bootstrap audit rejects an exception that no longer matches a finding', () => {
  const dir = writeFixture({
    vulnerabilities: {
      'brace-expansion': {
        name: 'brace-expansion',
        severity: 'moderate',
        range: '<=1.1.14',
        fixAvailable: false,
        via: [advisory('GHSA-aaaa-bbbb-cccc', 'moderate')]
      }
    },
    exceptions: {
      applies_to_npm: '12.2.3',
      reviewed_on: '2026-12-02',
      expires_on: '2099-01-01',
      exceptions: [
        { ghsa: 'GHSA-dddd-eeee-ffff', package: 'tar', severity: 'high' }
      ]
    }
  })
  const result = runAudit([
    '--audit-json',
    path.join(dir, 'audit.json'),
    '--toolchain-dir',
    dir,
    '--exceptions',
    path.join(dir, 'exceptions.json')
  ])
  assert.equal(result.status, 1)
  assert.match(
    result.stderr,
    /GHSA-dddd-eeee-ffff for tar no longer matches a reported advisory/
  )
})

test('npm bootstrap audit accepts the real bootstrap tree with reviewed exceptions', () => {
  const dir = writeFixture({
    vulnerabilities: {
      tar: {
        name: 'tar',
        severity: 'high',
        range: '<=7.5.24',
        fixAvailable: { name: 'npm', version: '9.6.2', isSemVerMajor: true },
        via: [
          advisory('GHSA-aaaa-bbbb-cccc', 'high'),
          advisory('GHSA-dddd-eeee-ffff', 'high')
        ]
      },
      npm: {
        name: 'npm',
        severity: 'high',
        range: '>=9.0.0-pre.0',
        fixAvailable: false,
        via: ['depends:tar']
      },
      '@npmcli/arborist': {
        name: '@npmcli/arborist',
        severity: 'moderate',
        range: '<=9.1.0',
        fixAvailable: false,
        via: ['depends:minimatch']
      }
    },
    exceptions: {
      applies_to_npm: '12.2.3',
      reviewed_on: '2026-12-02',
      expires_on: '2099-01-01',
      exceptions: [
        { ghsa: 'GHSA-aaaa-bbbb-cccc', package: 'tar', severity: 'high' },
        { ghsa: 'GHSA-dddd-eeee-ffff', package: 'tar', severity: 'high' }
      ]
    }
  })
  const result = runAudit([
    '--audit-json',
    path.join(dir, 'audit.json'),
    '--toolchain-dir',
    dir,
    '--exceptions',
    path.join(dir, 'exceptions.json')
  ])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /reviewed exceptions in the npm distribution/)
})

test('reviewed exceptions match the pinned npm bootstrap audit', () => {
  const exceptions = JSON.parse(readFileSync(realExceptionsPath, 'utf8'))
  const bootstrapManifest = JSON.parse(
    readFileSync(
      path.join(repoRoot, 'tools', 'npm-bootstrap', 'package.json'),
      'utf8'
    )
  )
  assert.equal(
    exceptions.applies_to_npm,
    String(bootstrapManifest.dependencies.npm)
  )
  assert.ok(exceptions.exceptions.length > 0)
  for (const entry of exceptions.exceptions) {
    assert.match(entry.ghsa, /^GHSA(-[a-z0-9]{4}){3}$/)
    assert.equal(entry.package, 'tar')
    assert.equal(entry.severity, 'high')
    assert.ok(typeof entry.reason === 'string' && entry.reason.length > 0)
    assert.ok(
      typeof entry.exit_condition === 'string' &&
        entry.exit_condition.length > 0
    )
  }
})
