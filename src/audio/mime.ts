export const SUPPORTED_AUDIO_EXTENSIONS = [
  "m4a",
  "mp3",
  "wav",
  "webm",
  "ogg",
  "aac",
  "flac",
  "opus",
  "mp4",
  "3gp",
  "aiff",
] as const;

const EXTENSION_TO_MIME: Record<string, string> = {
  m4a: "audio/m4a",
  mp4: "audio/m4a",
  mp3: "audio/mp3",
  mpeg: "audio/mpeg",
  wav: "audio/wav",
  webm: "audio/webm",
  ogg: "audio/ogg",
  opus: "audio/opus",
  aac: "audio/aac",
  flac: "audio/flac",
  aiff: "audio/aiff",
  aif: "audio/aiff",
  "3gp": "audio/aac",
};

const MIME_TO_EXTENSION: Record<string, string> = {
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/aiff": "aiff",
};

export function isAudioExtension(ext: string): boolean {
  const clean = ext.toLowerCase().replace(/^\./, "");
  return (SUPPORTED_AUDIO_EXTENSIONS as readonly string[]).includes(clean);
}

export function stripMimeParams(mimeType: string): string {
  return mimeType.split(";")[0].trim().toLowerCase();
}

export function guessMimeFromFileName(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  if (dot === -1) return "audio/mp3";
  const ext = fileName.slice(dot + 1).toLowerCase();
  return EXTENSION_TO_MIME[ext] ?? "audio/mp3";
}

export function normalizeGeminiAudioMime(
  mimeType?: string,
  fileName?: string
): string {
  const cleaned = mimeType ? stripMimeParams(mimeType) : "";
  if (cleaned) {
    if (cleaned === "audio/mp4" || cleaned === "audio/x-m4a" || cleaned === "video/mp4") {
      return "audio/m4a";
    }
    if (cleaned === "audio/x-wav" || cleaned === "audio/wave") {
      return "audio/wav";
    }
    if (cleaned === "audio/x-flac") {
      return "audio/flac";
    }
    if (cleaned === "audio/x-aac") {
      return "audio/aac";
    }
    if (cleaned === "audio/x-mpeg" || cleaned === "audio/mpg") {
      return "audio/mpeg";
    }
    if (cleaned === "video/webm") {
      return "audio/webm";
    }
    if (cleaned.startsWith("audio/")) {
      return cleaned;
    }
  }
  return fileName ? guessMimeFromFileName(fileName) : "audio/mp3";
}

export function getExtensionFromMime(mimeType?: string): string {
  const cleaned = mimeType ? stripMimeParams(mimeType) : "";
  return MIME_TO_EXTENSION[cleaned] ?? "webm";
}

const RECORDER_MIME_PRIORITY = [
  "audio/mp4",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
];

export function pickSupportedRecorderMimeType(
  isTypeSupported?: (mime: string) => boolean
): string {
  const checker =
    isTypeSupported ??
    (typeof MediaRecorder !== "undefined" &&
    typeof MediaRecorder.isTypeSupported === "function"
      ? (m: string) => MediaRecorder.isTypeSupported(m)
      : undefined);
  if (!checker) return "";
  for (const candidate of RECORDER_MIME_PRIORITY) {
    try {
      if (checker(candidate)) {
        return candidate;
      }
    } catch {
      // Ignore WebView quirks throwing on unknown MIME strings.
    }
  }
  return "";
}
