import { load } from "cheerio";
import { z } from "zod";

import type { AppConfig } from "./config.js";
import { HostRateLimiter, SafeNetworkClient } from "./network.js";
import type { PublicManifestEntry, Source } from "./types.js";

const manifestEntrySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  label: z.string().trim().min(1).max(120).optional(),
  baseUrl: z.string().url().max(2_048).optional(),
  apiKey: z.string().trim().min(1).max(2_048).optional(),
  key: z.string().trim().min(1).max(2_048).optional(),
  authorization: z.string().trim().min(12).max(500).refine(
    (value) => value.toLowerCase() !== "bearer",
    "authorization must explain the public donation, not name an HTTP auth scheme",
  ),
}).refine((entry) => Boolean(entry.apiKey || entry.key), {
  message: "Each public manifest entry must contain apiKey",
});

const publicManifestSchema = z.object({
  schemaVersion: z.literal(1),
  declaration: z.literal("KEYSCOPE_PUBLIC").optional(),
  marker: z.literal("KEYSCOPE_PUBLIC").optional(),
  baseUrl: z.string().url().max(2_048).optional(),
  entries: z.array(manifestEntrySchema).min(1).max(100),
}).refine((manifest) => manifest.declaration === "KEYSCOPE_PUBLIC" || manifest.marker === "KEYSCOPE_PUBLIC", {
  message: "Manifest must explicitly declare KEYSCOPE_PUBLIC",
});

function findBalancedJsonObject(value: string): string | undefined {
  const start = value.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") inString = false;
      continue;
    }
    if (character === "\"") {
      inString = true;
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) return value.slice(start, index + 1);
    }
  }
  return undefined;
}

function findImmediatelyAdjacentJsonObject(value: string): string | undefined {
  const withoutLeadingWhitespace = value.trimStart();
  if (!withoutLeadingWhitespace.startsWith("{")) return undefined;
  return findBalancedJsonObject(withoutLeadingWhitespace);
}

function manifestToEntries(value: unknown, defaultBaseUrl?: string): PublicManifestEntry[] {
  const parsed = publicManifestSchema.safeParse(value);
  if (!parsed.success) return [];
  const manifest = parsed.data;
  const entries: PublicManifestEntry[] = [];
  for (const item of manifest.entries ?? []) {
    const baseUrl = item.baseUrl || manifest.baseUrl || defaultBaseUrl;
    const key = item.apiKey || item.key;
    if (!baseUrl || !key) continue;
    entries.push({
      key,
      baseUrl,
      label: (item.name || item.label)?.includes(key) ? undefined : item.name || item.label,
    });
  }
  return entries;
}

function singleEntryToEntries(value: unknown, defaultBaseUrl?: string): PublicManifestEntry[] {
  const parsed = manifestEntrySchema.safeParse(value);
  if (!parsed.success) return [];
  const baseUrl = parsed.data.baseUrl || defaultBaseUrl;
  const key = parsed.data.apiKey || parsed.data.key;
  if (!baseUrl || !key) return [];
  return [{
    key,
    baseUrl,
    label: (parsed.data.name || parsed.data.label)?.includes(key)
      ? undefined
      : parsed.data.name || parsed.data.label,
  }];
}

function parseJsonCandidate(
  candidate: string,
  defaultBaseUrl?: string,
  markerAuthorizesSingleEntry = false,
): PublicManifestEntry[] {
  try {
    const parsed = JSON.parse(candidate) as unknown;
    const manifestEntries = manifestToEntries(parsed, defaultBaseUrl);
    if (manifestEntries.length || !markerAuthorizesSingleEntry) return manifestEntries;
    return singleEntryToEntries(parsed, defaultBaseUrl);
  } catch {
    return [];
  }
}

/**
 * Parses only explicit, structured public declarations. Supported forms:
 * - a JSON document with declaration/marker === "KEYSCOPE_PUBLIC";
 * - an exact text line "KEYSCOPE_PUBLIC" followed by one JSON object;
 * - HTML comments delimited by KEYSCOPE_PUBLIC_BEGIN / KEYSCOPE_PUBLIC_END.
 * Ordinary text (including key-looking strings) is deliberately ignored.
 */
export function parsePublicKeyManifest(
  content: string,
  contentType = "text/plain",
  defaultBaseUrl?: string,
): PublicManifestEntry[] {
  const candidates: Array<{ json: string; markerAuthorizesSingleEntry: boolean }> = [];
  const trimmed = content.trim();
  if (trimmed.startsWith("{")) {
    const object = findBalancedJsonObject(trimmed);
    if (object && object.length === trimmed.length) {
      candidates.push({ json: object, markerAuthorizesSingleEntry: false });
    }
  }

  const rawBegin = "KEYSCOPE_PUBLIC_BEGIN";
  const rawEnd = "KEYSCOPE_PUBLIC_END";
  let offset = 0;
  while (offset < content.length) {
    const begin = content.indexOf(rawBegin, offset);
    if (begin < 0) break;
    const end = content.indexOf(rawEnd, begin + rawBegin.length);
    if (end < 0) break;
    const object = findBalancedJsonObject(content.slice(begin + rawBegin.length, end));
    if (object) candidates.push({ json: object, markerAuthorizesSingleEntry: true });
    offset = end + rawEnd.length;
  }

  let visibleText = content;
  if (contentType.toLowerCase().includes("html") || /<html|<body|<pre|<article/i.test(content)) {
    visibleText = load(content).root().text();
  }
  const lines = visibleText.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.trim() !== "KEYSCOPE_PUBLIC") continue;
    const object = findImmediatelyAdjacentJsonObject(lines.slice(index + 1).join("\n"));
    if (object) candidates.push({ json: object, markerAuthorizesSingleEntry: true });
  }

  const results = candidates.flatMap((candidate) => parseJsonCandidate(
    candidate.json,
    defaultBaseUrl,
    candidate.markerAuthorizesSingleEntry,
  ));
  const seen = new Set<string>();
  return results.filter((entry) => {
    const identity = `${entry.baseUrl}\u0000${entry.key}`;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

interface RobotsGroup {
  agents: string[];
  rules: Array<{ allow: boolean; path: string }>;
}

const MAX_ROBOTS_RULES = 200;
const MAX_ROBOTS_RULE_LENGTH = 512;

function robotsPatternMatches(patternInput: string, target: string): boolean {
  const anchoredAtEnd = patternInput.endsWith("$");
  const pattern = anchoredAtEnd ? patternInput.slice(0, -1) : patternInput;
  const leadingWildcard = pattern.startsWith("*");
  const trailingWildcard = pattern.endsWith("*");
  const segments = pattern.split("*").filter(Boolean);
  if (!segments.length) return true;

  let cursor = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? "";
    const isFirst = index === 0;
    const isLast = index === segments.length - 1;
    if (isFirst && !leadingWildcard) {
      if (!target.startsWith(segment)) return false;
      cursor = segment.length;
      continue;
    }
    if (isLast && anchoredAtEnd && !trailingWildcard) {
      const position = target.length - segment.length;
      if (position < cursor || target.slice(position) !== segment) return false;
      cursor = target.length;
      continue;
    }
    const position = target.indexOf(segment, cursor);
    if (position < 0) return false;
    cursor = position + segment.length;
  }
  return !anchoredAtEnd || trailingWildcard || cursor === target.length;
}

export function isPathAllowedByRobots(
  contents: string,
  pathnameWithQuery: string,
  userAgent = "KeyScope",
): boolean {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | undefined;
  let hasRules = false;
  let ruleCount = 0;
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.split("#", 1)[0]?.trim();
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const field = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (field === "user-agent") {
      if (!current || hasRules) {
        current = { agents: [], rules: [] };
        groups.push(current);
        hasRules = false;
      }
      current.agents.push(value.toLowerCase());
    } else if ((field === "allow" || field === "disallow") && current) {
      hasRules = true;
      if (value) {
        ruleCount += 1;
        if (ruleCount > MAX_ROBOTS_RULES || value.length > MAX_ROBOTS_RULE_LENGTH) return false;
        current.rules.push({ allow: field === "allow", path: value });
      }
    }
  }

  const agent = userAgent.toLowerCase();
  const matching = groups.filter((group) => group.agents.some((candidate) => candidate === "*" || agent.includes(candidate)));
  const specific = matching.filter((group) => group.agents.some((candidate) => candidate !== "*" && agent.includes(candidate)));
  const selected = specific.length ? specific : matching;
  const rules = selected.flatMap((group) => group.rules)
    .filter((rule) => robotsPatternMatches(rule.path, pathnameWithQuery))
    .map((rule) => ({
      ...rule,
      specificity: rule.path.replace(/\*/g, "").replace(/\$$/, "").length,
    }))
    .sort((left, right) => right.specificity - left.specificity || Number(right.allow) - Number(left.allow));
  return rules[0]?.allow ?? true;
}

export class SourceCrawler {
  private readonly limiter: HostRateLimiter;

  constructor(
    private readonly client: SafeNetworkClient,
    private readonly config: AppConfig,
  ) {
    this.limiter = new HostRateLimiter(config.crawlMinIntervalMs);
  }

  async crawl(source: Source): Promise<PublicManifestEntry[]> {
    const sourceUrl = new URL(source.url);
    const safeOptions = {
      allowPrivateTargets: this.config.allowPrivateTargets,
      allowHttpTargets: this.config.allowHttpTargets,
      expectedHostname: source.hostname,
      sameHostname: true,
      timeoutMs: this.config.crawlTimeoutMs,
      maxRedirects: this.config.maxRedirects,
    } as const;

    const robotsUrl = new URL("/robots.txt", sourceUrl.origin);
    await this.limiter.wait(source.hostname);
    const robots = await this.client.request(robotsUrl, {
      method: "GET",
      headers: { "user-agent": "KeyScope/1.0 (+local-public-manifest-reader)" },
    }, { ...safeOptions, maxBytes: 262_144 });
    if (robots.status === 401 || robots.status === 403) {
      throw new Error("robots.txt access was denied by the target");
    }
    if (robots.status === 429 || robots.status >= 500) {
      throw new Error(`robots.txt could not be honored (HTTP ${robots.status})`);
    }
    if (robots.status >= 200 && robots.status < 300) {
      const targetPath = `${sourceUrl.pathname}${sourceUrl.search}`;
      if (!isPathAllowedByRobots(robots.body.toString("utf8"), targetPath)) {
        throw new Error("Target path is disallowed by robots.txt");
      }
    }

    await this.limiter.wait(source.hostname);
    const response = await this.client.request(sourceUrl, {
      method: "GET",
      headers: {
        accept: "application/json, text/html;q=0.9, text/plain;q=0.8",
        "user-agent": "KeyScope/1.0 (+local-public-manifest-reader)",
      },
    }, { ...safeOptions, maxBytes: this.config.crawlMaxBytes });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Source returned HTTP ${response.status}`);
    }
    return parsePublicKeyManifest(
      response.body.toString("utf8"),
      response.headers.get("content-type") || "text/plain",
      source.defaultBaseUrl,
    );
  }
}
