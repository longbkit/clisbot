import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import pino from "pino";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
  DEFAULT_LOCAL_STT_MODEL,
  LocalSpeechModelIdSchema,
  LocalSttModelIdSchema,
  getLocalSpeechModelDir,
  isTinyAsrModelId,
  listLocalSpeechModels,
} from "../models.js";
import { LocalSpeechModelLibrary } from "../model-library.js";
import { STTManager } from "../../../../agent/stt-manager.js";
import { parsePcm16MonoWav } from "../../../audio.js";
import { resolveTinyAsrBaseUrl } from "./model-catalog.js";
import { TinyAsrProviderCache } from "./tinyasr-provider-cache.js";
import { TINYASR_REPO_COMMIT, getTinyAsrModelSpec, listTinyAsrModels } from "./model-catalog.js";
import {
  deleteTinyAsrModel,
  ensureTinyAsrModel,
  getTinyAsrModelPaths,
  isTinyAsrModelInstalled,
} from "./model-downloader.js";
import {
  TinyAsrWasmEngine,
  formatTinyAsrWords,
  matchModelLanguage,
  normalizeLanguageTag,
  parseTinyAsrEventsJson,
  parseTinyAsrWordsJson,
  type TinyAsrEngineLike,
  type TinyAsrWasmExports,
} from "./tinyasr-runtime.js";
import { TinyAsrSTT } from "./tinyasr-stt.js";

const logger = pino({ level: "silent" });

function makeTmpDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "clisbot-tinyasr-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildPcm16Wav(sampleRate: number, samples: Int16Array): Buffer {
  const pcm = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + pcm.length, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  return wav;
}

function loudSamples(count: number, amplitude = 4000): Int16Array {
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i += 1) {
    samples[i] = Math.round(Math.sin(i / 10) * amplitude);
  }
  return samples;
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

describe("tinyasr catalog and unified local model registry", () => {
  it("keeps default local STT model unchanged and exposes tinyasr models as opt-in", () => {
    expect(DEFAULT_LOCAL_STT_MODEL).toBe("parakeet-tdt-0.6b-v2-int8");
    const allModels = listLocalSpeechModels();
    const tinyAsrModels = listTinyAsrModels();
    expect(tinyAsrModels.length).toBeGreaterThan(0);
    expect(allModels.some((model) => model.id === "parakeet-tdt-0.6b-v2-int8")).toBe(true);
    expect(allModels.some((model) => model.id === "tinyasr-vi")).toBe(true);

    const viSpec = getTinyAsrModelSpec("tinyasr-vi");
    expect(viSpec.languages).toEqual(["vi"]);
    expect(viSpec.archiveUrl).toContain(TINYASR_REPO_COMMIT);
    expect(viSpec.archiveUrl).toMatch(/\/models\/vi\.tzf\.gz$/);
  });

  it("validates tinyasr model ids through shared schemas", () => {
    expect(isTinyAsrModelId("tinyasr-vi")).toBe(true);
    expect(isTinyAsrModelId("parakeet-tdt-0.6b-v2-int8")).toBe(false);
    expect(LocalSttModelIdSchema.parse("  TINYASR-VI ")).toBe("tinyasr-vi");
    expect(LocalSpeechModelIdSchema.parse("tinyasr-en-ru-uk")).toBe("tinyasr-en-ru-uk");
    expect(LocalSttModelIdSchema.safeParse("tinyasr-does-not-exist").success).toBe(false);
    expect(getLocalSpeechModelDir("/tmp/models", "tinyasr-vi")).toBe(
      path.join("/tmp/models", "tinyasr-vi"),
    );
  });

  it("exposes only BCP-47 tags accepted by Intl.DisplayNames across all catalog models", () => {
    const names = new Intl.DisplayNames(["en"], { type: "language" });
    for (const model of listTinyAsrModels()) {
      expect(model.languages.length).toBeGreaterThan(0);
      for (const code of model.languages) {
        const display = names.of(code);
        expect(display, `${model.id} language tag "${code}"`).toBeTruthy();
      }
    }
  });
});

describe("tinyasr language matching and formatting helpers", () => {
  it("normalizes and matches BCP-47 tags against model languages", () => {
    expect(normalizeLanguageTag(" auto ")).toBeUndefined();
    expect(normalizeLanguageTag("")).toBeUndefined();
    expect(normalizeLanguageTag("vi_VN")).toBe("vi-VN");

    expect(matchModelLanguage("vi-VN", ["vi"])).toBe("vi");
    expect(matchModelLanguage("EN-us", ["en", "ru", "uk"])).toBe("en");
    expect(matchModelLanguage("uz-Cyrl", ["uz-Latn", "uz-Cyrl"])).toBe("uz-Cyrl");
    expect(matchModelLanguage("fr", ["en", "ru", "uk"])).toBeUndefined();
    expect(matchModelLanguage("auto", ["en", "ru", "uk"])).toBeUndefined();
    expect(matchModelLanguage("en", [])).toBeUndefined();
  });

  it("maps Traditional Chinese and Norwegian BCP-47 aliases to the exact tinyasr variant", () => {
    const zh = ["zh-Hans", "zh-Hant"];
    expect(matchModelLanguage("zh-TW", zh)).toBe("zh-Hant");
    expect(matchModelLanguage("zh_HK", zh)).toBe("zh-Hant");
    expect(matchModelLanguage("zh-Hant", zh)).toBe("zh-Hant");
    expect(matchModelLanguage("zh-Hant-TW", zh)).toBe("zh-Hant");
    expect(matchModelLanguage("zh-CN", zh)).toBe("zh-Hans");
    expect(matchModelLanguage("zh", zh)).toBe("zh-Hans");

    const germanic = ["nl", "sv", "no-Bokmål", "no-Nynorsk", "da", "is", "af"];
    expect(matchModelLanguage("nb", germanic)).toBe("no-Bokmål");
    expect(matchModelLanguage("nb-NO", germanic)).toBe("no-Bokmål");
    expect(matchModelLanguage("nn", germanic)).toBe("no-Nynorsk");
    expect(matchModelLanguage("nn-NO", germanic)).toBe("no-Nynorsk");
    expect(matchModelLanguage("no", germanic)).toBe("no-Bokmål");
  });

  it("formats words honoring join flags and paragraph breaks", () => {
    expect(
      formatTinyAsrWords([
        { text: "Xin", start: 0, end: 0.2 },
        { text: "chào", start: 0.2, end: 0.5 },
        { text: ",", start: 0.5, end: 0.55, join: true },
        { text: "Việt", start: 0.6, end: 0.8 },
        { text: "Nam", start: 0.8, end: 1.0 },
      ]),
    ).toBe("Xin chào, Việt Nam");

    expect(
      formatTinyAsrWords([
        { text: "你", start: 0, end: 0.1 },
        { text: "好", start: 0.1, end: 0.2, join: true },
        { text: "\n\n", start: 0.2, end: 0.2 },
        { text: "世界", start: 0.3, end: 0.5 },
      ]),
    ).toBe("你好\n\n世界");
  });

  it("parses words and streaming event JSON defensively", () => {
    expect(parseTinyAsrWordsJson(null)).toEqual([]);
    expect(parseTinyAsrWordsJson("{}")).toEqual([]);
    expect(
      parseTinyAsrWordsJson(
        JSON.stringify([
          { text: "hello", start: 0.1, end: 0.4 },
          { text: "!", start: 0.4, end: 0.45, join: true },
          { invalid: true },
        ]),
      ),
    ).toEqual([
      { text: "hello", start: 0.1, end: 0.4 },
      { text: "!", start: 0.4, end: 0.45, join: true },
    ]);

    expect(
      parseTinyAsrEventsJson(
        JSON.stringify([
          { type: "commit", words: [{ text: "Hi", start: 0, end: 0.2 }] },
          { type: "partial", open: [{ text: "there", start: 0.2, end: 0.4 }], tail: [] },
          { type: "eou", at: 0.5, p: 0.91 },
        ]),
      ),
    ).toEqual([
      { type: "commit", words: [{ text: "Hi", start: 0, end: 0.2 }] },
      { type: "partial", open: [{ text: "there", start: 0.2, end: 0.4 }], tail: [] },
      { type: "eou", at: 0.5, p: 0.91 },
    ]);
  });
});

describe("TinyAsrWasmEngine language resolution", () => {
  function createMockEngine(
    supported: string[],
    lidResult?: string,
    overrides: Partial<TinyAsrWasmExports> = {},
  ): TinyAsrWasmEngine {
    const encoder = new TextEncoder();
    const memory = new WebAssembly.Memory({ initial: 2 });
    const bytes = new Uint8Array(memory.buffer);
    let cursor = 1024;
    const alloc = (len: number) => {
      const ptr = cursor;
      cursor += Math.max(16, (len + 15) & ~15);
      return ptr;
    };
    const langPtrs = supported.map((code) => {
      const encoded = encoder.encode(`${code}\0`);
      const ptr = alloc(encoded.length);
      bytes.set(encoded, ptr);
      return ptr;
    });

    const exports: TinyAsrWasmExports = {
      memory,
      tinyasr_version: () => 10,
      tinyasr_alloc: alloc,
      tinyasr_dealloc: () => {},
      tinyasr_clock: () => 0,
      tinyasr_load: () => 1,
      tinyasr_free: () => {},
      tinyasr_lang_count: () => supported.length,
      tinyasr_lang: (_m, index) => langPtrs[index] ?? 0,
      tinyasr_session_new: () => 0,
      tinyasr_session_push: () => 0,
      tinyasr_session_finish: () => 0,
      tinyasr_session_lang: () => 0,
      tinyasr_session_free: () => {},
      tinyasr_file_new: () => 0,
      tinyasr_file_push: () => {},
      tinyasr_file_finish: () => {},
      tinyasr_file_lang: () => 0,
      tinyasr_file_next: () => 0,
      tinyasr_file_free: () => {},
      tinylid_alloc: alloc,
      tinylid_dealloc: () => {},
      tinylid_detect: (_lid, _audio, _n, _cand, outPtr, _outLen, probPtr) => {
        if (!lidResult) {
          return 0;
        }
        const encoded = encoder.encode(`${lidResult}\0`);
        new Uint8Array(memory.buffer).set(encoded, outPtr);
        new Float32Array(memory.buffer, probPtr, 1)[0] = 0.92;
        return 1;
      },
      tinylid_free: () => {},
      ...overrides,
    };

    return new TinyAsrWasmEngine({
      exports,
      modelsPtr: 1,
      lidPtr: lidResult ? 2 : 0,
    });
  }

  it("prefers explicit match, falls back to single model language, tinylid, then first language", () => {
    const viOnly = createMockEngine(["vi"]);
    expect(viOnly.resolveLanguage("en")).toBe("vi");

    const multiWithLid = createMockEngine(["en", "ru", "uk"], "uk");
    expect(multiWithLid.resolveLanguage("ru-RU", new Float32Array(1600))).toBe("ru");
    expect(multiWithLid.resolveLanguage("auto", new Float32Array(1600))).toBe("uk");
    expect(multiWithLid.resolveLanguage("vi", new Float32Array(1600))).toBe("uk");

    const multiNoLid = createMockEngine(["en", "ru", "uk"]);
    expect(multiNoLid.resolveLanguage("auto", new Float32Array(1600))).toBe("en");

    multiNoLid.free();
    expect(() => multiNoLid.transcribeFloat32(new Float32Array(10))).toThrow(/freed/);
  });

  it("throws a clear OOM error when tinyasr_alloc returns 0 and frees what it already allocated", () => {
    const deallocs: number[] = [];
    let allocCalls = 0;
    const engine = createMockEngine(["vi"], undefined, {
      tinyasr_alloc: () => {
        allocCalls += 1;
        // First allocation (language string) succeeds, the error buffer fails.
        return allocCalls === 1 ? 4096 : 0;
      },
      tinyasr_dealloc: (ptr) => {
        deallocs.push(ptr);
      },
    });
    expect(() => engine.transcribeFloat32(new Float32Array(160))).toThrow(
      /tinyasr_alloc returned 0 \(OOM\)/,
    );
    expect(deallocs).toEqual([4096]);
  });

  it("frees partial tinylid buffers when an allocation in detectLanguage fails", () => {
    const freed: number[] = [];
    let calls = 0;
    const engine = createMockEngine(["en", "ru", "uk"], "uk", {
      tinylid_alloc: () => {
        calls += 1;
        return calls <= 2 ? 8192 + calls * 64 : 0;
      },
      tinylid_dealloc: (ptr) => {
        freed.push(ptr);
      },
    });
    expect(() => engine.detectLanguage(new Float32Array(1600))).toThrow(
      /tinylid_alloc returned 0 \(OOM\)/,
    );
    expect(freed).toEqual([8256, 8320]);
  });
});

describe("TinyAsrSTT", () => {
  function createFakeEngine(impl?: Partial<TinyAsrEngineLike>): {
    engine: TinyAsrEngineLike;
    calls: Array<{ samples: number; language?: string; beam?: number }>;
  } {
    const calls: Array<{ samples: number; language?: string; beam?: number }> = [];
    const engine: TinyAsrEngineLike = {
      sampleRate: 16000,
      languages: ["vi"],
      hasLid: false,
      resolveLanguage: () => "vi",
      transcribeFloat32: (pcm, options) => {
        calls.push({ samples: pcm.length, language: options?.language, beam: options?.beam });
        return { text: "Xin chào Việt Nam", language: "vi", durationMs: 5, words: [] };
      },
      createLiveSession: () => {
        throw new Error("not used");
      },
      free: () => {},
      ...impl,
    };
    return { engine, calls };
  }

  it("transcribes WAV, resamples non-16kHz audio, gates silence, and rejects unsupported formats", async () => {
    const { engine, calls } = createFakeEngine();
    const stt = new TinyAsrSTT({ engine }, logger);

    const wav16k = buildPcm16Wav(16000, loudSamples(1600));
    const res16k = await stt.transcribeAudio(wav16k, "audio/wav", { language: "vi" });
    expect(res16k).toMatchObject({ text: "Xin chào Việt Nam", language: "vi" });
    expect(calls[0]).toMatchObject({ samples: 1600, language: "vi" });

    const wav32k = buildPcm16Wav(32000, loudSamples(3200));
    await stt.transcribeAudio(wav32k, "audio/wav");
    expect(calls[1].samples).toBe(1600);

    const silence = Buffer.alloc(3200);
    const silentRes = await stt.transcribeAudio(silence, "audio/pcm;rate=16000");
    expect(silentRes).toMatchObject({ text: "", isLowConfidence: true });
    expect(calls).toHaveLength(2);

    await expect(stt.transcribeAudio(silence, "audio/mp3")).rejects.toThrow(
      /Unsupported audio format/,
    );
  });

  it("snapshots session segments and forwards language to transcription", async () => {
    const { engine, calls } = createFakeEngine();
    const stt = new TinyAsrSTT({ engine }, logger);
    const session = stt.createSession({ logger, language: "vi" });

    const committed: Array<{ segmentId: string; previousSegmentId: string | null }> = [];
    const transcripts: Array<{ segmentId: string; transcript: string; isFinal: boolean }> = [];
    session.on("committed", (payload) => committed.push(payload));
    session.on("transcript", (payload) => transcripts.push(payload));

    await session.connect();
    const samples = loudSamples(800);
    session.appendPcm16(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
    session.commit();
    session.appendPcm16(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
    session.commit();

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(committed).toHaveLength(2);
    expect(committed[0].previousSegmentId).toBeNull();
    expect(committed[1].previousSegmentId).toBe(committed[0].segmentId);
    expect(transcripts).toHaveLength(2);
    expect(calls).toEqual([
      { samples: 800, language: "vi", beam: undefined },
      { samples: 800, language: "vi", beam: undefined },
    ]);
  });

  it("asks STTManager for one commit instead of 15 s slices so sentences are not cut", async () => {
    vi.stubEnv("CLISBOT_STT_BATCH_COMMIT_EVERY_SECONDS", "");
    onTestFinished(() => vi.unstubAllEnvs());
    const { engine, calls } = createFakeEngine();
    const stt = new TinyAsrSTT({ engine }, logger);
    expect(stt.createSession({ logger }).batchCommitEverySeconds).toBe(0);

    const manager = new STTManager("session-1", logger, stt, { language: "vi" });
    const samples = loudSamples(16000 * 40);
    const result = await manager.transcribe(
      Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength),
      "audio/pcm;rate=16000",
    );
    expect(result.text).toBe("Xin chào Việt Nam");
    expect(calls).toEqual([{ samples: 16000 * 40, language: "vi", beam: undefined }]);
  });

  it("passes language auto through so multi-language models can run tinylid", async () => {
    const { engine, calls } = createFakeEngine();
    const stt = new TinyAsrSTT({ engine }, logger);
    const samples = loudSamples(1600);
    await stt.transcribeAudio(
      Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength),
      "audio/pcm;rate=16000",
      { language: "auto" },
    );
    expect(calls[0]?.language).toBe("auto");
    expect(normalizeLanguageTag("auto")).toBeUndefined();
  });

  it("rejects WAV headers with a zero sample rate before resampling", async () => {
    const wav = buildPcm16Wav(0, loudSamples(1600));
    expect(() => parsePcm16MonoWav(wav)).toThrow(/Invalid WAV sample rate/);
    const { engine } = createFakeEngine();
    const stt = new TinyAsrSTT({ engine }, logger);
    await expect(stt.transcribeAudio(wav, "audio/wav")).rejects.toThrow(/Invalid WAV sample rate/);
    const hugeRate = buildPcm16Wav(16000, loudSamples(16));
    hugeRate.writeUInt32LE(0xffffffff, 24);
    expect(() => parsePcm16MonoWav(hugeRate)).toThrow(/Invalid WAV sample rate/);
  });
});

describe("TinyAsrProviderCache", () => {
  function fakeEngine(transcribe?: TinyAsrEngineLike["transcribeFloat32"]): TinyAsrEngineLike & {
    freed: number;
  } {
    const engine = {
      freed: 0,
      sampleRate: 16000,
      languages: ["vi"],
      hasLid: false,
      resolveLanguage: () => "vi",
      transcribeFloat32:
        transcribe ?? (() => ({ text: "ok", language: "vi", durationMs: 1, words: [] })),
      createLiveSession: () => {
        throw new Error("not used");
      },
      free: () => {
        engine.freed += 1;
      },
    };
    return engine;
  }

  it("shares one pending engine load between concurrent requests and retries failed loads", async () => {
    const cache = new TinyAsrProviderCache(logger);
    let loads = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const create = async () => {
      loads += 1;
      await gate;
      return fakeEngine();
    };
    const first = cache.get("k", create);
    const second = cache.get("k", create);
    release?.();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(loads).toBe(1);

    let failing = 0;
    await expect(
      cache.get("bad", async () => {
        failing += 1;
        throw new Error("load failed");
      }),
    ).rejects.toThrow(/load failed/);
    await cache.get("bad", async () => {
      failing += 1;
      return fakeEngine();
    });
    expect(failing).toBe(2);
  });

  it("evicts and frees an engine after a WebAssembly.RuntimeError so the next request reloads", async () => {
    const cache = new TinyAsrProviderCache(logger);
    const broken = fakeEngine(() => {
      throw new WebAssembly.RuntimeError("unreachable");
    });
    const provider = await cache.get("k", async () => broken);
    const samples = loudSamples(1600);
    const pcm = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
    await expect(provider.transcribeAudio(pcm, "audio/pcm;rate=16000")).rejects.toBeInstanceOf(
      WebAssembly.RuntimeError,
    );
    expect(broken.freed).toBe(1);

    const fresh = fakeEngine();
    const next = await cache.get("k", async () => fresh);
    expect(next).not.toBe(provider);
    await expect(next.transcribeAudio(pcm, "audio/pcm;rate=16000")).resolves.toMatchObject({
      text: "ok",
    });

    // Ordinary errors keep the engine cached.
    cache.freeAll();
    expect(fresh.freed).toBe(1);
  });
});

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
    writeFileSync(localWasm, "custom-wasm");
    const env = { CLISBOT_TINYASR_WASM_PATH: localWasm };
    const paths = getTinyAsrModelPaths(modelsDir, "tinyasr-vi", env);
    expect(paths.wasmPath).toBe(localWasm);

    mkdirSync(paths.runtimeDir, { recursive: true });
    mkdirSync(paths.modelDir, { recursive: true });
    writeFileSync(paths.vadPath, "vad");
    expect(await isTinyAsrModelInstalled(modelsDir, "tinyasr-vi", env)).toBe(false);
    writeFileSync(paths.modelPath, "model");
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
