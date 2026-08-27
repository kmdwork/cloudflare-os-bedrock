[English](README.md) | 日本語

# Cloudflare OS Bedrock対応版

[Cloudflare OS](https://github.com/cloudflare/cloudflare-os) に、Cloudflare AI Gateway経由のAmazon Bedrock対応を追加した派生版です。

通常の導入・デプロイには、デプロイ設定を管理する companion repository の `cloudflare-os-bedrock-starter` を使用してください。このリポジトリはstarterからGit submoduleとして参照されるOS本体です。

> [!WARNING]
> AWSアクセスキーやCloudflare APIトークンを、ソースコード、`wrangler.jsonc`、Git履歴へ保存しないでください。AWS認証情報はCloudflare AI Gatewayに保存し、Workerには `CF_AI_GATEWAY_API_TOKEN` のみをWrangler secretとして設定します。

## 主な変更点

この派生版では、公式Cloudflare OSに対して以下を追加しています。

- AI provider `aws-bedrock`
- Cloudflare AI Gatewayのprovider-native Converse API経由のBedrock推論
- Amazon Bedrock ConverseStreamによるテキストとツール呼び出しの逐次出力
- Bedrockモデルを選択するUI
- 画像対応BedrockモデルへのJPEG・PNG・WebP入力
- Bedrockだけを有効にした環境でのquick model fallback
- AI Gatewayがない状態でBedrockを直接使用しないための検証
- Bedrockのモデル解決、ツール呼び出し、添付ファイル制限に関するテスト

Access、observabilityなど、Bedrock対応に直接関係しない独自変更は含めていません。

## 処理経路

Bedrockへのリクエストは次の経路で送信されます。

```text
Cloudflare OS
  └─ cf-aig-authorization
      └─ Cloudflare AI Gatewayのprovider-native Bedrock経路
          └─ AI Gatewayに保存されたAWS認証情報で署名
              └─ Amazon Bedrock
```

現在、ConverseStreamには東京リージョンのBedrock Runtime経路を使用します。

```text
https://gateway.ai.cloudflare.com/v1/<ACCOUNT_ID>/<GATEWAY_ID>/aws-bedrock/bedrock-runtime/ap-northeast-1/model/<MODEL_ID>/converse-stream
```

モデルIDはAI Gatewayのprovider prefixを含む `aws-bedrock/...` 形式で送信します。現在、組み込み候補として次のモデルを登録しています。

```text
aws-bedrock/jp.anthropic.claude-sonnet-4-5-20250929-v1:0
```

組み込みのClaude Sonnet 4.5には `input: ["text", "image"]` を定義しています。画像はbase64化したbytesを含むprovider-native Converseのimage blockとして送信します。画像対応はモデル単位です。`input` に `image` がないBedrockモデルは新しい画像を拒否し、既存会話に含まれる画像も、そのモデルへの再送時には省略テキストへ安全に変換します。

Amazon Bedrockから返される `application/vnd.amazon.eventstream` をWorkerで検証しながら逐次デコードし、応答全体をバッファせずにテキストとツール呼び出しの差分を表示します。非ストリーミングのConverse adapterも実装上のfallbackとして維持していますが、途中まで受信したstreamが失敗した場合の自動再試行は行いません。

対応画像形式はJPEG・PNG・WebPです。ブラウザ側で長辺を最大1568pxに縮小し、サーバー側で1ファイル1 MiB、1メッセージ最大5ファイル、合計5 MiBに制限します。BedrockへのPDF添付は引き続き非対応です。

## 開発

必要環境:

- Node.js 24
- pnpm 11

依存関係をインストールします。

```sh
pnpm install --frozen-lockfile
```

ローカル環境を起動する場合:

```sh
pnpm run-local
```

### 検証

Bedrock関連の対象テスト:

```sh
pnpm --dir packages/workshop-backend exec vitest run \
  __tests__/ai-gateway.test.ts \
  __tests__/ai-models.test.ts \
  __tests__/aws-eventstream.test.ts \
  __tests__/bedrock-converse.test.ts \
  __tests__/bedrock-converse-stream.test.ts \
  __tests__/chat-attachment-validation.test.ts \
  __tests__/agent-attachments.test.ts
```

型チェック、lint、build:

```sh
pnpm types:check
pnpm lint:check
pnpm build
```

## デプロイ

このリポジトリ単体ではなく、`cloudflare-os-bedrock-starter` をcloneしてデプロイしてください。starterは、このリポジトリの検証済みコミットをsubmoduleとして固定します。

設定項目とBedrockのセットアップ方法は、starterのREADMEおよび `docs/customization.md` を参照してください。

## upstreamとの関係

- Upstream: [cloudflare/cloudflare-os](https://github.com/cloudflare/cloudflare-os)
- 基準コミット: `bf7f762d7fa73553284d731ab6a978d3ea17be24`
- ライセンス: [Apache License 2.0](LICENSE)

upstreamを更新する場合は、新しい公式コミットとの差分を確認し、Bedrock変更を再適用して全テストを実行します。その後、OS側を先にpushし、starter側でsubmoduleの参照コミットを更新します。

Cloudflare OS本来の機能、アーキテクチャ、セキュリティモデルについては、[公式README](https://github.com/cloudflare/cloudflare-os#readme)を参照してください。
