import { EventStreamCodec } from "@smithy/core/event-streams";
import { describe, expect, it, vi } from "vitest";
import { Type, type AssistantMessageEvent, type Model } from "@earendil-works/pi-ai";
import { streamBedrockConverse } from "../src/bedrock-converse.js";

const MODEL: Model<"bedrock-converse-stream"> = {
  id: "aws-bedrock/jp.anthropic.claude-sonnet-4-5-20250929-v1:0",
  name: "Claude Sonnet 4.5 (Amazon Bedrock, JP)",
  api: "bedrock-converse-stream",
  provider: "amazon-bedrock",
  baseUrl: "https://gateway.example/aws-bedrock/bedrock-runtime/ap-northeast-1",
  reasoning: true,
  input: ["text", "image"],
  cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75},
  contextWindow: 200000,
  maxTokens: 64000,
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const codec = new EventStreamCodec(
    input => decoder.decode(typeof input === "string" ? encoder.encode(input) : input),
    input => encoder.encode(input));

function eventFrame(
    eventType: string,
    payload: unknown,
    messageType = "event",
): Uint8Array {
  return codec.encode({
    headers: {
      ":message-type": { type: "string", value: messageType },
      ":event-type": { type: "string", value: eventType },
      ":content-type": { type: "string", value: "application/json" },
    },
    body: encoder.encode(JSON.stringify(payload)),
  });
}

function eventStreamResponse(frames: Uint8Array[]): Response {
  return new Response(new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(frame);
      controller.close();
    },
  }), {
    status: 200,
    headers: {
      "content-type": "application/vnd.amazon.eventstream",
      "cf-aig-log-id": "log-stream-123",
      "x-amzn-requestid": "aws-request-123",
    },
  });
}

async function collectEventTypes(
    stream: AsyncIterable<AssistantMessageEvent>,
): Promise<AssistantMessageEvent["type"][]> {
  const types: AssistantMessageEvent["type"][] = [];
  for await (const event of stream) types.push(event.type);
  return types;
}

describe("Bedrock ConverseStream response adapter", () => {
  it("emits text deltas before the upstream response body closes", async () => {
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        upstream = controller;
      },
    }), {
      headers: {"content-type": "application/vnd.amazon.eventstream"},
    });
    const stream = streamBedrockConverse(MODEL, {
      messages: [{role: "user", content: "stream", timestamp: 0}],
    }, {fetch: async () => response});
    const iterator = stream[Symbol.asyncIterator]();

    upstream.enqueue(eventFrame("messageStart", {role: "assistant"}));
    expect((await iterator.next()).value?.type).toBe("start");
    upstream.enqueue(eventFrame("contentBlockDelta", {
      contentBlockIndex: 0,
      delta: {text: "途中"},
    }));
    expect((await iterator.next()).value?.type).toBe("text_start");
    const delta = await iterator.next();
    expect(delta.value?.type).toBe("text_delta");
    expect(delta.value?.type === "text_delta" ? delta.value.delta : undefined).toBe("途中");

    let completed = false;
    void stream.result().then(() => {
      completed = true;
    });
    await Promise.resolve();
    expect(completed).toBe(false);

    upstream.enqueue(eventFrame("contentBlockStop", {contentBlockIndex: 0}));
    upstream.enqueue(eventFrame("messageStop", {stopReason: "end_turn"}));
    upstream.enqueue(eventFrame("metadata", {
      usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
    }));
    upstream.close();
    expect((await stream.result()).content).toEqual([{type: "text", text: "途中"}]);
  });

  it("streams text deltas, metadata, response headers, and a final message", async () => {
    const onResponse = vi.fn();
    const fetchStub = vi.fn<typeof fetch>(async () => eventStreamResponse([
      eventFrame("messageStart", {role: "assistant"}),
      eventFrame("contentBlockDelta", {contentBlockIndex: 0, delta: {text: "こん"}}),
      eventFrame("contentBlockDelta", {contentBlockIndex: 0, delta: {text: "にちは"}}),
      eventFrame("contentBlockStop", {contentBlockIndex: 0}),
      eventFrame("messageStop", {stopReason: "end_turn"}),
      eventFrame("metadata", {usage: {
        inputTokens: 22,
        outputTokens: 9,
        totalTokens: 31,
        cacheReadInputTokenCount: 2,
      }}),
    ]));

    const stream = streamBedrockConverse(MODEL, {
      messages: [{role: "user", content: "こんにちは", timestamp: 0}],
    }, {
      fetch: fetchStub,
      headers: {
        "cf-aig-authorization": "Bearer gateway-token",
        Authorization: "must-not-be-forwarded",
        "x-amz-test": "must-not-be-forwarded",
      },
      onResponse,
    });
    const eventTypesPromise = collectEventTypes(stream);
    const message = await stream.result();
    const eventTypes = await eventTypesPromise;

    expect(eventTypes).toEqual([
      "start", "text_start", "text_delta", "text_delta", "text_end", "done",
    ]);
    expect(message.stopReason).toBe("stop");
    expect(message.rawStopReason).toBe("end_turn");
    expect(message.content).toEqual([{type: "text", text: "こんにちは"}]);
    expect(message.usage).toMatchObject({
      input: 22,
      output: 9,
      cacheRead: 2,
      totalTokens: 31,
    });
    expect(message.usage.cost.total).toBeGreaterThan(0);

    const [url, init] = fetchStub.mock.calls[0];
    expect(url).toBe(
        "https://gateway.example/aws-bedrock/bedrock-runtime/ap-northeast-1/model/" +
        "jp.anthropic.claude-sonnet-4-5-20250929-v1:0/converse-stream");
    const headers = new Headers(init?.headers);
    expect(headers.get("cf-aig-authorization")).toBe("Bearer gateway-token");
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("x-amz-test")).toBeNull();
    expect(onResponse).toHaveBeenCalledWith({
      status: 200,
      headers: expect.objectContaining({
        "cf-aig-log-id": "log-stream-123",
        "x-amzn-requestid": "aws-request-123",
      }),
    }, MODEL);
  });

  it("buffers fragmented tool arguments until contentBlockStop", async () => {
    const stream = streamBedrockConverse(MODEL, {
      messages: [{role: "user", content: "Use the calculator", timestamp: 0}],
    }, {
      fetch: async () => eventStreamResponse([
        eventFrame("messageStart", {role: "assistant"}),
        eventFrame("contentBlockStart", {
          contentBlockIndex: 0,
          start: {toolUse: {
            toolUseId: "tooluse_123",
            name: "calculator",
            type: "tool_use",
          }},
        }),
        eventFrame("contentBlockDelta", {
          contentBlockIndex: 0, delta: {toolUse: {input: ""}},
        }),
        eventFrame("contentBlockDelta", {
          contentBlockIndex: 0, delta: {toolUse: {input: "{\"a"}},
        }),
        eventFrame("contentBlockDelta", {
          contentBlockIndex: 0, delta: {toolUse: {input: "\":123,\"b\":456}"}},
        }),
        eventFrame("contentBlockStop", {contentBlockIndex: 0}),
        eventFrame("messageStop", {stopReason: "tool_use"}),
        eventFrame("metadata", {usage: {inputTokens: 10, outputTokens: 5, totalTokens: 15}}),
      ]),
    });
    const eventTypesPromise = collectEventTypes(stream);
    const message = await stream.result();
    const eventTypes = await eventTypesPromise;

    expect(eventTypes).toEqual([
      "start", "toolcall_start", "toolcall_delta", "toolcall_delta",
      "toolcall_delta", "toolcall_end", "done",
    ]);
    expect(message.stopReason).toBe("toolUse");
    expect(message.content).toEqual([{
      type: "toolCall",
      id: "tooluse_123",
      name: "calculator",
      arguments: {a: 123, b: 456},
    }]);
  });

  it("sends toolResult history and streams the continued final answer", async () => {
    const fetchStub = vi.fn<typeof fetch>(async () => eventStreamResponse([
      eventFrame("messageStart", {role: "assistant"}),
      eventFrame("contentBlockDelta", {
        contentBlockIndex: 0,
        delta: {text: "答えは579です。"},
      }),
      eventFrame("contentBlockStop", {contentBlockIndex: 0}),
      eventFrame("messageStop", {stopReason: "end_turn"}),
      eventFrame("metadata", {usage: {inputTokens: 30, outputTokens: 8, totalTokens: 38}}),
    ]));

    const stream = streamBedrockConverse(MODEL, {
      messages: [
        {role: "user", content: "123と456を足してください", timestamp: 0},
        {
          role: "assistant",
          content: [{
            type: "toolCall",
            id: "tooluse_123",
            name: "calculator",
            arguments: {a: 123, b: 456},
          }],
          api: MODEL.api,
          provider: MODEL.provider,
          model: MODEL.id,
          usage: {
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 15,
            cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
          },
          stopReason: "toolUse",
          timestamp: 1,
        },
        {
          role: "toolResult",
          toolCallId: "tooluse_123",
          toolName: "calculator",
          content: [{type: "text", text: "579"}],
          isError: false,
          timestamp: 2,
        },
      ],
      tools: [{
        name: "calculator",
        description: "Add two integers",
        parameters: Type.Object({a: Type.Integer(), b: Type.Integer()}),
      }],
    }, {fetch: fetchStub});

    const message = await stream.result();
    expect(message.content).toEqual([{type: "text", text: "答えは579です。"}]);
    const request = JSON.parse(String(fetchStub.mock.calls[0][1]?.body));
    expect(request.messages.slice(-2)).toEqual([
      {
        role: "assistant",
        content: [{toolUse: {
          toolUseId: "tooluse_123",
          name: "calculator",
          input: {a: 123, b: 456},
        }}],
      },
      {
        role: "user",
        content: [{toolResult: {
          toolUseId: "tooluse_123",
          content: [{text: "579"}],
          status: "success",
        }}],
      },
    ]);
  });

  it("surfaces EventStream exceptions without leaking request content", async () => {
    const stream = streamBedrockConverse(MODEL, {
      messages: [{role: "user", content: "private prompt", timestamp: 0}],
    }, {
      fetch: async () => eventStreamResponse([
        eventFrame("validationException", {message: "Invalid request"}),
      ]),
    });
    const message = await stream.result();
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("validationException: Invalid request");
    expect(message.errorMessage).not.toContain("private prompt");
  });

  it("rejects non-EventStream success responses and bounds HTTP errors", async () => {
    const wrongType = streamBedrockConverse(MODEL, {
      messages: [{role: "user", content: "hello", timestamp: 0}],
    }, {
      fetch: async () => Response.json({output: {}}),
    });
    expect((await wrongType.result()).errorMessage).toContain("unexpected content type");

    const httpError = streamBedrockConverse(MODEL, {
      messages: [{role: "user", content: "private prompt", timestamp: 0}],
    }, {
      fetch: async () => new Response("x".repeat(5000), {status: 400}),
    });
    const errorMessage = (await httpError.result()).errorMessage;
    expect(errorMessage).toContain("status 400");
    expect(errorMessage?.length).toBeLessThan(4200);
    expect(errorMessage).not.toContain("private prompt");
  });

  it("marks an aborted request as aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const stream = streamBedrockConverse(MODEL, {
      messages: [{role: "user", content: "hello", timestamp: 0}],
    }, {
      signal: controller.signal,
      fetch: async (_input, init) => {
        init?.signal?.throwIfAborted();
        return eventStreamResponse([]);
      },
    });
    expect((await stream.result()).stopReason).toBe("aborted");
  });
});
