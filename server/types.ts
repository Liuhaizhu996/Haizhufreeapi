export type CredentialStatus =
  | "usable"
  | "auth_failed"
  | "rate_limited"
  | "quota_exhausted"
  | "forbidden"
  | "unreachable"
  | "unchecked";

export type SourceRunStatus = "idle" | "running" | "success" | "error";

export interface EncryptedSecret {
  algorithm: "aes-256-gcm";
  iv: string;
  ciphertext: string;
  tag: string;
}

export type ProxyProtocol = "http" | "socks5";

export interface ProxySettingsRecord {
  enabled: boolean;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  authentication?: EncryptedSecret;
  updatedAt: string;
}

export interface VaultSettings {
  proxy?: ProxySettingsRecord;
}

export interface ProxySettingsSummary {
  configured: boolean;
  enabled: boolean;
  protocol: ProxyProtocol | null;
  host: string | null;
  port: number | null;
  hasAuthentication: boolean;
  updatedAt: string | null;
}

export interface ProxyConnection {
  enabled: boolean;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username?: string;
  password?: string;
  revision: string;
}

export interface Source {
  id: string;
  name: string;
  url: string;
  hostname: string;
  defaultBaseUrl?: string;
  authorizationNote?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  lastRunStatus: SourceRunStatus;
  lastRunMessage?: string;
  lastFoundCount: number;
  lastImportedCount: number;
}

export interface CredentialRecord {
  id: string;
  secret: EncryptedSecret;
  mask: string;
  fingerprint: string;
  baseUrl: string;
  label?: string;
  sourceId?: string;
  status: CredentialStatus;
  models: string[];
  createdAt: string;
  updatedAt: string;
  checkedAt?: string;
  latencyMs?: number;
  lastError?: string;
}

export interface Credential {
  id: string;
  mask: string;
  fingerprint: string;
  baseUrl: string;
  label?: string;
  sourceId?: string;
  status: CredentialStatus;
  models: string[];
  createdAt: string;
  updatedAt: string;
  checkedAt?: string;
  latencyMs?: number;
  lastError?: string;
}

export type ActivityType =
  | "source_created"
  | "source_updated"
  | "source_deleted"
  | "source_run"
  | "credential_imported"
  | "credential_deleted"
  | "credential_probe"
  | "chat_test";

export interface Activity {
  id: string;
  type: ActivityType;
  level: "info" | "success" | "warning" | "error";
  message: string;
  createdAt: string;
  sourceId?: string;
  credentialId?: string;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface VaultData {
  version: 1;
  sources: Source[];
  credentials: CredentialRecord[];
  activities: Activity[];
  settings: VaultSettings;
}

export interface PublicManifestEntry {
  key: string;
  baseUrl: string;
  label?: string;
  authorizationNote?: string;
}

export interface ProbeResult {
  status: CredentialStatus;
  models: string[];
  checkedAt: string;
  latencyMs: number;
  error?: string;
  httpStatus?: number;
}

export interface SourceRunResult {
  sourceId: string;
  found: number;
  imported: number;
  duplicates: number;
  rejected: number;
  durationMs: number;
}
