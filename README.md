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
npm run build:worker
npm run deploy:dry-run
npm run test:deploy
npm run preview
```

`npm run build:worker` はCloudflare Workers用の成果物を `.cloudflare/output/v1` に生成します。`npm run preview` はCloudflareのローカル開発環境で動作を確認します。

## デプロイ

`npm run deploy:dry-run` は直前のビルドを `cf workers versions create --prebuilt --dry-run` で確認します。Cloudflare の認証情報は不要です。

本番反映は GitHub Actions の `production` 環境だけで行います。現行の対象は main へマージされた PR #12 の正確な SHA に限定されます。認証情報なしでビルドした後、`npm run deploy:production` が `cf workers versions create --prebuilt` でバージョンを作成します。binding・公開範囲・ドメイン・現行トラフィックとリリース対象を照合後、`cf workers deployments create` で初めてトラフィックを切り替えます。切り替え結果が不明な場合は再実行せず、Actions のリリース記録と実際の配信状態を確認します。
