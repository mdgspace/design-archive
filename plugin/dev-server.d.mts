import type * as http from "node:http";

export interface ContractServerOptions {
  host?: string;
  port?: number;
  expectedToken?: string;
}

export interface StartServerOptions extends ContractServerOptions {}

export interface ContractServerInstance {
  server: http.Server;
  host: string;
  port: number;
  baseUrl: string;
  reset(): void;
  getBatches(): Map<string, any>;
  getCommittedArchives(): Map<string, any>;
  getAssetStore(): Map<string, any>;
  close(): Promise<void>;
}

export function createContractServer(options?: ContractServerOptions): {
  server: http.Server;
  reset(): void;
  getBatches(): Map<string, any>;
  getCommittedArchives(): Map<string, any>;
  getAssetStore(): Map<string, any>;
};

export function startServer(options?: StartServerOptions): Promise<ContractServerInstance>;
