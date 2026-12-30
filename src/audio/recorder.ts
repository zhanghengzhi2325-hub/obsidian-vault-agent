import { getExtensionFromMime, pickSupportedRecorderMimeType } from "./mime";

export interface RecordedAudio {
  buffer: ArrayBuffer;
  mimeType: string;
  extension: string;
  durationSec: number;
}

export interface RecorderCallbacks {
  onDuration?: (seconds: number) => void;
  onLevel?: (rms0to1: number) => void;
}

export class MobileAudioRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private mimeType = "";
  private startTime = 0;
  private pausedAccumMs = 0;
  private pauseStartedAt: number | null = null;
  private timerId: ReturnType<typeof setInterval> | null = null;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private levelRafId: number | null = null;
  private isPausedState = false;
  private isStopping = false;

  get isRecording(): boolean {
    return this.recorder !== null && this.recorder.state !== "inactive";
  }

  get isPaused(): boolean {
    return this.isPausedState;
  }

  async start(callbacks: RecorderCallbacks = {}): Promise<void> {
    if (this.isRecording) {
      throw new Error("已经在录音中。");
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      throw new Error("当前设备或 WebView 不支持麦克风录音，请改用「转写库内录音」。");
    }
    if (typeof MediaRecorder === "undefined") {
      throw new Error("当前环境不支持 MediaRecorder 录音组件，请改用「转写库内录音」。");
    }

    let stream: MediaStream;
    try {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            sampleRate: 48000,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
      } catch (constraintErr) {
        const name = constraintErr instanceof Error ? constraintErr.name : "";
        if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "NotFoundError" || name === "DevicesNotFoundError") {
          throw constraintErr;
        }
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        throw new Error("未获得麦克风权限。请在手机系统设置中允许 Obsidian 访问麦克风后重试。");
      }
      if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        throw new Error("未检测到可用的麦克风设备。");
      }
      throw new Error(`无法启动麦克风：${err instanceof Error ? err.message : String(err)}`);
    }

    this.stream = stream;
    this.chunks = [];
    this.isPausedState = false;
    this.isStopping = false;
    this.pausedAccumMs = 0;
    this.pauseStartedAt = null;

    const chosenMime = pickSupportedRecorderMimeType();
    let recorder: MediaRecorder;
    if (chosenMime) {
      try {
        recorder = new MediaRecorder(stream, {
          mimeType: chosenMime,
          audioBitsPerSecond: 128000,
        });
      } catch {
        try {
          recorder = new MediaRecorder(stream, { mimeType: chosenMime });
        } catch {
          recorder = new MediaRecorder(stream);
        }
      }
    } else {
      recorder = new MediaRecorder(stream);
    }

    this.recorder = recorder;
    this.mimeType = recorder.mimeType || chosenMime || "audio/webm";

    recorder.ondataavailable = (ev: BlobEvent) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };

    try {
      // Omit timeslice so iOS Safari/WKWebView writes a single clean MP4 container.
      recorder.start();
    } catch (err) {
      this.cleanup();
      throw new Error(`启动录音失败：${err instanceof Error ? err.message : String(err)}`);
    }

    this.startTime = Date.now();
    this.timerId = setInterval(() => {
      callbacks.onDuration?.(this.getElapsedSeconds());
    }, 500);

    // Level meter is best-effort; restricted mobile WebViews may block AudioContext.
    if (callbacks.onLevel) {
      this.startLevelMeter(stream, callbacks.onLevel);
    }
  }

  pause(): void {
    if (!this.recorder || this.recorder.state !== "recording") return;
    try {
      this.recorder.pause();
      this.isPausedState = true;
      this.pauseStartedAt = Date.now();
    } catch {
      // Some older Android WebViews may not support pause.
    }
  }

  resume(): void {
    if (!this.recorder || this.recorder.state !== "paused") return;
    try {
      this.recorder.resume();
      if (this.pauseStartedAt !== null) {
        this.pausedAccumMs += Date.now() - this.pauseStartedAt;
        this.pauseStartedAt = null;
      }
      this.isPausedState = false;
    } catch {
      // Ignore unsupported resume errors.
    }
  }

  getElapsedSeconds(): number {
    if (!this.startTime) return 0;
    const now = this.pauseStartedAt ?? Date.now();
    return Math.max(0, Math.floor((now - this.startTime - this.pausedAccumMs) / 1000));
  }

  async stop(): Promise<RecordedAudio> {
    if (!this.recorder || this.isStopping) {
      throw new Error("当前没有正在进行的录音。");
    }
    this.isStopping = true;
    const recorder = this.recorder;
    const durationSec = this.getElapsedSeconds();
    const mimeFallback = this.mimeType;

    try {
      const blob = await new Promise<Blob>((resolve, reject) => {
        const handleStop = () => {
          const finalMime = recorder.mimeType || mimeFallback || "audio/webm";
          resolve(new Blob(this.chunks, { type: finalMime }));
        };
        const handleError = (ev: Event) => {
          reject(new Error(`录音保存失败：${(ev as ErrorEvent).message || "未知错误"}`));
        };
        recorder.addEventListener("stop", handleStop, { once: true });
        recorder.addEventListener("error", handleError, { once: true });
        if (recorder.state === "inactive") {
          handleStop();
        } else {
          recorder.stop();
        }
      });

      const buffer = await blob.arrayBuffer();
      if (buffer.byteLength === 0) {
        throw new Error("录音数据为空，请确认麦克风正常且录音时长大于 1 秒。");
      }
      const mimeType = blob.type || mimeFallback || "audio/webm";
      return {
        buffer,
        mimeType,
        extension: getExtensionFromMime(mimeType),
        durationSec,
      };
    } finally {
      this.cleanup();
    }
  }

  cancel(): void {
    if (this.recorder && this.recorder.state !== "inactive") {
      try {
        this.recorder.stop();
      } catch {
        // Ignore stop errors during cancel.
      }
    }
    this.chunks = [];
    this.cleanup();
  }

  private startLevelMeter(stream: MediaStream, onLevel: (level: number) => void): void {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      this.audioCtx = ctx;
      this.analyser = analyser;

      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (!this.analyser) return;
        this.analyser.getByteTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i++) {
          const normalized = (data[i] - 128) / 128;
          sumSq += normalized * normalized;
        }
        const rms = Math.sqrt(sumSq / data.length);
        onLevel(Math.min(1, rms * 3));
        this.levelRafId = requestAnimationFrame(tick);
      };
      this.levelRafId = requestAnimationFrame(tick);
    } catch {
      // Gracefully skip audio level visualization if blocked.
    }
  }

  private cleanup(): void {
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.levelRafId !== null) {
      cancelAnimationFrame(this.levelRafId);
      this.levelRafId = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors.
        }
      }
      this.stream = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
    }
    this.analyser = null;
    this.recorder = null;
    this.isPausedState = false;
    this.isStopping = false;
    this.startTime = 0;
  }
}
