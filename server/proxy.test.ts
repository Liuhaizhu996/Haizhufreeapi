import { execFile } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { connect as connectTcp, createServer as createTcpServer, type Socket } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";
import request from "supertest";

import { createApp } from "./app.js";
import { SafeNetworkClient } from "./network.js";
import { VaultStore } from "./store.js";

const temporaryDirectories: string[] = [];
const execFileAsync = promisify(execFile);

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "keyscope-proxy-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => (
    rm(directory, { recursive: true, force: true })
  )));
});

async function listen(server: ReturnType<typeof createHttpServer> | ReturnType<typeof createTcpServer>): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port");
  return address.port;
}

async function close(server: ReturnType<typeof createHttpServer> | ReturnType<typeof createTcpServer>): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

interface SocksCapture {
  methods?: number[];
  username?: string;
  password?: string;
  targetHost?: string;
  targetPort?: number;
}

function testSocks5Server(capture: SocksCapture) {
  return createTcpServer((client) => {
    let buffer = Buffer.alloc(0);
    let stage: "greeting" | "authentication" | "request" | "tunnel" = "greeting";

    const fail = () => client.destroy();
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (stage !== "tunnel") {
        if (stage === "greeting") {
          if (buffer.length < 2) return;
          const length = 2 + buffer[1];
          if (buffer.length < length) return;
          const methods = buffer.subarray(2, length);
          capture.methods = [...methods];
          buffer = buffer.subarray(length);
          if (!methods.includes(2)) return fail();
          client.write(Buffer.from([5, 2]));
          stage = "authentication";
          continue;
        }
        if (stage === "authentication") {
          if (buffer.length < 2) return;
          const usernameLength = buffer[1];
          const passwordLengthOffset = 2 + usernameLength;
          if (buffer.length < passwordLengthOffset + 1) return;
          const passwordLength = buffer[passwordLengthOffset];
          const length = passwordLengthOffset + 1 + passwordLength;
          if (buffer.length < length) return;
          capture.username = buffer.subarray(2, passwordLengthOffset).toString("utf8");
          capture.password = buffer.subarray(passwordLengthOffset + 1, length).toString("utf8");
          buffer = buffer.subarray(length);
          client.write(Buffer.from([1, 0]));
          stage = "request";
          continue;
        }
        if (buffer.length < 5) return;
        const addressType = buffer[3];
        const addressLength = addressType === 1 ? 4 : addressType === 4 ? 16 : buffer[4];
        const addressOffset = addressType === 3 ? 5 : 4;
        const length = addressOffset + addressLength + 2;
        if (![1, 3, 4].includes(addressType) || buffer.length < length) return;
        if (addressType === 1) {
          capture.targetHost = [...buffer.subarray(addressOffset, addressOffset + 4)].join(".");
        } else if (addressType === 3) {
          capture.targetHost = buffer.subarray(addressOffset, addressOffset + addressLength).toString("utf8");
        } else {
          capture.targetHost = "ipv6";
        }
        capture.targetPort = buffer.readUInt16BE(length - 2);
        const pending = buffer.subarray(length);
        buffer = Buffer.alloc(0);
        stage = "tunnel";
        client.off("data", onData);
        const upstream = connectTcp({
          host: capture.targetHost === "ipv6" ? "::1" : capture.targetHost,
          port: capture.targetPort,
        });
        upstream.once("connect", () => {
          client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          if (pending.length) upstream.write(pending);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.once("error", fail);
        client.once("error", () => upstream.destroy());
        client.once("close", () => upstream.destroy());
      }
    };
    client.on("data", onData as (data: Buffer) => void);
    client.once("error", fail);
  });
}

describe("outbound proxy settings", () => {
  it("encrypts authentication, returns only a safe summary, and clears it on endpoint change", async () => {
    const directory = await temporaryDirectory();
    const store = new VaultStore(directory);
    const app = await createApp({ config: { dataDir: directory }, store, clientDir: false });
    const username = "proxy-user-private-fixture";
    const password = "proxy-password-private-fixture";

    const initial = await request(app).get("/api/settings/proxy").expect(200);
    expect(initial.body).toEqual({
      data: {
        configured: false,
        enabled: false,
        protocol: null,
        host: null,
        port: null,
        hasAuthentication: false,
        updatedAt: null,
      },
    });

    const saved = await request(app)
      .put("/api/settings/proxy")
      .send({
        enabled: true,
        protocol: "socks5",
        host: "127.0.0.1",
        port: 1_080,
        username,
        password,
      })
      .expect(200);
    expect(saved.body.data).toMatchObject({
      configured: true,
      enabled: true,
      protocol: "socks5",
      host: "127.0.0.1",
      port: 1_080,
      hasAuthentication: true,
    });
    expect(saved.body.data).not.toHaveProperty("username");
    expect(saved.body.data).not.toHaveProperty("password");
    expect(JSON.stringify(saved.body)).not.toContain(username);
    expect(JSON.stringify(saved.body)).not.toContain(password);

    const persisted = await readFile(path.join(directory, "store.json"), "utf8");
    expect(persisted).not.toContain(username);
    expect(persisted).not.toContain(password);
    expect(persisted).not.toContain("socks5://");
    await expect(store.getProxyConnection()).resolves.toMatchObject({ username, password });

    const disabled = await request(app)
      .put("/api/settings/proxy")
      .send({ enabled: false, protocol: "socks5", host: "127.0.0.1", port: 1_080 })
      .expect(200);
    expect(disabled.body.data).toMatchObject({ enabled: false, hasAuthentication: true });
    const reenabled = await request(app)
      .put("/api/settings/proxy")
      .send({ enabled: true, protocol: "socks5", host: "127.0.0.1", port: 1_080 })
      .expect(200);
    expect(reenabled.body.data).toMatchObject({ enabled: true, hasAuthentication: true });
    await expect(store.getProxyConnection()).resolves.toMatchObject({ username, password });

    const cleared = await request(app)
      .put("/api/settings/proxy")
      .send({
        enabled: true,
        protocol: "socks5",
        host: "127.0.0.1",
        port: 1_080,
        clearAuthentication: true,
      })
      .expect(200);
    expect(cleared.body.data).toMatchObject({ hasAuthentication: false });
    const restored = await request(app)
      .put("/api/settings/proxy")
      .send({
        enabled: true,
        protocol: "socks5",
        host: "127.0.0.1",
        port: 1_080,
        username,
        password,
      })
      .expect(200);
    expect(restored.body.data).toMatchObject({ hasAuthentication: true });

    const changed = await request(app)
      .put("/api/settings/proxy")
      .send({ enabled: true, protocol: "http", host: "localhost", port: 8_080 })
      .expect(200);
    expect(changed.body.data).toMatchObject({ hasAuthentication: false, protocol: "http", port: 8_080 });
    expect(await store.getProxyConnection()).not.toHaveProperty("username");

    const deleted = await request(app).delete("/api/settings/proxy").expect(200);
    expect(deleted.body.data).toMatchObject({ configured: false, enabled: false, hasAuthentication: false });
  });

  it("rejects unsupported protocols, host injection, and partial authentication without reflection", async () => {
    const directory = await temporaryDirectory();
    const app = await createApp({ config: { dataDir: directory }, clientDir: false });
    const secret = "must-not-reflect-proxy-password";

    await request(app)
      .put("/api/settings/proxy")
      .send({ enabled: true, protocol: "ftp", host: "localhost", port: 1_080 })
      .expect(400);
    await request(app)
      .put("/api/settings/proxy")
      .send({ enabled: true, protocol: "http", host: "user@localhost/path", port: 8_080 })
      .expect(400, {
        error: { code: "INVALID_PROXY_HOST", message: "Proxy host must be a hostname or IP address" },
      });
    const partial = await request(app)
      .put("/api/settings/proxy")
      .send({ enabled: true, protocol: "socks5", host: "localhost", port: 1_080, password: secret })
      .expect(400);
    expect(JSON.stringify(partial.body)).not.toContain(secret);
    await request(app)
      .put("/api/settings/proxy")
      .send({
        enabled: true,
        protocol: "socks5",
        host: "localhost",
        port: 1_080,
        username: "x".repeat(256),
        password: "valid",
      })
      .expect(400);
    await request(app)
      .put("/api/settings/proxy")
      .send({
        enabled: true,
        protocol: "socks5",
        host: "localhost",
        port: 1_080,
        username: "",
        password: "valid",
      })
      .expect(400);
    await request(app)
      .put("/api/settings/proxy")
      .send({
        enabled: true,
        protocol: "http",
        host: "localhost",
        port: 8_080,
        username: "invalid:name",
        password: "valid",
      })
      .expect(400);
  });

  it("migrates a version 1 vault that predates the settings field", async () => {
    const directory = await temporaryDirectory();
    await writeFile(path.join(directory, "store.json"), JSON.stringify({
      version: 1,
      sources: [],
      credentials: [],
      activities: [],
    }), "utf8");
    const store = new VaultStore(directory);

    await store.init();

    expect(await store.getProxySettings()).toMatchObject({ configured: false });
    const migrated = JSON.parse(await readFile(path.join(directory, "store.json"), "utf8")) as Record<string, unknown>;
    expect(migrated).toHaveProperty("settings");
  });

  it("fails closed on a proxy 407 without persisting or returning reflected authentication", async () => {
    const directory = await temporaryDirectory();
    const username = "reflected-proxy-user";
    const password = "reflected-proxy-password";
    const basicToken = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
    const proxy = createHttpServer((_incoming, response) => {
      response.writeHead(407, {
        "content-type": "application/json",
        "proxy-authenticate": `Basic realm="${basicToken}"`,
        "x-reflected-auth": basicToken,
      });
      response.end(JSON.stringify({ username, password, basicToken }));
    });
    const port = await listen(proxy);
    try {
      const store = new VaultStore(directory);
      const app = await createApp({
        config: { dataDir: directory, allowHttpTargets: true },
        store,
        clientDir: false,
      });
      await request(app).put("/api/settings/proxy").send({
        enabled: true,
        protocol: "http",
        host: "127.0.0.1",
        port,
        username,
        password,
      }).expect(200);
      const imported = await request(app).post("/api/credentials/import").send({
        authorized: true,
        entries: [{
          key: "sk-keyscope-proxy-407-fixture-NOT-REAL",
          baseUrl: "http://8.8.8.8/v1",
        }],
      }).expect(201);
      const credentialId = imported.body.data.credentials[0].id as string;

      const probed = await request(app)
        .post(`/api/credentials/${credentialId}/probe`)
        .send({})
        .expect(200);
      const persisted = await readFile(path.join(directory, "store.json"), "utf8");
      const serialized = JSON.stringify(probed.body);

      expect(probed.body.data.result).toMatchObject({
        status: "unreachable",
        error: "Outbound proxy authentication failed",
      });
      for (const secret of [username, password, basicToken]) {
        expect(serialized).not.toContain(secret);
        expect(persisted).not.toContain(secret);
      }
    } finally {
      await close(proxy);
    }
  });
});

describe("SafeNetworkClient proxy routing", () => {
  it("routes an HTTP target through a loopback HTTP proxy", async () => {
    let seenUrl = "";
    const proxy = createHttpServer((incoming, response) => {
      seenUrl = incoming.url ?? "";
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("proxied-ok");
    });
    const port = await listen(proxy);
    try {
      const client = new SafeNetworkClient(
        { allowHttpTargets: true },
        async () => ({
          enabled: true,
          protocol: "http",
          host: "127.0.0.1",
          port,
          revision: "http-test",
        }),
      );

      const response = await client.request("http://8.8.8.8/proxy-routing-check");

      expect(response.status).toBe(200);
      expect(response.body.toString("utf8")).toBe("proxied-ok");
      expect(seenUrl).toBe("http://8.8.8.8/proxy-routing-check");
    } finally {
      await close(proxy);
    }
  });

  it("completes authenticated SOCKS5 negotiation, CONNECT, and an HTTP request", async () => {
    const capture: SocksCapture = {};
    const target = createHttpServer((_incoming, response) => response.end("socks-end-to-end-ok"));
    const proxy = testSocks5Server(capture);
    const targetPort = await listen(target);
    const proxyPort = await listen(proxy);
    try {
      const client = new SafeNetworkClient({
        allowHttpTargets: true,
        allowPrivateTargets: true,
      }, async () => ({
        enabled: true,
        protocol: "socks5",
        host: "127.0.0.1",
        port: proxyPort,
        username: "socks-user",
        password: "socks-password",
        revision: "socks-test",
      }));

      const response = await client.request(`http://127.0.0.1:${targetPort}/socks-routing-check`);

      expect(response.status).toBe(200);
      expect(response.body.toString("utf8")).toBe("socks-end-to-end-ok");
      expect(capture).toMatchObject({
        username: "socks-user",
        password: "socks-password",
        targetHost: "127.0.0.1",
        targetPort,
      });
    } finally {
      await close(proxy);
      await close(target);
    }
  });

  it("does not contact the proxy when target SSRF validation rejects the URL", async () => {
    let connectionCount = 0;
    const proxy = createHttpServer((_incoming, response) => {
      connectionCount += 1;
      response.end("should-not-run");
    });
    const port = await listen(proxy);
    try {
      const client = new SafeNetworkClient(
        { allowHttpTargets: true },
        async () => ({
          enabled: true,
          protocol: "http",
          host: "127.0.0.1",
          port,
          revision: "ssrf-test",
        }),
      );

      await expect(client.request("http://127.0.0.1:9/private-target"))
        .rejects.toMatchObject({ code: "private_target" });
      expect(connectionCount).toBe(0);
    } finally {
      await close(proxy);
    }
  });

  it("suppresses proxy agent DEBUG output containing endpoint or authentication", async () => {
    const username = "debug-proxy-private-user";
    const password = "debug-proxy-private-password";
    const basicToken = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
    const reflectedBody = `${username}:${password}:${basicToken}`;
    const proxy = createHttpServer();
    proxy.on("connect", (_request, socket) => {
      socket.end([
        "HTTP/1.1 407 Proxy Authentication Required",
        `Proxy-Authenticate: Basic realm="${basicToken}"`,
        `X-Reflected-Auth: ${basicToken}`,
        `Content-Length: ${Buffer.byteLength(reflectedBody, "utf8")}`,
        "Connection: close",
        "",
        reflectedBody,
      ].join("\r\n"));
    });
    const port = await listen(proxy);
    try {
      const script = `
        import { SafeNetworkClient } from './server/network.ts';
        const client = new SafeNetworkClient({}, async () => ({
          enabled: true,
          protocol: 'http',
          host: '127.0.0.1',
          port: ${port},
          username: ${JSON.stringify(username)},
          password: ${JSON.stringify(password)},
          revision: 'debug-child'
        }));
        try {
          await client.request('https://8.8.8.8/debug-check');
          process.exit(2);
        } catch (error) {
          if (error?.code !== 'proxy_auth_failed' || error?.message !== 'Outbound proxy authentication failed') {
            process.exit(3);
          }
        }
      `;
      const { stderr } = await execFileAsync(process.execPath, [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        script,
      ], {
        cwd: process.cwd(),
        env: { ...process.env, DEBUG: "*" },
        timeout: 15_000,
      });
      expect(stderr).not.toContain(username);
      expect(stderr).not.toContain(password);
      expect(stderr).not.toContain(basicToken);
      expect(stderr).not.toContain(`http://127.0.0.1:${port}`);
    } finally {
      await close(proxy);
    }
  });
});
