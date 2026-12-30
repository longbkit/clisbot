---
title: Voice
description: Clisbot voice architecture, local-first model execution, and provider configuration.
nav: Voice
order: 41
category: Configuration
---

# Voice

Clisbot has first-class voice support for dictation and voice mode conversations with your coding environment.

## Philosophy

Voice is local-first. You can run speech fully on-device, or choose OpenAI for speech features. For voice reasoning/orchestration, Clisbot reuses agent providers already installed and authenticated on your machine.

This keeps credentials and execution in your environment and avoids introducing a separate cloud-only voice stack.

## Architecture

- Speech I/O: STT and TTS providers per feature (`local` or `openai`)
- Local speech runtime: ONNX models executed on CPU by default
- Voice LLM orchestration: hidden agent session using your configured provider (`claude`, `codex`, or `opencode`)
- Tooling path: MCP stdio bridge for voice tools and agent control

## Local Speech

Local speech defaults to model IDs `parakeet-tdt-0.6b-v2-int8` (STT) and `kokoro-en-v0_19` (TTS, speaker 0 / voice 00).

Dictation is on by default. Voice mode is off until you turn it on in **Settings > Voice** or set `features.voiceMode.enabled: true`.

Missing models for enabled features are downloaded at daemon startup into `$CLISBOT_HOME/models/local-speech`. Downloads happen only for missing files. **Settings > Voice** lists every local model with its size and languages, and lets you download or delete each one.

### Local STT models and language support

**Settings > Voice** lists every local STT model with the languages it supports. The default, `parakeet-tdt-0.6b-v2-int8`, is English-only. For other languages, pick a multilingual model such as `parakeet-tdt-0.6b-v3-int8` (25 European languages) or `whisper-base` (99 languages). The `language` field is passed to STT sessions for both providers. Local recognizers currently detect the spoken language themselves; setting `language` does not expand a model’s supported languages.

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v2-int8" }
    },
    "voiceMode": {
      "llm": { "provider": "claude", "model": "haiku" },
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v2-int8" },
      "tts": { "provider": "local", "model": "kokoro-en-v0_19", "speakerId": 0 }
    }
  },
  "providers": {
    "local": {
      "modelsDir": "~/.clisbot/models/local-speech"
    }
  }
}
```

For multilingual local dictation, set a multilingual model. No `language` field is needed:

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v3-int8" }
    }
  }
}
```

For either STT provider, set `features.dictation.stt.language` for dictation and `features.voiceMode.stt.language` for voice mode. If voice language is omitted, Clisbot uses the dictation language before falling back to `en`.

### Opt-in TinyASR models (WebAssembly)

Clisbot also supports compact (~30–37 MiB) INT4 Zipformer models from [`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr) (Apache 2.0) under the same `local` STT provider. They run in Node.js WebAssembly inside the local speech worker, so no Rust compiler or native addon is needed, and the WASM runtime (~860 KiB), [Silero VAD](https://github.com/snakers4/silero-vad) (MIT, ~1.8 MiB), `tinylid` language identifier (~3.7 MiB), and model file are downloaded on demand into `$CLISBOT_HOME/models/local-speech` rather than bundled in the repository.

Available opt-in model IDs include `tinyasr-vi` (Vietnamese, ~35.1 MiB, English code-switching), `tinyasr-en-ru-uk`, `tinyasr-en-es-it-pt`, `tinyasr-fr-de`, `tinyasr-nl-sv-no-da-is-af`, `tinyasr-pl-cs-sk`, `tinyasr-zh`, `tinyasr-ja`, `tinyasr-ko`, `tinyasr-ar`, `tinyasr-hi-mr-ur`, `tinyasr-id-ms`, and `tinyasr-th-lo`. For multi-language TinyASR models, Clisbot passes the configured `language` (normalized from BCP 47 tags such as `vi-VN` → `vi`) and falls back to `tinylid` speech-only detection when no matching language is configured. Tags such as `zh-TW` / `zh-HK` / `zh-Hant` pick Traditional Chinese, and `nb` / `nn` pick Norwegian Bokmål / Nynorsk. (Note that upstream reserves `en` for `tinyasr-en-ru-uk`; `tinyasr-en-es-it-pt` exposes `es`, `it`, and `pt`.)

The STT `language` defaults to `en`, which pins `tinyasr-en-ru-uk` (and other models that list English) to English. Set `"language": "auto"` to let `tinylid` pick the language per recording; Parakeet ignores the field, so its behaviour is unchanged.

TinyASR runs batch-only: audio is transcribed once on commit (the model feeds itself 5 s chunks internally and keeps sentence context), so it gives no partial streaming text, and voice mode sends a whole utterance in one commit instead of 15 s slices.

Scope: TinyASR covers **Dictation, Voice Mode, and the local speech CLI**. It does not yet cover converting or transcribing **OGG/OPUS voice notes from messaging channels (Telegram, Zalo, WhatsApp)**.

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "local", "model": "tinyasr-vi", "language": "vi" }
    }
  }
}
```

CLI helpers (run from `packages/server`, or add `--workspace=@clisbot/server` from the repo root):

```bash
npm run speech:download -- --model tinyasr-vi
npm run speech:transcribe:local -- a.wav --model tinyasr-vi --language vi
```

Optional overrides:

- `CLISBOT_TINYASR_WASM_PATH`: absolute path to a local `tinyasr.wasm` binary (skips downloading the WASM runtime).
- `CLISBOT_TINYASR_BASE_URL`: custom `https:` base URL mirroring the `dkaraush/tinyasr` `web/` and `models/` paths (`http:` only for `localhost` / `127.0.0.1`). Gzipped assets that do not arrive as gzip (for example an HTML error page) are rejected, not installed.

## OpenAI Voice Option

Set `provider` to `openai` and enter credentials at each use site that needs them.
Dictation, listening and speaking each own their key, base URL and model:

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "openai", "apiKey": "sk-...", "model": "gpt-4o-mini-transcribe" }
    },
    "voiceMode": {
      "enabled": true,
      "stt": {
        "provider": "openai",
        "apiKey": "sk-...",
        "baseUrl": "https://api.openai.com/v1",
        "model": "gpt-4o-transcribe",
        "language": "en"
      },
      "tts": { "provider": "openai", "apiKey": "sk-...", "model": "tts-1", "voice": "alloy" }
    }
  }
}
```

| Provider | Speech-to-text fields                                           | Text-to-speech fields                 |
| -------- | --------------------------------------------------------------- | ------------------------------------- |
| `local`  | `model`, `language`                                             | `model`, `speakerId`, `speed`         |
| `openai` | `apiKey`, `baseUrl`, `model`, `language`, `confidenceThreshold` | `apiKey`, `baseUrl`, `model`, `voice` |

Fields other than `provider` are optional. Omit `model` to use the provider's default.
OpenAI model and voice names accept custom IDs from compatible servers. Keys saved
on the host are write-only in the app.

A saved `apiKey` or `baseUrl` wins over env settings. Without a saved value, STT
uses `OPENAI_STT_API_KEY` / `OPENAI_STT_BASE_URL`, TTS uses
`OPENAI_TTS_API_KEY` / `OPENAI_TTS_BASE_URL`, and both fall back to
`OPENAI_API_KEY` / `OPENAI_BASE_URL`. These settings affect Clisbot speech traffic.

Existing `providers.openai` settings load automatically into OpenAI use sites that
lack inline values. Endpoint settings take precedence over the old shared settings.
The next save writes the inline shape. A legacy key without an OpenAI site to
receive it is dropped with a warning; enter a key when you later select OpenAI.

Clisbot uses these paths under the configured OpenAI base URL:

- dictation STT: `/v1/audio/transcriptions`
- voice mode STT: `/v1/audio/transcriptions`
- voice mode TTS: `/v1/audio/speech`

## Environment Variables

Provider, enablement, model, language, voice and tuning env vars override config.
Keys and base URLs follow the fallback rule above.

- `CLISBOT_DICTATION_ENABLED`, `CLISBOT_VOICE_MODE_ENABLED`, feature enablement
- `STT_MODEL`, model override for both OpenAI STT sites
- `STT_CONFIDENCE_THRESHOLD`, confidence threshold for both OpenAI STT sites
- `TTS_MODEL`, `TTS_VOICE`, OpenAI speaking model and voice

- `CLISBOT_VOICE_LLM_PROVIDER`, voice agent provider override
- `CLISBOT_DICTATION_STT_PROVIDER`, `CLISBOT_VOICE_STT_PROVIDER`, `CLISBOT_VOICE_TTS_PROVIDER`, speech provider selection (`local` or `openai`)
- `OPENAI_STT_API_KEY`, `OPENAI_STT_BASE_URL`, OpenAI speech-to-text endpoint (dictation + voice mode STT)
- `OPENAI_TTS_API_KEY`, `OPENAI_TTS_BASE_URL`, OpenAI text-to-speech endpoint (voice mode TTS)
- `CLISBOT_LOCAL_MODELS_DIR`, local model storage directory
- `CLISBOT_DICTATION_LOCAL_STT_MODEL`, local dictation STT model ID
- `CLISBOT_VOICE_LOCAL_STT_MODEL`, `CLISBOT_VOICE_LOCAL_TTS_MODEL`, local voice STT/TTS model IDs
- `CLISBOT_DICTATION_LANGUAGE`, dictation STT language
- `CLISBOT_VOICE_LANGUAGE`, voice mode STT language; falls back to `CLISBOT_DICTATION_LANGUAGE` when unset
- `CLISBOT_VOICE_LOCAL_TTS_SPEAKER_ID`, `CLISBOT_VOICE_LOCAL_TTS_SPEED`, optional local voice TTS tuning

## Operational Notes

Voice mode can launch and control agents. Treat voice prompts with the same care as direct agent instructions, especially when specifying working directories or destructive operations.
