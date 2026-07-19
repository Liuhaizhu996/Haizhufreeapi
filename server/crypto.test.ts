import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  decryptSecret,
  encryptSecret,
  fingerprintApiKey,
  maskApiKey,
} from "./crypto.js";
import { VaultStore } from "./store.js";

const disposableDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    disposableDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("credential secrecy helpers", () => {
  it("masks long and short keys without returning the original secret", () => {
    const longKey = "sk-keyscope-test-mask-NOT-REAL-0123456789";
    const shortKey = "abcd";

    const longMask = maskApiKey(longKey);
    const shortMask = maskApiKey(shortKey);

    expect(longMask).not.toBe(longKey);
    expect(longMask).not.toContain(longKey);
    expect(longMask).toMatch(/^sk-/);
    expect(longMask).toMatch(/6789$/);
    expect(shortMask).not.toBe(shortKey);
    expect(shortMask).not.toMatch(/[a-d]/);
  });

  it("creates deterministic one-way fingerprints without embedding the key", () => {
    const first = "sk-keyscope-test-fingerprint-a-NOT-REAL";
    const second = "sk-keyscope-test-fingerprint-b-NOT-REAL";

    const fingerprint = fingerprintApiKey(first);

    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(fingerprint).toBe(fingerprintApiKey(first));
    expect(fingerprint).not.toBe(fingerprintApiKey(second));
    expect(fingerprint).not.toContain(first);
  });

  it("uses authenticated randomized encryption and rejects tampering", () => {
    const masterKey = randomBytes(32);
    const plaintext = "sk-keyscope-test-encryption-NOT-REAL-0123456789";

    const first = encryptSecret(plaintext, masterKey);
    const second = encryptSecret(plaintext, masterKey);

    expect(JSON.stringify(first)).not.toContain(plaintext);
    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(decryptSecret(first, masterKey)).toBe(plaintext);
    expect(() =>
      decryptSecret({ ...first, tag: Buffer.alloc(16, 0).toString("base64") }, masterKey),
    ).toThrow();
    expect(() => decryptSecret(first, randomBytes(32))).toThrow();
  });

  it("never persists or lists a credential in plaintext", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "keyscope-vault-test-"));
    disposableDirectories.push(directory);
    const vault = new VaultStore(directory);
    const apiKey = "sk-keyscope-test-vault-NOT-REAL-0123456789";

    const imported = await vault.importCredential({
      apiKey,
      baseUrl: "https://api.example.invalid/v1",
      label: "fixture",
    });

    const persisted = await readFile(path.join(directory, "store.json"), "utf8");
    const listed = await vault.listCredentials();

    expect(imported.imported).toBe(true);
    expect(JSON.stringify(imported.credential)).not.toContain(apiKey);
    expect(JSON.stringify(listed)).not.toContain(apiKey);
    expect(listed[0]).not.toHaveProperty("secret");
    expect(persisted).not.toContain(apiKey);
    expect((await vault.getCredentialWithSecret(imported.credential.id))?.apiKey).toBe(apiKey);
  });

  it("redacts reflected labels and rejects encoded endpoint secret paths", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "keyscope-vault-flow-test-"));
    disposableDirectories.push(directory);
    const vault = new VaultStore(directory);
    const apiKey = "sk-keyscope-secret-flow-NOT-REAL";

    const imported = await vault.importCredential({
      apiKey,
      baseUrl: "https://api.example.invalid/v1",
      label: `reflected ${apiKey}`,
    });
    expect(imported.credential.label).toBe("reflected [REDACTED]");
    expect(JSON.stringify(imported.credential)).not.toContain(apiKey);

    const updated = await vault.updateCredentialProbe(imported.credential.id, {
      status: "usable",
      models: ["safe-model", `reflected-${apiKey}`, "control\nmodel"],
      checkedAt: new Date().toISOString(),
      latencyMs: 1,
      lastError: `upstream echoed ${apiKey}`,
    });
    expect(updated?.models).toEqual(["safe-model"]);
    expect(updated?.lastError).toContain("[REDACTED]");
    expect(JSON.stringify(updated)).not.toContain(apiKey);

    const activity = await vault.addActivity({
      type: "chat_test",
      level: "error",
      message: `activity echoed ${apiKey}`,
      credentialId: imported.credential.id,
      metadata: { model: `model-${apiKey}` },
    });
    expect(JSON.stringify(activity)).not.toContain(apiKey);

    await expect(vault.importCredential({
      apiKey,
      baseUrl: `https://api.example.invalid/${encodeURIComponent(apiKey)}/v1`,
    })).rejects.toThrow(/must not be embedded/);
  });
});
