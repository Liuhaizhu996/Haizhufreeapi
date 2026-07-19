import { readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { loadConfig } from "./config.js";
import { isPathAllowedByRobots, parsePublicKeyManifest, SourceCrawler } from "./crawler.js";
import { SafeNetworkClient } from "./network.js";
import type { Source } from "./types.js";

const fixture = (name: string) => path.resolve(process.cwd(), "fixtures", name);

describe("explicit KEYSCOPE_PUBLIC parsing", () => {
  it("extracts only the explicitly marked HTML record", async () => {
    const html = await readFile(fixture("public-board.html"), "utf8");

    const entries = parsePublicKeyManifest(html, "text/html; charset=utf-8");
    const serialized = JSON.stringify(entries);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: "sk-keyscope-fixture-alpha-NOT-REAL-000000000000",
      baseUrl: "https://api.example.invalid/v1",
      label: "Forum fixture alpha",
    });
    expect(serialized).not.toContain("ordinary-fixture");
    expect(serialized).not.toContain("lookalike-fixture");
    expect(serialized).not.toContain("IGNORE-ME");
  });

  it("parses a declared JSON manifest and deduplicates exact entries", async () => {
    const manifest = await readFile(fixture("public-manifest.json"), "utf8");
    const parsed = JSON.parse(manifest) as { entries: unknown[] };
    parsed.entries.push(parsed.entries[0]);

    const entries = parsePublicKeyManifest(JSON.stringify(parsed), "application/json");

    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.label)).toEqual([
      "Manifest fixture alpha",
      "Manifest fixture beta",
    ]);
    expect(entries.every((entry) => entry.key.includes("NOT-REAL"))).toBe(true);
  });

  it.each([
    "A normal post with sk-keyscope-plain-IGNORE-ME-NOT-REAL",
    "`sk-keyscope-code-block-IGNORE-ME-NOT-REAL`",
    "Authorization: Bearer sk-keyscope-log-IGNORE-ME-NOT-REAL",
    '{"entries":[{"apiKey":"sk-keyscope-json-IGNORE-ME-NOT-REAL","baseUrl":"https://api.example.invalid/v1"}]}',
    "KEYSCOPE_PUBLIC is discussed here, but this is not a declaration block. sk-keyscope-mention-IGNORE-ME-NOT-REAL",
  ])("does not scan ordinary secret-looking text: %s", (contents) => {
    expect(parsePublicKeyManifest(contents, "text/plain")).toEqual([]);
  });

  it("rejects a manifest whose declaration is not exact", () => {
    const contents = JSON.stringify({
      schemaVersion: 1,
      declaration: "keyscope_public",
      entries: [{
        name: "not authorized",
        baseUrl: "https://api.example.invalid/v1",
        apiKey: "sk-keyscope-wrong-marker-IGNORE-ME-NOT-REAL",
        authorization: "not a valid declaration",
      }],
    });

    expect(parsePublicKeyManifest(contents, "application/json")).toEqual([]);
  });

  it("requires schemaVersion for manifests and a donation note for every entry", () => {
    const missingVersion = JSON.stringify({
      declaration: "KEYSCOPE_PUBLIC",
      entries: [{
        name: "missing version",
        baseUrl: "https://api.example.invalid/v1",
        apiKey: "sk-keyscope-no-version-IGNORE-ME-NOT-REAL",
        authorization: "Explicit fixture donation",
      }],
    });
    const missingDonationNote = [
      "KEYSCOPE_PUBLIC",
      JSON.stringify({
        name: "missing authorization",
        baseUrl: "https://api.example.invalid/v1",
        apiKey: "sk-keyscope-no-note-IGNORE-ME-NOT-REAL",
      }),
    ].join("\n");

    expect(parsePublicKeyManifest(missingVersion, "application/json")).toEqual([]);
    expect(parsePublicKeyManifest(missingDonationNote, "text/plain")).toEqual([]);
  });

  it("drops manifest metadata that reflects the donated credential", () => {
    const key = "sk-keyscope-reflected-metadata-NOT-REAL";
    const contents = [
      "KEYSCOPE_PUBLIC",
      JSON.stringify({
        name: `Public donation ${key}`,
        baseUrl: "https://api.example.invalid/v1",
        apiKey: key,
        authorization: `Owner explicitly donated this credential: ${key}`,
      }),
    ].join("\n");

    const entries = parsePublicKeyManifest(contents, "text/plain");

    expect(entries).toHaveLength(1);
    expect(entries[0]?.label).toBeUndefined();
    expect(entries[0]?.authorizationNote).toBeUndefined();
    expect(JSON.stringify({ ...entries[0], key: "[REMOVED FOR ASSERTION]" })).not.toContain(key);
  });

  it("does not scan forward past explanatory text after an exact marker", () => {
    const contents = [
      "KEYSCOPE_PUBLIC",
      "The JSON below is merely an example and is not an adjacent declaration.",
      JSON.stringify({
        name: "must stay ignored",
        baseUrl: "https://api.example.invalid/v1",
        apiKey: "sk-keyscope-non-adjacent-IGNORE-ME-NOT-REAL",
        authorization: "Owner explicitly donated this example credential",
      }),
    ].join("\n");

    expect(parsePublicKeyManifest(contents, "text/plain")).toEqual([]);
  });

  it("accepts the longest matching robots rule and honors explicit allow", () => {
    const robots = [
      "User-agent: *",
      "Disallow: /forum/",
      "Allow: /forum/public-api-keys",
    ].join("\n");

    expect(isPathAllowedByRobots(robots, "/forum/private")).toBe(false);
    expect(isPathAllowedByRobots(robots, "/forum/public-api-keys?page=1")).toBe(true);
    expect(isPathAllowedByRobots(robots, "/about")).toBe(true);
  });

  it("supports wildcard and end-anchor rules with Allow winning equal specificity", () => {
    const robots = [
      "User-agent: *",
      "Disallow: /private/*",
      "Allow: /private/public$",
      "Disallow: /tie/*",
      "Allow: /tie/*",
    ].join("\n");

    expect(isPathAllowedByRobots(robots, "/private/public")).toBe(true);
    expect(isPathAllowedByRobots(robots, "/private/public/extra")).toBe(false);
    expect(isPathAllowedByRobots(robots, "/tie/value")).toBe(true);
  });

  it("fails closed when robots.txt exceeds the bounded rule count", () => {
    const robots = [
      "User-agent: *",
      ...Array.from({ length: 201 }, (_, index) => `Allow: /path-${index}/*`),
    ].join("\n");

    expect(isPathAllowedByRobots(robots, "/path-0/value")).toBe(false);
  });

  it.each([429, 503])("fails closed when robots.txt returns HTTP %i", async (status) => {
    const client = new SafeNetworkClient();
    const request = vi.spyOn(client, "request").mockResolvedValue({
      status,
      statusText: "fixture",
      headers: new Headers({ "content-type": "text/plain" }),
      body: Buffer.from("fixture"),
      finalUrl: "https://8.8.8.8/robots.txt",
    });
    const crawler = new SourceCrawler(client, loadConfig({
      crawlMinIntervalMs: 0,
      crawlTimeoutMs: 1_000,
    }));
    const source: Source = {
      id: "source-fixture",
      name: "fixture",
      url: "https://8.8.8.8/public",
      hostname: "8.8.8.8",
      enabled: true,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      lastRunStatus: "idle",
      lastFoundCount: 0,
      lastImportedCount: 0,
    };

    await expect(crawler.crawl(source)).rejects.toThrow(/robots\.txt could not be honored/);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
