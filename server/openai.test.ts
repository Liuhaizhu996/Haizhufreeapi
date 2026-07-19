import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { loadConfig } from "./config.js";
import {
  buildOpenAiEndpoint,
  chatCompletion,
  normalizeOpenAiBaseUrl,
  OpenAiRequestError,
  probeCredential,
} from "./openai.js";

const MODEL_KEY = "sk-keyscope-mock-models-NOT-REAL";
const UNAUTHORIZED_KEY = "sk-keyscope-mock-unauthorized-NOT-REAL";
const RATE_LIMITED_KEY = "sk-keyscope-mock-rate-limited-NOT-REAL";
const INVALID_JSON_KEY = "sk-keyscope-mock-invalid-json-NOT-REAL";
const TIMEOUT_KEY = "sk-keyscope-mock-timeout-NOT-REAL";
const CHAT_KEY = "sk-keyscope-mock-chat-NOT-REAL";
const CHAT_ERROR_KEY = "sk-keyscope-mock-chat-error-NOT-REAL";
const LEGACY_KEY = "sk-keyscope-mock-legacy-NOT-REAL";
const MALFORMED_CHAT_KEY = "sk-keyscope-mock-malformed-chat-NOT-REAL";

let origin = "";
let chatBodies: Array<Record<string, unknown>> = [];

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

const mockOpenAiServer = createServer(async (request, response) => {
  const authorization = request.headers.authorization ?? "";
  const apiKey = authorization.replace(/^Bearer\s+/i, "");

  if (request.method === "GET" && request.url === "/v1/models") {
    if (apiKey === MODEL_KEY) {
      sendJson(response, 200, {
        object: "list",
        data: [
          { id: "fixture-chat-model", object: "model" },
          { id: "fixture-embedding-model", object: "model" },
          { id: "fixture-chat-model", object: "model" },
          { object: "model-without-id" },
          { id: `malicious-secret-echo-${apiKey}`, object: "model" },
          { id: "malicious\ncontrol-character", object: "model" },
        ],
      });
      return;
    }
    if (apiKey === UNAUTHORIZED_KEY) {
      sendJson(response, 401, { error: { message: `Invalid credential ${apiKey}` } });
      return;
    }
    if (apiKey === RATE_LIMITED_KEY) {
      sendJson(response, 429, { error: { message: `Slow down ${apiKey}` } });
      return;
    }
    if (apiKey === INVALID_JSON_KEY) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{not valid json");
      return;
    }
    if (apiKey === TIMEOUT_KEY) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (!response.destroyed && !response.writableEnded) {
        sendJson(response, 200, { data: [{ id: "too-late" }] });
      }
      return;
    }
    sendJson(response, 403, { error: { message: "Forbidden fixture credential" } });
    return;
  }

  if (request.method === "POST" && request.url === "/v1/chat/completions") {
    const body = await readJson(request);
    chatBodies.push(body);

    if (apiKey === CHAT_ERROR_KEY) {
      sendJson(response, 401, { error: { message: `Rejected ${apiKey}` } });
      return;
    }
    if (apiKey === LEGACY_KEY && "max_completion_tokens" in body) {
      sendJson(response, 400, {
        error: { message: "Unknown parameter max_completion_tokens" },
      });
      return;
    }
    if (apiKey === MALFORMED_CHAT_KEY) {
      sendJson(response, 200, { id: "chatcmpl-without-choices" });
      return;
    }
    sendJson(response, 200, {
      id: "chatcmpl-fixture",
      model: body.model,
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: `Mock reply; credential echo=${apiKey}`,
        },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    });
    return;
  }

  sendJson(response, 404, { error: { message: "Not found" } });
});

beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    mockOpenAiServer.once("error", reject);
    mockOpenAiServer.listen(0, "127.0.0.1", () => resolve());
  });
  const address = mockOpenAiServer.address();
  if (!address || typeof address === "string") throw new Error("Mock server did not bind a TCP port");
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    mockOpenAiServer.close((error) => error ? reject(error) : resolve());
  });
});

beforeEach(() => {
  chatBodies = [];
});

function labOptions() {
  return {
    config: loadConfig({
      allowHttpTargets: true,
      allowPrivateTargets: true,
      probeTimeoutMs: 2_000,
      probeMaxBytes: 64 * 1_024,
    }),
  };
}

describe("OpenAI-compatible endpoint normalization", () => {
  it.each([
    ["https://api.example.invalid", "https://api.example.invalid/v1"],
    ["https://api.example.invalid/", "https://api.example.invalid/v1"],
    ["https://api.example.invalid/v1/", "https://api.example.invalid/v1"],
    ["https://gateway.example.invalid/openai/v1///", "https://gateway.example.invalid/openai/v1"],
    ["https://api.example.invalid/v1?secret=no#fragment", "https://api.example.invalid/v1"],
  ])("normalizes %s", (input, expected) => {
    expect(normalizeOpenAiBaseUrl(input)).toBe(expected);
  });

  it("joins known endpoint paths once while preserving a gateway prefix", () => {
    expect(buildOpenAiEndpoint("https://api.example.invalid/v1/", "models"))
      .toBe("https://api.example.invalid/v1/models");
    expect(buildOpenAiEndpoint("https://gateway.example.invalid/openai/v1/", "chat/completions"))
      .toBe("https://gateway.example.invalid/openai/v1/chat/completions");
    expect(buildOpenAiEndpoint("https://api.example.invalid", "models"))
      .toBe("https://api.example.invalid/v1/models");
  });

  it("rejects non-HTTP schemes and URL userinfo", () => {
    expect(() => normalizeOpenAiBaseUrl("file:///etc/passwd")).toThrow(/HTTP or HTTPS/);
    expect(() => normalizeOpenAiBaseUrl("https://user:pass@api.example.invalid/v1"))
      .toThrow(/Credentials/);
  });
});

describe("OpenAI-compatible probe and chat against a local mock server", () => {
  it("lists and deduplicates models with a GET request", async () => {
    const result = await probeCredential({ apiKey: MODEL_KEY, baseUrl: origin }, labOptions());

    expect(result.status).toBe("usable");
    expect(result.httpStatus).toBe(200);
    expect(result.models).toEqual(["fixture-chat-model", "fixture-embedding-model"]);
    expect(JSON.stringify(result)).not.toContain(MODEL_KEY);
  });

  it("classifies 401 without leaking the rejected key", async () => {
    const result = await probeCredential(
      { apiKey: UNAUTHORIZED_KEY, baseUrl: `${origin}/v1` },
      labOptions(),
    );

    expect(result.status).toBe("auth_failed");
    expect(result.httpStatus).toBe(401);
    expect(result.error).toContain("[REDACTED]");
    expect(JSON.stringify(result)).not.toContain(UNAUTHORIZED_KEY);
  });

  it("keeps 429 separate from invalid credentials and redacts it", async () => {
    const result = await probeCredential(
      { apiKey: RATE_LIMITED_KEY, baseUrl: origin },
      labOptions(),
    );

    expect(result.status).toBe("rate_limited");
    expect(result.httpStatus).toBe(429);
    expect(JSON.stringify(result)).not.toContain(RATE_LIMITED_KEY);
  });

  it("treats a successful non-JSON models response as unreachable", async () => {
    const result = await probeCredential(
      { apiKey: INVALID_JSON_KEY, baseUrl: origin },
      labOptions(),
    );

    expect(result).toMatchObject({
      status: "unreachable",
      models: [],
      httpStatus: 200,
      error: "Models endpoint returned invalid JSON",
    });
    expect(JSON.stringify(result)).not.toContain(INVALID_JSON_KEY);
  });

  it("bounds a stalled models request with a timeout", async () => {
    const result = await probeCredential(
      { apiKey: TIMEOUT_KEY, baseUrl: origin },
      {
        config: loadConfig({
          allowHttpTargets: true,
          allowPrivateTargets: true,
          probeTimeoutMs: 25,
          probeMaxBytes: 64 * 1_024,
        }),
      },
    );

    expect(result.status).toBe("unreachable");
    expect(result.models).toEqual([]);
    expect(result.error).toMatch(/timed out/i);
    expect(result.latencyMs).toBeLessThan(500);
  });

  it("runs a chat completion and recursively redacts a malicious credential echo", async () => {
    const result = await chatCompletion({
      apiKey: CHAT_KEY,
      baseUrl: origin,
      model: "fixture-chat-model",
      messages: [{ role: "user", content: "Reply with fixture text" }],
      maxTokens: 16,
    }, labOptions()) as {
      choices: Array<{ message: { content: string } }>;
    };

    expect(result.choices[0]?.message.content).toContain("[REDACTED]");
    expect(JSON.stringify(result)).not.toContain(CHAT_KEY);
    expect(chatBodies).toHaveLength(1);
    expect(chatBodies[0]).toMatchObject({
      model: "fixture-chat-model",
      max_completion_tokens: 16,
      stream: false,
    });
  });

  it("redacts a key echoed by a chat error", async () => {
    try {
      await chatCompletion({
        apiKey: CHAT_ERROR_KEY,
        baseUrl: origin,
        model: "fixture-chat-model",
        messages: [{ role: "user", content: "fixture" }],
      }, labOptions());
      throw new Error("Expected chat request to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(OpenAiRequestError);
      expect((error as OpenAiRequestError).category).toBe("auth_failed");
      expect((error as Error).message).toContain("[REDACTED]");
      expect((error as Error).message).not.toContain(CHAT_ERROR_KEY);
    }
  });

  it("rejects a 2xx chat payload without an assistant message", async () => {
    await expect(chatCompletion({
      apiKey: MALFORMED_CHAT_KEY,
      baseUrl: origin,
      model: "fixture-chat-model",
      messages: [{ role: "user", content: "fixture" }],
    }, labOptions())).rejects.toMatchObject({
      category: "unreachable",
      httpStatus: 200,
      message: "Chat endpoint did not return an assistant message",
    });
  });

  it("falls back exactly once to legacy max_tokens for an explicit parameter error", async () => {
    await chatCompletion({
      apiKey: LEGACY_KEY,
      baseUrl: `${origin}/v1/`,
      model: "fixture-chat-model",
      messages: [{ role: "user", content: "fixture" }],
      maxTokens: 24,
    }, labOptions());

    expect(chatBodies).toHaveLength(2);
    expect(chatBodies[0]).toHaveProperty("max_completion_tokens", 24);
    expect(chatBodies[0]).not.toHaveProperty("max_tokens");
    expect(chatBodies[1]).toHaveProperty("max_tokens", 24);
    expect(chatBodies[1]).not.toHaveProperty("max_completion_tokens");
  });
});
