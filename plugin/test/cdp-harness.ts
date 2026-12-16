import { fileURLToPath } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
import * as http from "node:http";
import * as net from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";

export const defaultPngBytes = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82
];

export interface DownloadedFile {
  name?: string;
  size: number;
  type: string;
  bytes: Uint8Array;
}

export class CdpHarness {
  private chromeProcess: ChildProcess | null = null;
  private httpServer: http.Server | null = null;
  private ws: WebSocket | null = null;
  private msgId = 1;
  private cdpPort = 0;
  private httpPort = 0;
  private pendingRequests = new Map<number, (res: any) => void>();

  private tmpProfile = "";

  static async create(): Promise<CdpHarness> {
    const harness = new CdpHarness();
    await harness.start();
    return harness;
  }

  private async getFreePort(): Promise<number> {
    return new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(port));
      });
    });
  }

  private async start(): Promise<void> {
    this.cdpPort = await this.getFreePort();
    this.httpPort = await this.getFreePort();

    const uiHtmlPath = fileURLToPath(new URL("../src/ui.html", import.meta.url));

    // Local HTTP server to serve the container and ui.html
    this.httpServer = http.createServer((req, res) => {
      const url = req.url || "/";
      if (url === "/" || url === "/index.html") {
        const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Test Harness</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: #1e1e1e;
    }
    #pluginUi {
      display: block;
      width: 100%;
      height: 100%;
      border: none;
    }
  </style>
</head>
<body style="margin:0;padding:0;overflow:hidden;">
  <iframe id="pluginUi" src="/ui.html" style="border:none;display:block;width:100%;height:100%;"></iframe>
  <script>
    window.capturedMessages = [];
    window.customAssetMap = {};

    window.sendToUi = (pluginMessage) => {
      const iframe = document.getElementById("pluginUi");
      if (iframe && iframe.contentWindow) {
        iframe.contentWindow.postMessage({ pluginMessage }, "*");
      }
    };

    window.addEventListener("message", (e) => {
      if (e.data && e.data.pluginMessage) {
        window.capturedMessages.push(e.data.pluginMessage);
        const msg = e.data.pluginMessage;
        if (msg.type === "GET_ASSET") {
          const key = msg.id + ":" + msg.kind;
          const custom = window.customAssetMap[key];
          setTimeout(() => {
            if (custom) {
              window.sendToUi({
                type: "ASSET",
                id: msg.id,
                kind: msg.kind,
                bytes: custom.bytes,
                error: custom.error
              });
            } else {
              window.sendToUi({
                type: "ASSET",
                id: msg.id,
                kind: msg.kind,
                bytes: ${JSON.stringify(defaultPngBytes)}
              });
            }
          }, 5);
        }
      }
    });
  </script>
</body>
</html>`;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (url === "/ui.html") {
        const content = fs.readFileSync(uiHtmlPath, "utf-8");
        // Inject download tracking inside ui.html
        const injected = content.replace(
          "<script>",
          `<script>
          window.downloadedFiles = [];
          const _origCreateObjectURL = URL.createObjectURL;
          URL.createObjectURL = function(blob) {
            const url = _origCreateObjectURL.call(URL, blob);
            blob.arrayBuffer().then((buf) => {
              window.downloadedFiles.push({
                size: blob.size,
                type: blob.type,
                bytes: Array.from(new Uint8Array(buf))
              });
            });
            return url;
          };
          `
        );
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(injected);
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) => {
      this.httpServer!.listen(this.httpPort, "127.0.0.1", () => resolve());
    });

    this.tmpProfile = `/tmp/opencode/chrome-ui-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    fs.mkdirSync(this.tmpProfile, { recursive: true });

    this.chromeProcess = spawn("/usr/bin/chromium", [
      "--headless=new",
      `--remote-debugging-port=${this.cdpPort}`,
      "--no-sandbox",
      "--disable-gpu",
      "--disable-extensions",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--disable-default-apps",
      "--disable-sync",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${this.tmpProfile}`,
      `http://127.0.0.1:${this.httpPort}/index.html`
    ]);

    // Poll until CDP is available
    let connected = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${this.cdpPort}/json/version`);
        if (res.ok) {
          connected = true;
          break;
        }
      } catch {
        // waiting
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    if (!connected) {
      throw new Error("Failed to connect to Chromium CDP on port " + this.cdpPort);
    }

    // Find page target
    const targets = await fetch(`http://127.0.0.1:${this.cdpPort}/json/list`).then((r) => r.json());
    const pageTarget = targets.find((t: any) => t.type === "page");
    if (!pageTarget) {
      throw new Error("No page target found in Chromium");
    }

    this.ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res) => (this.ws!.onopen = res as any));

    this.ws.onmessage = (event) => {
      const data = JSON.parse(event.data as string);
      if (data.id && this.pendingRequests.has(data.id)) {
        const handler = this.pendingRequests.get(data.id)!;
        this.pendingRequests.delete(data.id);
        handler(data);
      }
    };

    // Enable Page and Runtime domains
    await this.sendCdp("Page.enable");
    await this.sendCdp("Runtime.enable");

    // Wait until iframe is loaded
    await this.waitForIframeLoaded();
  }

  async sendCdp(method: string, params: any = {}): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error("WebSocket not open"));
      }
      const id = this.msgId++;
      this.pendingRequests.set(id, (res) => {
        if (res.error) {
          reject(new Error(`CDP error ${method}: ${JSON.stringify(res.error)}`));
        } else {
          resolve(res.result);
        }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluateHost<T = any>(expression: string): Promise<T> {
    const res = await this.sendCdp("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    return res?.result?.value;
  }

  async evalInUi<T = any>(expression: string): Promise<T> {
    const wrapped = `
      (() => {
        const iframe = document.getElementById("pluginUi");
        if (!iframe || !iframe.contentWindow) return undefined;
        return iframe.contentWindow.eval(${JSON.stringify(expression)});
      })()
    `;
    return this.evaluateHost<T>(wrapped);
  }

  async execInUi<T = any>(fnBody: string): Promise<T> {
    const wrapped = `
      (() => {
        const iframe = document.getElementById("pluginUi");
        if (!iframe || !iframe.contentWindow) return undefined;
        return iframe.contentWindow.eval(${JSON.stringify(`(() => { ${fnBody} })()`)});
      })()
    `;
    return this.evaluateHost<T>(wrapped);
  }

  async waitForIframeLoaded(timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const loaded = await this.evaluateHost<boolean>(`
        (() => {
          const iframe = document.getElementById("pluginUi");
          return Boolean(iframe && iframe.contentDocument && iframe.contentDocument.readyState === "complete");
        })()
      `);
      if (loaded) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("Timed out waiting for plugin UI iframe to load");
  }

  async sendToUi(pluginMessage: any): Promise<void> {
    await this.evaluateHost(`window.sendToUi(${JSON.stringify(pluginMessage)})`);
  }

  async setCustomAssetResponse(id: string, kind: string, response: { bytes?: number[]; error?: string }): Promise<void> {
    await this.evaluateHost(`
      window.customAssetMap[${JSON.stringify(`${id}:${kind}`)}] = ${JSON.stringify(response)};
    `);
  }

  async getCapturedMessages(): Promise<any[]> {
    return (await this.evaluateHost<any[]>("window.capturedMessages")) || [];
  }

  async clearCapturedMessages(): Promise<void> {
    await this.evaluateHost("window.capturedMessages = [];");
  }

  async getDownloadedFiles(): Promise<DownloadedFile[]> {
    const files = await this.evalInUi<any[]>("window.downloadedFiles || []");
    if (!files) return [];
    return files.map((f) => ({
      size: f.size,
      type: f.type,
      bytes: new Uint8Array(f.bytes)
    }));
  }

  async clearDownloadedFiles(): Promise<void> {
    await this.evalInUi("window.downloadedFiles = [];");
  }

  async clickInUi(selector: string): Promise<void> {
    const clicked = await this.evalInUi<boolean>(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (el) {
          el.click();
          return true;
        }
        return false;
      })()
    `);
    if (!clicked) {
      throw new Error(`Element not found to click: ${selector}`);
    }
  }


  async captureScreenshot(outputPath: string, options?: { clip?: boolean; width?: number; height?: number }): Promise<void> {
    const params: Record<string, any> = {
      format: "png",
      fromSurface: true,
    };
    if (options?.clip && options.width && options.height) {
      params.clip = {
        x: 0,
        y: 0,
        width: options.width,
        height: options.height,
        scale: 1,
      };
    }
    const res = await this.sendCdp("Page.captureScreenshot", params);
    if (res && res.data) {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from(res.data, "base64"));
    }
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.sendCdp("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
  }

  async getUiGeometry(): Promise<{
    iframeBoundingRect: { x: number; y: number; width: number; height: number };
    iframeInnerSize: { width: number; height: number };
    bodyScrollSize: { scrollWidth: number; clientWidth: number; scrollHeight: number; clientHeight: number };
  }> {
    const hostInfo = await this.evaluateHost(`
      (() => {
        const iframe = document.getElementById("pluginUi");
        if (!iframe) return null;
        const rect = iframe.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      })()
    `);
    const uiInfo = await this.evalInUi(`
      (() => {
        return {
          iframeInnerSize: { width: window.innerWidth, height: window.innerHeight },
          bodyScrollSize: {
            scrollWidth: document.body.scrollWidth,
            clientWidth: document.body.clientWidth,
            scrollHeight: document.body.scrollHeight,
            clientHeight: document.body.clientHeight,
          }
        };
      })()
    `);
    return {
      iframeBoundingRect: hostInfo || { x: 0, y: 0, width: 0, height: 0 },
      iframeInnerSize: uiInfo?.iframeInnerSize || { width: 0, height: 0 },
      bodyScrollSize: uiInfo?.bodyScrollSize || { scrollWidth: 0, clientWidth: 0, scrollHeight: 0, clientHeight: 0 },
    };
  }

  async close(): Promise<void> {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    if (this.chromeProcess) {
      try {
        this.chromeProcess.kill("SIGTERM");
        this.chromeProcess.kill("SIGKILL");
      } catch {}
      this.chromeProcess = null;
    }
    if (this.httpServer) {
      try {
        this.httpServer.close();
      } catch {}
      this.httpServer = null;
    }
    if (this.tmpProfile && fs.existsSync(this.tmpProfile)) {
      try {
        fs.rmSync(this.tmpProfile, { recursive: true, force: true });
      } catch {}
      this.tmpProfile = "";
    }
  }
}
