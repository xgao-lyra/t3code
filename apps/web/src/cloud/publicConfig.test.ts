import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudPublicConfig", () => {
  it("rejects both desktop and build-time cloud settings", () => {
    const connectConfig = {
      clerkPublishableKey: "pk_test_example",
      clerkJwtTemplate: "desktop",
      relayUrl: "https://relay.example.test",
    };
    vi.stubGlobal("window", { desktopBridge: { connectConfig } });
    expect(hasCloudPublicConfig()).toBe(false);
    expect(resolveCloudPublicConfig().clerkPublishableKey).toBeNull();

    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", connectConfig.clerkPublishableKey);
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", connectConfig.clerkJwtTemplate);
    vi.stubEnv("VITE_T3CODE_RELAY_URL", connectConfig.relayUrl);
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", "https://relay.example.test/v1/traces");
    expect(hasCloudPublicConfig()).toBe(false);
    expect(resolveCloudPublicConfig()).toEqual({
      clerkPublishableKey: null,
      clerkJwtTemplate: null,
      relayUrl: null,
      relayTracing: { tracesUrl: null, tracesDataset: null, tracesToken: null },
    });
  });
});
