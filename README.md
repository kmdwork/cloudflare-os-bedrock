[English](README.md) | [日本語](README.ja.md)

# Cloudflare OS with Amazon Bedrock

This repository is a derivative of [Cloudflare OS](https://github.com/cloudflare/cloudflare-os) that adds Amazon Bedrock support through Cloudflare AI Gateway.

For installation and deployment, use the companion `cloudflare-os-bedrock-starter` repository. This repository contains the OS implementation and is referenced by the starter as a Git submodule.

> [!WARNING]
> Never store AWS access keys or Cloudflare API tokens in source code, `wrangler.jsonc`, or Git history. Store AWS credentials in Cloudflare AI Gateway and configure only `CF_AI_GATEWAY_API_TOKEN` as a Wrangler secret for the Worker.

## Changes from upstream

This derivative adds the following features to upstream Cloudflare OS:

- The `aws-bedrock` AI provider
- Bedrock inference through the Cloudflare AI Gateway provider-native Converse API
- Incremental text and tool-call output through Amazon Bedrock ConverseStream
- Bedrock model selection in the UI
- JPEG, PNG, and WebP image input for image-capable Bedrock models
- A quick-model fallback for Bedrock-only deployments
- Validation that prevents direct Bedrock use without AI Gateway
- Tests for model resolution, tool calls, and attachment restrictions

It does not include unrelated custom changes to Access, observability, or other upstream behavior.

## Request flow

Bedrock requests follow this path:

```text
Cloudflare OS
  └─ cf-aig-authorization
      └─ Cloudflare AI Gateway provider-native Bedrock route
          └─ Request signed with AWS credentials stored in AI Gateway
              └─ Amazon Bedrock
```

The ConverseStream endpoint currently uses the Tokyo Bedrock Runtime route:

```text
https://gateway.ai.cloudflare.com/v1/<ACCOUNT_ID>/<GATEWAY_ID>/aws-bedrock/bedrock-runtime/ap-northeast-1/model/<MODEL_ID>/converse-stream
```

Model IDs include the AI Gateway provider prefix in the `aws-bedrock/...` format. The currently bundled suggested model is:

```text
aws-bedrock/jp.anthropic.claude-sonnet-4-5-20250929-v1:0
```

The bundled Claude Sonnet 4.5 model declares `input: ["text", "image"]`. Images are sent as provider-native Converse image blocks containing base64-encoded bytes. Image support is model-specific: a Bedrock model without `image` in its `input` metadata rejects new images, and images in existing conversations are omitted when replayed to that model.

Amazon Bedrock returns `application/vnd.amazon.eventstream`. The Worker validates and incrementally decodes AWS EventStream frames, then emits text and tool-call deltas without buffering the complete response. The non-streaming Converse adapter remains available as an implementation fallback, but partial stream failures are not retried automatically.

Accepted image formats are JPEG, PNG, and WebP. The browser reduces the longest edge to at most 1568 pixels, and the server enforces 1 MiB per file, at most 5 files per message, and 5 MiB total. PDF attachments remain unsupported for Bedrock.

## Development

Requirements:

- Node.js 24
- pnpm 11

Install dependencies:

```sh
pnpm install --frozen-lockfile
```

Start the local environment:

```sh
pnpm run-local
```

### Validation

Run the Bedrock-specific tests:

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

Run type checks, lint, and the complete build:

```sh
pnpm types:check
pnpm lint:check
pnpm build
```

## Deployment

Deploy through the companion `cloudflare-os-bedrock-starter` repository instead of deploying this repository directly. The starter pins a validated commit from this repository as a submodule.

See the starter README and its `docs/customization.md` for deployment settings and Bedrock configuration.

## Upstream and license

- Upstream: [cloudflare/cloudflare-os](https://github.com/cloudflare/cloudflare-os)
- Upstream base commit: `bf7f762d7fa73553284d731ab6a978d3ea17be24`
- License: [Apache License 2.0](LICENSE)

When updating from upstream, review the new upstream changes, reapply the Bedrock-specific changes, and run the complete test suite. Push the OS repository first, then update the submodule commit in the starter repository.

For the original Cloudflare OS features, architecture, and security model, see the [upstream README](https://github.com/cloudflare/cloudflare-os#readme).
