import type { AppConfig } from "./config.js";
import { loadConfig } from "./config.js";
import { NetworkSafetyError, SafeNetworkClient } from "./network.js";
import type { CredentialStatus, ProbeResult } from "./types.js";

export interface OpenAiCredentialInput {
  apiKey: string;
  baseUrl: string;
}

export interface OpenAiClientOptions {
  client?: SafeNetworkClient;
  config?: AppConfig;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  tool_call_id?: string;
}

export interface ChatCompletionInput extends OpenAiCredentialInput {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
}

export class OpenAiRequestError extends Error {
  readonly category: CredentialStatus;
  readonly httpStatus?: number;

  constructor(message: string, category: CredentialStatus, httpStatus?: number) {
    super(message);
    this.name = "OpenAiRequestError";
    this.category = category;
    this.httpStatus = httpStatus;
  }
}

export function normalizeOpenAiBaseUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("OpenAI base URL must be a valid absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("OpenAI base URL must use HTTP or HTTPS");
  }
  if (url.username || url.password) throw new Error("Credentials in OpenAI base URLs are not allowed");
  url.hash = "";
  url.search = "";
  let pathname = url.pathname.replace(/\/+$/, "");
  if (!pathname) pathname = "/v1";
  url.pathname = pathname;
  return url.toString().replace(/\/$/, "");
}

export function buildOpenAiEndpoint(
  baseUrl: string,
  endpoint: "models" | "chat/completions",
): string {
  const normalized = normalizeOpenAiBaseUrl(baseUrl);
  const url = new URL(normalized);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${endpoint}`;
  return url.toString();
}

function extractRemoteMessage(body: Buffer, apiKey: string): string {
  const text = body.toString("utf8");
  let message = "Remote OpenAI-compatible endpoint rejected the request";
  try {
    const value = JSON.parse(text) as {
      error?: { message?: unknown; code?: unknown } | string;
      message?: unknown;
      detail?: unknown;
    };
    if (typeof value.error === "string") message = value.error;
    else if (typeof value.error?.message === "string") message = value.error.message;
    else if (typeof value.message === "string") message = value.message;
    else if (typeof value.detail === "string") message = value.detail;
  } catch {
    // Unstructured upstream bodies can contain reflected headers or secrets; never surface them.
  }
  if (apiKey) message = message.split(apiKey).join("[REDACTED]");
  return message
    .replace(/\b(Bearer\s+)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/\b(api[_ -]?key|token|authorization|secret)\s*[:=]\s*["']?[^\s"',;}]+/gi, "$1=[REDACTED]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

export function classifyOpenAiStatus(httpStatus: number, message = ""): CredentialStatus {
  const lower = message.toLowerCase();
  const quota = [
    "quota",
    "insufficient_quota",
    "billing",
    "credit balance",
    "credits exhausted",
    "resource_exhausted",
  ].some((term) => lower.includes(term));
  if (httpStatus >= 200 && httpStatus < 300) return "usable";
  if (httpStatus === 401) return "auth_failed";
  if (httpStatus === 402 || quota) return "quota_exhausted";
  if (httpStatus === 429) return "rate_limited";
  if (httpStatus === 403) return "forbidden";
  if (httpStatus === 400 && (lower.includes("api key") || lower.includes("authentication"))) {
    return "auth_failed";
  }
  return "unreachable";
}

function clientAndConfig(options: OpenAiClientOptions): { client: SafeNetworkClient; config: AppConfig } {
  const config = options.config ?? loadConfig();
  const client = options.client ?? new SafeNetworkClient({
    allowPrivateTargets: config.allowPrivateTargets,
    allowHttpTargets: config.allowHttpTargets,
  });
  return { client, config };
}

function networkErrorMessage(error: unknown): string {
  if (error instanceof NetworkSafetyError) return error.message;
  return "OpenAI-compatible endpoint could not be reached";
}

export async function probeCredential(
  input: OpenAiCredentialInput,
  options: OpenAiClientOptions = {},
): Promise<ProbeResult> {
  const startedAt = Date.now();
  const checkedAt = new Date().toISOString();
  const { client, config } = clientAndConfig(options);
  try {
    const response = await client.request(buildOpenAiEndpoint(input.baseUrl, "models"), {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${input.apiKey}`,
      },
    }, {
      allowPrivateTargets: config.allowPrivateTargets,
      allowHttpTargets: config.allowHttpTargets,
      timeoutMs: config.probeTimeoutMs,
      maxBytes: config.probeMaxBytes,
      maxRedirects: 0,
      sameHostname: true,
    });
    const latencyMs = Date.now() - startedAt;
    const remoteMessage = extractRemoteMessage(response.body, input.apiKey);
    const status = classifyOpenAiStatus(response.status, remoteMessage);
    if (status !== "usable") {
      return { status, models: [], checkedAt, latencyMs, error: remoteMessage, httpStatus: response.status };
    }

    let body: unknown;
    try {
      body = JSON.parse(response.body.toString("utf8")) as unknown;
    } catch {
      return {
        status: "unreachable",
        models: [],
        checkedAt,
        latencyMs,
        error: "Models endpoint returned invalid JSON",
        httpStatus: response.status,
      };
    }
    const data = body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data)
      ? (body as { data: unknown[] }).data
      : undefined;
    if (!data) {
      return {
        status: "unreachable",
        models: [],
        checkedAt,
        latencyMs,
        error: "Models endpoint did not return an OpenAI-compatible data array",
        httpStatus: response.status,
      };
    }
    const models = [...new Set(data.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const id = (item as { id?: unknown }).id;
      return typeof id === "string"
        && id.length <= 300
        && !id.includes(input.apiKey)
        && !/[\u0000-\u001f\u007f]/.test(id)
        ? [id]
        : [];
    }))].slice(0, 500);
    return { status: "usable", models, checkedAt, latencyMs, httpStatus: response.status };
  } catch (error) {
    return {
      status: "unreachable",
      models: [],
      checkedAt,
      latencyMs: Date.now() - startedAt,
      error: networkErrorMessage(error),
    };
  }
}

function shouldRetryWithLegacyMaxTokens(status: number, body: Buffer): boolean {
  if (status !== 400) return false;
  const message = body.toString("utf8").toLowerCase();
  return message.includes("max_completion_tokens")
    && (message.includes("unknown") || message.includes("unsupported") || message.includes("unrecognized"));
}

export function redactSecretsFromValue(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") {
    return secrets.reduce((result, secret) => secret ? result.split(secret).join("[REDACTED]") : result, value);
  }
  if (Array.isArray(value)) return value.map((entry) => redactSecretsFromValue(entry, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactSecretsFromValue(entry, secrets)]));
  }
  return value;
}

export function extractChatText(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const choices = Array.isArray((value as { choices?: unknown }).choices)
    ? (value as { choices: unknown[] }).choices
    : [];
  const first = choices[0];
  if (!first || typeof first !== "object") return undefined;
  const message = (first as { message?: unknown }).message;
  if (!message || typeof message !== "object") return undefined;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content.trim() ? content : undefined;
  if (!Array.isArray(content)) return undefined;
  const text = content.flatMap((part) => {
    if (!part || typeof part !== "object") return [];
    const candidate = (part as { text?: unknown }).text;
    return typeof candidate === "string" ? [candidate] : [];
  }).join("");
  return text.trim() ? text : undefined;
}

export async function chatCompletion(
  input: ChatCompletionInput,
  options: OpenAiClientOptions = {},
): Promise<unknown> {
  const { client, config } = clientAndConfig(options);
  const endpoint = buildOpenAiEndpoint(input.baseUrl, "chat/completions");
  const request = async (legacyMaxTokens: boolean) => {
    const body: Record<string, unknown> = {
      model: input.model,
      messages: input.messages,
      stream: false,
    };
    if (input.temperature !== undefined) body.temperature = input.temperature;
    if (input.maxTokens !== undefined) {
      body[legacyMaxTokens ? "max_tokens" : "max_completion_tokens"] = input.maxTokens;
    }
    return client.request(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${input.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }, {
      allowPrivateTargets: config.allowPrivateTargets,
      allowHttpTargets: config.allowHttpTargets,
      timeoutMs: config.probeTimeoutMs,
      maxBytes: config.probeMaxBytes,
      maxRedirects: 0,
      sameHostname: true,
    });
  };

  let response;
  try {
    response = await request(false);
    if (input.maxTokens !== undefined && shouldRetryWithLegacyMaxTokens(response.status, response.body)) {
      response = await request(true);
    }
  } catch (error) {
    throw new OpenAiRequestError(networkErrorMessage(error), "unreachable");
  }
  if (response.status < 200 || response.status >= 300) {
    const message = extractRemoteMessage(response.body, input.apiKey);
    throw new OpenAiRequestError(message, classifyOpenAiStatus(response.status, message), response.status);
  }

  let result: unknown;
  try {
    result = JSON.parse(response.body.toString("utf8")) as unknown;
  } catch {
    throw new OpenAiRequestError("Chat endpoint returned invalid JSON", "unreachable", response.status);
  }
  const redacted = redactSecretsFromValue(result, [input.apiKey]);
  if (extractChatText(redacted) === undefined) {
    throw new OpenAiRequestError(
      "Chat endpoint did not return an assistant message",
      "unreachable",
      response.status,
    );
  }
  return redacted;
}
