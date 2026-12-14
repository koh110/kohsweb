import { createBuilder } from 'vite'
import {
  chmodSync,
  lstatSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'

const repoRoot = process.cwd()
const outputRoot = path.join(repoRoot, '.cloudflare/output/v1')

function assertRegularFile(pathname, description) {
  const stat = lstatSync(pathname)
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0)
    throw new Error(`${description} must be a non-empty regular file`)
}

function assertDirectory(pathname, description) {
  const stat = lstatSync(pathname)
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new Error(`${description} must be a real directory`)
}

function verifyCloudflareOutput() {
  const workerRoot = path.join(outputRoot, 'workers/default')
  const bundleRoot = path.join(workerRoot, 'bundle')
  const assetsRoot = path.join(workerRoot, 'assets')
  const configPath = path.join(workerRoot, 'worker.config.json')

  assertDirectory(outputRoot, 'Cloudflare output root')
  assertDirectory(workerRoot, 'Cloudflare Worker output')
  assertDirectory(bundleRoot, 'Cloudflare Worker bundle')
  assertDirectory(assetsRoot, 'Cloudflare Worker assets')
  assertRegularFile(configPath, 'Cloudflare Worker config')

  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  if (
    config.name !== 'kohsweb-worker' ||
    config.compatibilityDate !== '2025-06-01' ||
    config.manifest?.mainModule !== 'index.js'
  ) {
    throw new Error(
      'Cloudflare Worker output does not match the expected config'
    )
  }
  assertRegularFile(
    path.join(bundleRoot, config.manifest.mainModule),
    'Worker entrypoint'
  )
}

async function main() {
  try {
    try {
      const stat = lstatSync(outputRoot)
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error('Refusing to replace an unsafe Cloudflare output path')
      rmSync(outputRoot, { recursive: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }

    const nextEnvPath = path.join(repoRoot, 'next-env.d.ts')
    const nextEnvStat = lstatSync(nextEnvPath)
    if (nextEnvStat.isSymbolicLink() || !nextEnvStat.isFile())
      throw new Error('next-env.d.ts must be a regular file before build')
    const nextEnvContents = readFileSync(nextEnvPath)
    const nextEnvMode = nextEnvStat.mode & 0o777

    const builder = await createBuilder()
    try {
      await builder.buildApp()
    } finally {
      const generatedNextEnvStat = lstatSync(nextEnvPath)
      if (
        generatedNextEnvStat.isSymbolicLink() ||
        !generatedNextEnvStat.isFile()
      ) {
        throw new Error('Build changed next-env.d.ts into a non-regular file')
      }
      writeFileSync(nextEnvPath, nextEnvContents)
      chmodSync(nextEnvPath, nextEnvMode)
    }
    verifyCloudflareOutput()
    console.log(
      'Vinext Cloudflare build complete; verified Worker bundle and assets.'
    )
    // The Cloudflare Vite plugin leaves its local workerd process attached after buildApp resolves.
    // All build outputs are checked above, so exit here rather than leaking that process in CI.
    process.exit(0)
  } catch (error) {
    console.error(
      error instanceof Error ? (error.stack ?? error.message) : String(error)
    )
    process.exit(1)
  }
}

await main()
