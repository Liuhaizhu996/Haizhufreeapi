import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

import { decryptSecret, encryptSecret, fingerprintApiKey, loadOrCreateMasterKey, maskApiKey } from "./crypto.js";
import type {
  Activity,
  ActivityType,
  Credential,
  CredentialRecord,
  CredentialStatus,
  ProxyConnection,
  ProxyProtocol,
  ProxySettingsRecord,
  ProxySettingsSummary,
  Source,
  VaultData,
} from "./types.js";

const EMPTY_VAULT: VaultData = {
  version: 1,
  sources: [],
  credentials: [],
  activities: [],
  settings: {},
};

export interface NewSource {
  name: string;
  url: string;
  hostname: string;
  defaultBaseUrl?: string;
  authorizationNote?: string;
  enabled?: boolean;
}

export interface SourceChanges {
  name?: string;
  url?: string;
  hostname?: string;
  defaultBaseUrl?: string | null;
  authorizationNote?: string | null;
  enabled?: boolean;
  lastRunAt?: string;
  lastRunStatus?: Source["lastRunStatus"];
  lastRunMessage?: string | null;
  lastFoundCount?: number;
  lastImportedCount?: number;
}

export interface NewCredential {
  apiKey: string;
  baseUrl: string;
  label?: string;
  sourceId?: string;
}

export interface CredentialProbeUpdate {
  status: CredentialStatus;
  models: string[];
  checkedAt: string;
  latencyMs: number;
  lastError?: string | null;
}

export interface ImportCredentialResult {
  credential: Credential;
  imported: boolean;
}

export interface NewActivity {
  type: ActivityType;
  level: Activity["level"];
  message: string;
  sourceId?: string;
  credentialId?: string;
  metadata?: Activity["metadata"];
}

export interface ProxySettingsInput {
  enabled: boolean;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  authentication?: { username: string; password: string } | null;
}

const EMPTY_PROXY_SUMMARY: ProxySettingsSummary = {
  configured: false,
  enabled: false,
  protocol: null,
  host: null,
  port: null,
  hasAuthentication: false,
  updatedAt: null,
};

function validEncryptedSecret(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<import("./types.js").EncryptedSecret>;
  return candidate.algorithm === "aes-256-gcm"
    && typeof candidate.iv === "string"
    && typeof candidate.ciphertext === "string"
    && typeof candidate.tag === "string";
}

function validProxyRecord(value: unknown): value is ProxySettingsRecord {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ProxySettingsRecord>;
  return typeof candidate.enabled === "boolean"
    && (candidate.protocol === "http" || candidate.protocol === "socks5")
    && typeof candidate.host === "string"
    && Number.isInteger(candidate.port)
    && Number(candidate.port) >= 1
    && Number(candidate.port) <= 65_535
    && typeof candidate.updatedAt === "string"
    && (candidate.authentication === undefined || validEncryptedSecret(candidate.authentication));
}

function isVaultData(value: unknown): value is VaultData {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<VaultData>;
  return candidate.version === 1
    && Array.isArray(candidate.sources)
    && Array.isArray(candidate.credentials)
    && Array.isArray(candidate.activities)
    && (candidate.settings === undefined || (
      candidate.settings !== null
      && typeof candidate.settings === "object"
      && ((candidate.settings as { proxy?: unknown }).proxy === undefined
        || validProxyRecord((candidate.settings as { proxy?: unknown }).proxy))
    ));
}

function publicCredential(record: CredentialRecord): Credential {
  const { secret: _secret, ...safe } = record;
  return structuredClone(safe);
}

function cloneSource(source: Source): Source {
  return structuredClone(source);
}

export class VaultStore {
  readonly dataDir: string;
  readonly storePath: string;

  private data: VaultData = structuredClone(EMPTY_VAULT);
  private masterKey?: Buffer;
  private initialization?: Promise<void>;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.storePath = path.join(this.dataDir, "store.json");
  }

  async init(): Promise<void> {
    if (!this.initialization) this.initialization = this.initialize();
    return this.initialization;
  }

  private async initialize(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    this.masterKey = await loadOrCreateMasterKey(this.dataDir);
    try {
      const contents = await readFile(this.storePath, "utf8");
      const parsed: unknown = JSON.parse(contents);
      if (!isVaultData(parsed)) throw new Error("Unsupported or corrupt KeyScope store format");
      const migrated = !("settings" in parsed);
      this.data = {
        ...parsed,
        settings: parsed.settings ?? {},
      };
      if (migrated) await this.persist();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.data = structuredClone(EMPTY_VAULT);
      await this.persist();
    }
  }

  private async enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    await this.init();
    const pending = this.mutationQueue.then(operation, operation);
    this.mutationQueue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  private async persist(): Promise<void> {
    const temporaryPath = path.join(
      this.dataDir,
      `.store.json.${process.pid}.${randomUUID()}.tmp`,
    );
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(this.data, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporaryPath, this.storePath);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }

  async snapshot(): Promise<VaultData> {
    await this.init();
    await this.mutationQueue;
    return structuredClone(this.data);
  }

  async listSources(): Promise<Source[]> {
    const snapshot = await this.snapshot();
    return snapshot.sources.map(cloneSource);
  }

  async getSource(id: string): Promise<Source | undefined> {
    const snapshot = await this.snapshot();
    const source = snapshot.sources.find((candidate) => candidate.id === id);
    return source ? cloneSource(source) : undefined;
  }

  async createSource(input: NewSource): Promise<Source> {
    return this.enqueue(async () => {
      const now = new Date().toISOString();
      const source: Source = {
        id: randomUUID(),
        name: input.name,
        url: input.url,
        hostname: input.hostname,
        defaultBaseUrl: input.defaultBaseUrl,
        authorizationNote: input.authorizationNote,
        enabled: input.enabled ?? true,
        createdAt: now,
        updatedAt: now,
        lastRunStatus: "idle",
        lastFoundCount: 0,
        lastImportedCount: 0,
      };
      this.data.sources.push(source);
      await this.persist();
      return cloneSource(source);
    });
  }

  async updateSource(id: string, changes: SourceChanges): Promise<Source | undefined> {
    return this.enqueue(async () => {
      const source = this.data.sources.find((candidate) => candidate.id === id);
      if (!source) return undefined;
      if (changes.name !== undefined) source.name = changes.name;
      if (changes.url !== undefined) source.url = changes.url;
      if (changes.hostname !== undefined) source.hostname = changes.hostname;
      if (changes.defaultBaseUrl !== undefined) {
        if (changes.defaultBaseUrl === null) delete source.defaultBaseUrl;
        else source.defaultBaseUrl = changes.defaultBaseUrl;
      }
      if (changes.authorizationNote !== undefined) {
        if (changes.authorizationNote === null) delete source.authorizationNote;
        else source.authorizationNote = changes.authorizationNote;
      }
      if (changes.enabled !== undefined) source.enabled = changes.enabled;
      if (changes.lastRunAt !== undefined) source.lastRunAt = changes.lastRunAt;
      if (changes.lastRunStatus !== undefined) source.lastRunStatus = changes.lastRunStatus;
      if (changes.lastRunMessage !== undefined) {
        if (changes.lastRunMessage === null) delete source.lastRunMessage;
        else source.lastRunMessage = changes.lastRunMessage.slice(0, 300);
      }
      if (changes.lastFoundCount !== undefined) source.lastFoundCount = changes.lastFoundCount;
      if (changes.lastImportedCount !== undefined) source.lastImportedCount = changes.lastImportedCount;
      source.updatedAt = new Date().toISOString();
      await this.persist();
      return cloneSource(source);
    });
  }

  async deleteSource(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const index = this.data.sources.findIndex((candidate) => candidate.id === id);
      if (index < 0) return false;
      this.data.sources.splice(index, 1);
      for (const credential of this.data.credentials) {
        if (credential.sourceId === id) delete credential.sourceId;
      }
      await this.persist();
      return true;
    });
  }

  async listCredentials(filters: { status?: CredentialStatus; sourceId?: string } = {}): Promise<Credential[]> {
    const snapshot = await this.snapshot();
    return snapshot.credentials
      .filter((credential) => !filters.status || credential.status === filters.status)
      .filter((credential) => !filters.sourceId || credential.sourceId === filters.sourceId)
      .map(publicCredential);
  }

  async getCredential(id: string): Promise<Credential | undefined> {
    const snapshot = await this.snapshot();
    const credential = snapshot.credentials.find((candidate) => candidate.id === id);
    return credential ? publicCredential(credential) : undefined;
  }

  async getCredentialWithSecret(
    id: string,
  ): Promise<{ credential: Credential; apiKey: string } | undefined> {
    await this.init();
    await this.mutationQueue;
    const record = this.data.credentials.find((candidate) => candidate.id === id);
    if (!record) return undefined;
    if (!this.masterKey) throw new Error("Vault is not initialized");
    const apiKey = decryptSecret(record.secret, this.masterKey, `keyscope:credential:${record.id}`);
    return { credential: publicCredential(record), apiKey };
  }

  async importCredential(input: NewCredential): Promise<ImportCredentialResult> {
    return this.enqueue(async () => {
      const apiKey = input.apiKey.trim();
      if (!apiKey) throw new Error("API key cannot be empty");
      let decodedBaseUrl = input.baseUrl;
      try {
        decodedBaseUrl = decodeURIComponent(input.baseUrl);
      } catch {
        // Keep the original for the final secret-flow check; URL validation occurs before import.
      }
      if (input.baseUrl.includes(apiKey) || decodedBaseUrl.includes(apiKey)) {
        throw new Error("API keys must not be embedded in endpoint URLs");
      }
      const fingerprint = fingerprintApiKey(apiKey);
      const duplicate = this.data.credentials.find(
        (candidate) => candidate.fingerprint === fingerprint && candidate.baseUrl === input.baseUrl,
      );
      if (duplicate) return { credential: publicCredential(duplicate), imported: false };
      if (!this.masterKey) throw new Error("Vault is not initialized");
      const now = new Date().toISOString();
      const id = randomUUID();
      const record: CredentialRecord = {
        id,
        secret: encryptSecret(apiKey, this.masterKey, `keyscope:credential:${id}`),
        mask: maskApiKey(apiKey),
        fingerprint,
        baseUrl: input.baseUrl,
        label: input.label?.split(apiKey).join("[REDACTED]"),
        sourceId: input.sourceId,
        status: "unchecked",
        models: [],
        createdAt: now,
        updatedAt: now,
      };
      this.data.credentials.push(record);
      await this.persist();
      return { credential: publicCredential(record), imported: true };
    });
  }

  async updateCredentialProbe(id: string, update: CredentialProbeUpdate): Promise<Credential | undefined> {
    return this.enqueue(async () => {
      const credential = this.data.credentials.find((candidate) => candidate.id === id);
      if (!credential) return undefined;
      if (!this.masterKey) throw new Error("Vault is not initialized");
      const apiKey = decryptSecret(credential.secret, this.masterKey, `keyscope:credential:${credential.id}`);
      credential.status = update.status;
      credential.models = [...new Set(update.models)]
        .filter((model) => !model.includes(apiKey) && !/[\u0000-\u001f\u007f]/.test(model))
        .slice(0, 500);
      credential.checkedAt = update.checkedAt;
      credential.latencyMs = update.latencyMs;
      credential.updatedAt = new Date().toISOString();
      if (update.lastError === null || update.lastError === undefined) delete credential.lastError;
      else credential.lastError = update.lastError.split(apiKey).join("[REDACTED]").slice(0, 300);
      await this.persist();
      return publicCredential(credential);
    });
  }

  async deleteCredential(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const index = this.data.credentials.findIndex((candidate) => candidate.id === id);
      if (index < 0) return false;
      this.data.credentials.splice(index, 1);
      await this.persist();
      return true;
    });
  }

  async addActivity(input: NewActivity): Promise<Activity> {
    return this.enqueue(async () => {
      if (!this.masterKey) throw new Error("Vault is not initialized");
      const masterKey = this.masterKey;
      const relatedCredential = input.credentialId
        ? this.data.credentials.find((credential) => credential.id === input.credentialId)
        : undefined;
      const secrets = relatedCredential
        ? [decryptSecret(
          relatedCredential.secret,
          masterKey,
          `keyscope:credential:${relatedCredential.id}`,
        )]
        : [];
      const redact = (value: string): string => secrets.reduce(
        (result, secret) => result.split(secret).join("[REDACTED]"),
        value,
      );
      const metadata = input.metadata
        ? Object.fromEntries(Object.entries(input.metadata).map(([key, value]) => [
          key,
          typeof value === "string" ? redact(value) : value,
        ]))
        : undefined;
      const activity: Activity = {
        id: randomUUID(),
        type: input.type,
        level: input.level,
        message: redact(input.message).slice(0, 300),
        createdAt: new Date().toISOString(),
        sourceId: input.sourceId,
        credentialId: input.credentialId,
        metadata,
      };
      this.data.activities.unshift(activity);
      if (this.data.activities.length > 500) this.data.activities.length = 500;
      await this.persist();
      return structuredClone(activity);
    });
  }

  async listActivities(limit = 50): Promise<Activity[]> {
    const snapshot = await this.snapshot();
    return snapshot.activities.slice(0, Math.min(200, Math.max(1, limit)));
  }


  async getProxySettings(): Promise<ProxySettingsSummary> {
    const snapshot = await this.snapshot();
    const proxy = snapshot.settings.proxy;
    if (!proxy) return structuredClone(EMPTY_PROXY_SUMMARY);
    return {
      configured: true,
      enabled: proxy.enabled,
      protocol: proxy.protocol,
      host: proxy.host,
      port: proxy.port,
      hasAuthentication: Boolean(proxy.authentication),
      updatedAt: proxy.updatedAt,
    };
  }

  async getProxyConnection(): Promise<ProxyConnection | undefined> {
    await this.init();
    await this.mutationQueue;
    const proxy = this.data.settings.proxy;
    if (!proxy) return undefined;
    let authentication: { username: string; password: string } | undefined;
    if (proxy.authentication) {
      if (!this.masterKey) throw new Error("Vault is not initialized");
      const plaintext = decryptSecret(proxy.authentication, this.masterKey, "keyscope:proxy:v1");
      const parsed: unknown = JSON.parse(plaintext);
      if (!parsed || typeof parsed !== "object") throw new Error("Stored proxy authentication is corrupt");
      const candidate = parsed as { username?: unknown; password?: unknown };
      if (typeof candidate.username !== "string" || typeof candidate.password !== "string") {
        throw new Error("Stored proxy authentication is corrupt");
      }
      authentication = { username: candidate.username, password: candidate.password };
    }
    return {
      enabled: proxy.enabled,
      protocol: proxy.protocol,
      host: proxy.host,
      port: proxy.port,
      ...(authentication ?? {}),
      revision: proxy.updatedAt,
    };
  }

  async setProxySettings(input: ProxySettingsInput): Promise<ProxySettingsSummary> {
    return this.enqueue(async () => {
      if (!this.masterKey) throw new Error("Vault is not initialized");
      const current = this.data.settings.proxy;
      let authentication = current?.authentication;
      if (input.authentication === null) authentication = undefined;
      else if (input.authentication !== undefined) {
        authentication = encryptSecret(
          JSON.stringify(input.authentication),
          this.masterKey,
          "keyscope:proxy:v1",
        );
      } else if (
        current
        && (current.protocol !== input.protocol || current.host !== input.host || current.port !== input.port)
      ) {
        // Never carry credentials over to a different proxy endpoint implicitly.
        authentication = undefined;
      }
      const proxy: ProxySettingsRecord = {
        enabled: input.enabled,
        protocol: input.protocol,
        host: input.host,
        port: input.port,
        authentication,
        updatedAt: new Date().toISOString(),
      };
      this.data.settings.proxy = proxy;
      await this.persist();
      return {
        configured: true,
        enabled: proxy.enabled,
        protocol: proxy.protocol,
        host: proxy.host,
        port: proxy.port,
        hasAuthentication: Boolean(proxy.authentication),
        updatedAt: proxy.updatedAt,
      };
    });
  }

  async deleteProxySettings(): Promise<ProxySettingsSummary> {
    return this.enqueue(async () => {
      delete this.data.settings.proxy;
      await this.persist();
      return structuredClone(EMPTY_PROXY_SUMMARY);
    });
  }
}

// Short alias retained for consumers that prefer the domain name over the storage implementation name.
export class Vault extends VaultStore {}
