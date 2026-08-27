import { describe, expect, it, vi } from "vitest";
import { Type, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import {
  buildBedrockConverseRequest,
  completeBedrockConverse,
} from "../src/bedrock-converse.js";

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

const ZERO_USAGE: AssistantMessage["usage"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
};

describe("Bedrock Converse request conversion", () => {
  it("converts system, text, images, tools, tool calls, and tool results", () => {
    const request = buildBedrockConverseRequest({
      systemPrompt: "Follow the instructions.",
      messages: [
        {
          role: "user",
          content: [
            {type: "text", text: "Read this image."},
            {type: "image", mimeType: "image/png", data: "iVBORw0KGgo="},
          ],
          timestamp: 1,
        },
        {
          role: "assistant",
          content: [{
            type: "toolCall",
            id: "call|with invalid characters",
            name: "save_result",
            arguments: {value: "label"},
          }],
          api: MODEL.api,
          provider: MODEL.provider,
          model: MODEL.id,
          usage: ZERO_USAGE,
          stopReason: "toolUse",
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolCallId: "call|with invalid characters",
          toolName: "save_result",
          content: [{type: "text", text: "saved"}],
          isError: false,
          timestamp: 3,
        },
      ],
      tools: [{
        name: "save_result",
        description: "Save the result",
        parameters: Type.Object({value: Type.String()}),
      }],
    }, MODEL, {maxTokens: 256, temperature: 0.2});

    expect(request).toEqual({
      system: [{text: "Follow the instructions."}],
      messages: [
        {
          role: "user",
          content: [
            {text: "Read this image."},
            {image: {format: "png", source: {bytes: "iVBORw0KGgo="}}},
          ],
        },
        {
          role: "assistant",
          content: [{
            toolUse: {
              toolUseId: "call_with_invalid_characters",
              name: "save_result",
              input: {value: "label"},
            },
          }],
        },
        {
          role: "user",
          content: [{
            toolResult: {
              toolUseId: "call_with_invalid_characters",
              content: [{text: "saved"}],
              status: "success",
            },
          }],
        },
      ],
      inferenceConfig: {maxTokens: 256, temperature: 0.2},
      toolConfig: {tools: [{
        toolSpec: {
          name: "save_result",
          description: "Save the result",
          inputSchema: {json: {
            type: "object",
            properties: {value: {type: "string"}},
            required: ["value"],
          }},
        },
      }]},
    });
  });

  it.each([
    ["image/jpg", "/9j/AA==", "jpeg"],
    ["image/jpeg", "/9j/AA==", "jpeg"],
    ["image/png", "iVBORw0KGgo=", "png"],
    ["image/webp", "UklGRjAwMDBXRUJQ", "webp"],
    ["image/gif", "R0lGODlh", "gif"],
  ])("accepts %s when its signature matches", (mimeType, data, format) => {
    const request = buildBedrockConverseRequest({
      messages: [{
        role: "user",
        content: [{type: "image", mimeType, data}],
        timestamp: 0,
      }],
    }, MODEL);
    expect(request.messages[0].content).toEqual([{
      image: {format, source: {bytes: data}},
    }]);
  });

  it("rejects invalid Base64, unsupported MIME types, and mismatched signatures", () => {
    const build = (mimeType: string, data: string) => () => buildBedrockConverseRequest({
      messages: [{
        role: "user",
        content: [{type: "image", mimeType, data}],
        timestamp: 0,
      }],
    }, MODEL);

    expect(build("image/png", "not-base64")).toThrow("invalid Base64");
    expect(build("image/svg+xml", "PHN2Zz4=")).toThrow("does not support image type");
    expect(build("image/jpeg", "iVBORw0KGgo=")).toThrow("does not match");
  });

  it("omits historical images for a text-only Bedrock model", () => {
    const request = buildBedrockConverseRequest({
      messages: [{
        role: "user",
        content: [{type: "image", mimeType: "image/png", data: "iVBORw0KGgo="}],
        timestamp: 0,
      }],
    }, {...MODEL, input: ["text"]});
    expect(request.messages[0].content).toEqual([{
      text: "(image omitted: model does not support images)",
    }]);
  });
});

describe("Bedrock Converse response adapter", () => {
  it("maps text, token usage, cost, stop reason, and response metadata", async () => {
    const onResponse = vi.fn();
    const fetchStub = vi.fn<typeof fetch>(async () => Response.json({
      output: {message: {role: "assistant", content: [{text: "こんにちは！"}]}},
      stopReason: "end_turn",
      usage: {
        inputTokens: 22,
        outputTokens: 9,
        totalTokens: 31,
        cacheReadInputTokenCount: 2,
      },
    }, {headers: {"cf-aig-log-id": "log-123"}}));

    const stream = completeBedrockConverse(MODEL, {
      messages: [{role: "user", content: "こんにちは", timestamp: 0}],
    }, {
      fetch: fetchStub,
      headers: {
        "cf-aig-authorization": "Bearer gateway-token",
        Authorization: null,
      },
      onResponse,
    });
    const message = await stream.result();

    expect(message.stopReason).toBe("stop");
    expect(message.rawStopReason).toBe("end_turn");
    expect(message.content).toEqual([{type: "text", text: "こんにちは！"}]);
    expect(message.usage).toMatchObject({
      input: 22,
      output: 9,
      cacheRead: 2,
      totalTokens: 31,
    });
    expect(message.usage.cost.total).toBeGreaterThan(0);
    expect(fetchStub).toHaveBeenCalledOnce();
    const [url, init] = fetchStub.mock.calls[0];
    expect(url).toBe(
        "https://gateway.example/aws-bedrock/bedrock-runtime/ap-northeast-1/model/" +
        "jp.anthropic.claude-sonnet-4-5-20250929-v1:0/converse");
    expect(new Headers(init?.headers).get("cf-aig-authorization"))
        .toBe("Bearer gateway-token");
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    expect(onResponse).toHaveBeenCalledWith({
      status: 200,
      headers: expect.objectContaining({"cf-aig-log-id": "log-123"}),
    }, MODEL);
  });

  it("maps tool_use responses to pi-ai tool calls", async () => {
    const stream = completeBedrockConverse(MODEL, {
      messages: [{role: "user", content: "Use the calculator", timestamp: 0}],
    }, {
      fetch: async () => Response.json({
        output: {message: {role: "assistant", content: [{toolUse: {
          toolUseId: "tooluse_123",
          name: "calculator",
          input: {a: 123, b: 456},
          type: "tool_use",
        }}]}},
        stopReason: "tool_use",
        usage: {inputTokens: 10, outputTokens: 5, totalTokens: 15},
      }),
    });
    const message = await stream.result();
    expect(message.stopReason).toBe("toolUse");
    expect(message.content).toEqual([{
      type: "toolCall",
      id: "tooluse_123",
      name: "calculator",
      arguments: {a: 123, b: 456},
    }]);
  });

  it.each([
    ["max_tokens", "length"],
    ["model_context_window_exceeded", "length"],
    ["stop_sequence", "stop"],
  ] as const)("maps %s to %s", async (rawReason, expected) => {
    const stream = completeBedrockConverse(MODEL, {
      messages: [{role: "user", content: "hello", timestamp: 0}],
    }, {
      fetch: async () => Response.json({
        output: {message: {role: "assistant", content: [{text: "result"}]}},
        stopReason: rawReason,
        usage: {},
      }),
    });
    expect((await stream.result()).stopReason).toBe(expected);
  });

  it("surfaces bounded provider errors without request content", async () => {
    const stream = completeBedrockConverse(MODEL, {
      messages: [{role: "user", content: "private prompt", timestamp: 0}],
    }, {
      fetch: async () => Response.json({message: "Validation failed"}, {status: 400}),
    });
    const message = await stream.result();
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toBe(
        "Amazon Bedrock request failed with status 400: Validation failed");
    expect(message.errorMessage).not.toContain("private prompt");
  });

  it("marks an aborted request as aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const stream = completeBedrockConverse(MODEL, {
      messages: [{role: "user", content: "hello", timestamp: 0}],
    }, {
      signal: controller.signal,
      fetch: async (_input, init) => {
        init?.signal?.throwIfAborted();
        return Response.json({});
      },
    });
    expect((await stream.result()).stopReason).toBe("aborted");
  });
});
