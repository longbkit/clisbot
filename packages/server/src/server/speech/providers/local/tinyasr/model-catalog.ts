import { z } from "zod";

// Pinned commit so the prebuilt WASM module and model files always match ABI version 10.
export const TINYASR_REPO_COMMIT = "c2e03f26442ab2e4b9e14c3919a85eede2f86d84";
export const TINYASR_DEFAULT_BASE_URL = `https://raw.githubusercontent.com/dkaraush/tinyasr/${TINYASR_REPO_COMMIT}`;
export const TINYASR_RUNTIME_DIR = "tinyasr-runtime";

export interface TinyAsrAssetSpec {
  filename: string;
  repoPath: string;
  downloadSizeBytes: number;
  gzipped: boolean;
}

export const TINYASR_RUNTIME_ASSETS = {
  wasmRelaxed: {
    filename: "tinyasr-relaxed.wasm",
    repoPath: "web/tinyasr-relaxed.wasm",
    downloadSizeBytes: 881_201,
    gzipped: false,
  },
  wasmFallback: {
    filename: "tinyasr.wasm",
    repoPath: "web/tinyasr.wasm",
    downloadSizeBytes: 885_977,
    gzipped: false,
  },
  vad: {
    filename: "silero_vad.onnx",
    repoPath: "models/silero_vad.onnx.gz",
    downloadSizeBytes: 1_936_861,
    gzipped: true,
  },
  lid: {
    filename: "tinylid.bin",
    repoPath: "models/tinylid.bin.gz",
    downloadSizeBytes: 3_878_012,
    gzipped: true,
  },
} as const satisfies Record<string, TinyAsrAssetSpec>;

interface TinyAsrCatalogEntry {
  label: string;
  description: string;
  languages: readonly string[];
  modelFile: string;
  downloadSizeBytes: number;
}

function tinyAsrModelUrl(modelFile: string, baseUrl: string = TINYASR_DEFAULT_BASE_URL): string {
  const normalized = baseUrl.replace(/\/+$/, "");
  return `${normalized}/models/${modelFile}`;
}

export const TINYASR_MODEL_CATALOG = {
  "tinyasr-vi": {
    label: "TinyASR Vietnamese",
    description:
      "Compact ~35 MiB INT4 model for Vietnamese with diacritics and English code-switching (WASM).",
    languages: ["vi"],
    modelFile: "vi.tzf.gz",
    downloadSizeBytes: 36_794_081,
  },
  "tinyasr-en-ru-uk": {
    label: "TinyASR English / Russian / Ukrainian",
    description:
      "Compact ~33 MiB INT4 multilingual model for English, Russian, and Ukrainian (WASM).",
    languages: ["en", "ru", "uk"],
    modelFile: "en-ru-uk.tzf.gz",
    downloadSizeBytes: 33_400_935,
  },
  "tinyasr-en-es-it-pt": {
    label: "TinyASR English / Spanish / Italian / Portuguese",
    description:
      "Compact ~32 MiB INT4 multilingual model for English, Spanish, Italian, and Portuguese (WASM).",
    languages: ["en", "es", "it", "pt"],
    modelFile: "en-es-it-pt.tzf.gz",
    downloadSizeBytes: 32_201_841,
  },
  "tinyasr-fr-de": {
    label: "TinyASR French / German",
    description: "Compact ~32 MiB INT4 multilingual model for French and German (WASM).",
    languages: ["fr", "de"],
    modelFile: "fr-de.tzf.gz",
    downloadSizeBytes: 32_274_593,
  },
  "tinyasr-nl-sv-no-da-is-af": {
    label: "TinyASR Germanic",
    description:
      "Compact ~38 MiB INT4 model for Dutch, Swedish, Norwegian, Danish, Icelandic, and Afrikaans (WASM).",
    languages: ["nl", "sv", "nb", "nn", "da", "is", "af"],
    modelFile: "nl-sv-no-da-is-af.tzf.gz",
    downloadSizeBytes: 38_278_216,
  },
  "tinyasr-pl-cs-sk": {
    label: "TinyASR Polish / Czech / Slovak",
    description: "Compact ~32 MiB INT4 multilingual model for Polish, Czech, and Slovak (WASM).",
    languages: ["pl", "cs", "sk"],
    modelFile: "pl-cs-sk.tzf.gz",
    downloadSizeBytes: 31_813_790,
  },
  "tinyasr-zh": {
    label: "TinyASR Chinese",
    description:
      "Compact ~37 MiB INT4 model for Mandarin Chinese (Simplified and Traditional, WASM).",
    languages: ["zh-Hans", "zh-Hant"],
    modelFile: "zh.tzf.gz",
    downloadSizeBytes: 37_248_441,
  },
  "tinyasr-ja": {
    label: "TinyASR Japanese",
    description: "Compact ~39 MiB INT4 model for Japanese (Standard, Hiragana, Katakana, WASM).",
    languages: ["ja", "ja-Hira", "ja-Kana"],
    modelFile: "ja.tzf.gz",
    downloadSizeBytes: 38_764_152,
  },
  "tinyasr-ko": {
    label: "TinyASR Korean",
    description: "Compact ~38 MiB INT4 model for Korean with inline English terms (WASM).",
    languages: ["ko"],
    modelFile: "ko.tzf.gz",
    downloadSizeBytes: 37_771_646,
  },
  "tinyasr-ar": {
    label: "TinyASR Arabic",
    description: "Compact ~31 MiB INT4 model for Modern Standard Arabic and 11 dialects (WASM).",
    languages: [
      "ar",
      "ar-EG",
      "apc",
      "ar-Gulf",
      "ar-IQ",
      "ar-MA",
      "ar-DZ",
      "ar-TN",
      "ar-LY",
      "ar-SD",
      "ar-YE",
      "ar-MR",
    ],
    modelFile: "ar.tzf.gz",
    downloadSizeBytes: 31_288_207,
  },
  "tinyasr-hi-mr-ur": {
    label: "TinyASR Hindi / Marathi / Urdu",
    description: "Compact ~32 MiB INT4 model for Hindi, Marathi, and Urdu (WASM).",
    languages: ["hi", "hi-Deva", "mr", "mr-Deva", "ur"],
    modelFile: "hi-mr-ur.tzf.gz",
    downloadSizeBytes: 31_845_599,
  },
  "tinyasr-id-ms": {
    label: "TinyASR Indonesian / Malay",
    description: "Compact ~31 MiB INT4 model for Indonesian and Malay (WASM).",
    languages: ["id", "ms"],
    modelFile: "id-ms.tzf.gz",
    downloadSizeBytes: 31_307_751,
  },
  "tinyasr-th-lo": {
    label: "TinyASR Thai / Lao",
    description: "Compact ~37 MiB INT4 model for Thai and Lao (WASM).",
    languages: ["th", "lo"],
    modelFile: "th-lo.tzf.gz",
    downloadSizeBytes: 36_804_890,
  },
} as const satisfies Record<string, TinyAsrCatalogEntry>;

export type TinyAsrModelId = keyof typeof TINYASR_MODEL_CATALOG;

export interface TinyAsrModelSpec {
  id: TinyAsrModelId;
  backend: "tinyasr";
  kind: "stt-offline";
  label: string;
  description: string;
  languages: readonly string[];
  downloadSizeBytes: number;
  archiveUrl: string;
  extractedDir: string;
  modelFile: string;
  requiredFiles: string[];
  defaultFor?: undefined;
}

const TINYASR_MODEL_ID_SET = new Set<string>(Object.keys(TINYASR_MODEL_CATALOG));

export const TINYASR_MODEL_IDS: TinyAsrModelId[] = Object.keys(
  TINYASR_MODEL_CATALOG,
) as TinyAsrModelId[];

export function isTinyAsrModelId(id: string): id is TinyAsrModelId {
  return TINYASR_MODEL_ID_SET.has(id);
}

export const TinyAsrModelIdSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine((value) => TINYASR_MODEL_ID_SET.has(value), {
    message: "Invalid tinyasr model id",
  })
  .transform((value) => value as TinyAsrModelId);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Resolves the asset mirror. Overrides must use `https:`; plain `http:` is accepted only for
 * loopback hosts (local mirrors and tests), so model and WASM bytes are never fetched in clear text.
 */
export function resolveTinyAsrBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CLISBOT_TINYASR_BASE_URL?.trim();
  if (!override) {
    return TINYASR_DEFAULT_BASE_URL;
  }
  let parsed: URL;
  try {
    parsed = new URL(override);
  } catch {
    throw new Error(`CLISBOT_TINYASR_BASE_URL is not a valid URL`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("CLISBOT_TINYASR_BASE_URL must not include credentials, query or fragment");
  }
  const isLoopbackHttp = parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
  if (parsed.protocol !== "https:" && !isLoopbackHttp) {
    throw new Error(
      "CLISBOT_TINYASR_BASE_URL must use https: (http: is allowed only for localhost/127.0.0.1)",
    );
  }
  return override.replace(/\/+$/, "");
}

export function getTinyAsrModelSpec(
  id: TinyAsrModelId,
  baseUrl: string = TINYASR_DEFAULT_BASE_URL,
): TinyAsrModelSpec {
  const entry = TINYASR_MODEL_CATALOG[id];
  if (!entry) {
    throw new Error(`Unknown tinyasr model id: ${id}`);
  }
  return {
    id,
    backend: "tinyasr",
    kind: "stt-offline",
    label: entry.label,
    description: entry.description,
    languages: entry.languages,
    downloadSizeBytes: entry.downloadSizeBytes,
    archiveUrl: tinyAsrModelUrl(entry.modelFile, baseUrl),
    extractedDir: id,
    modelFile: entry.modelFile,
    requiredFiles: ["model.tzf"],
  };
}

export function listTinyAsrModels(baseUrl: string = TINYASR_DEFAULT_BASE_URL): TinyAsrModelSpec[] {
  return TINYASR_MODEL_IDS.map((id) => getTinyAsrModelSpec(id, baseUrl));
}
