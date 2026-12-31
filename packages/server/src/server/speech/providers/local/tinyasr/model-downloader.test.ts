import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import pino from "pino";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { LocalSpeechModelLibrary } from "../model-library.js";
import { resolveTinyAsrBaseUrl } from "./model-catalog.js";
import {
  deleteTinyAsrModel,
  ensureTinyAsrModel,
  getTinyAsrModelPaths,
  isTinyAsrModelInstalled,
} from "./model-downloader.js";
import { createTinyAsrEngine } from "./tinyasr-runtime.js";
// Only the fixture digests differ. The download, integrity checks and recovery run unchanged.
vi.mock("./asset-pins.js", () => ({
  TINYASR_PINS: {
    "silero_vad.onnx": {
      bytes: 9,
      sha256: "49af96d41995405c952b35d88ebff042313536d73c5bc50c3f53ffca77374d67",
    },
    "tinyasr-relaxed.wasm": {
      bytes: 18,
      sha256: "30bc66b0380f165086985e58d4a44271e9a24ead8d78a6163e89f883a571cc8c",
    },
    "tinyasr.wasm": {
      bytes: 19,
      sha256: "c6c1e7558a180c26956e53d1d0308dfdb7f8d6e1969bbf0decbc4d003d72995e",
    },
    "tinylid.bin": {
      bytes: 9,
      sha256: "a67ca2e69cfe0ea3fea39d970f39a42ebeb1d9c02bbdeee37ed904526858256b",
    },
    "vi.tzf": {
      bytes: 14,
      sha256: "83a7179f494ab2affd7be989cb796d3cccaa30a236ad7ff19686f6f261c688cb",
    },
  },
}));
const logger = pino({ level: "silent" });

function makeTmpDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "clisbot-tinyasr-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const defaultPayloads = new Map<string, Buffer>([
  ["/web/tinyasr-relaxed.wasm", Buffer.from("wasm-relaxed-bytes")],
  ["/web/tinyasr.wasm", Buffer.from("wasm-baseline-bytes")],
  ["/models/silero_vad.onnx.gz", gzipSync(Buffer.from("vad-bytes"))],
  ["/models/tinylid.bin.gz", gzipSync(Buffer.from("lid-bytes"))],
  ["/models/vi.tzf.gz", gzipSync(Buffer.from("vi-model-bytes"))],
]);

async function startAssetServer(
  payloadFor: (urlPath: string) => Buffer | undefined,
  delayMs = 0,
): Promise<{ baseUrl: string }> {
  const server = createServer((req, res) => {
    const payload = payloadFor(req.url ?? "/");
    setTimeout(() => {
      if (!payload) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.setHeader("content-length", String(payload.length));
      res.end(payload);
    }, delayMs);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}` };
}

describe("tinyasr model downloader and model library integration", () => {
  it("downloads and gunzips model and runtime assets atomically, then deletes cleanly", async () => {
    const requests: string[] = [];
    const payloadByPath = new Map<string, Buffer>([
      ["/web/tinyasr-relaxed.wasm", Buffer.from("wasm-relaxed-bytes")],
      ["/web/tinyasr.wasm", Buffer.from("wasm-baseline-bytes")],
      ["/models/silero_vad.onnx.gz", gzipSync(Buffer.from("vad-bytes"))],
      ["/models/tinylid.bin.gz", gzipSync(Buffer.from("lid-bytes"))],
      ["/models/vi.tzf.gz", gzipSync(Buffer.from("vi-model-bytes"))],
    ]);

    const server = createServer((req, res) => {
      const urlPath = req.url ?? "/";
      requests.push(urlPath);
      const payload = payloadByPath.get(urlPath);
      if (!payload) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.setHeader("content-length", String(payload.length));
      res.end(payload);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const closeServer = () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    onTestFinished(closeServer);
    const { port } = server.address() as AddressInfo;
    const modelsDir = makeTmpDir();
    const env = { CLISBOT_TINYASR_BASE_URL: `http://127.0.0.1:${port}` };

    expect(await isTinyAsrModelInstalled(modelsDir, "tinyasr-vi", env)).toBe(false);

    const modelDir = await ensureTinyAsrModel({
      modelsDir,
      modelId: "tinyasr-vi",
      logger,
      env,
    });
    const paths = getTinyAsrModelPaths(modelsDir, "tinyasr-vi", env);

    expect(modelDir).toBe(paths.modelDir);
    expect(readFileSync(paths.modelPath, "utf8")).toBe("vi-model-bytes");
    expect(readFileSync(paths.vadPath, "utf8")).toBe("vad-bytes");
    expect(readFileSync(paths.lidPath, "utf8")).toBe("lid-bytes");
    expect(readFileSync(paths.wasmPath, "utf8")).toBe("wasm-relaxed-bytes");
    expect(await isTinyAsrModelInstalled(modelsDir, "tinyasr-vi", env)).toBe(true);

    // Second call skips downloading.
    const countAfterFirst = requests.length;
    await ensureTinyAsrModel({ modelsDir, modelId: "tinyasr-vi", logger, env });
    expect(requests).toHaveLength(countAfterFirst);

    // Library reports installed state and deletes the model.
    const library = new LocalSpeechModelLibrary(modelsDir, logger);
    expect(await library.listMissing(["tinyasr-vi"])).toEqual([]);
    await deleteTinyAsrModel(modelsDir, "tinyasr-vi");
    expect(existsSync(paths.modelDir)).toBe(false);
    expect(await isTinyAsrModelInstalled(modelsDir, "tinyasr-vi", env)).toBe(false);
  });

  it("respects an absolute CLISBOT_TINYASR_WASM_PATH and rejects relative ones", async () => {
    const modelsDir = makeTmpDir();
    const localWasm = path.join(modelsDir, "custom.wasm");
    writeFileSync(localWasm, Buffer.from("0061736d01000000", "hex"));
    const env = { CLISBOT_TINYASR_WASM_PATH: localWasm };
    const paths = getTinyAsrModelPaths(modelsDir, "tinyasr-vi", env);
    expect(paths.wasmPath).toBe(localWasm);

    mkdirSync(paths.runtimeDir, { recursive: true });
    mkdirSync(paths.modelDir, { recursive: true });
    writeFileSync(paths.vadPath, "vad-bytes");
    expect(await isTinyAsrModelInstalled(modelsDir, "tinyasr-vi", env)).toBe(false);
    writeFileSync(paths.modelPath, "vi-model-bytes");
    expect(await isTinyAsrModelInstalled(modelsDir, "tinyasr-vi", env)).toBe(true);

    expect(() =>
      getTinyAsrModelPaths(modelsDir, "tinyasr-vi", { CLISBOT_TINYASR_WASM_PATH: "custom.wasm" }),
    ).toThrow(/absolute path/);
  });

  it("requires https for CLISBOT_TINYASR_BASE_URL except loopback http", () => {
    expect(resolveTinyAsrBaseUrl({ CLISBOT_TINYASR_BASE_URL: "https://mirror.example/x/" })).toBe(
      "https://mirror.example/x",
    );
    expect(resolveTinyAsrBaseUrl({ CLISBOT_TINYASR_BASE_URL: "http://127.0.0.1:9000" })).toBe(
      "http://127.0.0.1:9000",
    );
    expect(resolveTinyAsrBaseUrl({ CLISBOT_TINYASR_BASE_URL: "http://localhost:9000" })).toBe(
      "http://localhost:9000",
    );
    expect(() =>
      resolveTinyAsrBaseUrl({ CLISBOT_TINYASR_BASE_URL: "http://mirror.example" }),
    ).toThrow(/must use https/);
    expect(() => resolveTinyAsrBaseUrl({ CLISBOT_TINYASR_BASE_URL: "file:///tmp/x" })).toThrow(
      /must use https/,
    );
    expect(() => resolveTinyAsrBaseUrl({ CLISBOT_TINYASR_BASE_URL: "not a url" })).toThrow(
      /not a valid URL/,
    );
  });

  it("redacts sensitive mirror URLs from validation errors", () => {
    for (const value of [
      "https://user:private@host/",
      "https://host/?key=private",
      "bad private",
    ]) {
      expect(() => resolveTinyAsrBaseUrl({ CLISBOT_TINYASR_BASE_URL: value })).toThrow(
        /^CLISBOT_TINYASR_BASE_URL (?!.*private)/,
      );
    }
  });

  it("bounds inflated model bytes and leaves no partial model", async () => {
    const { baseUrl } = await startAssetServer((p) =>
      p === "/models/vi.tzf.gz" ? gzipSync(Buffer.alloc(8192)) : defaultPayloads.get(p),
    );
    const modelsDir = makeTmpDir();
    const env = { CLISBOT_TINYASR_BASE_URL: baseUrl };
    await expect(
      ensureTinyAsrModel({ modelsDir, modelId: "tinyasr-vi", logger, env }),
    ).rejects.toThrow(/oversized/);
    expect(existsSync(getTinyAsrModelPaths(modelsDir, "tinyasr-vi", env).modelPath)).toBe(false);
  });

  it("refuses to install a non-gzip (HTML) payload for a gzipped asset", async () => {
    const { baseUrl } = await startAssetServer((urlPath) =>
      urlPath === "/models/vi.tzf.gz"
        ? Buffer.from("<html>captive portal</html>")
        : defaultPayloads.get(urlPath),
    );
    const modelsDir = makeTmpDir();
    const env = { CLISBOT_TINYASR_BASE_URL: baseUrl };
    await expect(
      ensureTinyAsrModel({ modelsDir, modelId: "tinyasr-vi", logger, env }),
    ).rejects.toThrow(/not gzip data/);
    const paths = getTinyAsrModelPaths(modelsDir, "tinyasr-vi", env);
    expect(existsSync(paths.modelPath)).toBe(false);
    expect(await isTinyAsrModelInstalled(modelsDir, "tinyasr-vi", env)).toBe(false);
  });

  it("tries the baseline file even when reading the preferred WASM fails", async () => {
    const dir = makeTmpDir();
    const paths = getTinyAsrModelPaths(dir, "tinyasr-vi", {});
    mkdirSync(paths.modelDir);
    mkdirSync(paths.runtimeDir);
    writeFileSync(paths.modelPath, "vi-model-bytes");
    writeFileSync(paths.vadPath, "vad-bytes");
    writeFileSync(paths.wasmFallbackPath, "wasm-baseline-bytes");
    expect(await isTinyAsrModelInstalled(dir, "tinyasr-vi", {})).toBe(true);
    const instantiate = vi
      .spyOn(WebAssembly, "instantiate")
      .mockRejectedValueOnce(new Error("baseline invoked"));
    onTestFinished(() => instantiate.mockRestore());
    await expect(createTinyAsrEngine({ ...paths, logger })).rejects.toThrow("baseline invoked");
    expect(instantiate.mock.calls[0][0]).toEqual(Buffer.from("wasm-baseline-bytes"));
  });

  it("fails before downloading if a configured WASM override is missing", async () => {
    const modelsDir = makeTmpDir();
    const { baseUrl } = await startAssetServer((p) => defaultPayloads.get(p));
    const env = {
      CLISBOT_TINYASR_BASE_URL: baseUrl,
      CLISBOT_TINYASR_WASM_PATH: path.join(modelsDir, "missing.wasm"),
    };
    await expect(
      ensureTinyAsrModel({ modelsDir, modelId: "tinyasr-vi", logger, env }),
    ).rejects.toThrow(/CLISBOT_TINYASR_WASM_PATH/);
    expect(existsSync(getTinyAsrModelPaths(modelsDir, "tinyasr-vi", env).modelPath)).toBe(false);
  });

  it.each(["/web/tinyasr-relaxed.wasm", "/models/vi.tzf.gz"])(
    "rejects altered bytes at %s and supports retry",
    async (bad) => {
      let corrupt = true;
      const { baseUrl } = await startAssetServer((p) => {
        if (p !== bad || !corrupt) return defaultPayloads.get(p);
        return p.endsWith(".gz") ? gzipSync("xx-model-bytes") : Buffer.from("xxxx-relaxed-bytes");
      });
      const modelsDir = makeTmpDir();
      const env = { CLISBOT_TINYASR_BASE_URL: baseUrl };
      const install = () => ensureTinyAsrModel({ modelsDir, modelId: "tinyasr-vi", logger, env });
      await expect(install()).rejects.toThrow(/integrity/);
      expect(await isTinyAsrModelInstalled(modelsDir, "tinyasr-vi", env)).toBe(false);
      corrupt = false;
      await install();
      expect(await isTinyAsrModelInstalled(modelsDir, "tinyasr-vi", env)).toBe(true);
    },
  );

  it("keeps a shared runtime download alive when another caller aborts", async () => {
    const requests: string[] = [];
    const { baseUrl } = await startAssetServer((urlPath) => {
      requests.push(urlPath);
      return defaultPayloads.get(urlPath);
    }, 150);
    const modelsDir = makeTmpDir();
    const env = { CLISBOT_TINYASR_BASE_URL: baseUrl };

    const controller = new AbortController();
    const callerA = ensureTinyAsrModel({
      modelsDir,
      modelId: "tinyasr-vi",
      logger,
      env,
      signal: controller.signal,
    });
    const callerB = ensureTinyAsrModel({ modelsDir, modelId: "tinyasr-vi", logger, env });
    setTimeout(() => controller.abort(new Error("caller A cancelled")), 30);

    await expect(callerA).rejects.toThrow(/caller A cancelled/);
    await expect(callerB).resolves.toBe(
      getTinyAsrModelPaths(modelsDir, "tinyasr-vi", env).modelDir,
    );
    expect(await isTinyAsrModelInstalled(modelsDir, "tinyasr-vi", env)).toBe(true);
    expect(requests.filter((p) => p === "/models/silero_vad.onnx.gz")).toHaveLength(1);
  });
});
