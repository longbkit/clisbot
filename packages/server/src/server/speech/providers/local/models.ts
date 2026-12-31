import type { Logger } from "pino";
import { z } from "zod";

import {
  deleteSherpaOnnxModel,
  ensureSherpaOnnxModel,
  ensureSherpaOnnxModels,
  getSherpaOnnxModelDir,
  isSherpaOnnxModelInstalled,
  type SherpaOnnxModelInstallProgress,
} from "./sherpa/model-downloader.js";
import {
  DEFAULT_LOCAL_STT_MODEL,
  DEFAULT_LOCAL_TTS_MODEL,
  LOCAL_STT_MODEL_IDS as SHERPA_STT_MODEL_IDS,
  LOCAL_TTS_MODEL_IDS,
  LocalTtsModelIdSchema,
  listSherpaOnnxModels,
  type LocalSttModelId as SherpaLocalSttModelId,
  type LocalTtsModelId,
  type SherpaOnnxModelId,
  type SherpaOnnxModelSpec,
} from "./sherpa/model-catalog.js";
import {
  TINYASR_MODEL_IDS,
  isTinyAsrModelId,
  listTinyAsrModels,
  type TinyAsrModelId,
  type TinyAsrModelSpec,
} from "./tinyasr/model-catalog.js";
import {
  deleteTinyAsrModel,
  ensureTinyAsrModel,
  getTinyAsrModelDir,
  isTinyAsrModelInstalled,
} from "./tinyasr/model-downloader.js";

export type LocalSpeechModelId = SherpaOnnxModelId | TinyAsrModelId;
export type LocalSttModelId = SherpaLocalSttModelId | TinyAsrModelId;
export type LocalSpeechModelSpec = SherpaOnnxModelSpec | TinyAsrModelSpec;
export type LocalSpeechModelInstallProgress = SherpaOnnxModelInstallProgress;

export const LOCAL_STT_MODEL_IDS: LocalSttModelId[] = [
  ...SHERPA_STT_MODEL_IDS,
  ...TINYASR_MODEL_IDS,
];

const ALL_LOCAL_MODEL_IDS: LocalSpeechModelId[] = [...LOCAL_STT_MODEL_IDS, ...LOCAL_TTS_MODEL_IDS];

function createModelIdSchema<T extends string>(modelIds: readonly T[]): z.ZodType<T, string> {
  const validIds = new Set<string>(modelIds);
  return z
    .string()
    .trim()
    .toLowerCase()
    .refine((value) => validIds.has(value), {
      message: "Invalid model id",
    })
    .transform((value) => value as T);
}

export const LocalSpeechModelIdSchema = createModelIdSchema(ALL_LOCAL_MODEL_IDS);
export const LocalSttModelIdSchema = createModelIdSchema(LOCAL_STT_MODEL_IDS);

export {
  DEFAULT_LOCAL_STT_MODEL,
  DEFAULT_LOCAL_TTS_MODEL,
  LocalTtsModelIdSchema,
  isTinyAsrModelId,
  type LocalTtsModelId,
};

export function listLocalSpeechModels(): LocalSpeechModelSpec[] {
  return [...listSherpaOnnxModels(), ...listTinyAsrModels()];
}

export function getLocalSpeechModelDir(modelsDir: string, modelId: LocalSpeechModelId): string {
  if (isTinyAsrModelId(modelId)) {
    return getTinyAsrModelDir(modelsDir, modelId);
  }
  return getSherpaOnnxModelDir(modelsDir, modelId);
}

export async function isLocalSpeechModelInstalled(
  modelsDir: string,
  modelId: LocalSpeechModelId,
): Promise<boolean> {
  if (isTinyAsrModelId(modelId)) {
    return isTinyAsrModelInstalled(modelsDir, modelId);
  }
  return isSherpaOnnxModelInstalled(modelsDir, modelId);
}

export async function ensureLocalSpeechModel(options: {
  modelsDir: string;
  modelId: LocalSpeechModelId;
  logger: Logger;
  signal?: AbortSignal;
  onProgress?: (progress: LocalSpeechModelInstallProgress) => void;
}): Promise<string> {
  if (isTinyAsrModelId(options.modelId)) {
    return ensureTinyAsrModel({
      modelsDir: options.modelsDir,
      modelId: options.modelId,
      logger: options.logger,
      signal: options.signal,
      onProgress: options.onProgress,
    });
  }
  return ensureSherpaOnnxModel({
    modelsDir: options.modelsDir,
    modelId: options.modelId,
    logger: options.logger,
    signal: options.signal,
    onProgress: options.onProgress,
  });
}

export async function deleteLocalSpeechModel(
  modelsDir: string,
  modelId: LocalSpeechModelId,
): Promise<void> {
  if (isTinyAsrModelId(modelId)) {
    await deleteTinyAsrModel(modelsDir, modelId);
    return;
  }
  await deleteSherpaOnnxModel(modelsDir, modelId);
}

export async function ensureLocalSpeechModels(options: {
  modelsDir: string;
  modelIds: LocalSpeechModelId[];
  logger: Logger;
  signal?: AbortSignal;
}): Promise<Record<LocalSpeechModelId, string>> {
  const uniq = Array.from(new Set(options.modelIds));
  const tinyAsrIds = uniq.filter(isTinyAsrModelId);
  const sherpaIds = uniq.filter((id): id is SherpaOnnxModelId => !isTinyAsrModelId(id));

  const [sherpaResults, tinyAsrEntries] = await Promise.all([
    sherpaIds.length > 0
      ? ensureSherpaOnnxModels({
          modelsDir: options.modelsDir,
          modelIds: sherpaIds,
          logger: options.logger,
          signal: options.signal,
        })
      : Promise.resolve({} as Record<SherpaOnnxModelId, string>),
    Promise.all(
      tinyAsrIds.map(
        async (id): Promise<[TinyAsrModelId, string]> => [
          id,
          await ensureTinyAsrModel({
            modelsDir: options.modelsDir,
            modelId: id,
            logger: options.logger,
            signal: options.signal,
          }),
        ],
      ),
    ),
  ]);

  return {
    ...sherpaResults,
    ...Object.fromEntries(tinyAsrEntries),
  } as Record<LocalSpeechModelId, string>;
}
