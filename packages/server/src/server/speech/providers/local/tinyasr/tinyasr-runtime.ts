import { readFile } from "node:fs/promises";
import type pino from "pino";

export const TINYASR_SAMPLE_RATE = 16000;
export const TINYASR_DEFAULT_BEAM = 4;
const TINYASR_FILE_CHUNK_SAMPLES = 80_000; // 5 seconds at 16 kHz

export interface TinyAsrWord {
  text: string;
  start: number;
  end: number;
  join?: boolean;
}

export type TinyAsrEvent =
  | { type: "commit"; words: TinyAsrWord[] }
  | { type: "replace"; words: TinyAsrWord[] }
  | { type: "partial"; open: TinyAsrWord[]; tail: TinyAsrWord[] }
  | { type: "eou"; at: number; p: number };

export interface TinyAsrWasmExports {
  memory: WebAssembly.Memory;
  tinyasr_version: () => number;
  tinyasr_alloc: (len: number) => number;
  tinyasr_dealloc: (ptr: number, len: number) => void;
  tinyasr_clock: () => number;
  tinyasr_load: (
    asrPtr: number,
    asrLen: number,
    vadPtr: number,
    vadLen: number,
    errPtr: number,
    errLen: number,
  ) => number;
  tinyasr_set_para?: (
    models: number,
    paraPtr: number,
    paraLen: number,
    errPtr: number,
    errLen: number,
  ) => number;
  tinyasr_free: (models: number) => void;
  tinyasr_lang_count: (models: number) => number;
  tinyasr_lang: (models: number, index: number) => number;
  tinyasr_session_new: (
    models: number,
    langPtr: number,
    clock: number,
    beam: number,
    lowCpu: number,
    errPtr: number,
    errLen: number,
  ) => number;
  tinyasr_session_push: (session: number, pcmPtr: number, count: number) => number;
  tinyasr_session_finish: (session: number) => number;
  tinyasr_session_lang: (session: number) => number;
  tinyasr_session_free: (session: number) => void;
  tinyasr_file_new: (
    models: number,
    langPtr: number,
    beam: number,
    errPtr: number,
    errLen: number,
  ) => number;
  tinyasr_file_push: (file: number, pcmPtr: number, count: number) => void;
  tinyasr_file_finish: (file: number) => void;
  tinyasr_file_lang: (file: number) => number;
  tinyasr_file_next: (file: number) => number;
  tinyasr_file_free: (file: number) => void;
  tinylid_alloc?: (len: number) => number;
  tinylid_dealloc?: (ptr: number, len: number) => void;
  tinylid_load?: (dataPtr: number, len: number) => number;
  tinylid_free?: (lid: number) => void;
  tinylid_set_vad?: (lid: number, vadPtr: number, len: number) => number;
  tinylid_detect?: (
    lid: number,
    audioPtr: number,
    count: number,
    candidatesPtr: number,
    langOutPtr: number,
    langOutLen: number,
    probOutPtr: number,
  ) => number;
}

const textDecoder = new TextDecoder("utf-8");
const textEncoder = new TextEncoder();

export function normalizeLanguageTag(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (lower === "auto") {
    return undefined;
  }
  return trimmed.replaceAll("_", "-");
}

/**
 * Maps BCP-47 tags whose base subtag alone would pick the wrong tinyasr variant (Traditional Chinese,
 * Norwegian Bokmål/Nynorsk) to the exact tinyasr language code.
 */
function aliasLanguageTag(lower: string): string | undefined {
  const [base, ...rest] = lower.split("-");
  if (base === "zh" || base === "cmn" || base === "yue") {
    if (
      rest.some(
        (subtag) => subtag === "hant" || subtag === "tw" || subtag === "hk" || subtag === "mo",
      )
    ) {
      return "zh-hant";
    }
    if (
      rest.some(
        (subtag) => subtag === "hans" || subtag === "cn" || subtag === "sg" || subtag === "my",
      )
    ) {
      return "zh-hans";
    }
    return undefined;
  }
  if (base === "nb") {
    return "no-bokmål";
  }
  if (base === "nn") {
    return "no-nynorsk";
  }
  return undefined;
}

/**
 * Matches a preferred BCP-47 language tag (e.g. `vi-VN`, `en-US`, `uz-Cyrl`) against the
 * exact language codes reported by a tinyasr model.
 */
export function matchModelLanguage(
  preferred: string | undefined,
  supported: readonly string[],
): string | undefined {
  if (supported.length === 0) {
    return undefined;
  }
  const normalized = normalizeLanguageTag(preferred);
  if (!normalized) {
    return undefined;
  }
  const lower = normalized.toLowerCase();
  const exact = supported.find((code) => code.replaceAll("_", "-").toLowerCase() === lower);
  if (exact) {
    return exact;
  }
  const alias = aliasLanguageTag(lower);
  if (alias) {
    const aliased = supported.find((code) => code.replaceAll("_", "-").toLowerCase() === alias);
    if (aliased) {
      return aliased;
    }
  }
  const base = lower.split("-")[0];
  if (!base) {
    return undefined;
  }
  return supported.find((code) => code.replaceAll("_", "-").toLowerCase().split("-")[0] === base);
}

/**
 * Joins tinyasr word tokens honoring `word.join` (no preceding space for CJK characters,
 * Khmer syllables, and attached punctuation) and paragraph line breaks.
 */
export function formatTinyAsrWords(words: readonly TinyAsrWord[]): string {
  let output = "";
  for (const word of words) {
    const token = word.text;
    if (!token) {
      continue;
    }
    if (token === "\n" || token === "\n\n") {
      output = `${output.trimEnd()}${token}`;
      continue;
    }
    if (output.length === 0 || output.endsWith("\n") || word.join) {
      output += token;
    } else {
      output += ` ${token}`;
    }
  }
  return output.trim();
}

export function parseTinyAsrWordsJson(raw: string | null): TinyAsrWord[] {
  if (!raw) {
    return [];
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    return [];
  }
  const words: TinyAsrWord[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.text !== "string") {
      continue;
    }
    words.push({
      text: candidate.text,
      start: typeof candidate.start === "number" ? candidate.start : 0,
      end: typeof candidate.end === "number" ? candidate.end : 0,
      ...(candidate.join === true ? { join: true } : {}),
    });
  }
  return words;
}

export function parseTinyAsrEventsJson(raw: string | null): TinyAsrEvent[] {
  if (!raw) {
    return [];
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    return [];
  }
  const events: TinyAsrEvent[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const event = item as Record<string, unknown>;
    if (event.type === "commit" || event.type === "replace") {
      events.push({ type: event.type, words: parseTinyAsrWordsJson(JSON.stringify(event.words)) });
    } else if (event.type === "partial") {
      events.push({
        type: "partial",
        open: parseTinyAsrWordsJson(JSON.stringify(event.open)),
        tail: parseTinyAsrWordsJson(JSON.stringify(event.tail)),
      });
    } else if (event.type === "eou") {
      events.push({
        type: "eou",
        at: typeof event.at === "number" ? event.at : 0,
        p: typeof event.p === "number" ? event.p : 0,
      });
    }
  }
  return events;
}

function readCString(memory: WebAssembly.Memory, ptr: number): string | null {
  if (!ptr) {
    return null;
  }
  const view = new Uint8Array(memory.buffer);
  let end = ptr;
  while (end < view.length && view[end] !== 0) {
    end += 1;
  }
  return textDecoder.decode(view.subarray(ptr, end));
}

function checkedAlloc(alloc: (len: number) => number, len: number, name: string): number {
  const ptr = alloc(len);
  if (!ptr) {
    throw new Error(`${name} returned 0 (OOM) for ${len} bytes`);
  }
  return ptr;
}

function tinyAsrAlloc(exports: TinyAsrWasmExports, len: number): number {
  return checkedAlloc(exports.tinyasr_alloc, len, "tinyasr_alloc");
}

function writeBytes(exports: TinyAsrWasmExports, bytes: Uint8Array): { ptr: number; len: number } {
  const ptr = tinyAsrAlloc(exports, bytes.length);
  new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
  return { ptr, len: bytes.length };
}

function writeCString(exports: TinyAsrWasmExports, value: string): { ptr: number; len: number } {
  return writeBytes(exports, textEncoder.encode(`${value}\0`));
}

function withFloat32Buffer<T>(
  exports: TinyAsrWasmExports,
  samples: Float32Array,
  fn: (ptr: number) => T,
): T {
  const byteLength = samples.length * 4;
  const ptr = tinyAsrAlloc(exports, byteLength);
  try {
    new Float32Array(exports.memory.buffer, ptr, samples.length).set(samples);
    return fn(ptr);
  } finally {
    exports.tinyasr_dealloc(ptr, byteLength);
  }
}

export interface TinyAsrLiveSession {
  readonly language: string;
  push(pcm: Float32Array): TinyAsrEvent[];
  finish(): TinyAsrEvent[];
  free(): void;
}

export interface TinyAsrTranscription {
  text: string;
  language: string;
  durationMs: number;
  words: TinyAsrWord[];
}

export interface TinyAsrEngineLike {
  readonly sampleRate: number;
  readonly languages: readonly string[];
  readonly hasLid: boolean;
  resolveLanguage(preferredLanguage?: string, pcmFloat32?: Float32Array): string;
  transcribeFloat32(
    pcm: Float32Array,
    options?: { language?: string; beam?: number },
  ): TinyAsrTranscription;
  createLiveSession(options?: {
    language?: string;
    beam?: number;
    lowCpu?: boolean;
  }): TinyAsrLiveSession;
  free(): void;
}

export class TinyAsrWasmEngine implements TinyAsrEngineLike {
  public readonly sampleRate = TINYASR_SAMPLE_RATE;
  public readonly version: number;
  public readonly languages: readonly string[];
  public readonly hasLid: boolean;

  private readonly exports: TinyAsrWasmExports;
  private modelsPtr: number;
  private lidPtr: number;

  constructor(params: { exports: TinyAsrWasmExports; modelsPtr: number; lidPtr?: number }) {
    this.exports = params.exports;
    this.modelsPtr = params.modelsPtr;
    this.lidPtr = params.lidPtr ?? 0;
    this.version = this.exports.tinyasr_version();
    this.hasLid = Boolean(
      this.lidPtr &&
      this.exports.tinylid_detect &&
      this.exports.tinylid_alloc &&
      this.exports.tinylid_dealloc,
    );

    const count = this.exports.tinyasr_lang_count(this.modelsPtr);
    const langs: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const code = readCString(this.exports.memory, this.exports.tinyasr_lang(this.modelsPtr, i));
      if (code) {
        langs.push(code);
      }
    }
    this.languages = langs;
  }

  public detectLanguage(
    pcmFloat32: Float32Array,
    candidates: readonly string[] = this.languages,
  ): { language: string; probability: number } | null {
    if (
      !this.lidPtr ||
      !this.exports.tinylid_detect ||
      !this.exports.tinylid_alloc ||
      !this.exports.tinylid_dealloc ||
      pcmFloat32.length === 0 ||
      candidates.length === 0
    ) {
      return null;
    }

    const lidAlloc = this.exports.tinylid_alloc;
    const lidDealloc = this.exports.tinylid_dealloc;
    const audioBytes = pcmFloat32.length * 4;
    const candidateBytes = textEncoder.encode(`${candidates.join(",")}\0`);
    const langOutLen = 32;
    let audioPtr = 0;
    let candidatePtr = 0;
    let langOutPtr = 0;
    let probPtr = 0;

    try {
      audioPtr = checkedAlloc(lidAlloc, audioBytes, "tinylid_alloc");
      candidatePtr = checkedAlloc(lidAlloc, candidateBytes.length, "tinylid_alloc");
      langOutPtr = checkedAlloc(lidAlloc, langOutLen, "tinylid_alloc");
      probPtr = checkedAlloc(lidAlloc, 4, "tinylid_alloc");

      new Float32Array(this.exports.memory.buffer, audioPtr, pcmFloat32.length).set(pcmFloat32);
      new Uint8Array(this.exports.memory.buffer, candidatePtr, candidateBytes.length).set(
        candidateBytes,
      );
      new Uint8Array(this.exports.memory.buffer, langOutPtr, langOutLen).fill(0);
      new Float32Array(this.exports.memory.buffer, probPtr, 1)[0] = 0;

      const rc = this.exports.tinylid_detect(
        this.lidPtr,
        audioPtr,
        pcmFloat32.length,
        candidatePtr,
        langOutPtr,
        langOutLen,
        probPtr,
      );
      if (rc !== 1) {
        return null;
      }
      const language = readCString(this.exports.memory, langOutPtr);
      const probability = new Float32Array(this.exports.memory.buffer, probPtr, 1)[0] ?? 0;
      return language ? { language, probability } : null;
    } finally {
      if (audioPtr) lidDealloc(audioPtr, audioBytes);
      if (candidatePtr) lidDealloc(candidatePtr, candidateBytes.length);
      if (langOutPtr) lidDealloc(langOutPtr, langOutLen);
      if (probPtr) lidDealloc(probPtr, 4);
    }
  }

  public resolveLanguage(preferredLanguage?: string, pcmFloat32?: Float32Array): string {
    const matched = matchModelLanguage(preferredLanguage, this.languages);
    if (matched) {
      return matched;
    }
    if (this.languages.length === 1) {
      return this.languages[0];
    }
    if (pcmFloat32 && pcmFloat32.length > 0 && this.hasLid) {
      const detected = this.detectLanguage(pcmFloat32, this.languages);
      if (detected) {
        return detected.language;
      }
    }
    if (this.languages.length > 0) {
      return this.languages[0];
    }
    throw new Error("tinyasr model reports no supported languages");
  }

  public transcribeFloat32(
    pcm: Float32Array,
    options?: { language?: string; beam?: number },
  ): TinyAsrTranscription {
    if (!this.modelsPtr) {
      throw new Error("tinyasr engine has been freed");
    }
    const startedAt = Date.now();
    const language = this.resolveLanguage(options?.language, pcm);
    const beam = options?.beam ?? TINYASR_DEFAULT_BEAM;

    const errLen = 512;
    let langBuf: { ptr: number; len: number } | null = null;
    let errPtr = 0;
    let filePtr = 0;
    try {
      langBuf = writeCString(this.exports, language);
      errPtr = tinyAsrAlloc(this.exports, errLen);
      new Uint8Array(this.exports.memory.buffer, errPtr, errLen).fill(0);
      filePtr = this.exports.tinyasr_file_new(this.modelsPtr, langBuf.ptr, beam, errPtr, errLen);
      if (!filePtr) {
        const reason = readCString(this.exports.memory, errPtr) || "tinyasr_file_new failed";
        throw new Error(reason);
      }

      const words: TinyAsrWord[] = [];
      const drain = () => {
        for (;;) {
          const jsonPtr = this.exports.tinyasr_file_next(filePtr);
          if (!jsonPtr) {
            break;
          }
          const piece = parseTinyAsrWordsJson(readCString(this.exports.memory, jsonPtr));
          words.push(...piece);
        }
      };

      for (let offset = 0; offset < pcm.length; offset += TINYASR_FILE_CHUNK_SAMPLES) {
        const chunk = pcm.subarray(
          offset,
          Math.min(pcm.length, offset + TINYASR_FILE_CHUNK_SAMPLES),
        );
        withFloat32Buffer(this.exports, chunk, (ptr) => {
          this.exports.tinyasr_file_push(filePtr, ptr, chunk.length);
        });
        drain();
      }
      this.exports.tinyasr_file_finish(filePtr);
      drain();

      const actualLang =
        readCString(this.exports.memory, this.exports.tinyasr_file_lang(filePtr)) ?? language;
      return {
        text: formatTinyAsrWords(words),
        language: actualLang,
        durationMs: Date.now() - startedAt,
        words,
      };
    } finally {
      if (filePtr) {
        this.exports.tinyasr_file_free(filePtr);
      }
      if (langBuf) {
        this.exports.tinyasr_dealloc(langBuf.ptr, langBuf.len);
      }
      if (errPtr) {
        this.exports.tinyasr_dealloc(errPtr, errLen);
      }
    }
  }

  public createLiveSession(options?: {
    language?: string;
    beam?: number;
    lowCpu?: boolean;
  }): TinyAsrLiveSession {
    if (!this.modelsPtr) {
      throw new Error("tinyasr engine has been freed");
    }
    const language = this.resolveLanguage(options?.language);
    const beam = options?.beam ?? 1;
    const lowCpu = options?.lowCpu ? 1 : 0;

    const errLen = 512;
    let langBuf: { ptr: number; len: number } | null = null;
    let errPtr = 0;
    let sessionPtr = 0;
    try {
      langBuf = writeCString(this.exports, language);
      errPtr = tinyAsrAlloc(this.exports, errLen);
      new Uint8Array(this.exports.memory.buffer, errPtr, errLen).fill(0);
      sessionPtr = this.exports.tinyasr_session_new(
        this.modelsPtr,
        langBuf.ptr,
        this.exports.tinyasr_clock(),
        beam,
        lowCpu,
        errPtr,
        errLen,
      );
      if (!sessionPtr) {
        const reason = readCString(this.exports.memory, errPtr) || "tinyasr_session_new failed";
        throw new Error(reason);
      }
    } finally {
      if (langBuf) {
        this.exports.tinyasr_dealloc(langBuf.ptr, langBuf.len);
      }
      if (errPtr) {
        this.exports.tinyasr_dealloc(errPtr, errLen);
      }
    }

    const exports = this.exports;
    const actualLang =
      readCString(exports.memory, exports.tinyasr_session_lang(sessionPtr)) ?? language;

    return {
      language: actualLang,
      push(pcm: Float32Array): TinyAsrEvent[] {
        if (!sessionPtr || pcm.length === 0) {
          return [];
        }
        return withFloat32Buffer(exports, pcm, (ptr) => {
          const jsonPtr = exports.tinyasr_session_push(sessionPtr, ptr, pcm.length);
          return parseTinyAsrEventsJson(readCString(exports.memory, jsonPtr));
        });
      },
      finish(): TinyAsrEvent[] {
        if (!sessionPtr) {
          return [];
        }
        const jsonPtr = exports.tinyasr_session_finish(sessionPtr);
        return parseTinyAsrEventsJson(readCString(exports.memory, jsonPtr));
      },
      free(): void {
        if (sessionPtr) {
          exports.tinyasr_session_free(sessionPtr);
          sessionPtr = 0;
        }
      },
    };
  }

  public free(): void {
    if (this.lidPtr && this.exports.tinylid_free) {
      this.exports.tinylid_free(this.lidPtr);
      this.lidPtr = 0;
    }
    if (this.modelsPtr) {
      this.exports.tinyasr_free(this.modelsPtr);
      this.modelsPtr = 0;
    }
  }
}

async function instantiateTinyAsrWasm(
  wasmPath: string,
  fallbackPath: string | undefined,
  logger: pino.Logger,
): Promise<TinyAsrWasmExports> {
  const imports = { env: { now: () => performance.now() / 1000 } };
  const primaryBytes = await readFile(wasmPath);
  try {
    const { instance } = await WebAssembly.instantiate(primaryBytes, imports);
    return instance.exports as unknown as TinyAsrWasmExports;
  } catch (primaryError) {
    if (!fallbackPath || fallbackPath === wasmPath) {
      throw new Error(
        `Failed to instantiate tinyasr WebAssembly module at ${wasmPath}: ${
          primaryError instanceof Error ? primaryError.message : String(primaryError)
        }`,
        { cause: primaryError },
      );
    }
    logger.warn(
      { err: primaryError, wasmPath, fallbackPath },
      "Relaxed-SIMD tinyasr WASM failed to instantiate; falling back to baseline WASM",
    );
    const fallbackBytes = await readFile(fallbackPath);
    const { instance } = await WebAssembly.instantiate(fallbackBytes, imports);
    return instance.exports as unknown as TinyAsrWasmExports;
  }
}

function loadLidHandle(
  exports: TinyAsrWasmExports,
  lidBytes: Uint8Array,
  vadBytes: Uint8Array,
  logger: pino.Logger,
): number {
  if (!exports.tinylid_load || !exports.tinylid_alloc || !exports.tinylid_dealloc) {
    return 0;
  }
  const lidAlloc = exports.tinylid_alloc;
  const lidDealloc = exports.tinylid_dealloc;
  const lidPtrBuf = checkedAlloc(lidAlloc, lidBytes.length, "tinylid_alloc");
  let lidPtr = 0;
  try {
    new Uint8Array(exports.memory.buffer, lidPtrBuf, lidBytes.length).set(lidBytes);
    lidPtr = exports.tinylid_load(lidPtrBuf, lidBytes.length);
  } finally {
    lidDealloc(lidPtrBuf, lidBytes.length);
  }
  if (!lidPtr) {
    logger.warn("Failed to load tinylid model; automatic language detection disabled");
    return 0;
  }
  if (exports.tinylid_set_vad) {
    let vadBuf = 0;
    try {
      vadBuf = checkedAlloc(lidAlloc, vadBytes.length, "tinylid_alloc");
      new Uint8Array(exports.memory.buffer, vadBuf, vadBytes.length).set(vadBytes);
      // tinylid.h: returns 0, or -1 if the data is not a Silero VAD. LID still works without VAD.
      const rc = exports.tinylid_set_vad(lidPtr, vadBuf, vadBytes.length);
      if (rc !== 0) {
        logger.warn(
          { rc },
          "tinylid_set_vad rejected the Silero VAD; detecting on unfiltered audio",
        );
      }
    } catch (error) {
      exports.tinylid_free?.(lidPtr);
      throw error;
    } finally {
      if (vadBuf) {
        lidDealloc(vadBuf, vadBytes.length);
      }
    }
  }
  return lidPtr;
}

export interface CreateTinyAsrEngineOptions {
  modelPath: string;
  vadPath: string;
  wasmPath: string;
  wasmFallbackPath?: string;
  lidPath?: string;
  logger: pino.Logger;
}

export async function createTinyAsrEngine(
  options: CreateTinyAsrEngineOptions,
): Promise<TinyAsrWasmEngine> {
  const logger = options.logger.child({
    module: "speech",
    provider: "local",
    component: "tinyasr-wasm",
  });

  const [exports, asrBytes, vadBytes] = await Promise.all([
    instantiateTinyAsrWasm(options.wasmPath, options.wasmFallbackPath, logger),
    readFile(options.modelPath),
    readFile(options.vadPath),
  ]);

  const errLen = 512;
  let asrBuf: { ptr: number; len: number } | null = null;
  let vadBuf: { ptr: number; len: number } | null = null;
  let errPtr = 0;
  let modelsPtr = 0;

  try {
    asrBuf = writeBytes(exports, asrBytes);
    vadBuf = writeBytes(exports, vadBytes);
    errPtr = tinyAsrAlloc(exports, errLen);
    new Uint8Array(exports.memory.buffer, errPtr, errLen).fill(0);
    modelsPtr = exports.tinyasr_load(
      asrBuf.ptr,
      asrBuf.len,
      vadBuf.ptr,
      vadBuf.len,
      errPtr,
      errLen,
    );
    if (!modelsPtr) {
      const reason = readCString(exports.memory, errPtr) || "tinyasr_load failed";
      throw new Error(`Failed to load tinyasr model (${options.modelPath}): ${reason}`);
    }
  } finally {
    if (asrBuf) {
      exports.tinyasr_dealloc(asrBuf.ptr, asrBuf.len);
    }
    if (vadBuf) {
      exports.tinyasr_dealloc(vadBuf.ptr, vadBuf.len);
    }
    if (errPtr) {
      exports.tinyasr_dealloc(errPtr, errLen);
    }
  }

  let lidPtr = 0;
  if (options.lidPath) {
    try {
      const lidBytes = await readFile(options.lidPath);
      lidPtr = loadLidHandle(exports, lidBytes, vadBytes, logger);
    } catch (error) {
      logger.debug(
        { err: error, lidPath: options.lidPath },
        "Optional tinylid model unavailable; using model default/configured language",
      );
    }
  }

  const engine = new TinyAsrWasmEngine({ exports, modelsPtr, lidPtr });
  logger.info(
    {
      version: engine.version,
      languages: engine.languages,
      hasLid: engine.hasLid,
    },
    "tinyasr WASM engine initialized",
  );
  return engine;
}
