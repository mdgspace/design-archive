import type { Settings } from "./types";

const SETTINGS_KEY = "dez.settings.v1";
const TOKEN_KEY = "dez.apiToken";

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  apiBaseUrl: "",
  apiToken: "",
  includeSvg: true,
  includePng2x: true,
  granularity: "balanced",
  concurrency: 1,
  reexportArchived: false,
  thumbnails: true,
});

let memory: Settings = { ...DEFAULT_SETTINGS };

function storage() {
  return typeof figma === "undefined" ? undefined : figma.clientStorage;
}

function clampConcurrency(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 1;
  return Math.min(2, Math.max(1, n));
}

function sanitizeGranularity(value: unknown): Settings["granularity"] {
  return value === "fine" || value === "balanced" || value === "coarse" ? value : "balanced";
}

function sanitizeBaseUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  const url = value.trim().replace(/\/+$/, "");
  if (!url) return "";

  // URL is not available in every Figma sandbox. Reject credentials, query
  // strings and fragments rather than putting secrets in request URLs.
  const match = /^(https?):\/\/(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?(\/[^\s?#]*)?$/i.exec(url);
  if (!match) return "";
  if (match[3] && (+match[3] < 1 || +match[3] > 65535)) return "";

  const scheme = match[1].toLowerCase();
  const host = match[2].toLowerCase();

  // Reject placeholder host (case-insensitive across port, path, and trailing-dot variants)
  if (host === "api.dez.example" || host === "api.dez.example.") return "";

  if (scheme === "http" && !["localhost", "127.0.0.1", "[::1]"].includes(host)) {
    return "";
  }
  return url;
}

/** Merge a stored (possibly stale/partial) blob onto the defaults. */
export function mergeSettings(raw: unknown): Settings {
  const source = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    apiBaseUrl: sanitizeBaseUrl(source.apiBaseUrl),
    apiToken: typeof source.apiToken === "string" ? source.apiToken : DEFAULT_SETTINGS.apiToken,
    includeSvg: typeof source.includeSvg === "boolean" ? source.includeSvg : DEFAULT_SETTINGS.includeSvg,
    includePng2x:
      typeof source.includePng2x === "boolean" ? source.includePng2x : DEFAULT_SETTINGS.includePng2x,
    granularity: sanitizeGranularity(source.granularity),
    concurrency: clampConcurrency(source.concurrency),
    reexportArchived:
      typeof source.reexportArchived === "boolean"
        ? source.reexportArchived
        : DEFAULT_SETTINGS.reexportArchived,
    thumbnails:
      typeof source.thumbnails === "boolean" ? source.thumbnails : DEFAULT_SETTINGS.thumbnails,
  };
}

// The separate token key is authoritative, even when an older settings blob
// contains a token. Keep one in-memory copy for unavailable client storage.
export async function loadSettings(): Promise<Settings> {
  const store = storage();
  if (store) {
    try {
      const stored = await store.getAsync(SETTINGS_KEY);
      const apiToken = await loadApiToken();
      memory = { ...mergeSettings(stored), apiToken };
      if (stored && typeof stored === "object" && "apiToken" in stored && stored.apiToken !== "") {
        await store.setAsync(SETTINGS_KEY, { ...memory, apiToken: "" });
      }
    } catch (err) {
      console.warn("[dez] settings read or migration failed", err);
    }
  }
  return { ...memory };
}

export async function saveSettings(settings: Settings): Promise<Settings> {
  const next = mergeSettings(settings);
  memory = next;
  await saveApiToken(next.apiToken);
  try {
    await storage()?.setAsync(SETTINGS_KEY, { ...next, apiToken: "" });
  } catch (err) {
    console.warn("[dez] settings write failed", err);
  }
  return { ...next };
}

export async function loadApiToken(): Promise<string> {
  const store = storage();
  if (store) {
    try {
      const token = await store.getAsync(TOKEN_KEY);
      memory.apiToken = typeof token === "string" ? token : "";
    } catch (err) {
      console.warn("[dez] token read failed", err);
    }
  }
  return memory.apiToken;
}

export async function saveApiToken(token: string): Promise<void> {
  memory.apiToken = typeof token === "string" ? token : "";
  try {
    await storage()?.setAsync(TOKEN_KEY, memory.apiToken);
  } catch (err) {
    console.warn("[dez] token write failed", err);
  }
}

export async function clearApiToken(): Promise<void> {
  memory.apiToken = "";
  try {
    await storage()?.deleteAsync(TOKEN_KEY);
  } catch (err) {
    console.warn("[dez] token clear failed", err);
  }
}
