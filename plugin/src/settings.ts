// Settings store over figma.clientStorage.
// All reads/writes degrade gracefully: clientStorage failures fall back to an
// in-memory copy and never throw into the export loop.
//
// NOTE: the API token lives in clientStorage under its own key so it can be
// cleared independently of the other settings ("Clear token" action).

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

// In-process fallback when clientStorage is unavailable (e.g. before figma is
// ready, or in unit tests that run outside Figma).
const memory: {
  settings: Settings | null;
  apiToken: string | null;
} = {
  settings: null,
  apiToken: null,
};

function cloneDefaults(): Settings {
  return { ...DEFAULT_SETTINGS };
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

export async function loadSettings(): Promise<Settings> {
  if (typeof figma !== "undefined" && figma.clientStorage) {
    try {
      const stored = (await figma.clientStorage.getAsync(SETTINGS_KEY)) as unknown;
      // Stored settings blob in SETTINGS_KEY must never supply apiToken.
      // Strip any stale/legacy token from the raw blob before merging.
      const storedWithoutToken =
        typeof stored === "object" && stored !== null ? { ...stored, apiToken: "" } : stored;
      memory.settings = mergeSettings(storedWithoutToken);
      memory.settings.apiToken = await loadApiToken();
      // Ensure clientStorage never retains an apiToken in the settings blob
      await figma.clientStorage.setAsync(SETTINGS_KEY, { ...memory.settings, apiToken: "" });
      return { ...memory.settings };
    } catch (err) {
      console.warn("[dez] clientStorage read failed; using in-memory settings", err);
    }
  }
  if (!memory.settings) {
    memory.settings = cloneDefaults();
    if (memory.apiToken !== null) {
      memory.settings.apiToken = memory.apiToken;
    }
  } else if (memory.apiToken !== null) {
    memory.settings.apiToken = memory.apiToken;
  }
  return { ...memory.settings };
}

export async function saveSettings(settings: Settings): Promise<Settings> {
  memory.settings = mergeSettings(settings);
  await saveApiToken(memory.settings.apiToken);
  if (typeof figma !== "undefined" && figma.clientStorage) {
    try {
      await figma.clientStorage.setAsync(SETTINGS_KEY, { ...memory.settings, apiToken: "" });
    } catch (err) {
      console.warn("[dez] clientStorage write failed; settings kept in memory", err);
    }
  }
  return { ...memory.settings };
}

export async function loadApiToken(): Promise<string> {
  if (typeof figma !== "undefined" && figma.clientStorage) {
    try {
      const token = (await figma.clientStorage.getAsync(TOKEN_KEY)) as unknown;
      if (typeof token === "string") {
        memory.apiToken = token;
        return token;
      }
      return "";
    } catch (err) {
      console.warn("[dez] token read failed", err);
    }
  }
  return memory.apiToken ?? memory.settings?.apiToken ?? "";
}

export async function saveApiToken(token: string): Promise<void> {
  const normalized = typeof token === "string" ? token : "";
  memory.apiToken = normalized;
  if (memory.settings) {
    memory.settings.apiToken = normalized;
  }
  if (typeof figma !== "undefined" && figma.clientStorage) {
    try {
      await figma.clientStorage.setAsync(TOKEN_KEY, normalized);
      return;
    } catch (err) {
      console.warn("[dez] token write failed", err);
    }
  }
}

export async function clearApiToken(): Promise<void> {
  memory.apiToken = "";
  if (memory.settings) {
    memory.settings.apiToken = "";
  }
  if (typeof figma !== "undefined" && figma.clientStorage) {
    try {
      await figma.clientStorage.deleteAsync(TOKEN_KEY);
      return;
    } catch (err) {
      console.warn("[dez] token clear failed", err);
    }
  }
}
