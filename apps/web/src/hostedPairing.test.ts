import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  configuredHostedAppUrl,
  isHostedStaticApp,
  readHostedPairingRequest,
} from "./hostedPairing";

describe("hostedPairing", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("reads hosted pairing host and query token parameters", () => {
    const url = new URL("https://app.t3.codes/pair?host=100.64.1.2:3773&token=ABCD1234");

    expect(readHostedPairingRequest(url)).toEqual({
      host: "100.64.1.2:3773",
      token: "ABCD1234",
      label: "",
    });
  });

  it.each(["https://my-mac.example.test", "http://192.168.1.11:39831"])(
    "keeps prompt and thread links on %s even when built with a hosted URL",
    (origin) => {
      vi.stubGlobal("window", { location: new URL(origin) });
      vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");
      vi.stubEnv("VITE_HOSTED_APP_CHANNEL", "latest");
      expect(configuredHostedAppUrl()).toBe(origin);
      expect(isHostedStaticApp()).toBe(false);
    },
  );
});
