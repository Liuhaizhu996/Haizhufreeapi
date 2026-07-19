import { lookup } from "node:dns/promises";
import type { Agent as HttpAgent, OutgoingHttpHeaders } from "node:http";
import { isIP } from "node:net";
import type { Readable } from "node:stream";

import debug from "debug";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import ipaddr from "ipaddr.js";
import fetch, {
  type RequestInit as NodeFetchRequestInit,
  type Response as NodeFetchResponse,
} from "node-fetch";
import { SocksProxyAgent } from "socks-proxy-agent";

import type { ProxyConnection } from "./types.js";

// Proxy agent packages can include endpoint URLs and authorization headers in
// opt-in DEBUG output. Keep those namespaces disabled even when DEBUG=* is set.
const debugNamespaces = debug.disable();
debug.enable([
  debugNamespaces,
  "-proxy-agent*",
  "-http-proxy-agent*",
  "-https-proxy-agent*",
  "-socks-proxy-agent*",
].filter(Boolean).join(","));

export class NetworkSafetyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "NetworkSafetyError";
    this.code = code;
  }
}

export interface SafeUrlOptions {
  allowPrivateTargets?: boolean;
  allowHttpTargets?: boolean;
  expectedHostname?: string;
}

function canonicalHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
}

export function isPublicIpAddress(address: string): boolean {
  try {
    const parsed = ipaddr.parse(address);
    return parsed.range() === "unicast";
  } catch {
    return false;
  }
}

function isAllowedPrivateTestAddress(address: string): boolean {
  try {
    const parsed = ipaddr.parse(address);
    return ["unicast", "private", "loopback", "uniqueLocal"].includes(parsed.range());
  } catch {
    return false;
  }
}

export async function assertSafeUrl(
  input: string | URL,
  options: SafeUrlOptions = {},
): Promise<URL> {
  let url: URL;
  try {
    url = input instanceof URL ? new URL(input.toString()) : new URL(input);
  } catch {
    throw new NetworkSafetyError("invalid_url", "Target must be a valid absolute URL");
  }

  if (url.protocol !== "https:" && !(options.allowHttpTargets && url.protocol === "http:")) {
    throw new NetworkSafetyError("https_required", "Only HTTPS targets are allowed");
  }
  if (url.username || url.password) {
    throw new NetworkSafetyError("url_credentials_forbidden", "Credentials in target URLs are not allowed");
  }

  const hostname = canonicalHostname(url.hostname);
  if (!hostname) throw new NetworkSafetyError("invalid_hostname", "Target hostname is missing");
  if (options.expectedHostname && hostname !== canonicalHostname(options.expectedHostname)) {
    throw new NetworkSafetyError("hostname_changed", "Redirects and source runs must remain on the saved hostname");
  }

  url.hash = "";
  if (!options.allowPrivateTargets && (
    hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname.endsWith(".local")
    || hostname.endsWith(".internal")
  )) {
    throw new NetworkSafetyError("private_target", "Local and private target names are blocked");
  }

  let addresses: string[];
  if (isIP(hostname)) {
    addresses = [hostname];
  } else {
    try {
      const resolved = await lookup(hostname, { all: true, verbatim: true });
      addresses = resolved.map((entry) => entry.address);
    } catch {
      throw new NetworkSafetyError("dns_failed", "Target hostname could not be resolved");
    }
  }

  const addressAllowed = options.allowPrivateTargets ? isAllowedPrivateTestAddress : isPublicIpAddress;
  if (!addresses.length || addresses.some((address) => !addressAllowed(address))) {
    throw new NetworkSafetyError("private_target", "Private, loopback, link-local, and reserved targets are blocked");
  }
  return url;
}

export interface SafeRequestOptions extends SafeUrlOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  sameHostname?: boolean;
}

export interface SafeResponse {
  status: number;
  statusText: string;
  headers: Headers;
  body: Buffer;
  finalUrl: string;
}

async function readLimited(response: NodeFetchResponse, maxBytes: number): Promise<Buffer> {
  const declaredLength = Number.parseInt(response.headers.get("content-length") || "", 10);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new NetworkSafetyError("response_too_large", "Remote response exceeds the configured size limit");
  }
  if (!response.body) return Buffer.alloc(0);

  const stream = response.body as Readable;
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const value of stream) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        stream.destroy();
        throw new NetworkSafetyError("response_too_large", "Remote response exceeds the configured size limit");
      }
      chunks.push(chunk);
    }
  } catch (error) {
    stream.destroy();
    throw error;
  }
  return Buffer.concat(chunks, total);
}

export type ProxyProvider = () => Promise<ProxyConnection | undefined>;

function proxyEndpoint(proxy: ProxyConnection): URL {
  if (proxy.protocol !== "http" && proxy.protocol !== "socks5") {
    throw new NetworkSafetyError("proxy_configuration", "Outbound proxy configuration is invalid");
  }
  if (!Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65_535) {
    throw new NetworkSafetyError("proxy_configuration", "Outbound proxy configuration is invalid");
  }
  const hostname = isIP(proxy.host) === 6 ? `[${proxy.host}]` : proxy.host;
  if (!isIP(proxy.host) && !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(proxy.host)) {
    throw new NetworkSafetyError("proxy_configuration", "Outbound proxy configuration is invalid");
  }
  let url: URL;
  try {
    url = new URL(`${proxy.protocol}://${hostname}:${proxy.port}`);
  } catch {
    throw new NetworkSafetyError("proxy_configuration", "Outbound proxy configuration is invalid");
  }
  return url;
}

function proxyAuthentication(proxy: ProxyConnection): { username: string; password: string } | undefined {
  if (proxy.username === undefined && proxy.password === undefined) return undefined;
  if (proxy.username === undefined || proxy.password === undefined) {
    throw new NetworkSafetyError("proxy_configuration", "Outbound proxy configuration is invalid");
  }
  return { username: proxy.username, password: proxy.password };
}

export function createOutboundProxyAgent(proxy: ProxyConnection, target: URL): HttpAgent {
  const endpoint = proxyEndpoint(proxy);
  const authentication = proxyAuthentication(proxy);
  if (proxy.protocol === "socks5") {
    const authenticatedEndpoint = new URL(endpoint);
    if (authentication) {
      authenticatedEndpoint.username = authentication.username;
      authenticatedEndpoint.password = authentication.password;
    }
    const agent = new SocksProxyAgent(authenticatedEndpoint);
    // The library has already copied credentials into non-enumerable fields;
    // sanitize the URL subsequently emitted in its optional `proxy` event.
    Object.defineProperty(agent, "proxyUrl", { value: endpoint.toString() });
    return agent;
  }

  const headers = authentication
    ? (): OutgoingHttpHeaders => ({
      "Proxy-Authorization": `Basic ${Buffer.from(
        `${authentication.username}:${authentication.password}`,
        "utf8",
      ).toString("base64")}`,
    })
    : undefined;
  const options = headers ? { headers } : undefined;
  return target.protocol === "https:"
    ? new HttpsProxyAgent(endpoint, options)
    : new HttpProxyAgent(endpoint, options);
}

export class SafeNetworkClient {
  private proxyProvider?: ProxyProvider;

  constructor(
    private readonly defaults: SafeRequestOptions = {},
    proxyProvider?: ProxyProvider,
  ) {
    this.proxyProvider = proxyProvider;
  }

  setProxyProvider(proxyProvider: ProxyProvider): void {
    this.proxyProvider = proxyProvider;
  }

  async request(
    input: string | URL,
    init: RequestInit = {},
    options: SafeRequestOptions = {},
  ): Promise<SafeResponse> {
    const settings = { ...this.defaults, ...options };
    const timeoutMs = settings.timeoutMs ?? 12_000;
    const maxBytes = settings.maxBytes ?? 2_097_152;
    const maxRedirects = settings.maxRedirects ?? 0;
    const initial = await assertSafeUrl(input, settings);
    const fixedHostname = canonicalHostname(settings.expectedHostname || initial.hostname);
    let current = initial;

    for (let redirectCount = 0; ; redirectCount += 1) {
      current = await assertSafeUrl(current, {
        allowPrivateTargets: settings.allowPrivateTargets,
        allowHttpTargets: settings.allowHttpTargets,
        expectedHostname: settings.sameHostname === false ? undefined : fixedHostname,
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let agent: HttpAgent | undefined;
      try {
        const { signal: _callerSignal, ...safeInit } = init;
        const proxy = await this.proxyProvider?.();
        if (proxy?.enabled) {
          agent = createOutboundProxyAgent(proxy, current);
        }
        const response = await fetch(current, {
          ...safeInit,
          redirect: "manual",
          signal: controller.signal,
          agent,
        } as NodeFetchRequestInit);

        if (agent && response.status === 407) {
          (response.body as Readable | null)?.destroy();
          throw new NetworkSafetyError(
            "proxy_auth_failed",
            "Outbound proxy authentication failed",
          );
        }

        if ([301, 302, 303, 307, 308].includes(response.status)) {
          if (redirectCount >= maxRedirects) {
            (response.body as Readable | null)?.destroy();
            throw new NetworkSafetyError("redirect_limit", "Remote target exceeded the redirect limit");
          }
          const location = response.headers.get("location");
          (response.body as Readable | null)?.destroy();
          if (!location) throw new NetworkSafetyError("invalid_redirect", "Redirect response has no location");
          const next = new URL(location, current);
          if (current.protocol === "https:" && next.protocol !== "https:") {
            throw new NetworkSafetyError("redirect_downgrade", "HTTPS redirects cannot downgrade to HTTP");
          }
          current = next;
          continue;
        }

        const body = await readLimited(response, maxBytes);
        return {
          status: response.status,
          statusText: response.statusText,
          headers: new Headers(response.headers as unknown as HeadersInit),
          body,
          finalUrl: current.toString(),
        };
      } catch (error) {
        if (error instanceof NetworkSafetyError) throw error;
        if (controller.signal.aborted) {
          throw new NetworkSafetyError("timeout", "Remote request timed out");
        }
        throw new NetworkSafetyError("network_error", "Remote target could not be reached");
      } finally {
        clearTimeout(timer);
        agent?.destroy();
      }
    }
  }
}

export class HostRateLimiter {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly lastRequestAt = new Map<string, number>();

  constructor(private readonly minimumIntervalMs: number) {}

  async wait(hostname: string): Promise<void> {
    const key = canonicalHostname(hostname);
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    this.queues.set(key, queued);
    await previous;
    try {
      const elapsed = Date.now() - (this.lastRequestAt.get(key) ?? 0);
      const delay = Math.max(0, this.minimumIntervalMs - elapsed);
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      this.lastRequestAt.set(key, Date.now());
    } finally {
      release?.();
      if (this.queues.get(key) === queued) this.queues.delete(key);
    }
  }
}
