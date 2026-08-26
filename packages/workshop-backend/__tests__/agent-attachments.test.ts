import {describe, expect, it} from "vitest";
import {chatAttachmentToModelContent} from "../src/agent.js";

describe("chatAttachmentToModelContent", () => {
  const attachment = {mimeType: "image/png", name: "label.png"};
  const data = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

  it("replays an image for an image-capable model", () => {
    expect(chatAttachmentToModelContent(attachment, data, {
      api: "openai-completions",
      input: ["text", "image"],
    })).toEqual([{
      type: "image",
      data: "iVBORw==",
      mimeType: "image/png",
    }]);
  });

  it("omits a past image when the conversation moves to a text-only model", () => {
    const content = chatAttachmentToModelContent(attachment, data, {
      api: "openai-completions",
      input: ["text"],
    });

    expect(content).toEqual([{
      type: "text",
      text: expect.stringContaining("omitted"),
    }]);
    expect(content.some((part) => part.type === "image")).toBe(false);
  });

  it.each(["image/heic", "image/avif", "image/jpg"])(
    "omits a legacy image with unsupported MIME type %s",
    (mimeType) => {
      const content = chatAttachmentToModelContent({...attachment, mimeType}, data, {
        api: "openai-completions",
        input: ["text", "image"],
      });

      expect(content).toEqual([{
        type: "text",
        text: expect.stringContaining("omitted"),
      }]);
      expect(content.some((part) => part.type === "image")).toBe(false);
    },
  );

  it("normalizes a supported legacy image MIME type before replay", () => {
    expect(chatAttachmentToModelContent({...attachment, mimeType: "IMAGE/PNG; charset=binary"}, data, {
      api: "openai-completions",
      input: ["text", "image"],
    })).toEqual([{
      type: "image",
      data: "iVBORw==",
      mimeType: "image/png",
    }]);
  });
});
