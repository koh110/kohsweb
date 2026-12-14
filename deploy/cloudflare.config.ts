import { defineConfig, defineWorker } from 'cf/config'

export default defineConfig({
  worker: defineWorker({
    name: 'kohsweb-worker',
    domains: ['koh.dev'],
    workersDev: false,
    previewUrls: false,
    assets: {
      htmlHandling: 'drop-trailing-slash',
      notFoundHandling: '404-page'
    }
  })
})
