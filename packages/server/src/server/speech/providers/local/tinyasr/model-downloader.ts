import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { TINYASR_PINS } from "./asset-pins.js";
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

function modelAsset(modelId: TinyAsrModelId): string {
  return getTinyAsrModelSpec(modelId).modelFile.replace(/\.gz$/, "");
}

async function isInstalledFile(filePath: string, name: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size === TINYASR_PINS[name]?.bytes;
  } catch {
    return false;
  }
}

async function validOverride(filePath: string): Promise<boolean> {
  try {
    return WebAssembly.validate(await readFile(filePath));
  } catch {
    return false;
  }
}

function verifyAsset(name: string): Transform {
  const pin = TINYASR_PINS[name];
  if (!pin) throw new Error("Unknown TinyASR asset");
  const hash = createHash("sha256");
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > pin.bytes) return done(new Error("TinyASR integrity failure: oversized " + name));
      hash.update(chunk);
      done(null, chunk);
    },
    flush(done) {
      if (bytes !== pin.bytes || hash.digest("hex") !== pin.sha256) {
        done(new Error("TinyASR integrity failure: " + name));
        return;
      }
      done();
    },
  });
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

interface AssetDownload {
  name: string;
  url: string;
  outputPath: string;
  expectedBytes: number;
  gzipped: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (receivedBytes: number, totalBytes: number) => void;
}

function downloadProgress(options: AssetDownload, total: number): Transform {
  let received = 0;
  // Permit recompression, but bound both the download and the expanded file.
  const limit = options.expectedBytes * 2;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.length;
      if (received > limit)
        return done(new Error("TinyASR download exceeds limit: " + options.name));
      options.onProgress?.(received, total);
      done(null, chunk);
    },
  });
}

async function downloadAsset(options: AssetDownload): Promise<void> {
  const signal = withDownloadTimeout(
    options.signal,
    options.timeoutMs ?? TINYASR_DOWNLOAD_TIMEOUT_MS,
  );
  const res = await fetch(options.url, { signal, redirect: "error" });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`Failed to download ${options.name}: ${res.status}`);
  }
  if (!res.body) {
    throw new Error(`Failed to download ${options.name}: missing response body`);
  }

  await mkdir(path.dirname(options.outputPath), { recursive: true });
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const tmpRawPath = `${options.outputPath}.${stamp}.download`;
  const tmpOutPath = `${options.outputPath}.${stamp}.tmp`;

  try {
    const body = Readable.fromWeb(res.body as unknown as Parameters<typeof Readable.fromWeb>[0]);
    const total = Number(res.headers.get("content-length")) || options.expectedBytes;
    const progress = downloadProgress(options, total);
    if (options.gzipped) {
      await pipeline(body, progress, createWriteStream(tmpRawPath), { signal });
      if (!(await hasGzipMagic(tmpRawPath)))
        throw new Error("Downloaded " + options.name + " is not gzip data");
      await pipeline(
        createReadStream(tmpRawPath),
        createGunzip(),
        verifyAsset(options.name),
        createWriteStream(tmpOutPath),
        { signal },
      );
      await rm(tmpRawPath, { force: true });
    } else {
      await pipeline(body, progress, verifyAsset(options.name), createWriteStream(tmpOutPath), {
        signal,
      });
    }
    await rename(tmpOutPath, options.outputPath);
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
  if (await isInstalledFile(outputPath, params.asset.filename)) {
    return outputPath;
  }
  const existing = inFlightSharedAssets.get(outputPath);
  if (existing) {
    return awaitWithCallerSignal(existing, params.signal);
  }
  // The shared download is not tied to any single caller's signal (only to the download timeout),
  // so caller A aborting does not fail caller B that joined the same in-flight download.
  const download = downloadAsset({
    name: params.asset.filename,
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
  // Check sizes here. Hashing all 13 models each time Settings opens would read over 500 MiB.
  const override = resolveTinyAsrWasmOverride(env);
  const [hasModel, hasVad, hasWasm, hasFallback] = await Promise.all([
    isInstalledFile(paths.modelPath, modelAsset(modelId)),
    isInstalledFile(paths.vadPath, TINYASR_RUNTIME_ASSETS.vad.filename),
    override
      ? validOverride(override)
      : isInstalledFile(paths.wasmPath, TINYASR_RUNTIME_ASSETS.wasmRelaxed.filename),
    !override &&
      isInstalledFile(paths.wasmFallbackPath, TINYASR_RUNTIME_ASSETS.wasmFallback.filename),
  ]);
  return hasModel && hasVad && (hasWasm || hasFallback);
}

async function ensureRuntime(
  options: EnsureTinyAsrModelOptions,
  runtimeDir: string,
  baseUrl: string,
) {
  const override = resolveTinyAsrWasmOverride(options.env ?? process.env);
  if (override && !(await validOverride(override))) {
    throw new Error("CLISBOT_TINYASR_WASM_PATH must point to a readable, valid WASM module");
  }
  const assets = override
    ? [TINYASR_RUNTIME_ASSETS.vad, TINYASR_RUNTIME_ASSETS.lid]
    : Object.values(TINYASR_RUNTIME_ASSETS);
  await Promise.all(
    assets.map((asset) =>
      ensureSharedAsset({ runtimeDir, baseUrl, asset, signal: options.signal }),
    ),
  );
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

  logger.info({ modelsDir: options.modelsDir }, "Starting tinyasr model download");
  await ensureRuntime(options, paths.runtimeDir, baseUrl);
  const name = modelAsset(options.modelId);
  if (!(await isInstalledFile(paths.modelPath, name))) {
    await downloadAsset({
      name,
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
