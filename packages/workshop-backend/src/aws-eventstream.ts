import {
  EventStreamCodec,
  type Message as SmithyEventStreamMessage,
} from "@smithy/core/event-streams";

const EVENT_STREAM_MIN_MESSAGE_LENGTH = 16;
const EVENT_STREAM_MAX_MESSAGE_LENGTH = 8 * 1024 * 1024;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

function createCodec(): EventStreamCodec {
  return new EventStreamCodec(
      input => utf8Decoder.decode(typeof input === "string" ? utf8Encoder.encode(input) : input),
      input => utf8Encoder.encode(input));
}

function appendBytes(
    left: Uint8Array<ArrayBufferLike>,
    right: Uint8Array<ArrayBufferLike>,
): Uint8Array<ArrayBufferLike> {
  if (left.byteLength === 0) return right.slice();
  if (right.byteLength === 0) return left;
  const joined = new Uint8Array(left.byteLength + right.byteLength);
  joined.set(left);
  joined.set(right, left.byteLength);
  return joined;
}

function messageLength(bytes: Uint8Array<ArrayBufferLike>): number {
  return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);
}

/**
 * Split an arbitrary fetch body stream into complete AWS EventStream messages and decode them.
 * Network chunk boundaries are deliberately ignored: one message may span many chunks and one
 * chunk may contain many messages.
 */
export async function* decodeAwsEventStream(
    body: ReadableStream<Uint8Array>,
): AsyncGenerator<SmithyEventStreamMessage> {
  const codec = createCodec();
  const reader = body.getReader();
  let pending: Uint8Array<ArrayBufferLike> = new Uint8Array();
  let reachedEnd = false;

  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        reachedEnd = true;
        break;
      }
      pending = appendBytes(pending, next.value);

      while (pending.byteLength >= 4) {
        const totalLength = messageLength(pending);
        if (totalLength < EVENT_STREAM_MIN_MESSAGE_LENGTH) {
          throw new Error(
              `AWS EventStream message length ${totalLength} is smaller than the 16-byte minimum.`);
        }
        if (totalLength > EVENT_STREAM_MAX_MESSAGE_LENGTH) {
          throw new Error(
              `AWS EventStream message length ${totalLength} exceeds the 8 MiB safety limit.`);
        }
        if (pending.byteLength < totalLength) break;

        const frame = pending.slice(0, totalLength);
        pending = pending.slice(totalLength);
        yield codec.decode(frame);
      }
    }

    if (pending.byteLength !== 0) {
      throw new Error(
          `Amazon Bedrock ended with a truncated AWS EventStream frame (${pending.byteLength} bytes remain).`);
    }
  } catch (error) {
    if (!reachedEnd) {
      try {
        await reader.cancel();
      } catch {
        // Preserve the decoding/network error that caused cancellation.
      }
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function eventStreamStringHeader(
    message: SmithyEventStreamMessage,
    name: string,
): string | undefined {
  const header = message.headers[name];
  return header?.type === "string" ? header.value : undefined;
}

export function decodeEventStreamJson(message: SmithyEventStreamMessage): unknown {
  let text: string;
  try {
    text = utf8Decoder.decode(message.body);
  } catch {
    throw new Error("Amazon Bedrock returned an AWS EventStream payload with invalid UTF-8.");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Amazon Bedrock returned malformed JSON in an AWS EventStream payload.");
  }
}
