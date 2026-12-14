# kohsweb

Vinextで静的エクスポートし、Cloudflare Workers Static Assetsで配信するWebサイトです。配信時に実行するWorkerのJavaScriptはありません。

## ローカル開発

```sh
npm ci
npm run dev
```

## 検証とビルド

```sh
npm run build:tsc
npm run build:worker
npm run deploy:dry-run
npm run preview
```

`npm run build:worker` はビルド時にページをレンダリングし、配信対象を `dist/client/` に生成します。`npm run preview` は生成した静的ファイルをローカルで確認します。RSCの依存はビルド用です。

## デプロイ

`npm run deploy:dry-run` は `deploy/` から `cf deploy ../dist/client --dry-run` を実行します。Cloudflare の認証情報は不要です。

本番反映は GitHub Actions の「Deploy to Cloudflare」を `main` から手動実行します。`production` 環境を使い、`main` へのマージだけではデプロイされません。認証情報なしでビルドし、対象SHAがまだmainの先端であることを確認した後、`npm run deploy:production` が `cf deploy ../dist/client` で静的ファイルだけを公開します。`deploy/cloudflare.config.ts` にサーバーのentrypointはありません。`koh.dev` のドメイン設定を維持し、反映後は実ページを確認します。結果が不明な場合は再実行せず、Actions の実行ログと実際の配信状態を確認します。
