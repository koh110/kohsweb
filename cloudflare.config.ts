import { bindings, defineConfig, defineWorker } from 'cf/config'

export default defineConfig({
  worker: defineWorker({
    name: 'kohsweb-worker',
    entrypoint: 'vinext/server/fetch-handler',
    compatibilityDate: '2025-06-01',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    domains: ['koh.dev'],
    workersDev: false,
    previewUrls: false,
    assets: {
      htmlHandling: 'none',
      notFoundHandling: 'none',
      runWorkerFirst: ['/*', '!/_next/static/*', '!/*/_next/static/*']
    },
    env: {
      ASSETS: bindings.assets(),
      ENV: bindings.text('production')
    }
  })
})
