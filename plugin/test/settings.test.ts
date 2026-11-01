import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SETTINGS,
  mergeSettings,
  saveSettings,
  loadSettings,
  loadApiToken,
  saveApiToken,
  clearApiToken,
} from "../src/settings";

test("settings accept an empty backend and reject malformed endpoints", () => {
  for (const apiBaseUrl of [
    "",
    "https://api.dez.example",
    "http-not-a-url",
    "https://user:secret@example.com",
    "https://example.com/?token=secret",
    "http://archive.example.org",
  ]) {
    assert.equal(mergeSettings({ apiBaseUrl }).apiBaseUrl, "");
  }
  assert.equal(
    mergeSettings({ apiBaseUrl: " https://archive.example.org/ " }).apiBaseUrl,
    "https://archive.example.org"
  );
  assert.equal(mergeSettings({ apiBaseUrl: "http://localhost:8787" }).apiBaseUrl, "http://localhost:8787");
});

test("placeholder domain rejection catches uppercase, port, and path variants case-insensitively", () => {
  const rejectedVariants = [
    "https://api.dez.example",
    "https://API.DEZ.EXAMPLE",
    "https://Api.Dez.Example",
    "https://api.dez.example:443",
    "https://api.dez.example:8443",
    "https://API.DEZ.EXAMPLE:8443",
    "https://api.dez.example/v1",
    "https://api.dez.example/v1/archive",
    "https://API.DEZ.EXAMPLE/v1",
    "https://api.dez.example:443/v1",
    "http://api.dez.example",
    "http://api.dez.example:8787",
    "http://API.DEZ.EXAMPLE:8787/v1",
    "https://api.dez.example.",
    "https://api.dez.example/",
    "  https://api.dez.example/  ",
    "https://API.DEZ.EXAMPLE:443/",
  ];
  for (const url of rejectedVariants) {
    assert.equal(
      mergeSettings({ apiBaseUrl: url }).apiBaseUrl,
      "",
      `Expected placeholder variant ${url} to be rejected`
    );
  }
});

test("preserves empty offline, accepts valid HTTP loopback, and accepts HTTPS real baseURL", () => {
  // Empty / offline
  assert.equal(mergeSettings({ apiBaseUrl: "" }).apiBaseUrl, "");
  assert.equal(mergeSettings({ apiBaseUrl: "   " }).apiBaseUrl, "");
  assert.equal(mergeSettings({ apiBaseUrl: null }).apiBaseUrl, "");
  assert.equal(mergeSettings({ apiBaseUrl: undefined }).apiBaseUrl, "");

  // HTTP loopback
  assert.equal(mergeSettings({ apiBaseUrl: "http://localhost" }).apiBaseUrl, "http://localhost");
  assert.equal(mergeSettings({ apiBaseUrl: "http://localhost:8787" }).apiBaseUrl, "http://localhost:8787");
  assert.equal(mergeSettings({ apiBaseUrl: "http://127.0.0.1" }).apiBaseUrl, "http://127.0.0.1");
  assert.equal(mergeSettings({ apiBaseUrl: "http://127.0.0.1:8787" }).apiBaseUrl, "http://127.0.0.1:8787");
  assert.equal(mergeSettings({ apiBaseUrl: "http://[::1]" }).apiBaseUrl, "http://[::1]");
  assert.equal(mergeSettings({ apiBaseUrl: "http://[::1]:8787" }).apiBaseUrl, "http://[::1]:8787");
  assert.equal(mergeSettings({ apiBaseUrl: "http://localhost:8787/v1" }).apiBaseUrl, "http://localhost:8787/v1");

  // Non-loopback HTTP rejected
  assert.equal(mergeSettings({ apiBaseUrl: "http://remote.dez.example.org" }).apiBaseUrl, "");
  assert.equal(mergeSettings({ apiBaseUrl: "http://192.168.1.10:8787" }).apiBaseUrl, "");

  // HTTPS real baseURL
  assert.equal(
    mergeSettings({ apiBaseUrl: "https://archive.corp.com" }).apiBaseUrl,
    "https://archive.corp.com"
  );
  assert.equal(
    mergeSettings({ apiBaseUrl: "https://archive.corp.com:8443/api/v1/" }).apiBaseUrl,
    "https://archive.corp.com:8443/api/v1"
  );

  // Reject credentials, query parameters, fragment, and invalid ports
  assert.equal(mergeSettings({ apiBaseUrl: "https://user:pass@archive.corp.com" }).apiBaseUrl, "");
  assert.equal(mergeSettings({ apiBaseUrl: "https://archive.corp.com?token=abc" }).apiBaseUrl, "");
  assert.equal(mergeSettings({ apiBaseUrl: "https://archive.corp.com#section" }).apiBaseUrl, "");
  assert.equal(mergeSettings({ apiBaseUrl: "https://archive.corp.com:0" }).apiBaseUrl, "");
  assert.equal(mergeSettings({ apiBaseUrl: "https://archive.corp.com:65536" }).apiBaseUrl, "");
  assert.equal(mergeSettings({ apiBaseUrl: "https://archive.corp.com:99999" }).apiBaseUrl, "");
});

test("saving settings keeps tokens in their own key; clearing removes in-memory fallback too", async () => {
  const data = new Map<string, unknown>();
  const runtime = globalThis as unknown as { figma?: unknown };
  const previous = runtime.figma;
  let broken = false;
  runtime.figma = {
    clientStorage: {
      async getAsync(key: string) {
        if (broken) throw new Error("storage unavailable");
        return data.get(key);
      },
      async setAsync(key: string, value: unknown) {
        data.set(key, value);
      },
      async deleteAsync(key: string) {
        data.delete(key);
      },
    },
  };
  try {
    await saveSettings({ ...mergeSettings({}), apiToken: "test-token" });
    assert.equal((data.get("dez.settings.v1") as { apiToken?: string }).apiToken || "", "");
    assert.equal(await loadApiToken(), "test-token");
    assert.equal((await loadSettings()).apiToken, "test-token");
    await clearApiToken();
    broken = true;
    assert.equal(await loadApiToken(), "");
  } finally {
    if (previous === undefined) delete runtime.figma;
    else runtime.figma = previous;
  }
});

test("DEFAULT_SETTINGS is frozen; no-clientStorage path does not mutate defaults or resurrect token", async () => {
  const runtime = globalThis as unknown as { figma?: unknown };
  const previous = runtime.figma;
  delete runtime.figma;

  try {
    // 1. DEFAULT_SETTINGS must be frozen
    assert.equal(Object.isFrozen(DEFAULT_SETTINGS), true, "DEFAULT_SETTINGS must be frozen");
    assert.equal(DEFAULT_SETTINGS.apiToken, "", "DEFAULT_SETTINGS token must be empty");

    // Mutation attempts on frozen object must fail
    assert.throws(() => {
      "use strict";
      // @ts-expect-error Mutating frozen object
      DEFAULT_SETTINGS.apiToken = "forbidden";
    }, /Cannot assign to read only property/);

    // 2. Load settings without clientStorage, then save an API token
    const s1 = await loadSettings();
    assert.equal(s1.apiToken, "");

    await saveApiToken("ephemeral-token");
    assert.equal(await loadApiToken(), "ephemeral-token");
    assert.equal((await loadSettings()).apiToken, "ephemeral-token");

    // 3. Verify DEFAULT_SETTINGS was NOT mutated by saveApiToken
    assert.equal(DEFAULT_SETTINGS.apiToken, "", "DEFAULT_SETTINGS token must remain empty");

    // 4. Clear the token and ensure mergeSettings({}) does NOT resurrect it
    await clearApiToken();
    assert.equal(await loadApiToken(), "");
    assert.equal((await loadSettings()).apiToken, "");
    assert.equal(mergeSettings({}).apiToken, "", "Token must not resurrect in merged defaults");
    assert.equal(DEFAULT_SETTINGS.apiToken, "");
  } finally {
    if (previous !== undefined) runtime.figma = previous;
  }
});

test("no-clientStorage path preserves saveApiToken called before loadSettings", async () => {
  const runtime = globalThis as unknown as { figma?: unknown };
  const previous = runtime.figma;
  delete runtime.figma;

  try {
    // Save token before any loadSettings call
    await saveApiToken("early-token");
    assert.equal(await loadApiToken(), "early-token");

    const loaded = await loadSettings();
    assert.equal(loaded.apiToken, "early-token");
    assert.equal(DEFAULT_SETTINGS.apiToken, "");

    await clearApiToken();
    assert.equal(await loadApiToken(), "");
    assert.equal((await loadSettings()).apiToken, "");
  } finally {
    if (previous !== undefined) runtime.figma = previous;
  }
});

test("legacy token in stored settings blob is stripped and never resurrected", async () => {
  const data = new Map<string, unknown>();
  // Pre-seed storage with a legacy settings blob that improperly stored an apiToken
  data.set("dez.settings.v1", {
    apiBaseUrl: "https://backend.corp.internal",
    apiToken: "legacy-leaked-token",
    granularity: "fine",
    concurrency: 2,
  });
  // Token key is empty (e.g. user previously cleared token or it was never saved under TOKEN_KEY)

  const runtime = globalThis as unknown as { figma?: unknown };
  const previous = runtime.figma;
  runtime.figma = {
    clientStorage: {
      async getAsync(key: string) {
        return data.get(key);
      },
      async setAsync(key: string, value: unknown) {
        data.set(key, value);
      },
      async deleteAsync(key: string) {
        data.delete(key);
      },
    },
  };

  try {
    const loaded = await loadSettings();
    assert.equal(loaded.apiBaseUrl, "https://backend.corp.internal");
    assert.equal(loaded.granularity, "fine");
    assert.equal(loaded.concurrency, 2);
    // Token must NOT resurrect from the legacy settings blob
    assert.equal(loaded.apiToken, "", "Legacy token in settings blob must not resurrect");
    assert.equal(await loadApiToken(), "");

    // The stored settings blob in clientStorage must have been sanitized
    const storedBlob = data.get("dez.settings.v1") as { apiToken?: string };
    assert.equal(storedBlob.apiToken, "", "Stored settings blob must have token stripped");
  } finally {
    if (previous === undefined) delete runtime.figma;
    else runtime.figma = previous;
  }
});

test("clientStorage failures degrade gracefully without throwing and keep in-memory state", async () => {
  const runtime = globalThis as unknown as { figma?: unknown };
  const previous = runtime.figma;
  runtime.figma = {
    clientStorage: {
      async getAsync() {
        throw new Error("Disk full");
      },
      async setAsync() {
        throw new Error("Disk full");
      },
      async deleteAsync() {
        throw new Error("Disk full");
      },
    },
  };

  try {
    // Saving settings does not throw even if storage fails
    const saved = await saveSettings({
      ...mergeSettings({}),
      apiBaseUrl: "https://resilient.corp.com",
      apiToken: "resilient-token",
    });
    assert.equal(saved.apiBaseUrl, "https://resilient.corp.com");
    assert.equal(saved.apiToken, "resilient-token");

    // Loading settings preserves in-memory settings
    const loaded = await loadSettings();
    assert.equal(loaded.apiBaseUrl, "https://resilient.corp.com");
    assert.equal(loaded.apiToken, "resilient-token");
    assert.equal(await loadApiToken(), "resilient-token");

    // Clearing token degrades gracefully
    await clearApiToken();
    assert.equal(await loadApiToken(), "");
    assert.equal((await loadSettings()).apiToken, "");
  } finally {
    if (previous === undefined) delete runtime.figma;
    else runtime.figma = previous;
  }
});

test("mergeSettings sanitizes granularity, clamps concurrency, and isolates returns", async () => {
  // Concurrency clamping: 1..2
  assert.equal(mergeSettings({ concurrency: 0 }).concurrency, 1);
  assert.equal(mergeSettings({ concurrency: -10 }).concurrency, 1);
  assert.equal(mergeSettings({ concurrency: 1 }).concurrency, 1);
  assert.equal(mergeSettings({ concurrency: 2 }).concurrency, 2);
  assert.equal(mergeSettings({ concurrency: 5 }).concurrency, 2);
  assert.equal(mergeSettings({ concurrency: NaN }).concurrency, 1);
  assert.equal(mergeSettings({ concurrency: Infinity }).concurrency, 1);
  assert.equal(mergeSettings({ concurrency: "2" }).concurrency, 1);

  // Granularity sanitization
  assert.equal(mergeSettings({ granularity: "fine" }).granularity, "fine");
  assert.equal(mergeSettings({ granularity: "balanced" }).granularity, "balanced");
  assert.equal(mergeSettings({ granularity: "coarse" }).granularity, "coarse");
  assert.equal(mergeSettings({ granularity: "extreme" }).granularity, "balanced");
  assert.equal(mergeSettings({ granularity: null }).granularity, "balanced");

  // Boolean types strictly checked
  assert.equal(mergeSettings({ includeSvg: false }).includeSvg, false);
  assert.equal(mergeSettings({ includeSvg: "false" }).includeSvg, true); // non-boolean falls back to default true
  assert.equal(mergeSettings({ includePng2x: false }).includePng2x, false);
  assert.equal(mergeSettings({ includePng2x: 0 }).includePng2x, true);
  assert.equal(mergeSettings({ reexportArchived: true }).reexportArchived, true);
  assert.equal(mergeSettings({ reexportArchived: 1 }).reexportArchived, false);
  assert.equal(mergeSettings({ thumbnails: false }).thumbnails, false);
  assert.equal(mergeSettings({ thumbnails: null }).thumbnails, true);

  // Return values from loadSettings/saveSettings are cloned and cannot be mutated by caller
  const s1 = await loadSettings();
  s1.granularity = "coarse";
  s1.concurrency = 99;
  const s2 = await loadSettings();
  assert.notEqual(s2.concurrency, 99);
});
