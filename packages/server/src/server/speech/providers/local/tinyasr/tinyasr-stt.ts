import { EventEmitter } from "node:events";
import { v4 as uuidv4 } from "uuid";
import type pino from "pino";

import type {
  SpeechToTextProvider,
  StreamingTranscriptionSession,
  TranscriptionResult,
} from "../../../speech-provider.js";
import { Pcm16MonoResampler } from "../../../../agent/pcm16-resampler.js";
import {
  parsePcm16MonoWav,
  parsePcmRateFromFormat,
  pcm16lePeakAbs,
  pcm16leToFloat32,
} from "../../../audio.js";
import type { TinyAsrEngineLike } from "./tinyasr-runtime.js";

export interface TinyAsrSttConfig {
  engine: TinyAsrEngineLike;
  silencePeakThreshold?: number;
  beam?: number;
  /**
   * Called when the WASM engine traps (`WebAssembly.RuntimeError`). Its linear memory can no longer
   * be trusted, so the owner should evict and free the engine and load a fresh one next time.
   */
  onRuntimeError?: (error: WebAssembly.RuntimeError) => void;
}

export class TinyAsrSTT implements SpeechToTextProvider {
  public readonly id = "local" as const;

  private readonly engine: TinyAsrEngineLike;
  private readonly silencePeakThreshold: number;
  private readonly beam: number | undefined;
  private readonly onRuntimeError: TinyAsrSttConfig["onRuntimeError"];
  private readonly logger: pino.Logger;

  constructor(config: TinyAsrSttConfig, logger: pino.Logger) {
    this.engine = config.engine;
    this.silencePeakThreshold = config.silencePeakThreshold ?? 300;
    this.beam = config.beam;
    this.onRuntimeError = config.onRuntimeError;
    this.logger = logger.child({ module: "speech", provider: "local", component: "tinyasr-stt" });
  }

  public createSession(params: {
    logger: pino.Logger;
    language?: string;
    prompt?: string;
  }): StreamingTranscriptionSession {
    const emitter = new EventEmitter();
    const logger = params.logger.child({ provider: "local", component: "tinyasr-stt-session" });
    const requiredSampleRate = this.engine.sampleRate;
    const preferredLanguage = params.language;
    let connected = false;
    let segmentId = uuidv4();
    let previousSegmentId: string | null = null;
    let pcm16: Buffer = Buffer.alloc(0);

    return {
      requiredSampleRate,
      // tinyasr already feeds the model in clean 5 s chunks and keeps sentence context across
      // them, so batch callers should commit the whole utterance once instead of every 15 s.
      batchCommitEverySeconds: 0,
      async connect() {
        connected = true;
      },
      appendPcm16(chunk: Buffer) {
        if (!connected) {
          emitter.emit("error", new Error("STT session not connected"));
          return;
        }
        pcm16 = pcm16.length === 0 ? chunk : Buffer.concat([pcm16, chunk]);
      },
      commit: () => {
        if (!connected) {
          emitter.emit("error", new Error("STT session not connected"));
          return;
        }

        const committedId = segmentId;
        const prev = previousSegmentId;
        const committedPcm16 = pcm16;
        previousSegmentId = committedId;
        segmentId = uuidv4();
        pcm16 = Buffer.alloc(0);
        emitter.emit("committed", { segmentId: committedId, previousSegmentId: prev });

        void (async () => {
          try {
            const result = await this.transcribeAudio(
              committedPcm16,
              `audio/pcm;rate=${requiredSampleRate}`,
              { language: preferredLanguage },
            );
            emitter.emit("transcript", {
              segmentId: committedId,
              transcript: result.text,
              isFinal: true,
              language: result.language,
              isLowConfidence: result.isLowConfidence,
            });
          } catch (err) {
            emitter.emit("error", err);
          } finally {
            logger.debug({ bytes: committedPcm16.length }, "tinyasr session segment processed");
          }
        })();
      },
      clear() {
        pcm16 = Buffer.alloc(0);
        segmentId = uuidv4();
      },
      close() {
        connected = false;
        pcm16 = Buffer.alloc(0);
      },
      on(event: "committed" | "transcript" | "error", handler: (payload: never) => void) {
        emitter.on(event, handler as (...args: unknown[]) => void);
        return undefined;
      },
    };
  }

  public async transcribeAudio(
    audioBuffer: Buffer,
    format: string,
    options?: { language?: string },
  ): Promise<TranscriptionResult> {
    const start = Date.now();
    const normalizedFormat = format.toLowerCase();

    let inputRate: number;
    let pcm16: Buffer;

    if (normalizedFormat.includes("audio/wav")) {
      const parsed = parsePcm16MonoWav(audioBuffer);
      inputRate = parsed.sampleRate;
      pcm16 = parsed.pcm16;
    } else if (normalizedFormat.includes("audio/pcm")) {
      inputRate = parsePcmRateFromFormat(format, this.engine.sampleRate) ?? this.engine.sampleRate;
      pcm16 = audioBuffer;
    } else {
      throw new Error(`Unsupported audio format for tinyasr STT: ${format}`);
    }

    const peak = pcm16lePeakAbs(pcm16);
    if (peak < this.silencePeakThreshold) {
      return { text: "", duration: Date.now() - start, isLowConfidence: true };
    }

    let pcmForModel = pcm16;
    if (inputRate !== this.engine.sampleRate) {
      const resampler = new Pcm16MonoResampler({ inputRate, outputRate: this.engine.sampleRate });
      pcmForModel = resampler.processChunk(pcm16);
    }

    const peakForModel = pcm16lePeakAbs(pcmForModel);
    const peakFloat = peakForModel / 32768.0;
    const targetPeak = 0.6;
    const maxGain = 20;
    const gain =
      peakFloat > 0 && peakFloat < targetPeak ? Math.min(maxGain, targetPeak / peakFloat) : 1;

    const floatSamples = pcm16leToFloat32(pcmForModel, gain);
    let result: ReturnType<TinyAsrEngineLike["transcribeFloat32"]>;
    try {
      result = this.engine.transcribeFloat32(floatSamples, {
        language: options?.language,
        beam: this.beam,
      });
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        this.onRuntimeError?.(error);
      }
      throw error;
    }
    const text = result.text.trim();
    const duration = Date.now() - start;

    this.logger.debug(
      { duration, language: result.language, textLength: text.length },
      "tinyasr transcription complete",
    );

    return {
      text,
      language: result.language,
      duration,
      ...(text.length === 0 ? { isLowConfidence: true } : {}),
    };
  }
}
