# kohsweb

Vinextで構築し、Cloudflare Workersで実行するWebサイトです。

## ローカル開発

```sh
npm ci
npm run dev
```

## 検証とビルド

```sh
npm run build:tsc
npm run test:deploy
npm run build:worker
npm run preview
```

`npm run build:worker` はCloudflare Workers用の成果物を `.cloudflare/output/v1` に生成します。`npm run preview` はCloudflareのローカル開発環境で動作を確認します。

## デプロイ

デプロイは `scripts/deploy-worker.mts` のガードを通す手順に限定します。直接のCLIデプロイは行わず、productionへの反映は承認済みrelease workflowを通してください。`npm run deploy:dry-run` は変更を行わない事前検証用です。
