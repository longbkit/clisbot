import { describe, expect, it } from "vitest";
import { describePluginError } from "./describe-error.js";

describe("describePluginError", () => {
  it("keeps a plain error's message", () => {
    expect(describePluginError(new Error("Claude usage API returned 500"))).toBe(
      "Claude usage API returned 500",
    );
    expect(describePluginError("not an error")).toBe("not an error");
  });

  it("names the cause of an undici fetch failure", () => {
    const dns = Object.assign(new Error("getaddrinfo ENOTFOUND api.anthropic.com"), {
      code: "ENOTFOUND",
    });
    expect(describePluginError(new TypeError("fetch failed", { cause: dns }))).toBe(
      "fetch failed (cause: getaddrinfo ENOTFOUND api.anthropic.com)",
    );
    const timeout = Object.assign(new Error("Connect Timeout Error"), {
      code: "UND_ERR_CONNECT_TIMEOUT",
    });
    expect(describePluginError(new TypeError("fetch failed", { cause: timeout }))).toBe(
      "fetch failed (cause: UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error)",
    );
  });

  it("does not repeat a cause the message already contains, and stops on a cycle", () => {
    const inner = new Error("socket hang up");
    expect(describePluginError(new Error("request failed: socket hang up", { cause: inner }))).toBe(
      "request failed: socket hang up",
    );
    const looped = new Error("outer");
    const middle = new Error("middle", { cause: looped });
    looped.cause = middle;
    expect(describePluginError(looped)).toBe("outer (cause: middle)");
  });
});
