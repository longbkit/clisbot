import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import type pino from "pino";

import {
  TINYASR_RUNTIME_ASSETS,
  TINYASR_RUNTIME_DIR,
  getTinyAsrModelSpec,
  resolveTinyAsrBaseUrl,
  type TinyAsrAssetSpec,
  type TinyAsrModelId,
} from "./model-catalog.js";

export type TinyAsrModelInstallProgress =
  | { phase: "downloading"; receivedBytes: number; totalBytes: number }
  | { phase: "extracting" };

export interface EnsureTinyAsrModelOptions {
  modelsDir: string;
  modelId: TinyAsrModelId;
  logger: pino.Logger;
  signal?: AbortSignal;
  onProgress?: (progress: TinyAsrModelInstallProgress) => void;
  env?: NodeJS.ProcessEnv;
}

export interface TinyAsrModelPaths {
  runtimeDir: string;
  wasmPath: string;
  wasmFallbackPath: string;
  vadPath: string;
  lidPath: string;
  modelDir: string;
  modelPath: string;
}

// Upper bound for one asset download (the largest model is ~38 MiB) when the caller gives no signal
// or a slow mirror never finishes; keeps a stalled request from hanging the speech worker forever.
export const TINYASR_DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

export function getTinyAsrRuntimeDir(modelsDir: string): string {
  return path.join(modelsDir, TINYASR_RUNTIME_DIR);
}

export function getTinyAsrModelDir(modelsDir: string, modelId: TinyAsrModelId): string {
  return path.join(modelsDir, getTinyAsrModelSpec(modelId).extractedDir);
}

export function getTinyAsrModelPaths(
  modelsDir: string,
  modelId: TinyAsrModelId,
  env: NodeJS.ProcessEnv = process.env,
): TinyAsrModelPaths {
  const runtimeDir = getTinyAsrRuntimeDir(modelsDir);
  const spec = getTinyAsrModelSpec(modelId, resolveTinyAsrBaseUrl(env));
  const modelDir = path.join(modelsDir, spec.extractedDir);
  const wasmOverride = resolveTinyAsrWasmOverride(env);
  const wasmPath =
    wasmOverride || path.join(runtimeDir, TINYASR_RUNTIME_ASSETS.wasmRelaxed.filename);
  const wasmFallbackPath =
    wasmOverride || path.join(runtimeDir, TINYASR_RUNTIME_ASSETS.wasmFallback.filename);
  return {
    runtimeDir,
    wasmPath,
    wasmFallbackPath,
    vadPath: path.join(runtimeDir, TINYASR_RUNTIME_ASSETS.vad.filename),
    lidPath: path.join(runtimeDir, TINYASR_RUNTIME_ASSETS.lid.filename),
    modelDir,
    modelPath: path.join(modelDir, "model.tzf"),
  };
}

function resolveTinyAsrWasmOverride(env: NodeJS.ProcessEnv): string | undefined {
  const override = env.CLISBOT_TINYASR_WASM_PATH?.trim();
  if (!override) {
    return undefined;
  }
  if (!path.isAbsolute(override)) {
    throw new Error(`CLISBOT_TINYASR_WASM_PATH must be an absolute path: ${override}`);
  }
  return override;
}

function withDownloadTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Lets one caller stop waiting without cancelling a download other callers share. */
function awaitWithCallerSignal<T>(shared: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return shared;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([shared, aborted]).finally(() => {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  });
}

async function isNonEmptyFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function hasGzipMagic(filePath: string): Promise<boolean> {
  const stream = createReadStream(filePath, { start: 0, end: 1 });
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const header = Buffer.concat(chunks);
  return header.length >= 2 && header[0] === 0x1f && header[1] === 0x8b;
}

async function downloadAsset(options: {
  url: string;
  outputPath: string;
  expectedBytes: number;
  gzipped: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (receivedBytes: number, totalBytes: number) => void;
}): Promise<void> {
  const signal = withDownloadTimeout(
    options.signal,
    options.timeoutMs ?? TINYASR_DOWNLOAD_TIMEOUT_MS,
  );
  const res = await fetch(options.url, { signal });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`Failed to download ${options.url}: ${res.status} ${res.statusText}`);
  }
  if (!res.body) {
    throw new Error(`Failed to download ${options.url}: missing response body`);
  }

  await mkdir(path.dirname(options.outputPath), { recursive: true });
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const tmpRawPath = `${options.outputPath}.${stamp}.download`;
  const tmpOutPath = `${options.outputPath}.${stamp}.tmp`;

  const contentLength = Number(res.headers.get("content-length"));
  const totalBytes = contentLength > 0 ? contentLength : options.expectedBytes;
  let receivedBytes = 0;

  const bodyStream = Readable.fromWeb(
    res.body as unknown as Parameters<typeof Readable.fromWeb>[0],
  );
  bodyStream.on("data", (chunk: Buffer) => {
    receivedBytes += chunk.length;
    options.onProgress?.(receivedBytes, totalBytes);
  });

  try {
    await pipeline(bodyStream, createWriteStream(tmpRawPath), { signal });
    if (options.gzipped) {
      if (!(await hasGzipMagic(tmpRawPath))) {
        // A captive portal, proxy error page, or wrong mirror path returns HTML/text with 200 OK;
        // never install that as a model.
        throw new Error(`Downloaded ${options.url} is not gzip data; refusing to install it`);
      }
      await pipeline(createReadStream(tmpRawPath), createGunzip(), createWriteStream(tmpOutPath), {
        signal,
      });
      await rename(tmpOutPath, options.outputPath);
      await rm(tmpRawPath, { force: true }).catch(() => undefined);
    } else {
      await rename(tmpRawPath, options.outputPath);
    }
  } catch (error) {
    await rm(tmpRawPath, { force: true }).catch(() => undefined);
    await rm(tmpOutPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

const inFlightSharedAssets = new Map<string, Promise<string>>();

async function ensureSharedAsset(params: {
  runtimeDir: string;
  baseUrl: string;
  asset: TinyAsrAssetSpec;
  signal?: AbortSignal;
}): Promise<string> {
  const outputPath = path.join(params.runtimeDir, params.asset.filename);
  if (await isNonEmptyFile(outputPath)) {
    return outputPath;
  }
  const existing = inFlightSharedAssets.get(outputPath);
  if (existing) {
    return awaitWithCallerSignal(existing, params.signal);
  }
  // The shared download is not tied to any single caller's signal (only to the download timeout),
  // so caller A aborting does not fail caller B that joined the same in-flight download.
  const download = downloadAsset({
    url: `${params.baseUrl}/${params.asset.repoPath}`,
    outputPath,
    expectedBytes: params.asset.downloadSizeBytes,
    gzipped: params.asset.gzipped,
  })
    .then(() => outputPath)
    .finally(() => {
      inFlightSharedAssets.delete(outputPath);
    });
  inFlightSharedAssets.set(outputPath, download);
  // Avoid an unhandled rejection when every caller already stopped waiting.
  download.catch(() => undefined);
  return awaitWithCallerSignal(download, params.signal);
}

export async function isTinyAsrModelInstalled(
  modelsDir: string,
  modelId: TinyAsrModelId,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const paths = getTinyAsrModelPaths(modelsDir, modelId, env);
  // Downloads land in a temp file and are renamed into place, so a non-empty model file is complete.
  const [hasModel, hasVad, hasWasm, hasFallback] = await Promise.all([
    isNonEmptyFile(paths.modelPath),
    isNonEmptyFile(paths.vadPath),
    isNonEmptyFile(paths.wasmPath),
    isNonEmptyFile(paths.wasmFallbackPath),
  ]);
  return hasModel && hasVad && (hasWasm || hasFallback);
}

export async function ensureTinyAsrModel(options: EnsureTinyAsrModelOptions): Promise<string> {
  const env = options.env ?? process.env;
  const baseUrl = resolveTinyAsrBaseUrl(env);
  const spec = getTinyAsrModelSpec(options.modelId, baseUrl);
  const paths = getTinyAsrModelPaths(options.modelsDir, options.modelId, env);
  const logger = options.logger.child({
    module: "speech",
    provider: "local",
    component: "tinyasr-model-downloader",
    modelId: options.modelId,
  });

  if (await isTinyAsrModelInstalled(options.modelsDir, options.modelId, env)) {
    return paths.modelDir;
  }

  logger.info({ modelsDir: options.modelsDir, baseUrl }, "Starting tinyasr model download");

  const wasmOverride = resolveTinyAsrWasmOverride(env);
  const runtimeTasks: Array<Promise<string>> = [
    ensureSharedAsset({
      runtimeDir: paths.runtimeDir,
      baseUrl,
      asset: TINYASR_RUNTIME_ASSETS.vad,
      signal: options.signal,
    }),
    ensureSharedAsset({
      runtimeDir: paths.runtimeDir,
      baseUrl,
      asset: TINYASR_RUNTIME_ASSETS.lid,
      signal: options.signal,
    }),
  ];
  if (!wasmOverride) {
    runtimeTasks.push(
      ensureSharedAsset({
        runtimeDir: paths.runtimeDir,
        baseUrl,
        asset: TINYASR_RUNTIME_ASSETS.wasmRelaxed,
        signal: options.signal,
      }),
      ensureSharedAsset({
        runtimeDir: paths.runtimeDir,
        baseUrl,
        asset: TINYASR_RUNTIME_ASSETS.wasmFallback,
        signal: options.signal,
      }),
    );
  }

  await Promise.all(runtimeTasks);

  if (!(await isNonEmptyFile(paths.modelPath))) {
    await downloadAsset({
      url: spec.archiveUrl,
      outputPath: paths.modelPath,
      expectedBytes: spec.downloadSizeBytes,
      gzipped: true,
      signal: options.signal,
      onProgress: (receivedBytes, totalBytes) => {
        options.onProgress?.({ phase: "downloading", receivedBytes, totalBytes });
      },
    });
  }

  options.onProgress?.({ phase: "extracting" });
  logger.info({ modelDir: paths.modelDir }, "tinyasr model download completed");
  return paths.modelDir;
}

export async function deleteTinyAsrModel(
  modelsDir: string,
  modelId: TinyAsrModelId,
): Promise<void> {
  const paths = getTinyAsrModelPaths(modelsDir, modelId);
  await rm(paths.modelDir, { recursive: true, force: true });
}
