export class NetworkInterruptedError extends Error {
  public readonly recovered: boolean;

  constructor(message: string, recovered: boolean) {
    super(message);
    this.name = "NetworkInterruptedError";
    this.recovered = recovered;
  }
}

/** A remote service refused for now (rate limit or server error): try again later. */
export class ServiceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServiceUnavailableError";
  }
}

const NETWORK_ERROR_RE =
  /fetch failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|socket hang up|could not resolve host|network is unreachable/i;

export function isNetworkError(text: string): boolean {
  return NETWORK_ERROR_RE.test(text);
}

export interface NetworkGuardOptions {
  urls: string[];
  log: (msg: string) => void;
  probe?: (url: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  deadline?: number | null;
}

async function defaultProbe(url: string): Promise<boolean> {
  try {
    await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(5000) });
    return true;
  } catch {
    return false;
  }
}

export class NetworkGuard {
  private urls: string[];
  private log: (msg: string) => void;
  private probe: (url: string) => Promise<boolean>;
  private sleep: (ms: number) => Promise<void>;
  private now: () => number;
  private pollMs: number;
  private deadline: number | null;

  constructor(options: NetworkGuardOptions) {
    this.urls = options.urls;
    this.log = options.log;
    this.probe = options.probe ?? defaultProbe;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = options.now ?? (() => Date.now());
    this.pollMs = options.pollMs ?? 15000;
    this.deadline = options.deadline ?? null;
  }

  public async isOnline(): Promise<boolean> {
    for (const url of this.urls) {
      if (!(await this.probe(url))) return false;
    }
    return true;
  }

  public async waitUntilOnline(where: string): Promise<{ online: boolean; waited: boolean }> {
    if (await this.isOnline()) return { online: true, waited: false };

    // Ignore a blip: probe once more after a short pause.
    await this.sleep(2000);
    if (await this.isOnline()) return { online: true, waited: false };

    const start = this.now();
    this.log(`network_down: ${where}`);
    for (;;) {
      if (this.deadline !== null && this.now() >= this.deadline) {
        this.log(`network_gave_up: ${where} after ${Math.round((this.now() - start) / 1000)}s`);
        return { online: false, waited: true };
      }
      await this.sleep(this.pollMs);
      if (await this.isOnline()) {
        this.log(`network_up: ${where} after ${Math.round((this.now() - start) / 1000)}s`);
        return { online: true, waited: true };
      }
    }
  }
}
