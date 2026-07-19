import type { NextFunction, Request, RequestHandler, Response } from "express";
import express from "express";
import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { domainToASCII } from "node:url";
import helmet from "helmet";
import pLimit from "p-limit";
import { z, ZodError } from "zod";

import type { AppConfig } from "./config.js";
import { loadConfig } from "./config.js";
import { SourceCrawler } from "./crawler.js";
import { assertSafeUrl, NetworkSafetyError, SafeNetworkClient } from "./network.js";
import {
  chatCompletion,
  extractChatText,
  normalizeOpenAiBaseUrl,
  OpenAiRequestError,
  probeCredential,
} from "./openai.js";
import { VaultStore } from "./store.js";
import type {
  Credential,
  CredentialStatus,
  ProbeResult,
  Source,
  SourceRunResult,
} from "./types.js";

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const asyncRoute = (
  handler: (request: Request, response: Response) => Promise<void>,
): RequestHandler => (request, response, next) => {
  void handler(request, response).catch(next);
};

const sourceInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  url: z.string().trim().min(1).max(2_048),
  defaultBaseUrl: z.string().trim().max(2_048).optional(),
  authorizationNote: z.string().trim().min(12).max(500).optional(),
  enabled: z.boolean().optional(),
});

const sourceUpdateSchema = sourceInputSchema.partial().refine(
  (value) => Object.keys(value).length > 0,
  "At least one source field must be supplied",
);

const importEntrySchema = z.object({
  key: z.string().trim().min(1).max(2_048).optional(),
  apiKey: z.string().trim().min(1).max(2_048).optional(),
  baseUrl: z.string().trim().min(1).max(2_048),
  label: z.string().trim().min(1).max(120).optional(),
}).refine((entry) => Boolean(entry.key || entry.apiKey), "Each entry must contain a key");

const importSchema = z.object({
  entries: z.array(importEntrySchema).min(1).max(500).optional(),
  credentials: z.array(importEntrySchema).min(1).max(500).optional(),
  authorized: z.literal(true),
}).refine((value) => Boolean(value.entries?.length || value.credentials?.length), "No credentials supplied");

const probeBatchSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(500).optional(),
  all: z.boolean().optional(),
}).refine((value) => value.all === true || Boolean(value.ids?.length), "Supply ids or all: true");

const chatSchema = z.object({
  credentialId: z.string().uuid(),
  model: z.string().trim().min(1).max(300),
  messages: z.array(z.object({
    role: z.enum(["system", "user", "assistant", "tool"]),
    content: z.string().min(1).max(20_000),
    name: z.string().trim().min(1).max(100).optional(),
    tool_call_id: z.string().trim().min(1).max(200).optional(),
  })).min(1).max(50),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(32_768).optional(),
});

const proxySettingsSchema = z.object({
  enabled: z.boolean(),
  protocol: z.enum(["http", "socks5"]),
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65_535),
  username: z.string().max(256).optional(),
  password: z.string().max(1_024).optional(),
  clearAuthentication: z.boolean().optional(),
}).strict().superRefine((value, context) => {
  const hasUsername = value.username !== undefined;
  const hasPassword = value.password !== undefined;
  if (hasUsername !== hasPassword) {
    context.addIssue({
      code: "custom",
      message: "Proxy username and password must be supplied together",
      path: hasUsername ? ["password"] : ["username"],
    });
  }
  if (value.clearAuthentication && (hasUsername || hasPassword)) {
    context.addIssue({
      code: "custom",
      message: "clearAuthentication cannot be combined with proxy credentials",
      path: ["clearAuthentication"],
    });
  }
  if (hasUsername && hasPassword && !value.username && !value.password) {
    context.addIssue({
      code: "custom",
      message: "Proxy authentication cannot be empty",
      path: ["username"],
    });
  }
  if (
    value.protocol === "socks5"
    && hasUsername
    && hasPassword
    && (Buffer.byteLength(value.username ?? "", "utf8") > 255
      || Buffer.byteLength(value.password ?? "", "utf8") > 255)
  ) {
    context.addIssue({
      code: "custom",
      message: "SOCKS5 username and password must each be at most 255 bytes",
      path: ["username"],
    });
  }
  if (
    value.protocol === "socks5"
    && hasUsername
    && hasPassword
    && (!value.username || !value.password)
  ) {
    context.addIssue({
      code: "custom",
      message: "SOCKS5 username and password cannot be empty",
      path: ["username"],
    });
  }
  if (value.protocol === "http" && value.username?.includes(":")) {
    context.addIssue({
      code: "custom",
      message: "HTTP proxy usernames cannot contain a colon",
      path: ["username"],
    });
  }
});

function normalizeProxyHost(input: string): string {
  let host = input.trim();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (isIP(host)) return host.toLowerCase();
  if (/[/\\@:?#\s\u0000-\u001f\u007f]/.test(host)) {
    throw new ApiError(400, "INVALID_PROXY_HOST", "Proxy host must be a hostname or IP address");
  }
  host = domainToASCII(host).toLowerCase().replace(/\.$/, "");
  const labels = host.split(".");
  if (
    !host
    || host.length > 253
    || labels.some((label) => !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
  ) {
    throw new ApiError(400, "INVALID_PROXY_HOST", "Proxy host must be a hostname or IP address");
  }
  return host;
}

function sourceDto(source: Source) {
  return {
    ...source,
    status: source.lastRunStatus,
    lastCollectedAt: source.lastRunAt ?? null,
    discoveredCount: source.lastFoundCount,
    importedCount: source.lastImportedCount,
    lastError: source.lastRunStatus === "error" ? source.lastRunMessage ?? null : null,
  };
}

function credentialDto(credential: Credential, sourceName?: string | null) {
  return {
    ...credential,
    masked: credential.mask,
    lastCheckedAt: credential.checkedAt ?? null,
    failureReason: credential.lastError ?? null,
    sourceName: sourceName ?? null,
  };
}

function safeMessage(error: unknown): string {
  if (error instanceof NetworkSafetyError || error instanceof ApiError) return error.message.slice(0, 300);
  if (error instanceof Error) return error.message.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 300);
  return "Operation failed";
}

function routeParam(request: Request, name: string): string {
  const value = request.params[name];
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}

function statusCounts(results: ProbeResult[], skipped = 0) {
  const count = (status: CredentialStatus) => results.filter((result) => result.status === status).length;
  return {
    checked: results.length,
    usable: count("usable"),
    authFailed: count("auth_failed"),
    rateLimited: count("rate_limited"),
    quotaExhausted: count("quota_exhausted"),
    forbidden: count("forbidden"),
    unreachable: count("unreachable"),
    skipped,
  };
}

export function chatErrorAffectsCredentialStatus(status: CredentialStatus): boolean {
  return ["auth_failed", "rate_limited", "quota_exhausted", "forbidden"].includes(status);
}

export interface CreateAppOptions {
  config?: Partial<AppConfig>;
  store?: VaultStore;
  networkClient?: SafeNetworkClient;
  clientDir?: string | false;
}

function localAuthorityAllowed(authority: string | undefined, configPort: number): boolean {
  if (!authority || /[\s/@\\]/.test(authority)) return false;
  try {
    const parsed = new URL(`http://${authority}`);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!["127.0.0.1", "localhost", "::1"].includes(hostname)) return false;
    if (process.env.NODE_ENV === "test") return true;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
    return port === configPort || port === 5_173;
  } catch {
    return false;
  }
}

function localMutationOriginAllowed(origin: string, configPort: number): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return false;
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!["127.0.0.1", "localhost", "::1"].includes(hostname)) return false;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80;
    return port === configPort || port === 5_173;
  } catch {
    return false;
  }
}

export async function createApp(options: CreateAppOptions = {}) {
  const config = loadConfig(options.config);
  const store = options.store ?? new VaultStore(config.dataDir);
  await store.init();
  const networkClient = options.networkClient ?? new SafeNetworkClient({
    allowPrivateTargets: config.allowPrivateTargets,
    allowHttpTargets: config.allowHttpTargets,
  });
  networkClient.setProxyProvider(() => store.getProxyConnection());
  const crawler = new SourceCrawler(networkClient, config);
  const probeLimit = pLimit(config.maxProbeConcurrency);
  const probeHostLimits = new Map<string, ReturnType<typeof pLimit>>();
  const app = express();
  app.disable("x-powered-by");
  app.use(helmet({ crossOriginResourcePolicy: false }));
  app.use((_request, response, next) => {
    response.setHeader("cache-control", "no-store");
    next();
  });
  app.use((request, _response, next) => {
    if (!localAuthorityAllowed(request.headers.host, config.port)) {
      next(new ApiError(403, "HOST_FORBIDDEN", "Request Host is not allowed"));
      return;
    }
    const origin = request.headers.origin;
    if (
      origin
      && !["GET", "HEAD", "OPTIONS"].includes(request.method)
      && !localMutationOriginAllowed(origin, config.port)
    ) {
      next(new ApiError(403, "ORIGIN_FORBIDDEN", "Request Origin is not allowed"));
      return;
    }
    next();
  });
  app.use(express.json({ limit: "512kb", strict: true }));

  const normalizeAndValidateBaseUrl = async (input: string): Promise<string> => {
    const normalized = normalizeOpenAiBaseUrl(input);
    const safe = await assertSafeUrl(normalized, {
      allowPrivateTargets: config.allowPrivateTargets,
      allowHttpTargets: config.allowHttpTargets,
    });
    return normalizeOpenAiBaseUrl(safe.toString());
  };

  const overview = async () => {
    const [sources, credentials] = await Promise.all([store.listSources(), store.listCredentials()]);
    const checked = credentials.filter((credential) => credential.latencyMs !== undefined);
    const modelCount = new Set(credentials.flatMap((credential) => credential.models)).size;
    const lastCollectionAt = sources.map((source) => source.lastRunAt).filter(Boolean).sort().at(-1) ?? null;
    return {
      sourceCount: sources.length,
      credentialCount: credentials.length,
      validCount: credentials.filter((credential) => credential.status === "usable").length,
      uncheckedCount: credentials.filter((credential) => credential.status === "unchecked").length,
      modelCount,
      averageLatencyMs: checked.length
        ? Math.round(checked.reduce((sum, credential) => sum + (credential.latencyMs ?? 0), 0) / checked.length)
        : null,
      lastCollectionAt,
      statuses: Object.fromEntries([
        "usable", "auth_failed", "rate_limited", "quota_exhausted", "forbidden", "unreachable", "unchecked",
      ].map((status) => [status, credentials.filter((credential) => credential.status === status).length])),
      recentActivity: await store.listActivities(20),
    };
  };

  const runSource = async (sourceId: string): Promise<SourceRunResult> => {
    const source = await store.getSource(sourceId);
    if (!source) throw new ApiError(404, "SOURCE_NOT_FOUND", "Source was not found");
    if (!source.enabled) throw new ApiError(409, "SOURCE_DISABLED", "Source is disabled");
    await store.updateSource(source.id, {
      lastRunStatus: "running",
      lastRunMessage: null,
      lastRunAt: new Date().toISOString(),
    });
    const startedAt = Date.now();
    try {
      const entries = await crawler.crawl(source);
      let imported = 0;
      let duplicates = 0;
      let rejected = 0;
      for (const entry of entries) {
        try {
          const baseUrl = await normalizeAndValidateBaseUrl(entry.baseUrl);
          const result = await store.importCredential({
            apiKey: entry.key,
            baseUrl,
            label: entry.label,
            sourceId: source.id,
          });
          if (result.imported) imported += 1;
          else duplicates += 1;
        } catch {
          rejected += 1;
        }
      }
      await store.updateSource(source.id, {
        lastRunStatus: "success",
        lastRunMessage: `${entries.length} public declarations processed`,
        lastFoundCount: entries.length,
        lastImportedCount: imported,
      });
      await store.addActivity({
        type: "source_run",
        level: "success",
        message: `Source collection completed: ${imported} imported`,
        sourceId: source.id,
        metadata: { discovered: entries.length, imported, duplicates, rejected },
      });
      return {
        sourceId: source.id,
        found: entries.length,
        imported,
        duplicates,
        rejected,
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      const message = safeMessage(error);
      await store.updateSource(source.id, {
        lastRunStatus: "error",
        lastRunMessage: message,
        lastFoundCount: 0,
        lastImportedCount: 0,
      });
      await store.addActivity({
        type: "source_run",
        level: "error",
        message,
        sourceId: source.id,
      });
      throw new ApiError(502, "SOURCE_COLLECTION_FAILED", message);
    }
  };

  const probeOne = async (credentialId: string): Promise<ProbeResult> => {
    const stored = await store.getCredentialWithSecret(credentialId);
    if (!stored) throw new ApiError(404, "CREDENTIAL_NOT_FOUND", "Credential was not found");
    const result = await probeCredential({
      apiKey: stored.apiKey,
      baseUrl: stored.credential.baseUrl,
    }, { client: networkClient, config });
    await store.updateCredentialProbe(credentialId, {
      status: result.status,
      models: result.models,
      checkedAt: result.checkedAt,
      latencyMs: result.latencyMs,
      lastError: result.error ?? null,
    });
    await store.addActivity({
      type: "credential_probe",
      level: result.status === "usable" ? "success" : "warning",
      message: result.status === "usable" ? `Probe succeeded with ${result.models.length} models` : `Probe result: ${result.status}`,
      credentialId,
      metadata: { status: result.status, latencyMs: result.latencyMs, modelCount: result.models.length },
    });
    return result;
  };

  const probeHostKey = (baseUrl: string): string => new URL(baseUrl).hostname.toLowerCase();
  const probeHostLimit = (baseUrl: string): ReturnType<typeof pLimit> => {
    const key = probeHostKey(baseUrl);
    const existing = probeHostLimits.get(key);
    if (existing) return existing;
    const created = pLimit(1);
    probeHostLimits.set(key, created);
    return created;
  };

  const probeMany = async (ids: string[]) => {
    const credentials = await store.listCredentials();
    const credentialsById = new Map(credentials.map((credential) => [credential.id, credential]));
    const stoppedHosts = new Set<string>();
    const settled = await Promise.all(ids.map(async (id) => {
      const credential = credentialsById.get(id);
      if (!credential) return { skipped: true } as const;
      const hostKey = probeHostKey(credential.baseUrl);
      return probeHostLimit(credential.baseUrl)(async () => {
        if (stoppedHosts.has(hostKey)) return { skipped: true } as const;
        try {
          const result = await probeLimit(() => probeOne(id));
          if (result.status === "rate_limited" || result.status === "quota_exhausted") {
            stoppedHosts.add(hostKey);
          }
          return { skipped: false, result } as const;
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) return { skipped: true } as const;
          throw error;
        }
      });
    }));
    const results = settled.flatMap((outcome) => outcome.skipped ? [] : [outcome.result]);
    const skipped = settled.filter((outcome) => outcome.skipped).length;
    return { results, summary: statusCounts(results, skipped) };
  };

  app.get("/api/settings/proxy", asyncRoute(async (_request, response) => {
    response.json({ data: await store.getProxySettings() });
  }));

  app.put("/api/settings/proxy", asyncRoute(async (request, response) => {
    const input = proxySettingsSchema.parse(request.body);
    const authentication = input.clearAuthentication
      ? null
      : input.username !== undefined && input.password !== undefined
        ? { username: input.username, password: input.password }
        : undefined;
    const summary = await store.setProxySettings({
      enabled: input.enabled,
      protocol: input.protocol,
      host: normalizeProxyHost(input.host),
      port: input.port,
      authentication,
    });
    response.json({ data: summary });
  }));

  app.delete("/api/settings/proxy", asyncRoute(async (_request, response) => {
    response.json({ data: await store.deleteProxySettings() });
  }));

  app.get("/api/health", asyncRoute(async (_request, response) => {
    const snapshot = await store.snapshot();
    response.json({ data: { ok: true, service: "keyscope", storeVersion: snapshot.version } });
  }));

  app.get("/api/overview", asyncRoute(async (_request, response) => {
    response.json({ data: await overview() });
  }));
  app.get("/api/stats", asyncRoute(async (_request, response) => {
    response.json({ data: await overview() });
  }));
  app.get("/api/activity", asyncRoute(async (request, response) => {
    const limit = Number.parseInt(String(request.query.limit ?? "50"), 10);
    response.json({ data: { items: await store.listActivities(Number.isFinite(limit) ? limit : 50) } });
  }));

  app.get("/api/sources", asyncRoute(async (_request, response) => {
    const sources = await store.listSources();
    response.json({ data: { items: sources.map(sourceDto), total: sources.length } });
  }));
  app.post("/api/sources", asyncRoute(async (request, response) => {
    const input = sourceInputSchema.parse(request.body);
    const safeUrl = await assertSafeUrl(input.url, {
      allowPrivateTargets: config.allowPrivateTargets,
      allowHttpTargets: config.allowHttpTargets,
    });
    const defaultBaseUrl = input.defaultBaseUrl
      ? await normalizeAndValidateBaseUrl(input.defaultBaseUrl)
      : undefined;
    const source = await store.createSource({
      name: input.name,
      url: safeUrl.toString(),
      hostname: safeUrl.hostname,
      defaultBaseUrl,
      authorizationNote: input.authorizationNote,
      enabled: input.enabled,
    });
    await store.addActivity({ type: "source_created", level: "info", message: "Source created", sourceId: source.id });
    response.status(201).json({ data: sourceDto(source) });
  }));
  app.patch("/api/sources/:id", asyncRoute(async (request, response) => {
    const input = sourceUpdateSchema.parse(request.body);
    let url: string | undefined;
    let hostname: string | undefined;
    if (input.url !== undefined) {
      const safe = await assertSafeUrl(input.url, {
        allowPrivateTargets: config.allowPrivateTargets,
        allowHttpTargets: config.allowHttpTargets,
      });
      url = safe.toString();
      hostname = safe.hostname;
    }
    const defaultBaseUrl = input.defaultBaseUrl !== undefined
      ? await normalizeAndValidateBaseUrl(input.defaultBaseUrl)
      : undefined;
    const source = await store.updateSource(routeParam(request, "id"), {
      name: input.name,
      url,
      hostname,
      defaultBaseUrl,
      authorizationNote: input.authorizationNote,
      enabled: input.enabled,
    });
    if (!source) throw new ApiError(404, "SOURCE_NOT_FOUND", "Source was not found");
    await store.addActivity({ type: "source_updated", level: "info", message: "Source updated", sourceId: source.id });
    response.json({ data: sourceDto(source) });
  }));
  app.delete("/api/sources/:id", asyncRoute(async (request, response) => {
    const id = routeParam(request, "id");
    if (!await store.deleteSource(id)) throw new ApiError(404, "SOURCE_NOT_FOUND", "Source was not found");
    await store.addActivity({ type: "source_deleted", level: "info", message: "Source deleted", sourceId: id });
    response.json({ data: { deleted: true } });
  }));

  const collectAllHandler = asyncRoute(async (_request, response) => {
    const sources = (await store.listSources()).filter((source) => source.enabled);
    const results: SourceRunResult[] = [];
    for (const source of sources) {
      try {
        results.push(await runSource(source.id));
      } catch {
        // Individual source state contains the bounded error; other saved sources still run.
      }
    }
    response.json({
      data: {
        discovered: results.reduce((sum, result) => sum + result.found, 0),
        imported: results.reduce((sum, result) => sum + result.imported, 0),
        duplicates: results.reduce((sum, result) => sum + result.duplicates, 0),
        rejected: results.reduce((sum, result) => sum + result.rejected, 0),
        results,
      },
    });
  });
  app.post("/api/sources/collect", collectAllHandler);
  app.post("/api/sources/run-all", collectAllHandler);

  const collectOneHandler = asyncRoute(async (request, response) => {
    const result = await runSource(routeParam(request, "id"));
    response.json({
      data: {
        discovered: result.found,
        imported: result.imported,
        duplicates: result.duplicates,
        rejected: result.rejected,
        result,
      },
    });
  });
  app.post("/api/sources/:id/collect", collectOneHandler);
  app.post("/api/sources/:id/run", collectOneHandler);

  app.get("/api/credentials", asyncRoute(async (request, response) => {
    const status = typeof request.query.status === "string" ? request.query.status as CredentialStatus : undefined;
    const sourceId = typeof request.query.sourceId === "string" ? request.query.sourceId : undefined;
    const [credentials, sources] = await Promise.all([
      store.listCredentials({ status, sourceId }),
      store.listSources(),
    ]);
    const sourceNames = new Map(sources.map((source) => [source.id, source.name]));
    response.json({
      data: {
        items: credentials.map((credential) => credentialDto(
          credential,
          credential.sourceId ? sourceNames.get(credential.sourceId) : null,
        )),
        total: credentials.length,
      },
    });
  }));
  app.post("/api/credentials/import", asyncRoute(async (request, response) => {
    const input = importSchema.parse(request.body);
    const entries = input.entries ?? input.credentials ?? [];
    let imported = 0;
    let duplicates = 0;
    let rejected = 0;
    const importedCredentials: Credential[] = [];
    for (const entry of entries) {
      try {
        const baseUrl = await normalizeAndValidateBaseUrl(entry.baseUrl);
        const result = await store.importCredential({
          apiKey: entry.key || entry.apiKey || "",
          baseUrl,
          label: entry.label,
        });
        if (result.imported) {
          imported += 1;
          importedCredentials.push(result.credential);
          await store.addActivity({
            type: "credential_imported",
            level: "info",
            message: "Authorized credential imported",
            credentialId: result.credential.id,
          });
        } else duplicates += 1;
      } catch {
        rejected += 1;
      }
    }
    response.status(imported ? 201 : 200).json({
      data: { imported, duplicates, rejected, credentials: importedCredentials.map((item) => credentialDto(item)) },
      summary: { received: entries.length, imported, duplicates, rejected },
    });
  }));

  const probeBatchHandler = asyncRoute(async (request, response) => {
    const input = probeBatchSchema.parse(request.body);
    const ids = input.all ? (await store.listCredentials()).map((credential) => credential.id) : input.ids ?? [];
    const { results, summary } = await probeMany([...new Set(ids)]);
    response.json({ data: { ...summary, results }, summary });
  });
  app.post("/api/credentials/probe", probeBatchHandler);
  app.post("/api/credentials/probe-batch", probeBatchHandler);
  app.post("/api/credentials/:id/probe", asyncRoute(async (request, response) => {
    const id = routeParam(request, "id");
    const beforeProbe = await store.getCredential(id);
    if (!beforeProbe) throw new ApiError(404, "CREDENTIAL_NOT_FOUND", "Credential was not found");
    const result = await probeHostLimit(beforeProbe.baseUrl)(() => probeLimit(() => probeOne(id)));
    const credential = await store.getCredential(id);
    response.json({ data: { result, credential: credential ? credentialDto(credential) : null } });
  }));
  app.delete("/api/credentials/:id", asyncRoute(async (request, response) => {
    const id = routeParam(request, "id");
    if (!await store.deleteCredential(id)) throw new ApiError(404, "CREDENTIAL_NOT_FOUND", "Credential was not found");
    await store.addActivity({ type: "credential_deleted", level: "info", message: "Credential deleted", credentialId: id });
    response.json({ data: { deleted: true } });
  }));

  app.post("/api/chat", asyncRoute(async (request, response) => {
    const input = chatSchema.parse(request.body);
    const stored = await store.getCredentialWithSecret(input.credentialId);
    if (!stored) throw new ApiError(404, "CREDENTIAL_NOT_FOUND", "Credential was not found");
    if (input.model.includes(stored.apiKey)) {
      throw new ApiError(400, "MODEL_CONTAINS_SECRET", "Model identifier cannot contain the credential secret");
    }
    const startedAt = Date.now();
    try {
      const raw = await chatCompletion({
        apiKey: stored.apiKey,
        baseUrl: stored.credential.baseUrl,
        model: input.model,
        messages: input.messages,
        temperature: input.temperature,
        maxTokens: input.maxTokens ?? 512,
      }, { client: networkClient, config });
      const latencyMs = Date.now() - startedAt;
      const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
      const usage = value.usage && typeof value.usage === "object" ? value.usage as Record<string, unknown> : {};
      const content = extractChatText(value);
      if (content === undefined) throw new OpenAiRequestError("Chat endpoint did not return an assistant message", "unreachable", 200);
      await store.updateCredentialProbe(stored.credential.id, {
        status: "usable",
        models: [...stored.credential.models, input.model],
        checkedAt: new Date().toISOString(),
        latencyMs,
        lastError: null,
      });
      await store.addActivity({
        type: "chat_test",
        level: "success",
        message: "Chat test completed",
        credentialId: stored.credential.id,
        metadata: { model: input.model, latencyMs },
      });
      response.json({
        data: {
          content,
          model: typeof value.model === "string" ? value.model : input.model,
          latencyMs,
          usage: {
            promptTokens: typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : undefined,
            completionTokens: typeof usage.completion_tokens === "number" ? usage.completion_tokens : undefined,
            totalTokens: typeof usage.total_tokens === "number" ? usage.total_tokens : undefined,
          },
        },
      });
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      if (error instanceof OpenAiRequestError) {
        if (chatErrorAffectsCredentialStatus(error.category)) {
          await store.updateCredentialProbe(stored.credential.id, {
            status: error.category,
            models: stored.credential.models,
            checkedAt: new Date().toISOString(),
            latencyMs,
            lastError: error.message,
          });
        }
        await store.addActivity({
          type: "chat_test",
          level: "error",
          message: `Chat test failed: ${error.category}`,
          credentialId: stored.credential.id,
          metadata: { status: error.category, latencyMs },
        });
        throw new ApiError(
          error.httpStatus && error.httpStatus >= 400 && error.httpStatus < 500 ? 422 : 502,
          "CHAT_UPSTREAM_ERROR",
          error.message,
        );
      }
      throw error;
    }
  }));

  app.use("/api", (_request, _response, next) => next(new ApiError(404, "NOT_FOUND", "API route was not found")));

  const configuredClientDir = options.clientDir === false
    ? undefined
    : path.resolve(options.clientDir ?? "dist/client");
  if (configuredClientDir) {
    const clientExists = await stat(configuredClientDir).then((entry) => entry.isDirectory()).catch(() => false);
    if (clientExists) {
      app.use(express.static(configuredClientDir, { index: false, fallthrough: true }));
      app.use(asyncRoute(async (request, response) => {
        if (request.method !== "GET" && request.method !== "HEAD") {
          throw new ApiError(404, "NOT_FOUND", "Route was not found");
        }
        response.sendFile(path.join(configuredClientDir, "index.html"));
      }));
    }
  }
  app.use((_request, _response, next) => next(new ApiError(404, "NOT_FOUND", "Route was not found")));
  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    if (error instanceof ZodError) {
      response.status(400).json({ error: { code: "VALIDATION_ERROR", message: error.issues[0]?.message ?? "Invalid request" } });
      return;
    }
    if (error instanceof ApiError) {
      response.status(error.status).json({ error: { code: error.code, message: error.message } });
      return;
    }
    if (error instanceof NetworkSafetyError) {
      response.status(400).json({ error: { code: error.code.toUpperCase(), message: error.message } });
      return;
    }
    if (error && typeof error === "object" && "status" in error) {
      const status = (error as { status?: unknown }).status;
      if (status === 400) {
        response.status(400).json({ error: { code: "INVALID_JSON", message: "Request body is not valid JSON" } });
        return;
      }
      if (status === 413) {
        response.status(413).json({ error: { code: "PAYLOAD_TOO_LARGE", message: "Request body is too large" } });
        return;
      }
    }
    response.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
  });

  return app;
}
