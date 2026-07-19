import { describe, expect, it } from "vitest";

import { assertSafeUrl, isPublicIpAddress, NetworkSafetyError } from "./network.js";

async function expectNetworkCode(input: string, code: string): Promise<void> {
  try {
    await assertSafeUrl(input);
    throw new Error(`Expected ${input} to be rejected`);
  } catch (error) {
    expect(error).toBeInstanceOf(NetworkSafetyError);
    expect((error as NetworkSafetyError).code).toBe(code);
  }
}

describe("SSRF URL guard", () => {
  it("accepts an HTTPS public IP literal without performing external DNS", async () => {
    const result = await assertSafeUrl("https://8.8.8.8/v1/models#fragment");

    expect(result.protocol).toBe("https:");
    expect(result.hostname).toBe("8.8.8.8");
    expect(result.hash).toBe("");
  });

  it("rejects plaintext HTTP by default", async () => {
    await expectNetworkCode("http://8.8.8.8/v1", "https_required");
  });

  it("allows loopback HTTP only when both lab overrides are explicit", async () => {
    const result = await assertSafeUrl("http://127.0.0.1:8788/v1", {
      allowHttpTargets: true,
      allowPrivateTargets: true,
    });

    expect(result.origin).toBe("http://127.0.0.1:8788");
  });

  it.each([
    "http://169.254.169.254/latest/meta-data",
    "http://[fe80::1]/metadata",
  ])("keeps link-local and metadata ranges blocked even in lab mode: %s", async (input) => {
    await expect(
      assertSafeUrl(input, { allowHttpTargets: true, allowPrivateTargets: true }),
    ).rejects.toMatchObject({ code: "private_target" });
  });

  it("rejects URL userinfo so credentials cannot be smuggled in the target", async () => {
    await expectNetworkCode("https://user:password@8.8.8.8/v1", "url_credentials_forbidden");
  });

  it.each([
    "https://127.0.0.1/v1",
    "https://10.0.0.1/v1",
    "https://172.16.0.1/v1",
    "https://192.168.1.1/v1",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/v1",
    "https://[fe80::1]/v1",
    "https://[::ffff:127.0.0.1]/v1",
  ])("rejects non-public address %s", async (input) => {
    await expectNetworkCode(input, "private_target");
  });

  it.each([
    "https://localhost/v1",
    "https://service.localhost/v1",
    "https://printer.local/v1",
    "https://metadata.internal/v1",
  ])("rejects local-use hostname %s before DNS", async (input) => {
    await expectNetworkCode(input, "private_target");
  });

  it("enforces a saved hostname across redirected/source requests", async () => {
    try {
      await assertSafeUrl("https://8.8.8.8/v1", { expectedHostname: "1.1.1.1" });
      throw new Error("Expected hostname mismatch");
    } catch (error) {
      expect(error).toBeInstanceOf(NetworkSafetyError);
      expect((error as NetworkSafetyError).code).toBe("hostname_changed");
    }
  });

  it("classifies mapped, private, reserved, and public addresses safely", () => {
    expect(isPublicIpAddress("8.8.8.8")).toBe(true);
    expect(isPublicIpAddress("2606:4700:4700::1111")).toBe(true);
    expect(isPublicIpAddress("127.0.0.1")).toBe(false);
    expect(isPublicIpAddress("::ffff:127.0.0.1")).toBe(false);
    expect(isPublicIpAddress("169.254.169.254")).toBe(false);
    expect(isPublicIpAddress("192.0.2.1")).toBe(false);
    expect(isPublicIpAddress("not-an-ip")).toBe(false);
  });
});
