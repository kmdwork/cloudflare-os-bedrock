import { EventStreamCodec, type Message } from "@smithy/core/event-streams";
import { describe, expect, it } from "vitest";
import {
  decodeAwsEventStream,
  decodeEventStreamJson,
  eventStreamStringHeader,
} from "../src/aws-eventstream.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const codec = new EventStreamCodec(
    input => decoder.decode(typeof input === "string" ? encoder.encode(input) : input),
    input => encoder.encode(input));

function encodeEvent(eventType: string, payload: unknown): Uint8Array {
  return codec.encode({
    headers: {
      ":message-type": { type: "string", value: "event" },
      ":event-type": { type: "string", value: eventType },
      ":content-type": { type: "string", value: "application/json" },
    },
    body: encoder.encode(JSON.stringify(payload)),
  });
}

function readable(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

async function collect(body: ReadableStream<Uint8Array>): Promise<Message[]> {
  const messages: Message[] = [];
  for await (const message of decodeAwsEventStream(body)) messages.push(message);
  return messages;
}

describe("AWS EventStream decoder", () => {
  it("decodes a frame split at every possible byte boundary", async () => {
    const frame = encodeEvent("contentBlockDelta", {
      contentBlockIndex: 0,
      delta: { text: "日本語のストリーム" },
    });
    for (let split = 0; split <= frame.byteLength; split++) {
      const messages = await collect(readable(frame.slice(0, split), frame.slice(split)));
      expect(messages).toHaveLength(1);
      expect(eventStreamStringHeader(messages[0], ":event-type"))
          .toBe("contentBlockDelta");
      expect(decodeEventStreamJson(messages[0])).toEqual({
        contentBlockIndex: 0,
        delta: { text: "日本語のストリーム" },
      });
    }
  });

  it("decodes multiple frames delivered in one network chunk", async () => {
    const first = encodeEvent("messageStart", { role: "assistant" });
    const second = encodeEvent("messageStop", { stopReason: "end_turn" });
    const joined = new Uint8Array(first.byteLength + second.byteLength);
    joined.set(first);
    joined.set(second, first.byteLength);

    const messages = await collect(readable(joined));
    expect(messages.map(message => eventStreamStringHeader(message, ":event-type")))
        .toEqual(["messageStart", "messageStop"]);
  });

  it("rejects corrupt prelude and message CRC values", async () => {
    const preludeCorrupt = encodeEvent("messageStart", { role: "assistant" });
    preludeCorrupt[8] ^= 0xff;
    await expect(collect(readable(preludeCorrupt))).rejects.toThrow(/checksum/i);

    const messageCorrupt = encodeEvent("messageStop", { stopReason: "end_turn" });
    messageCorrupt[messageCorrupt.byteLength - 1] ^= 0xff;
    await expect(collect(readable(messageCorrupt))).rejects.toThrow(/checksum/i);
  });

  it("rejects invalid lengths, over-sized frames, and truncated frames", async () => {
    const tooShort = new Uint8Array(4);
    new DataView(tooShort.buffer).setUint32(0, 15, false);
    await expect(collect(readable(tooShort))).rejects.toThrow("16-byte minimum");

    const tooLarge = new Uint8Array(4);
    new DataView(tooLarge.buffer).setUint32(0, 8 * 1024 * 1024 + 1, false);
    await expect(collect(readable(tooLarge))).rejects.toThrow("8 MiB safety limit");

    const frame = encodeEvent("messageStart", { role: "assistant" });
    await expect(collect(readable(frame.slice(0, frame.byteLength - 1))))
        .rejects.toThrow("truncated AWS EventStream frame");
  });

  it("rejects malformed JSON and invalid UTF-8 payloads", () => {
    const malformed = codec.decode(codec.encode({
      headers: { ":message-type": { type: "string", value: "event" } },
      body: encoder.encode("{"),
    }));
    expect(() => decodeEventStreamJson(malformed)).toThrow("malformed JSON");

    const invalidUtf8 = codec.decode(codec.encode({
      headers: { ":message-type": { type: "string", value: "event" } },
      body: new Uint8Array([0xc3, 0x28]),
    }));
    expect(() => decodeEventStreamJson(invalidUtf8)).toThrow("invalid UTF-8");
  });
});
