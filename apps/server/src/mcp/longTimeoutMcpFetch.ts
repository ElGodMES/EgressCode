import * as NodeModule from "node:module";

export const MCP_BRIDGE_HEADERS_TIMEOUT_MS = 15 * 60 * 1_000;

interface UndiciAgent {
  close(): Promise<void>;
}

interface UndiciModule {
  readonly Agent?: new (options: {
    readonly allowH2?: boolean;
    readonly headersTimeout?: number;
    readonly bodyTimeout?: number;
  }) => UndiciAgent;
  readonly fetch?: (
    url: string,
    init?: Omit<RequestInit, "dispatcher"> & { readonly dispatcher?: UndiciAgent },
  ) => Promise<Response>;
}

export interface ManagedLongTimeoutMcpFetch {
  readonly fetchImplementation: (url: string, init?: RequestInit) => Promise<Response>;
  readonly close: () => Promise<void>;
}

export interface CreateLongTimeoutMcpFetchOptions {
  readonly loadUndici?: (() => UndiciModule) | undefined;
  readonly onWarning?: ((message: string) => void) | undefined;
}

const UNDICI_FALLBACK_WARNING =
  "Long-timeout MCP fetch could not load undici; falling back to global fetch with default headers timeout.";

const defaultLoadUndici = (): UndiciModule =>
  NodeModule.createRequire(import.meta.url)("undici") as UndiciModule;

const defaultWarn = (message: string): void => {
  process.stderr.write(`${message}\n`);
};

export function createLongTimeoutMcpFetch(
  options?: CreateLongTimeoutMcpFetchOptions,
): ManagedLongTimeoutMcpFetch {
  const loadUndici = options?.loadUndici ?? defaultLoadUndici;
  const warn = options?.onWarning ?? defaultWarn;
  try {
    const undici = loadUndici();
    if (typeof undici.Agent !== "function" || typeof undici.fetch !== "function") {
      warn(UNDICI_FALLBACK_WARNING);
      return { fetchImplementation: fetch, close: () => Promise.resolve() };
    }
    const undiciFetch = undici.fetch;
    const agent = new undici.Agent({
      allowH2: false,
      headersTimeout: MCP_BRIDGE_HEADERS_TIMEOUT_MS,
      bodyTimeout: 0,
    });
    return {
      // Pair undici's Agent with its own fetch so Electron/Node 22-24's older
      // built-in undici does not pass an incompatible handler to undici 8.
      fetchImplementation: (url, init) => undiciFetch(url, { ...init, dispatcher: agent }),
      close: () => agent.close().catch(() => undefined),
    };
  } catch {
    warn(UNDICI_FALLBACK_WARNING);
    return { fetchImplementation: fetch, close: () => Promise.resolve() };
  }
}
