import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import type { EncryptedSecret } from "./types.js";

const MASTER_KEY_BYTES = 32;
const IV_BYTES = 12;

export function fingerprintApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey, "utf8").digest("hex");
}

export function maskApiKey(apiKey: string): string {
  const value = apiKey.trim();
  if (value.length <= 8) return "••••••••";
  if (value.length <= 12) return `${value.slice(0, 1)}••••••••${value.slice(-1)}`;
  const prefixLength = value.startsWith("sk-") ? Math.min(6, value.length - 4) : Math.min(3, value.length - 4);
  return `${value.slice(0, prefixLength)}••••••••${value.slice(-4)}`;
}

export function encryptSecret(
  plaintext: string,
  masterKey: Buffer,
  aad = "keyscope:v1",
): EncryptedSecret {
  if (masterKey.length !== MASTER_KEY_BYTES) {
    throw new Error("Master key must contain exactly 32 bytes");
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    algorithm: "aes-256-gcm",
    iv: iv.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

export function decryptSecret(
  encrypted: EncryptedSecret,
  masterKey: Buffer,
  aad = "keyscope:v1",
): string {
  if (masterKey.length !== MASTER_KEY_BYTES) {
    throw new Error("Master key must contain exactly 32 bytes");
  }
  if (encrypted.algorithm !== "aes-256-gcm") {
    throw new Error("Unsupported secret encryption algorithm");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    masterKey,
    Buffer.from(encrypted.iv, "base64"),
  );
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(Buffer.from(encrypted.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

function parseMasterKey(value: string): Buffer {
  const trimmed = value.trim();
  if (!/^[a-fA-F0-9]{64}$/.test(trimmed)) {
    throw new Error("KEYSCOPE_MASTER_KEY must be exactly 64 hexadecimal characters");
  }
  return Buffer.from(trimmed, "hex");
}

export async function loadOrCreateMasterKey(dataDir: string): Promise<Buffer> {
  const fromEnvironment = process.env.KEYSCOPE_MASTER_KEY;
  if (fromEnvironment) return parseMasterKey(fromEnvironment);

  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dataDir, "master.key");
  try {
    const stored = await readFile(keyPath, "utf8");
    return parseMasterKey(stored);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }

  const generated = randomBytes(MASTER_KEY_BYTES);
  try {
    await writeFile(keyPath, generated.toString("hex"), { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const stored = await readFile(keyPath, "utf8");
    return parseMasterKey(stored);
  }
  try {
    await chmod(keyPath, 0o600);
  } catch {
    // Windows does not implement POSIX permission bits; the file remains local and gitignored.
  }
  return generated;
}
