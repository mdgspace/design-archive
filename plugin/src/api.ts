import { contentHash } from "./hash";
import { delay } from "./utils";
import { PLUGIN_VERSION, SCHEMA_VERSION } from "./version";
import type { ArchiveStatus, AssetKind, ElementV3, Scope, Settings } from "./types";

export class DezApiError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;
  readonly responseBody?: unknown;
  readonly endpoint?: string;

  constructor(
    message: string | undefined,
    options: {
      code: string;
      status?: number;
      retryable?: boolean;
      responseBody?: unknown;
      endpoint?: string;
      cause?: unknown;
    }
  ) {
    super(message);
    this.name = "DezApiError";
    this.code = options.code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.responseBody = options.responseBody;
    this.endpoint = options.endpoint;
    if (options.cause) {
      this.cause = options.cause;
    }
  }
}

export function isApiError(err: unknown): err is DezApiError {
  return err instanceof DezApiError;
}

const MAX_METADATA_SIZE_BYTES = 64 * 1024; // 64 KB
const MAX_PNG_SIZE_BYTES = 8 * 1024 * 1024; // 8 MB
const MAX_SVG_SIZE_BYTES = 1 * 1024 * 1024; // 1 MB
const LOOKUP_CHUNK_SIZE = 500;

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_DELAYS_MS = [1000, 3000, 8000];
export const DEFAULT_PLUGIN_VERSION = PLUGIN_VERSION;
const DEFAULT_SCHEMA_VERSION = String(SCHEMA_VERSION);

export function getUtf8ByteLength(str: string): number {
  return stringToUtf8Bytes(str).byteLength;
}

function stringToUtf8Bytes(str: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    try {
      return new TextEncoder().encode(str);
    } catch {
      // Fallback if TextEncoder throws
    }
  }
  // A UTF-16 code unit needs at most three bytes, or two per unit in a pair.
  const out = new Uint8Array(str.length * 3);
  let p = 0;
  for (let i = 0; i < str.length; i++) {
    const codePoint = str.codePointAt(i)!;
    if (codePoint <= 0x7f) {
      out[p++] = codePoint;
    } else if (codePoint <= 0x7ff) {
      out[p++] = 0xc0 | (codePoint >> 6);
      out[p++] = 0x80 | (codePoint & 0x3f);
    } else if (codePoint <= 0xffff) {
      out[p++] = 0xe0 | (codePoint >> 12);
      out[p++] = 0x80 | ((codePoint >> 6) & 0x3f);
      out[p++] = 0x80 | (codePoint & 0x3f);
    } else {
      out[p++] = 0xf0 | (codePoint >> 18);
      out[p++] = 0x80 | ((codePoint >> 12) & 0x3f);
      out[p++] = 0x80 | ((codePoint >> 6) & 0x3f);
      out[p++] = 0x80 | (codePoint & 0x3f);
      i++;
    }
  }
  return out.subarray(0, p);
}

interface Cancellation {
  signal?: AbortSignal;
  isCancelled?: () => boolean;
}

export interface DezApiClientConfig extends Cancellation {
  baseUrl: string;
  token?: string;
  pluginVersion?: string;
  schemaVersion?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelaysMs?: number[];
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, delayMs: number, reason: unknown) => void;
}

export interface HealthResponse {
  ok: boolean;
  version?: string;
  [key: string]: unknown;
}

export interface LookupElement {
  nodeId: string;
  elementUid: string;
  contentHash: string;
  archivedAt: string;
}

export interface LookupResponse {
  elements: LookupElement[];
}

export interface CreateBatchRequest {
  fileKey: string | null;
  fileName: string;
  scope: Scope;
  elementCount: number;
  pluginVersion?: string;
  clientBatchId?: string;
}

export interface CreateBatchResponse {
  batchId: string;
  existing?: boolean;
}

export interface PostElementResponse {
  elementUid: string;
  existing: boolean;
}

export interface UploadAssetOptions extends Cancellation {
  contentHash?: string;
  allowSvgSkip?: boolean;
}

export interface UploadAssetResponse {
  sha256: string;
  bytes: number;
  deduped: boolean;
  status?: "ok" | "skipped";
  reason?: string;
}

export interface CommitElementResponse {
  archiveStatus: ArchiveStatus;
}

export interface CompleteBatchRequest {
  uploaded: string[];
  failed: Array<{ id: string; error: string }>;
}

export interface CompleteBatchResponse {
  stored: number;
  deduped: number;
  errors: unknown[];
}

export interface UploadElementResult {
  clientElementId: string;
  elementUid: string;
  archiveStatus: ArchiveStatus;
  assetResults: Partial<Record<AssetKind, UploadAssetResponse>>;
  partial: boolean;
  error?: string;
}

export function canUseFetch(): boolean {
  return typeof globalThis !== "undefined" && typeof globalThis.fetch === "function";
}

interface ResponseHeaders {
  headers?: Headers | Record<string, unknown>;
  headersObject?: Record<string, unknown>;
}

export function getResponseHeader(response: ResponseHeaders | null | undefined, name: string): string | null {
  const headers = response?.headers;
  if (typeof headers?.get === "function") {
    const value = headers.get(name);
    if (value != null) return value;
  }

  const target = name.toLowerCase();
  for (const fields of [response?.headersObject, headers]) {
    if (fields && typeof fields === "object") {
      for (const [key, value] of Object.entries(fields)) {
        if (key.toLowerCase() === target) return String(value);
      }
    }
  }
  return null;
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = parseInt(trimmed, 10);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - Date.now());
  }
  return null;
}

function classifyStatus(status: number, isSvgUpload = false): { code: string; retryable: boolean } {
  if (status === 401) {
    return { code: "UPLOAD_401", retryable: false };
  }
  if (status === 413) {
    return { code: "UPLOAD_413", retryable: false };
  }
  if (status === 429) {
    return { code: "RATE_LIMITED", retryable: true };
  }
  if (isSvgUpload && (status === 400 || status === 415 || status === 422)) {
    return { code: "SVG_REJECTED", retryable: false };
  }
  if (status >= 500 && status <= 599) {
    return { code: "SERVER_ERROR", retryable: true };
  }
  if (status >= 400 && status <= 499) {
    return { code: "CLIENT_ERROR", retryable: false };
  }
  return { code: "UNKNOWN_ERROR", retryable: false };
}

function timeoutPromise<T>(
  promise: Promise<T>,
  ms: number,
  url: string,
  message?: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new DezApiError(message ?? `Request to ${url} timed out after ${ms}ms`, {
          code: "EXPORT_TIMEOUT",
          status: 408,
          retryable: true,
          endpoint: url,
        })
      );
    }, ms);
  });

  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

const BATCHES_PATH = "/v1/archive/batches";
const LOOKUP_PATH = "/v1/archive/lookup";
const JSON_TYPE = "application/json";
const ZIP_TYPES = "application/zip, application/octet-stream";

function batchPath(batchId: string): string {
  return `${BATCHES_PATH}/${encodeURIComponent(batchId)}`;
}

function elementsPath(batchId: string): string {
  return `${batchPath(batchId)}/elements`;
}

function elementPath(batchId: string, clientElementId: string): string {
  return `${elementsPath(batchId)}/${encodeURIComponent(clientElementId)}`;
}

function sha256Key(hash: string): string {
  return hash.startsWith("sha256:") ? hash : `sha256:${hash}`;
}

function parseBody(text: string, success: boolean): unknown {
  if (typeof text !== "string" || (success && !text.trim())) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function errorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    if ("error" in body && typeof body.error === "string") return body.error;
    if ("message" in body && typeof body.message === "string") return body.message;
  }
  return typeof body === "string" && body ? body : fallback;
}

interface RequestOptions {
  cancellation?: Cancellation;
  method: "GET" | "POST";
  path: string;
  body?: string | Uint8Array;
  contentType?: string;
  idempotencyKey?: string;
  conflict?: "element" | "asset";
  binary?: boolean;
}

export class DezApiClient {
  private readonly apiRoot: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelaysMs: number[];
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly onRetry: DezApiClientConfig["onRetry"];
  private readonly signal?: AbortSignal;
  private readonly isCancelled?: () => boolean;
  private readonly pluginVersion: string;

  constructor(config: DezApiClientConfig) {
    const baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.apiRoot = baseUrl.endsWith("/v1") ? baseUrl.slice(0, -3) : baseUrl;
    this.pluginVersion = config.pluginVersion ?? DEFAULT_PLUGIN_VERSION;
    const schemaVersion = config.schemaVersion ?? DEFAULT_SCHEMA_VERSION;
    const token = config.token?.trim();
    this.headers = {};
    if (token) this.headers.Authorization = `Bearer ${token}`;
    if (this.pluginVersion) this.headers["X-Dez-Plugin"] = this.pluginVersion;
    if (schemaVersion) this.headers["X-Dez-Schema-Version"] = schemaVersion;

    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryDelaysMs = config.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.fetchFn = config.fetchFn ?? globalThis.fetch;
    this.sleepFn = config.sleepFn ?? delay;
    this.onRetry = config.onRetry;
    this.signal = config.signal;
    this.isCancelled = config.isCancelled;

    if (!this.fetchFn) {
      throw new Error(
        "No fetch implementation found. Ensure global fetch is present or pass fetchFn to client config."
      );
    }
  }

  private cancelled(options?: Cancellation): boolean {
    return Boolean(
      options?.signal?.aborted || options?.isCancelled?.() || this.signal?.aborted || this.isCancelled?.()
    );
  }

  private assertNotCancelled(message: string, options?: Cancellation): void {
    if (this.cancelled(options)) {
      throw new DezApiError(message, { code: "CLIENT_ERROR" });
    }
  }

  private resolveSignal(options?: Cancellation): AbortSignal | undefined {
    const callSignal = options?.signal;
    if (this.signal && callSignal) {
      const anyFn = typeof AbortSignal !== "undefined"
        ? (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any
        : undefined;
      return typeof anyFn === "function" ? anyFn([this.signal, callSignal]) : callSignal;
    }
    return callSignal ?? this.signal;
  }

  private isCancellationError(err: unknown, options?: Cancellation): boolean {
    if (this.cancelled(options)) return true;
    const details = err as { name?: string } | null;
    if (details?.name === "AbortError") return true;
    return isApiError(err) && err.code === "CLIENT_ERROR" && err.message.includes("cancelled");
  }

  private isFatalUploadError(err: unknown, options?: Cancellation): boolean {
    if (this.isCancellationError(err, options)) return true;
    return isApiError(err) && (err.status === 401 || err.code === "UPLOAD_401");
  }

  private async request<T>(options: RequestOptions): Promise<{ status: number; body: T }> {
    const { method, path, body, contentType, idempotencyKey, conflict, binary } = options;
    const url = this.apiRoot + path;
    const headers: Record<string, string> = { ...this.headers, Accept: binary ? ZIP_TYPES : JSON_TYPE };
    if (contentType) headers["Content-Type"] = contentType;
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      this.assertNotCancelled("Request was cancelled", options.cancellation);
      const deadline = Date.now() + this.timeoutMs;
      const remaining = () => Math.max(1, deadline - Date.now());
      const init: RequestInit = { method, headers, credentials: "omit" };
      if (body !== undefined) init.body = body as BodyInit;
      // Figma has no AbortSignal. Only include one when the caller supplies it.
      const signal = this.resolveSignal(options.cancellation);
      if (signal) init.signal = signal;

      let response: Response | undefined;
      let status = 0;
      let ok = false;
      let dedup = false;
      let parsed: unknown = null;
      let failure: DezApiError | undefined;

      try {
        response = await timeoutPromise(this.fetchFn(url, init), remaining(), url);
        status = response.status;
        ok = status >= 200 && status < 300;
        dedup = status === 409 && Boolean(conflict);
        if (ok && binary) {
          const buffer = await timeoutPromise(response.arrayBuffer(), remaining(), url,
            `Reading binary response from ${url} timed out after ${this.timeoutMs}ms`);
          parsed = new Uint8Array(buffer);
        } else {
          const label = ok ? "response body" : dedup ? "409 response body" : "error response body";
          const raw = await timeoutPromise(response.text(), remaining(), url,
            `Reading ${label} from ${url} timed out after ${this.timeoutMs}ms`);
          parsed = parseBody(raw, ok || dedup);
        }
      } catch (err) {
        // An unreadable HTTP error body must not override the response status.
        if (!response || ok || dedup) {
          failure = this.transportError(err, url, ok && method === "POST" && !idempotencyKey, status);
        }
      }

      this.assertNotCancelled("Request was cancelled", options.cancellation);
      let retryReason: DezApiError | string;
      let delayMs = this.retryDelaysMs[attempt] ?? 8000;
      if (failure) {
        retryReason = failure;
      } else if (ok || dedup) {
        const reply = dedup ? parsed as { error?: string; conflict?: unknown } | null : null;
        const explicitConflict = reply?.conflict === true ||
          (typeof reply?.error === "string" && reply.error.toLowerCase().includes("conflict"));
        if (explicitConflict || (conflict === "asset" && reply?.conflict)) {
          const message = explicitConflict
            ? reply?.error || "409 Conflict: resource conflict detected"
            : reply?.error;
          throw new DezApiError(message, {
            code: "CLIENT_ERROR",
            status,
            responseBody: parsed,
            endpoint: explicitConflict ? url : path,
          });
        }
        return { status, body: parsed as T };
      } else {
        failure = new DezApiError(errorMessage(parsed, `HTTP ${status} on ${method} ${path}`), {
          ...classifyStatus(status, contentType === "image/svg+xml"),
          status,
          responseBody: parsed,
          endpoint: url,
        });
        retryReason = `HTTP ${status}`;
        if (failure.retryable && attempt < this.maxRetries) {
          const retryAfter = parseRetryAfter(getResponseHeader(response, "Retry-After"));
          delayMs = Math.min(Math.max(0, retryAfter ?? delayMs), 60_000);
        }
      }

      if (!failure.retryable || attempt >= this.maxRetries) throw failure;
      this.onRetry?.(attempt + 1, delayMs, retryReason);
      await this.sleepFn(delayMs);
    }

    throw new DezApiError("Exhausted retries", { code: "SERVER_ERROR", endpoint: url });
  }

  private transportError(err: unknown, url: string, acknowledgedMutation: boolean, status: number): DezApiError {
    const details = err as { name?: string; message?: string } | null;
    if (this.cancelled() || details?.name === "AbortError" ||
        (isApiError(err) && err.code === "CLIENT_ERROR" && err.message.includes("cancelled"))) {
      return new DezApiError("Request was cancelled", { code: "CLIENT_ERROR", endpoint: url });
    }
    if (isApiError(err) && !err.retryable) return err;

    if (acknowledgedMutation) {
      // A successful mutation may already have taken effect even if its body cannot be read.
      return new DezApiError(
        `Request to ${url} succeeded with HTTP ${status} but response body read timed out; mutation not retried to prevent side effects`,
        { code: isApiError(err) ? err.code : "EXPORT_TIMEOUT", status: 408, endpoint: url, cause: err }
      );
    }
    if (isApiError(err) && err.code === "EXPORT_TIMEOUT") return err;

    return new DezApiError(details?.message || "Network request failed", {
      code: "UPLOAD_NETWORK",
      retryable: true,
      endpoint: url,
      cause: err,
    });
  }

  private async post<T>(path: string, body?: string, idempotencyKey?: string, cancellation?: Cancellation): Promise<T> {
    const response = await this.request<T>({
      method: "POST", path, body, idempotencyKey, cancellation, contentType: body === undefined ? undefined : JSON_TYPE,
    });
    return response.body;
  }

  async getHealth(): Promise<HealthResponse> {
    return (await this.request<HealthResponse>({ method: "GET", path: "/v1/health" })).body;
  }

  /**
   * POST /v1/archive/lookup
   * Automatically chunks nodeIds by 500 per §6.4.
   */
  async lookup(fileKey: string | null, nodeIds: string[]): Promise<LookupResponse> {
    if (fileKey !== null && fileKey.trim().length === 0) {
      throw new DezApiError("Cannot lookup elements without a valid fileKey", {
        code: "FILE_KEY_MISSING",
        retryable: false,
      });
    }

    const allElements: LookupElement[] = [];
    for (let i = 0; i < nodeIds.length; i += LOOKUP_CHUNK_SIZE) {
      const chunk = nodeIds.slice(i, i + LOOKUP_CHUNK_SIZE);
      const chunkRes = await this.lookupChunk(fileKey, chunk);
      allElements.push(...chunkRes.elements);
    }

    return { elements: allElements };
  }

  private async lookupChunk(fileKey: string | null, nodeIds: string[]): Promise<LookupResponse> {
    const { body, status } = await this.request<LookupResponse>({
      method: "POST", path: LOOKUP_PATH, contentType: JSON_TYPE, body: JSON.stringify({ fileKey, nodeIds }),
    });

    let error: string | undefined;
    if (!Array.isArray(body?.elements)) {
      error = "Malformed lookup response from server: expected 'elements' array";
    } else if (body.elements.some((el) => (
      !el || typeof el !== "object" ||
      typeof el.nodeId !== "string" || typeof el.contentHash !== "string"
    ))) {
      error = "Malformed lookup response: invalid element structure";
    }

    if (error) {
      throw new DezApiError(error, { code: "LOOKUP_FAILED", status, responseBody: body, endpoint: LOOKUP_PATH });
    }
    return { elements: body.elements };
  }

  /**
   * Helper that calls lookup and indexes hits into Record<nodeId, { hash, archivedAt }>.
   * Used directly to populate ARCHIVE_STATUS in message protocol (§11).
   */
  async lookupArchiveStatus(
    fileKey: string | null,
    nodeIds: string[]
  ): Promise<Record<string, { hash: string; archivedAt: string }>> {
    const res = await this.lookup(fileKey, nodeIds);
    const map: Record<string, { hash: string; archivedAt: string }> = {};
    for (const el of res.elements) {
      map[el.nodeId] = {
        hash: el.contentHash,
        archivedAt: el.archivedAt,
      };
    }
    return map;
  }

  async createBatch(req: CreateBatchRequest): Promise<CreateBatchResponse> {
    const clientBatchId = req.clientBatchId ||
      `cbt_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const payload = { ...req, clientBatchId, pluginVersion: req.pluginVersion ?? this.pluginVersion };
    return this.post(BATCHES_PATH, JSON.stringify(payload), clientBatchId);
  }

  async postElement(batchId: string, element: ElementV3, cancellation?: Cancellation): Promise<PostElementResponse> {
    const path = elementsPath(batchId);
    let body = JSON.stringify(element);
    let bytes = stringToUtf8Bytes(body);
    if (bytes.byteLength > MAX_METADATA_SIZE_BYTES && element.textContent?.length > 1000) {
      const textContent = element.textContent.slice(0, 1000);
      body = JSON.stringify({
        ...element,
        textContent,
        textTruncated: true,
        tokens: element.tokens ? { ...element.tokens, aggregatedText: textContent } : element.tokens,
      });
      bytes = stringToUtf8Bytes(body);
    }
    if (bytes.byteLength > MAX_METADATA_SIZE_BYTES) {
      throw new DezApiError(
        `Metadata payload (${bytes.byteLength} bytes UTF-8) exceeds ${MAX_METADATA_SIZE_BYTES} bytes limit`,
        { code: "METADATA_TOO_LARGE", status: 413, endpoint: path }
      );
    }

    const idempotencyKey = `element:${batchId}:${element.clientElementId}:${contentHash(bytes)}`;
    const response = await this.request<PostElementResponse>({
      method: "POST", path, contentType: JSON_TYPE, body, idempotencyKey, conflict: "element", cancellation,
    });
    if (response.status === 409 || response.body?.existing) {
      const uid = response.body?.elementUid;
      return { elementUid: typeof uid === "string" ? uid : `el_${element.clientElementId}`, existing: true };
    }
    return response.body;
  }

  /**
   * POST /v1/archive/batches/{batchId}/elements/{clientElementId}/assets/{kind}
   * Idempotent: sends Idempotency-Key: sha256:<hash>, 409 Conflict returns deduped: true.
   */
  async uploadAsset(
    batchId: string,
    clientElementId: string,
    kind: AssetKind,
    bytes: Uint8Array,
    options?: UploadAssetOptions
  ): Promise<UploadAssetResponse> {
    this.assertNotCancelled("Upload was cancelled", options);
    const svg = kind === "svg";
    const allowSvgSkip = options?.allowSvgSkip ?? true;
    const sha256 = sha256Key(options?.contentHash ?? contentHash(bytes));
    const defaults = { sha256, bytes: bytes.byteLength, deduped: false };
    const skip = (reason: string): UploadAssetResponse => ({ ...defaults, status: "skipped", reason });

    if (svg && bytes.byteLength > MAX_SVG_SIZE_BYTES) {
      const reason = `SVG asset (${bytes.byteLength} bytes) exceeds 1MB limit`;
      if (allowSvgSkip) return skip(reason);
      throw new DezApiError(reason, { code: "SVG_TOO_LARGE", status: 413 });
    }
    if ((kind === "png1x" || kind === "png2x") && bytes.byteLength > MAX_PNG_SIZE_BYTES) {
      throw new DezApiError(`PNG asset (${bytes.byteLength} bytes) exceeds 8MB limit`, {
        code: "UPLOAD_413", status: 413,
      });
    }

    try {
      const response = await this.request<Partial<UploadAssetResponse> | null>({
        method: "POST",
        path: `${elementPath(batchId, clientElementId)}/assets/${kind}`,
        contentType: svg ? "image/svg+xml" : "image/png",
        idempotencyKey: sha256,
        body: bytes,
        conflict: "asset",
        cancellation: options,
      });
      if (response.status === 409) return { ...defaults, deduped: true, status: "ok" };
      return {
        sha256: response.body?.sha256 ?? sha256,
        bytes: response.body?.bytes ?? bytes.byteLength,
        deduped: Boolean(response.body?.deduped),
        status: "ok",
      };
    } catch (err) {
      if (svg && allowSvgSkip && isApiError(err) && err.code === "SVG_REJECTED") return skip(err.message);
      throw err;
    }
  }

  async commitElement(batchId: string, clientElementId: string, cancellation?: Cancellation): Promise<CommitElementResponse> {
    const idempotencyKey = `commit:${batchId}:${clientElementId}`;
    return this.post(`${elementPath(batchId, clientElementId)}/commit`, undefined, idempotencyKey, cancellation);
  }

  async completeBatch(batchId: string, report: CompleteBatchRequest): Promise<CompleteBatchResponse> {
    const body = JSON.stringify(report);
    const hash = contentHash(stringToUtf8Bytes(body));
    return this.post(`${batchPath(batchId)}/complete`, body, `complete:${batchId}:${hash}`);
  }

  async getBundleZip(batchId: string): Promise<Uint8Array> {
    const response = await this.request<Uint8Array>({
      method: "GET", path: `${batchPath(batchId)}/bundle.zip`, binary: true,
    });
    return response.body;
  }

  /**
   * Orchestrates metadata first -> assets second -> commit last.
   * If any asset fails, the element remains in partial state and commit is skipped (§6.4).
   */
  async uploadElement(
    batchId: string,
    element: ElementV3,
    assets: Partial<Record<AssetKind, Uint8Array>>,
    options?: UploadAssetOptions
  ): Promise<UploadElementResult> {
    this.assertNotCancelled("Upload was cancelled before start", options);

    const { clientElementId } = element;
    const assetResults: UploadElementResult["assetResults"] = {};
    let elementUid = `el_${clientElementId}`;
    const partial = (error: string): UploadElementResult => ({
      clientElementId, elementUid, archiveStatus: "unknown", assetResults, partial: true, error,
    });

    if (!assets.png1x?.byteLength) return partial("Required asset png1x is missing or empty");
    for (const kind of ["png1x", "png2x", "svg"] as const) {
      const bytes = assets[kind];
      const declared = element.assetFiles?.[kind];
      if (!bytes || !declared) continue;

      if (declared.bytes !== undefined && declared.bytes !== bytes.byteLength) {
        return partial(`Asset ${kind} byte length mismatch: declared ${declared.bytes}, actual ${bytes.byteLength}`);
      }
      if (declared.sha256) {
        const expected = sha256Key(declared.sha256);
        const actual = contentHash(bytes);
        if (actual !== expected) {
          return partial(`Asset ${kind} SHA-256 mismatch: declared ${expected}, actual ${actual}`);
        }
      }
    }

    ({ elementUid } = await this.postElement(batchId, element, options));
    this.assertNotCancelled("Upload was cancelled after metadata upload", options);

    for (const kind of Object.keys(assets) as AssetKind[]) {
      this.assertNotCancelled("Upload was cancelled during asset upload", options);
      const bytes = assets[kind];
      if (!bytes) continue;

      try {
        assetResults[kind] = await this.uploadAsset(batchId, clientElementId, kind, bytes, options);
      } catch (err) {
        if (this.isFatalUploadError(err, options)) throw err;
        return partial((err as Error | null)?.message || `Failed to upload asset ${kind}`);
      }
    }

    if (assetResults.svg?.status === "skipped" && element.assetFiles?.svg) {
      const { svg, ...assetFiles } = element.assetFiles;
      try {
        await this.postElement(batchId, { ...element, assetFiles }, options);
      } catch (err) {
        if (this.isFatalUploadError(err, options)) throw err;
        const reason = (err as Error | null)?.message || String(err);
        return partial(`SVG asset was skipped but metadata reconciliation failed: ${reason}`);
      }
    }

    this.assertNotCancelled("Upload was cancelled before commit", options);
    const { archiveStatus } = await this.commitElement(batchId, clientElementId, options);
    return { clientElementId, elementUid, archiveStatus, assetResults, partial: false };
  }
}

export function createApiClientFromSettings(
  settings: Pick<Settings, "apiBaseUrl" | "apiToken">,
  overrides?: Partial<DezApiClientConfig>
): DezApiClient {
  return new DezApiClient({
    baseUrl: settings.apiBaseUrl,
    token: settings.apiToken,
    ...overrides,
  });
}
