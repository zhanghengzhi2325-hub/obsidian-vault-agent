import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getExtensionFromMime,
  normalizeGeminiAudioMime,
  pickSupportedRecorderMimeType,
} from "../src/audio/mime";
import { MobileAudioRecorder } from "../src/audio/recorder";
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

describe("MobileAudioRecorder", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("starts MediaRecorder without timeslice and requests speech-clarity constraints", async () => {
    const startSpy = vi.fn();
    const stopTrackSpy = vi.fn();
    const getUserMediaSpy = vi.fn(async () => ({
      getTracks: () => [{ stop: stopTrackSpy }],
    }));

    class FakeMediaRecorder {
      static isTypeSupported(mime: string) {
        return mime === "audio/mp4";
      }
      state = "inactive";
      mimeType = "audio/mp4";
      ondataavailable: ((ev: BlobEvent) => void) | null = null;
      constructor(_stream: MediaStream, _opts?: MediaRecorderOptions) {}
      start(...args: unknown[]) {
        startSpy(...args);
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
      }
      addEventListener() {}
    }

    vi.stubGlobal("navigator", {
      mediaDevices: { getUserMedia: getUserMediaSpy },
    });
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

    const recorder = new MobileAudioRecorder();
    await recorder.start();

    expect(getUserMediaSpy).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        sampleRate: 48000,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith();

    recorder.cancel();
    expect(stopTrackSpy).toHaveBeenCalledTimes(1);
  });
});
