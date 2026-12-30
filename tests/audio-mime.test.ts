import { describe, expect, it } from "vitest";
import {
  getExtensionFromMime,
  normalizeGeminiAudioMime,
  pickSupportedRecorderMimeType,
} from "../src/audio/mime";
import { arrayBufferToBase64 } from "../src/providers/http";

describe("audio MIME helpers & chunked base64", () => {
  it("normalizes mobile audio MIME types for Gemini Transcribe", () => {
    expect(normalizeGeminiAudioMime("audio/mp4;codecs=mp4a.40.2", "rec.m4a")).toBe("audio/m4a");
    expect(normalizeGeminiAudioMime("audio/x-m4a", "rec.m4a")).toBe("audio/m4a");
    expect(normalizeGeminiAudioMime("audio/webm;codecs=opus", "rec.webm")).toBe("audio/webm");
    expect(normalizeGeminiAudioMime(undefined, "meeting.mp3")).toBe("audio/mp3");
    expect(getExtensionFromMime("audio/mp4;codecs=mp4a.40.2")).toBe("m4a");
    expect(getExtensionFromMime("audio/webm;codecs=opus")).toBe("webm");
  });

  it("picks supported recorder MIME preferring iOS mp4 then Android webm/opus", () => {
    expect(
      pickSupportedRecorderMimeType((m) => m === "audio/mp4")
    ).toBe("audio/mp4");
    expect(
      pickSupportedRecorderMimeType((m) => m === "audio/webm;codecs=opus")
    ).toBe("audio/webm;codecs=opus");
    expect(pickSupportedRecorderMimeType(() => false)).toBe("");
  });

  it("converts buffers larger than 100 KB to base64 safely without stack overflow", () => {
    const size = 128 * 1024;
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      bytes[i] = i % 256;
    }
    const b64 = arrayBufferToBase64(bytes.buffer);
    const expected = Buffer.from(bytes).toString("base64");
    expect(b64).toBe(expected);
  });
});
