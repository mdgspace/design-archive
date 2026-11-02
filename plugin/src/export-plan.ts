import type { ElementV3, ExportReport, Settings } from "./types";

type RenderOptions = Pick<Settings, "includeSvg" | "includePng2x" | "concurrency">;
export type ExportOptions = Partial<RenderOptions & { localOnly: boolean }>;

export function exportConcurrency(value: number): number {
  return value > 1 ? 2 : 1;
}

export class ExportPlan {
  readonly requestedIds: readonly string[];
  readonly options: Readonly<RenderOptions & { localOnly: boolean }>;
  private readonly requested: Set<string>;
  private readonly elements = new Map<string, ElementV3>();
  // An upload can fail after its render is ready for local download.
  private readonly issues = new Map<string, string | null>();

  constructor(ids: string[], options: ExportOptions = {}, defaults?: RenderOptions) {
    this.requested = new Set(ids.filter((id) => typeof id === "string" && id.length > 0));
    this.requestedIds = [...this.requested];
    this.options = {
      localOnly: options.localOnly ?? false,
      includeSvg: options.includeSvg ?? defaults?.includeSvg ?? true,
      includePng2x: options.includePng2x ?? defaults?.includePng2x ?? true,
      concurrency: exportConcurrency(options.concurrency ?? defaults?.concurrency ?? 1),
    };
  }

  retryIds(ids: string[]): string[] {
    if (ids.length) return [...new Set(ids.filter((id) => this.requested.has(id)))];

    const { failed, skippedIds } = this.report();
    return [...failed.map(({ id }) => id), ...skippedIds];
  }

  recordRender(id: string, element: ElementV3): void {
    if (!this.requested.has(id)) return;
    this.elements.set(id, element);
    this.issues.delete(id);
  }

  recordIssue(id: string, error: string | null): void {
    if (this.requested.has(id)) this.issues.set(id, error);
  }

  renderedElements(): ElementV3[] {
    const rendered: ElementV3[] = [];
    for (const id of this.requestedIds) {
      const element = this.elements.get(id);
      if (element) rendered.push(element);
    }
    return rendered;
  }

  report(): ExportReport {
    const failed: ExportReport["failed"] = [];
    const skippedIds: string[] = [];
    for (const [id, error] of this.issues) {
      if (error === null) skippedIds.push(id);
      else failed.push({ id, error });
    }
    for (const id of this.requestedIds) {
      if (!this.elements.has(id) && !this.issues.has(id)) skippedIds.push(id);
    }

    return {
      requestedIds: [...this.requestedIds],
      failed,
      skippedIds,
      complete: failed.length === 0 && skippedIds.length === 0,
    };
  }
}
