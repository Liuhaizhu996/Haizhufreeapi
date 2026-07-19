import type {
  ApiEnvelope,
  ApiErrorBody,
  ChatRequest,
  ChatResult,
  CollectionResult,
  CreateSourceInput,
  CredentialRecord,
  ImportCredentialsInput,
  ImportResult,
  ListEnvelope,
  OverviewData,
  ProbeResult,
  ProxySettingsSummary,
  SourceRecord,
  UpdateProxySettingsInput,
} from "../types/api";

const API_PREFIX = "/api";

export const API_ENDPOINTS = {
  overview: `${API_PREFIX}/overview`,
  sources: `${API_PREFIX}/sources`,
  collectAll: `${API_PREFIX}/sources/collect`,
  collectSource: (id: string) => `${API_PREFIX}/sources/${encodeURIComponent(id)}/collect`,
  credentials: `${API_PREFIX}/credentials`,
  importCredentials: `${API_PREFIX}/credentials/import`,
  probeCredentials: `${API_PREFIX}/credentials/probe`,
  credential: (id: string) => `${API_PREFIX}/credentials/${encodeURIComponent(id)}`,
  chat: `${API_PREFIX}/chat`,
  proxySettings: `${API_PREFIX}/settings/proxy`,
} as const;

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("Accept", "application/json");
  if (init?.body) headers.set("Content-Type", "application/json");

  let response: Response;
  try {
    response = await fetch(path, { ...init, headers });
  } catch {
    throw new ApiError("无法连接本地服务，请确认后端已启动。", 0, "NETWORK_ERROR");
  }

  const payload = (await response.json().catch(() => null)) as
    | ApiEnvelope<T>
    | ApiErrorBody
    | T
    | null;

  if (!response.ok) {
    const body = payload as ApiErrorBody | null;
    throw new ApiError(
      body?.error?.message ?? body?.message ?? `请求失败 (${response.status})`,
      response.status,
      body?.error?.code,
    );
  }

  if (payload && typeof payload === "object" && "data" in payload) {
    return (payload as ApiEnvelope<T>).data;
  }
  return payload as T;
}

function normalizeList<T>(value: T[] | ListEnvelope<T>): T[] {
  return Array.isArray(value) ? value : value.items;
}

export const api = {
  getOverview: () => request<OverviewData>(API_ENDPOINTS.overview),
  async getSources() {
    return normalizeList(
      await request<SourceRecord[] | ListEnvelope<SourceRecord>>(API_ENDPOINTS.sources),
    );
  },
  createSource: (input: CreateSourceInput) =>
    request<SourceRecord>(API_ENDPOINTS.sources, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  collectAll: () =>
    request<CollectionResult>(API_ENDPOINTS.collectAll, { method: "POST" }),
  collectSource: (id: string) =>
    request<CollectionResult>(API_ENDPOINTS.collectSource(id), { method: "POST" }),
  async getCredentials() {
    return normalizeList(
      await request<CredentialRecord[] | ListEnvelope<CredentialRecord>>(
        API_ENDPOINTS.credentials,
      ),
    );
  },
  importCredentials: (input: ImportCredentialsInput) =>
    request<ImportResult>(API_ENDPOINTS.importCredentials, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  probeCredentials: (ids?: string[]) =>
    request<ProbeResult>(API_ENDPOINTS.probeCredentials, {
      method: "POST",
      body: JSON.stringify(ids?.length ? { ids } : { all: true }),
    }),
  deleteCredential: (id: string) =>
    request<{ deleted: boolean }>(API_ENDPOINTS.credential(id), { method: "DELETE" }),
  chat: (input: ChatRequest) =>
    request<ChatResult>(API_ENDPOINTS.chat, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  getProxySettings: () =>
    request<ProxySettingsSummary>(API_ENDPOINTS.proxySettings),
  updateProxySettings: (input: UpdateProxySettingsInput) =>
    request<ProxySettingsSummary>(API_ENDPOINTS.proxySettings, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteProxySettings: () =>
    request<ProxySettingsSummary>(API_ENDPOINTS.proxySettings, { method: "DELETE" }),
};

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "操作失败，请稍后重试。";
}
