import {
  calculateCost,
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type Model,
  type ProviderHeaders,
  type SimpleStreamOptions,
  type StopReason,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { transformMessages } from "@earendil-works/pi-ai/api/transform-messages";
import {
  decodeAwsEventStream,
  decodeEventStreamJson,
  eventStreamStringHeader,
} from "./aws-eventstream.js";

type JsonRecord = Record<string, unknown>;
type BedrockImageFormat = "jpeg" | "png" | "webp" | "gif";
type BedrockImageBlock = {
  image: { format: BedrockImageFormat; source: { bytes: string } };
};
type BedrockContentBlock =
  | { text: string }
  | BedrockImageBlock
  | { toolUse: { toolUseId: string; name: string; input: Record<string, unknown> } }
  | { toolResult: {
      toolUseId: string;
      content: ({ text: string } | {
        image: { format: BedrockImageFormat; source: { bytes: string } };
      })[];
      status: "success" | "error";
    } };
type BedrockMessage = { role: "user" | "assistant"; content: BedrockContentBlock[] };
type BedrockConverseRequest = {
  messages: BedrockMessage[];
  system?: { text: string }[];
  inferenceConfig?: { maxTokens?: number; temperature?: number };
  toolConfig?: {
    tools: {
      toolSpec: {
        name: string;
        description: string;
        inputSchema: { json: unknown };
      };
    }[];
  };
};

const EMPTY_TEXT_PLACEHOLDER = "<empty>";
const MAX_ERROR_MESSAGE_LENGTH = 4096;
const BEDROCK_MODEL_PREFIX = "aws-bedrock/";

const isRecord = (value: unknown): value is JsonRecord =>
    typeof value === "object" && value !== null && !Array.isArray(value);

function nonBlankText(text: string): string | undefined {
  return text.trim() === "" ? undefined : text;
}

function normalizeToolCallId(id: string): string {
  const normalized = id.replace(/[^a-zA-Z0-9_-]/g, "_");
  return normalized.slice(0, 64) || "tool_call";
}

function normalizeBedrockModelId(modelId: string): string {
  const result = modelId.startsWith(BEDROCK_MODEL_PREFIX)
    ? modelId.slice(BEDROCK_MODEL_PREFIX.length)
    : modelId;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(result)) {
    throw new Error("The Amazon Bedrock model ID is not valid for a provider-native request.");
  }
  return result;
}

function decodeBase64(value: string): Uint8Array {
  if (value.length === 0 || value.length % 4 !== 0 ||
      !/^[a-zA-Z0-9+/]*={0,2}$/.test(value)) {
    throw new Error("The attached image contains invalid Base64 data.");
  }
  try {
    const decoded = atob(value);
    return Uint8Array.from(decoded, character => character.charCodeAt(0));
  } catch {
    throw new Error("The attached image contains invalid Base64 data.");
  }
}

function hasImageSignature(bytes: Uint8Array, format: BedrockImageFormat): boolean {
  switch (format) {
    case "jpeg":
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "png":
      return bytes.length >= 8 &&
          [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
              .every((value, index) => bytes[index] === value);
    case "webp":
      return bytes.length >= 12 &&
          String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
          String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
    case "gif": {
      if (bytes.length < 6) return false;
      const signature = String.fromCharCode(...bytes.slice(0, 6));
      return signature === "GIF87a" || signature === "GIF89a";
    }
  }
}

function imageFormat(mimeType: string, data: string): BedrockImageFormat {
  const normalizedMimeType = mimeType.toLowerCase() === "image/jpg"
    ? "image/jpeg"
    : mimeType.toLowerCase();
  const formatByMimeType: Record<string, BedrockImageFormat> = {
    "image/jpeg": "jpeg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
  };
  const format = formatByMimeType[normalizedMimeType];
  if (!format) {
    throw new Error(`Amazon Bedrock does not support image type "${mimeType}".`);
  }
  if (!hasImageSignature(decodeBase64(data), format)) {
    throw new Error(`The attached image data does not match its ${normalizedMimeType} type.`);
  }
  return format;
}

function imageBlock(mimeType: string, data: string): BedrockImageBlock {
  return { image: { format: imageFormat(mimeType, data), source: { bytes: data } } };
}

function toolResultContent(content: ({ type: "text"; text: string } | {
  type: "image";
  data: string;
  mimeType: string;
})[]): ({ text: string } | {
  image: { format: BedrockImageFormat; source: { bytes: string } };
})[] {
  const result: ({ text: string } | BedrockImageBlock)[] = [];
  for (const part of content) {
    if (part.type === "image") result.push(imageBlock(part.mimeType, part.data));
    else {
      const text = nonBlankText(part.text);
      if (text) result.push({ text });
    }
  }
  return result.length > 0 ? result : [{ text: EMPTY_TEXT_PLACEHOLDER }];
}

function convertMessages(context: Context, model: Model<"bedrock-converse-stream">)
    : BedrockMessage[] {
  const messages = transformMessages(context.messages, model, id => normalizeToolCallId(id));
  const result: BedrockMessage[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === "user") {
      const content: BedrockContentBlock[] = [];
      if (typeof message.content === "string") {
        content.push({ text: nonBlankText(message.content) ?? EMPTY_TEXT_PLACEHOLDER });
      } else {
        for (const part of message.content) {
          if (part.type === "image") content.push(imageBlock(part.mimeType, part.data));
          else {
            const text = nonBlankText(part.text);
            if (text) content.push({ text });
          }
        }
        if (content.length === 0) content.push({ text: EMPTY_TEXT_PLACEHOLDER });
      }
      result.push({ role: "user", content });
      continue;
    }
    if (message.role === "assistant") {
      const content: BedrockContentBlock[] = [];
      for (const part of message.content) {
        if (part.type === "text" || part.type === "thinking") {
          const text = nonBlankText(part.type === "text" ? part.text : part.thinking);
          if (text) content.push({ text });
        } else {
          content.push({
            toolUse: {
              toolUseId: normalizeToolCallId(part.id),
              name: part.name,
              input: part.arguments,
            },
          });
        }
      }
      if (content.length > 0) result.push({ role: "assistant", content });
      continue;
    }

    const content: BedrockContentBlock[] = [];
    let cursor = index;
    while (cursor < messages.length && messages[cursor].role === "toolResult") {
      const toolResult = messages[cursor];
      if (toolResult.role !== "toolResult") break;
      content.push({
        toolResult: {
          toolUseId: normalizeToolCallId(toolResult.toolCallId),
          content: toolResultContent(toolResult.content),
          status: toolResult.isError ? "error" : "success",
        },
      });
      cursor++;
    }
    result.push({ role: "user", content });
    index = cursor - 1;
  }
  return result;
}

/** Convert pi-ai context into the provider-native Amazon Bedrock Converse request shape. */
export function buildBedrockConverseRequest(
    context: Context,
    model: Model<"bedrock-converse-stream">,
    options: SimpleStreamOptions = {},
): BedrockConverseRequest {
  const inferenceConfig = {
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
  };
  return {
    messages: convertMessages(context, model),
    ...(context.systemPrompt ? { system: [{ text: context.systemPrompt }] } : {}),
    ...(Object.keys(inferenceConfig).length > 0 ? { inferenceConfig } : {}),
    ...(context.tools?.length ? {
      toolConfig: {
        tools: context.tools.map(tool => ({
          toolSpec: {
            name: tool.name,
            description: tool.description,
            inputSchema: { json: tool.parameters },
          },
        })),
      },
    } : {}),
  };
}

function numberField(record: JsonRecord | undefined, ...names: string[]): number {
  if (!record) return 0;
  for (const name of names) {
    const value = record[name];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return 0;
}

function stopReason(reason: unknown):
    { reason: Extract<StopReason, "stop" | "length" | "toolUse"> } |
    { reason: "error"; error: string } {
  switch (reason) {
    case "end_turn":
    case "stop_sequence": return { reason: "stop" };
    case "max_tokens":
    case "model_context_window_exceeded": return { reason: "length" };
    case "tool_use": return { reason: "toolUse" };
    default: return {
      reason: "error",
      error: typeof reason === "string"
        ? `Amazon Bedrock stopped with reason "${reason}".`
        : "Amazon Bedrock returned no stop reason.",
    };
  }
}

function responseErrorMessage(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  if (typeof body.message === "string") return body.message;
  if (isRecord(body.error) && typeof body.error.message === "string") return body.error.message;
  if (Array.isArray(body.error)) {
    const messages = body.error.flatMap(item =>
      isRecord(item) && typeof item.message === "string" ? [item.message] : []);
    if (messages.length > 0) return messages.join("; ");
  }
  return undefined;
}

async function parseResponse(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    if (response.ok) throw new Error("Amazon Bedrock returned malformed JSON.");
    return undefined;
  }
}

function requestHeaders(headers: ProviderHeaders | undefined): Headers {
  const result = new Headers({ "Content-Type": "application/json" });
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lowerName = name.toLowerCase();
    if (value !== null && lowerName !== "content-type" && lowerName !== "authorization" &&
        lowerName !== "host" && !lowerName.startsWith("x-amz-")) {
      result.set(name, value);
    }
  }
  return result;
}

function providerHeaders(response: Response): Record<string, string> {
  return Object.fromEntries(response.headers.entries());
}

/**
 * Retained non-streaming implementation. This is an independent safe fallback for requests that
 * have not started; it must never be retried automatically after a stream has emitted output.
 */
export const completeBedrockConverse = (
    model: Model<"bedrock-converse-stream">,
    context: Context,
    options: SimpleStreamOptions = {},
) => {
  const stream = createAssistantMessageEventStream();
  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };

  void (async () => {
    try {
      stream.push({ type: "start", partial: output });
      const modelId = normalizeBedrockModelId(model.id);
      let payload: unknown = buildBedrockConverseRequest(context, model, options);
      payload = await options.onPayload?.(payload, model) ?? payload;
      const fetchImpl = options.fetch ?? globalThis.fetch;
      const response = await fetchImpl(
          `${model.baseUrl.replace(/\/$/, "")}/model/${modelId}/converse`, {
            method: "POST",
            headers: requestHeaders(options.headers),
            body: JSON.stringify(payload),
            signal: options.signal,
          });
      await options.onResponse?.({ status: response.status, headers: providerHeaders(response) }, model);
      const body = await parseResponse(response);
      if (!response.ok) {
        const detail = responseErrorMessage(body);
        throw new Error(
            `Amazon Bedrock request failed with status ${response.status}` +
            (detail ? `: ${detail.slice(0, MAX_ERROR_MESSAGE_LENGTH)}` : "."));
      }
      if (!isRecord(body) || !isRecord(body.output) || !isRecord(body.output.message) ||
          !Array.isArray(body.output.message.content)) {
        throw new Error("Amazon Bedrock returned a malformed Converse response.");
      }

      for (const rawBlock of body.output.message.content) {
        if (!isRecord(rawBlock)) continue;
        if (typeof rawBlock.text === "string") {
          const block = { type: "text" as const, text: rawBlock.text };
          const contentIndex = output.content.length;
          output.content.push(block);
          stream.push({ type: "text_start", contentIndex, partial: output });
          stream.push({
            type: "text_delta", contentIndex, delta: rawBlock.text, partial: output,
          });
          stream.push({
            type: "text_end", contentIndex, content: rawBlock.text, partial: output,
          });
        } else if (isRecord(rawBlock.toolUse) &&
            typeof rawBlock.toolUse.toolUseId === "string" &&
            typeof rawBlock.toolUse.name === "string") {
          const input = isRecord(rawBlock.toolUse.input) ? rawBlock.toolUse.input : {};
          const block: ToolCall = {
            type: "toolCall",
            id: rawBlock.toolUse.toolUseId,
            name: rawBlock.toolUse.name,
            arguments: input,
          };
          const contentIndex = output.content.length;
          output.content.push(block);
          stream.push({ type: "toolcall_start", contentIndex, partial: output });
          stream.push({
            type: "toolcall_delta", contentIndex, delta: JSON.stringify(input), partial: output,
          });
          stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
        }
      }

      const usage = isRecord(body.usage) ? body.usage : undefined;
      output.usage.input = numberField(usage, "inputTokens");
      output.usage.output = numberField(usage, "outputTokens");
      output.usage.cacheRead = numberField(
          usage, "cacheReadInputTokens", "cacheReadInputTokenCount");
      output.usage.cacheWrite = numberField(
          usage, "cacheWriteInputTokens", "cacheWriteInputTokenCount");
      output.usage.totalTokens = numberField(usage, "totalTokens") ||
          output.usage.input + output.usage.output;
      output.usage.cost = calculateCost(model, output.usage);

      output.rawStopReason = typeof body.stopReason === "string" ? body.stopReason : undefined;
      const mappedStop = stopReason(body.stopReason);
      if (mappedStop.reason === "error") throw new Error(mappedStop.error);
      output.stopReason = mappedStop.reason;
      stream.push({ type: "done", reason: output.stopReason, message: output });
      stream.end();
    } catch (error) {
      output.stopReason = options.signal?.aborted ? "aborted" : "error";
      output.errorMessage = error instanceof Error ? error.message : String(error);
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
};

type StreamBlockState =
  | { kind: "text"; contentIndex: number }
  | { kind: "tool"; contentIndex: number; partialJson: string };

function createOutput(model: Model<"bedrock-converse-stream">): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

async function boundedErrorText(response: Response): Promise<string | undefined> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let result = "";
  let byteCount = 0;
  try {
    while (byteCount <= MAX_ERROR_MESSAGE_LENGTH) {
      const next = await reader.read();
      if (next.done) break;
      const remaining = MAX_ERROR_MESSAGE_LENGTH + 1 - byteCount;
      const chunk = next.value.subarray(0, remaining);
      byteCount += chunk.byteLength;
      result += decoder.decode(chunk, { stream: true });
      if (chunk.byteLength < next.value.byteLength ||
          byteCount > MAX_ERROR_MESSAGE_LENGTH) {
        await reader.cancel();
        break;
      }
    }
    result += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return result.slice(0, MAX_ERROR_MESSAGE_LENGTH) || undefined;
}

function contentBlockIndex(payload: JsonRecord): number {
  const index = payload.contentBlockIndex;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
    throw new Error("Amazon Bedrock returned an invalid contentBlockIndex.");
  }
  return index;
}

function streamError(eventType: string | undefined, payload: unknown): Error {
  const detail = responseErrorMessage(payload);
  const type = eventType || "unknown";
  return new Error(
      `Amazon Bedrock stream failed with ${type}` +
      (detail ? `: ${detail.slice(0, MAX_ERROR_MESSAGE_LENGTH)}` : "."));
}

/**
 * Call Amazon Bedrock ConverseStream through Cloudflare AI Gateway and translate AWS EventStream
 * messages into pi-ai's AssistantMessageEventStream without buffering the model response.
 */
export const streamBedrockConverse = (
    model: Model<"bedrock-converse-stream">,
    context: Context,
    options: SimpleStreamOptions = {},
) => {
  const stream = createAssistantMessageEventStream();
  const output = createOutput(model);

  void (async () => {
    let responseBody: ReadableStream<Uint8Array> | undefined;
    try {
      const modelId = normalizeBedrockModelId(model.id);
      let payload: unknown = buildBedrockConverseRequest(context, model, options);
      payload = await options.onPayload?.(payload, model) ?? payload;
      const fetchImpl = options.fetch ?? globalThis.fetch;
      const response = await fetchImpl(
          `${model.baseUrl.replace(/\/$/, "")}/model/${modelId}/converse-stream`, {
            method: "POST",
            headers: requestHeaders(options.headers),
            body: JSON.stringify(payload),
            signal: options.signal,
          });

      await options.onResponse?.(
          { status: response.status, headers: providerHeaders(response) }, model);
      if (!response.ok) {
        const detail = await boundedErrorText(response);
        throw new Error(
            `Amazon Bedrock request failed with status ${response.status}` +
            (detail ? `: ${detail}` : "."));
      }

      const contentType = response.headers.get("content-type")?.toLowerCase();
      if (!contentType?.startsWith("application/vnd.amazon.eventstream")) {
        throw new Error(
            `Amazon Bedrock returned unexpected content type "${contentType ?? "<missing>"}".`);
      }
      if (!response.body) {
        throw new Error("Amazon Bedrock returned an empty ConverseStream response body.");
      }
      responseBody = response.body;

      const blocks = new Map<number, StreamBlockState>();
      let messageStarted = false;
      let messageStopped = false;

      for await (const message of decodeAwsEventStream(response.body)) {
        const messageType = eventStreamStringHeader(message, ":message-type");
        const eventType = eventStreamStringHeader(message, ":event-type") ??
            eventStreamStringHeader(message, ":exception-type");
        const eventPayload = decodeEventStreamJson(message);

        if (messageType === "exception" || messageType === "error" ||
            eventType?.toLowerCase().endsWith("exception")) {
          throw streamError(eventType, eventPayload);
        }
        if (messageType !== "event" || !eventType || !isRecord(eventPayload)) {
          throw new Error("Amazon Bedrock returned a malformed AWS EventStream event.");
        }

        switch (eventType) {
          case "messageStart": {
            if (messageStarted || eventPayload.role !== "assistant") {
              throw new Error("Amazon Bedrock returned an invalid messageStart event.");
            }
            messageStarted = true;
            stream.push({ type: "start", partial: output });
            break;
          }

          case "contentBlockStart": {
            if (!messageStarted || messageStopped) {
              throw new Error("Amazon Bedrock returned content before a valid messageStart.");
            }
            const bedrockIndex = contentBlockIndex(eventPayload);
            if (blocks.has(bedrockIndex) || !isRecord(eventPayload.start) ||
                !isRecord(eventPayload.start.toolUse) ||
                typeof eventPayload.start.toolUse.toolUseId !== "string" ||
                typeof eventPayload.start.toolUse.name !== "string") {
              throw new Error("Amazon Bedrock returned an invalid contentBlockStart event.");
            }
            const block: ToolCall = {
              type: "toolCall",
              id: eventPayload.start.toolUse.toolUseId,
              name: eventPayload.start.toolUse.name,
              arguments: {},
            };
            const contentIndex = output.content.length;
            output.content.push(block);
            blocks.set(bedrockIndex, { kind: "tool", contentIndex, partialJson: "" });
            stream.push({ type: "toolcall_start", contentIndex, partial: output });
            break;
          }

          case "contentBlockDelta": {
            if (!messageStarted || messageStopped || !isRecord(eventPayload.delta)) {
              throw new Error("Amazon Bedrock returned an invalid contentBlockDelta event.");
            }
            const bedrockIndex = contentBlockIndex(eventPayload);
            if (typeof eventPayload.delta.text === "string") {
              let state = blocks.get(bedrockIndex);
              if (!state) {
                const contentIndex = output.content.length;
                output.content.push({ type: "text", text: "" });
                state = { kind: "text", contentIndex };
                blocks.set(bedrockIndex, state);
                stream.push({ type: "text_start", contentIndex, partial: output });
              }
              const block = output.content[state.contentIndex];
              if (state.kind !== "text" || block?.type !== "text") {
                throw new Error("Amazon Bedrock mixed incompatible content block delta types.");
              }
              block.text += eventPayload.delta.text;
              stream.push({
                type: "text_delta",
                contentIndex: state.contentIndex,
                delta: eventPayload.delta.text,
                partial: output,
              });
            } else if (isRecord(eventPayload.delta.toolUse) &&
                typeof eventPayload.delta.toolUse.input === "string") {
              const state = blocks.get(bedrockIndex);
              if (!state || state.kind !== "tool") {
                throw new Error("Amazon Bedrock returned a tool delta without a tool start.");
              }
              state.partialJson += eventPayload.delta.toolUse.input;
              stream.push({
                type: "toolcall_delta",
                contentIndex: state.contentIndex,
                delta: eventPayload.delta.toolUse.input,
                partial: output,
              });
            } else {
              throw new Error("Amazon Bedrock returned an unsupported content block delta.");
            }
            break;
          }

          case "contentBlockStop": {
            if (!messageStarted || messageStopped) {
              throw new Error("Amazon Bedrock returned an invalid contentBlockStop event.");
            }
            const bedrockIndex = contentBlockIndex(eventPayload);
            const state = blocks.get(bedrockIndex);
            if (!state) {
              throw new Error("Amazon Bedrock stopped an unknown content block.");
            }
            const block = output.content[state.contentIndex];
            if (state.kind === "text" && block?.type === "text") {
              stream.push({
                type: "text_end",
                contentIndex: state.contentIndex,
                content: block.text,
                partial: output,
              });
            } else if (state.kind === "tool" && block?.type === "toolCall") {
              let args: unknown;
              try {
                args = JSON.parse(state.partialJson || "{}");
              } catch {
                throw new Error("Amazon Bedrock returned malformed JSON tool arguments.");
              }
              if (!isRecord(args)) {
                throw new Error("Amazon Bedrock tool arguments must be a JSON object.");
              }
              block.arguments = args;
              stream.push({
                type: "toolcall_end",
                contentIndex: state.contentIndex,
                toolCall: block,
                partial: output,
              });
            } else {
              throw new Error("Amazon Bedrock returned an inconsistent content block.");
            }
            blocks.delete(bedrockIndex);
            break;
          }

          case "messageStop": {
            if (!messageStarted || messageStopped || blocks.size !== 0) {
              throw new Error("Amazon Bedrock returned an invalid messageStop event.");
            }
            output.rawStopReason =
                typeof eventPayload.stopReason === "string" ? eventPayload.stopReason : undefined;
            const mappedStop = stopReason(eventPayload.stopReason);
            if (mappedStop.reason === "error") throw new Error(mappedStop.error);
            output.stopReason = mappedStop.reason;
            messageStopped = true;
            break;
          }

          case "metadata": {
            if (!messageStopped) {
              throw new Error("Amazon Bedrock returned metadata before messageStop.");
            }
            const usage = isRecord(eventPayload.usage) ? eventPayload.usage : undefined;
            output.usage.input = numberField(usage, "inputTokens");
            output.usage.output = numberField(usage, "outputTokens");
            output.usage.cacheRead = numberField(
                usage, "cacheReadInputTokens", "cacheReadInputTokenCount");
            output.usage.cacheWrite = numberField(
                usage, "cacheWriteInputTokens", "cacheWriteInputTokenCount");
            output.usage.totalTokens = numberField(usage, "totalTokens") ||
                output.usage.input + output.usage.output;
            output.usage.cost = calculateCost(model, output.usage);
            break;
          }

          default:
            // Unknown non-error events are ignored for forward compatibility.
            break;
        }
      }

      if (!messageStarted || !messageStopped || output.stopReason === "pending") {
        throw new Error("Amazon Bedrock ConverseStream ended without a complete response.");
      }
      if (output.stopReason === "error" || output.stopReason === "aborted") {
        throw new Error(output.errorMessage || "Amazon Bedrock ConverseStream failed.");
      }
      stream.push({ type: "done", reason: output.stopReason, message: output });
      stream.end();
    } catch (error) {
      if (options.signal?.aborted && responseBody) {
        try {
          await responseBody.cancel();
        } catch {
          // The decoder may already have cancelled or locked the body.
        }
      }
      output.stopReason = options.signal?.aborted ? "aborted" : "error";
      output.errorMessage = error instanceof Error ? error.message : String(error);
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
};
