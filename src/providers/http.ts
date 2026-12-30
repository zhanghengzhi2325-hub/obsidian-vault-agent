import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from "obsidian";
import { createSSEParser, type SSEEvent } from "./sse";

export class CorsOrNetworkError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "CorsOrNetworkError";
  }
}

export class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    public readonly bodyText: string,
    message?: string
  ) {
    super(message ?? `HTTP ${status}: ${bodyText.slice(0, 400)}`);
    this.name = "HttpStatusError";
  }
}

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const DEFAULT_RETRY_DELAYS_MS = [1500, 3000];

export function isRetryableHttpError(err: unknown): err is HttpStatusError {
  return err instanceof HttpStatusError && RETRYABLE_HTTP_STATUSES.has(err.status);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("已取消"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("已取消"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function withTransientRetry<T>(
  fn: () => Promise<T>,
  options: {
    signal?: AbortSignal;
    delaysMs?: number[];
    onRetry?: (attempt: number, status: number) => void;
  } = {}
): Promise<T> {
  const delays = options.delaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (
        attempt >= delays.length ||
        options.signal?.aborted ||
        !isRetryableHttpError(err)
      ) {
        throw err;
      }
      options.onRetry?.(attempt + 1, err.status);
      await sleepAbortable(delays[attempt], options.signal);
    }
  }
}

export type RequestUrlFn = (param: RequestUrlParam) => Promise<RequestUrlResponse>;

export interface HttpJsonOptions {
  url: string;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  contentType?: string;
  requestUrlImpl?: RequestUrlFn;
}

export async function requestRaw(opts: HttpJsonOptions): Promise<RequestUrlResponse> {
  const fn = opts.requestUrlImpl ?? requestUrl;
  const response = await fn({
    url: opts.url,
    method: opts.method ?? "POST",
    headers: opts.headers,
    body: opts.body,
    contentType: opts.contentType,
    throw: false,
  });
  if (response.status >= 400) {
    const bodyText =
      typeof response.text === "string"
        ? response.text
        : JSON.stringify(response.json ?? "");
    throw new HttpStatusError(response.status, bodyText);
  }
  return response;
}

export async function requestJson<T = unknown>(opts: HttpJsonOptions): Promise<T> {
  const response = await requestRaw({
    ...opts,
    contentType: opts.contentType ?? (opts.body ? "application/json" : undefined),
  });
  if (response.json !== undefined && response.json !== null) {
    return response.json as T;
  }
  if (!response.text) {
    return {} as T;
  }
  return JSON.parse(response.text) as T;
}

export interface StreamSSEOptions {
  url: string;
  method?: "POST" | "GET";
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function streamSSE(
  opts: StreamSSEOptions,
  onEvent: (event: SSEEvent) => void
): Promise<void> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new CorsOrNetworkError("fetch is not available in this runtime");
  }

  const controller = new AbortController();
  const externalSignal = opts.signal;
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timeoutHandle =
    opts.timeoutMs && opts.timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, opts.timeoutMs)
      : undefined;

  let response: Response;
  try {
    response = await fetchFn(opts.url, {
      method: opts.method ?? "POST",
      headers: opts.headers,
      body: opts.body,
      signal: controller.signal,
    });
  } catch (err) {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);

    if (externalSignal?.aborted) {
      throw err;
    }
    if (timedOut) {
      throw new CorsOrNetworkError("流式请求超时，将尝试备用通道");
    }
    throw new CorsOrNetworkError(
      err instanceof Error ? err.message : "流式网络请求失败（可能受 CORS 限制）",
      err
    );
  }

  try {
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new HttpStatusError(response.status, errorText);
    }

    if (!response.body || typeof response.body.getReader !== "function") {
      throw new CorsOrNetworkError("当前环境不支持 ReadableStream 流式读取");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const parser = createSSEParser(onEvent);

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          parser.push(decoder.decode(value, { stream: true }));
        }
      }
      parser.push(decoder.decode());
      parser.flush();
    } finally {
      reader.releaseLock();
    }
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

const BASE64_CHUNK_SIZE = 32768;

/**
 * Chunked ArrayBuffer -> base64 converter safe for large audio files on mobile WebViews
 * where `String.fromCharCode(...bytes)` triggers call stack overflow.
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + BASE64_CHUNK_SIZE, bytes.length));
    let binary = "";
    for (let j = 0; j < slice.length; j++) {
      binary += String.fromCharCode(slice[j]);
    }
    chunks.push(binary);
  }
  return btoa(chunks.join(""));
}

export interface MultipartFileField {
  fieldName: string;
  fileName: string;
  mimeType: string;
  data: ArrayBuffer;
}

/**
 * Pure browser Uint8Array multipart/form-data builder so OpenAI audio transcription
 * works directly via Obsidian `requestUrl` with zero Node FormData or CORS dependencies.
 */
export function buildMultipartFormData(
  fields: Record<string, string | undefined>,
  file: MultipartFileField
): { body: ArrayBuffer; contentType: string } {
  const encoder = new TextEncoder();
  const boundary = `----VaultAgentBoundary${Date.now().toString(36)}${Math.random()
    .toString(36)
    .slice(2, 10)}`;

  const parts: Uint8Array[] = [];
  const escapeHeaderValue = (val: string): string =>
    val.replace(/[\r\n"]/g, "_");

  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === "") continue;
    const header =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${escapeHeaderValue(key)}"\r\n\r\n` +
      `${value}\r\n`;
    parts.push(encoder.encode(header));
  }

  const fileHeader =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${escapeHeaderValue(
      file.fieldName
    )}"; filename="${escapeHeaderValue(file.fileName)}"\r\n` +
    `Content-Type: ${file.mimeType || "application/octet-stream"}\r\n\r\n`;
  parts.push(encoder.encode(fileHeader));
  parts.push(new Uint8Array(file.data));
  parts.push(encoder.encode(`\r\n--${boundary}--\r\n`));

  let totalLength = 0;
  for (const part of parts) {
    totalLength += part.byteLength;
  }

  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }

  return {
    body: merged.buffer,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return v;
    }
  }
  return undefined;
}
