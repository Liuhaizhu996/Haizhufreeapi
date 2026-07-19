import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

import { chatErrorAffectsCredentialStatus, createApp } from "./app.js";
import { SafeNetworkClient } from "./network.js";
import { VaultStore } from "./store.js";

const API_KEY = "sk-keyscope-api-route-fixture-NOT-REAL-0123456789";
let dataDirectory = "";
let app: Awaited<ReturnType<typeof createApp>>;

beforeAll(async () => {
  dataDirectory = await mkdtemp(path.join(tmpdir(), "keyscope-app-test-"));
  app = await createApp({ config: { dataDir: dataDirectory } });
});

afterAll(async () => {
  if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true });
});

describe("local API safety contract", () => {
  it("does not downgrade credential health for chat protocol/model errors", () => {
    expect(chatErrorAffectsCredentialStatus("unreachable")).toBe(false);
    expect(chatErrorAffectsCredentialStatus("auth_failed")).toBe(true);
    expect(chatErrorAffectsCredentialStatus("quota_exhausted")).toBe(true);
  });

  it("uses the success envelope and defensive response headers", async () => {
    const response = await request(app).get("/api/health").expect(200);

    expect(response.body).toEqual({
      data: { ok: true, service: "keyscope", storeVersion: 1 },
    });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-powered-by"]).toBeUndefined();
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("rejects a non-local Host header", async () => {
    const response = await request(app)
      .get("/api/health")
      .set("Host", "attacker.example")
      .expect(403);

    expect(response.body).toEqual({
      error: { code: "HOST_FORBIDDEN", message: "Request Host is not allowed" },
    });
  });

  it("rejects a cross-origin state-changing request before parsing its secret body", async () => {
    const response = await request(app)
      .post("/api/credentials/import")
      .set("Origin", "https://attacker.example")
      .send({
        authorized: true,
        entries: [{ key: API_KEY, baseUrl: "https://8.8.8.8/v1" }],
      })
      .expect(403);

    expect(response.body).toEqual({
      error: { code: "ORIGIN_FORBIDDEN", message: "Request Origin is not allowed" },
    });
    expect(JSON.stringify(response.body)).not.toContain(API_KEY);
  });

  it("requires an explicit authorized flag for manual credential import", async () => {
    const response = await request(app)
      .post("/api/credentials/import")
      .send({
        entries: [{ key: API_KEY, baseUrl: "https://8.8.8.8/v1" }],
      })
      .expect(400);

    expect(response.body).toMatchObject({
      error: { code: "VALIDATION_ERROR" },
    });
    expect(JSON.stringify(response.body)).not.toContain(API_KEY);
  });

  it("imports an authorized fixture without returning or persisting plaintext", async () => {
    const imported = await request(app)
      .post("/api/credentials/import")
      .send({
        authorized: true,
        entries: [{
          label: "API route fixture",
          key: API_KEY,
          baseUrl: "https://8.8.8.8/v1/",
        }],
      })
      .expect(201);

    const listed = await request(app).get("/api/credentials").expect(200);
    const activity = await request(app).get("/api/activity").expect(200);
    const persisted = await readFile(path.join(dataDirectory, "store.json"), "utf8");

    expect(imported.body.data).toMatchObject({ imported: 1, duplicates: 0, rejected: 0 });
    expect(listed.body.data.total).toBe(1);
    expect(listed.body.data.items[0]).toMatchObject({
      baseUrl: "https://8.8.8.8/v1",
      status: "unchecked",
      label: "API route fixture",
    });
    expect(listed.body.data.items[0]).not.toHaveProperty("secret");
    expect(JSON.stringify(imported.body)).not.toContain(API_KEY);
    expect(JSON.stringify(listed.body)).not.toContain(API_KEY);
    expect(JSON.stringify(activity.body)).not.toContain(API_KEY);
    expect(persisted).not.toContain(API_KEY);

    const overview = await request(app).get("/api/overview").expect(200);
    expect(overview.body.data).toMatchObject({
      credentialCount: 1,
      uncheckedCount: 1,
      validCount: 0,
    });

    const credentialId = listed.body.data.items[0].id as string;
    await request(app).delete(`/api/credentials/${credentialId}`).expect(200, {
      data: { deleted: true },
    });
    const afterDelete = await request(app).get("/api/credentials").expect(200);
    expect(afterDelete.body.data).toMatchObject({ items: [], total: 0 });
  });

  it("creates, lists, summarizes, updates, and deletes an authorized source", async () => {
    const created = await request(app)
      .post("/api/sources")
      .send({
        name: "Public board fixture",
        url: "https://8.8.8.8/public-board#ignored",
        defaultBaseUrl: "https://1.1.1.1/v1/",
        authorizationNote: "Owner explicitly donated marked test records",
      })
      .expect(201);

    expect(created.body.data).toMatchObject({
      name: "Public board fixture",
      url: "https://8.8.8.8/public-board",
      defaultBaseUrl: "https://1.1.1.1/v1",
      enabled: true,
      authorizationNote: "Owner explicitly donated marked test records",
    });
    const sourceId = created.body.data.id as string;

    const listed = await request(app).get("/api/sources").expect(200);
    expect(listed.body.data.total).toBe(1);
    expect(listed.body.data.items[0].id).toBe(sourceId);

    const overview = await request(app).get("/api/overview").expect(200);
    expect(overview.body).toHaveProperty("data.sourceCount", 1);
    expect(overview.body).toHaveProperty("data.credentialCount", 0);

    const updated = await request(app)
      .patch(`/api/sources/${sourceId}`)
      .send({ enabled: false, name: "Disabled public board fixture" })
      .expect(200);
    expect(updated.body.data).toMatchObject({
      id: sourceId,
      name: "Disabled public board fixture",
      enabled: false,
    });

    await request(app).delete(`/api/sources/${sourceId}`).expect(200, {
      data: { deleted: true },
    });
    const afterDelete = await request(app).get("/api/sources").expect(200);
    expect(afterDelete.body.data).toMatchObject({ items: [], total: 0 });
  });

  it("rejects a private source under the default SSRF policy", async () => {
    const response = await request(app)
      .post("/api/sources")
      .send({
        name: "blocked source fixture",
        url: "https://127.0.0.1/public-board",
        authorizationNote: "Explicit test fixture authorization",
      })
      .expect(400);

    expect(response.body).toEqual({
      error: {
        code: "PRIVATE_TARGET",
        message: expect.any(String),
      },
    });
  });

  it("serializes probes per host and skips its queued credentials after a 429", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "keyscope-probe-queue-test-"));
    try {
      const store = new VaultStore(directory);
      const first = await store.importCredential({
        apiKey: "sk-keyscope-host-queue-first-NOT-REAL",
        baseUrl: "https://8.8.8.8/v1",
      });
      const second = await store.importCredential({
        apiKey: "sk-keyscope-host-queue-second-NOT-REAL",
        baseUrl: "https://8.8.8.8/v1",
      });
      const client = new SafeNetworkClient();
      const upstream = vi.spyOn(client, "request").mockResolvedValue({
        status: 429,
        statusText: "Too Many Requests",
        headers: new Headers({ "content-type": "application/json" }),
        body: Buffer.from(JSON.stringify({ error: { message: "Slow down" } })),
        finalUrl: "https://8.8.8.8/v1/models",
      });
      const queuedApp = await createApp({
        config: { dataDir: directory, maxProbeConcurrency: 4 },
        store,
        networkClient: client,
        clientDir: false,
      });

      const response = await request(queuedApp)
        .post("/api/credentials/probe")
        .send({ ids: [first.credential.id, second.credential.id] })
        .expect(200);

      expect(upstream).toHaveBeenCalledTimes(1);
      expect(response.body.data).toMatchObject({
        checked: 1,
        rateLimited: 1,
        skipped: 1,
      });
      expect(response.body.summary).toMatchObject({ checked: 1, skipped: 1 });
      expect((await store.getCredential(second.credential.id))?.status).toBe("unchecked");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("returns a stable error envelope for unknown API routes", async () => {
    const response = await request(app).get("/api/does-not-exist").expect(404);

    expect(response.body).toEqual({
      error: { code: "NOT_FOUND", message: "API route was not found" },
    });
  });
});
