import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import pino from "pino";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  DEFAULT_LOCAL_STT_MODEL,
  LocalSpeechModelIdSchema,
  LocalSttModelIdSchema,
  getLocalSpeechModelDir,
  isTinyAsrModelId,
  listLocalSpeechModels,
} from "../models.js";
import { LocalSpeechModelLibrary } from "../model-library.js";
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
  function createMockEngine(supported: string[], lidResult?: string): TinyAsrWasmEngine {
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

  it("respects CLISBOT_TINYASR_WASM_PATH and flags interrupted downloads", async () => {
    const modelsDir = makeTmpDir();
    const localWasm = path.join(modelsDir, "custom.wasm");
    writeFileSync(localWasm, "custom-wasm");
    const env = { CLISBOT_TINYASR_WASM_PATH: localWasm };
    const paths = getTinyAsrModelPaths(modelsDir, "tinyasr-vi", env);

    mkdirSync(paths.runtimeDir, { recursive: true });
    mkdirSync(paths.modelDir, { recursive: true });
    mkdirSync(path.dirname(paths.markerPath), { recursive: true });
    writeFileSync(paths.vadPath, "vad");
    writeFileSync(paths.modelPath, "partial-model");
    writeFileSync(paths.markerPath, "in-progress");

    expect(await isTinyAsrModelInstalled(modelsDir, "tinyasr-vi", env)).toBe(false);
    rmSync(paths.markerPath);
    expect(await isTinyAsrModelInstalled(modelsDir, "tinyasr-vi", env)).toBe(true);
  });
});
