import path from "node:path";

export interface AppConfig {
  port: number;
  dataDir: string;
  allowPrivateTargets: boolean;
  allowHttpTargets: boolean;
  probeTimeoutMs: number;
  crawlTimeoutMs: number;
  maxProbeConcurrency: number;
  crawlMaxBytes: number;
  probeMaxBytes: number;
  crawlMinIntervalMs: number;
  maxRedirects: number;
}

function booleanEnv(value: string | undefined, fallback = false): boolean {
  if (value === undefined) return fallback;
  return value.trim().toLowerCase() === "true";
}

function integerEnv(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, parsed));
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const defaults: AppConfig = {
    port: integerEnv(process.env.PORT, 8787, 1, 65_535),
    dataDir: path.resolve(process.env.KEYSCOPE_DATA_DIR?.trim() || ".data"),
    allowPrivateTargets: booleanEnv(process.env.ALLOW_PRIVATE_TARGETS),
    allowHttpTargets: booleanEnv(process.env.ALLOW_HTTP_TARGETS),
    probeTimeoutMs: integerEnv(process.env.PROBE_TIMEOUT_MS, 12_000, 500, 60_000),
    crawlTimeoutMs: integerEnv(process.env.CRAWL_TIMEOUT_MS, 15_000, 500, 60_000),
    maxProbeConcurrency: integerEnv(process.env.MAX_PROBE_CONCURRENCY, 3, 1, 10),
    crawlMaxBytes: integerEnv(process.env.CRAWL_MAX_BYTES, 1_048_576, 1_024, 5_242_880),
    probeMaxBytes: integerEnv(process.env.PROBE_MAX_BYTES, 2_097_152, 1_024, 8_388_608),
    crawlMinIntervalMs: integerEnv(process.env.CRAWL_MIN_INTERVAL_MS, 1_000, 0, 60_000),
    maxRedirects: integerEnv(process.env.MAX_REDIRECTS, 3, 0, 5),
  };

  return { ...defaults, ...overrides };
}
