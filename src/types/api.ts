export type RouteKey =
  | "overview"
  | "sources"
  | "credentials"
  | "models"
  | "chat"
  | "settings";

export type ProxyProtocol = "http" | "socks5";

export interface ProxySettingsSummary {
  configured: boolean;
  enabled: boolean;
  protocol: ProxyProtocol | null;
  host: string | null;
  port: number | null;
  hasAuthentication: boolean;
  updatedAt: string | null;
}

export interface UpdateProxySettingsInput {
  enabled: boolean;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username?: string;
  password?: string;
  clearAuthentication?: boolean;
}

export type CredentialStatus =
  | "usable"
  | "auth_failed"
  | "rate_limited"
  | "quota_exhausted"
  | "forbidden"
  | "unreachable"
  | "unchecked";

export type SourceStatus = "idle" | "running" | "success" | "error";

export interface SourceRecord {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  status?: SourceStatus;
  lastCollectedAt?: string | null;
  discoveredCount?: number;
  importedCount?: number;
  lastError?: string | null;
  createdAt?: string;
}

export interface CredentialRecord {
  id: string;
  fingerprint: string;
  masked: string;
  baseUrl: string;
  status: CredentialStatus;
  models: string[];
  latencyMs?: number | null;
  lastCheckedAt?: string | null;
  sourceName?: string | null;
  failureReason?: string | null;
  createdAt?: string;
}

export interface OverviewData {
  sourceCount?: number;
  credentialCount?: number;
  validCount?: number;
  uncheckedCount?: number;
  modelCount?: number;
  averageLatencyMs?: number | null;
  lastCollectionAt?: string | null;
}

export interface CreateSourceInput {
  name: string;
  url: string;
  authorizationNote?: string;
}

export interface CredentialImportEntry {
  baseUrl: string;
  key: string;
}

export interface ImportCredentialsInput {
  entries: CredentialImportEntry[];
  authorized: true;
}

export interface ImportResult {
  imported: number;
  duplicates?: number;
  rejected?: number;
}

export interface ProbeResult {
  checked: number;
  usable: number;
  authFailed?: number;
  rateLimited?: number;
  quotaExhausted?: number;
  forbidden?: number;
  unreachable?: number;
}

export interface CollectionResult {
  discovered: number;
  imported: number;
  duplicates?: number;
}

export interface ChatMessage {
  id?: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt?: string;
}

export interface ChatRequest {
  credentialId: string;
  model: string;
  messages: Pick<ChatMessage, "role" | "content">[];
}

export interface ChatResult {
  content: string;
  model?: string;
  latencyMs?: number;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}

export interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
  };
  message?: string;
}

export interface ApiEnvelope<T> {
  data: T;
}

export interface ListEnvelope<T> {
  items: T[];
  total?: number;
}
