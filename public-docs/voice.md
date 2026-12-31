---
title: Voice
description: Clisbot voice architecture, local-first model execution, and provider configuration.
nav: Voice
order: 41
category: Configuration
---

# Voice

Dictation fills your draft. Voice mode lets you talk to an agent.

## Philosophy

Choose local or OpenAI speech independently for dictation, listening and speaking. Local audio processing runs on the selected Host. If you connect remotely, audio travels there. Sent text still reaches your configured agent provider.

## Architecture

Local speech uses ONNX or WebAssembly on CPU. Voice mode uses a hidden agent session and MCP over stdio for tools.

## Local Speech

Open **Settings → Host → Voice**. Dictation defaults on, voice mode off. The Host downloads missing models for enabled features at startup into `$CLISBOT_HOME/models/local-speech`. You can also download or delete models in Settings.

### Local STT models and language support

The speech-to-text (STT) default is English-only `parakeet-tdt-0.6b-v2-int8`. Try `parakeet-tdt-0.6b-v3-int8` for European languages or `whisper-base` for multilingual input. Speech synthesis (TTS) defaults to `kokoro-en-v0_19`, speaker 0.

### Opt-in TinyASR models (WebAssembly)

For Vietnamese, choose **Dictation → Speech-to-text → Local → TinyASR Vietnamese**. The first download includes the model (35.1 MiB) and shared runtime (7.2 MiB). Settings lists all supported [TinyASR](https://github.com/dkaraush/tinyasr) models and languages.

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

Set `features.voiceMode.stt` separately for listening. Its language defaults to the dictation language, then `en`. Choose `auto` for language detection with multilingual TinyASR models. Parakeet ignores this field.

TinyASR returns text after recording ends. Check names, amounts and technical terms before sending. Channel voice notes are unsupported.

From `packages/server`:

```bash
npm run speech:download -- --model tinyasr-vi
npm run speech:transcribe:local -- a.wav --model tinyasr-vi --language vi
```

`CLISBOT_TINYASR_WASM_PATH` accepts an absolute path to a trusted module. `CLISBOT_TINYASR_BASE_URL` accepts a direct HTTPS mirror (HTTP on loopback). Downloads must match the pinned SHA-256 after extraction. Redirects are rejected.

## OpenAI Voice Option

Each site has its own key, base URL and model.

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

Only `provider` is required. Compatible servers may use custom IDs. Saved keys are write-only.

Saved credentials and URLs take precedence over the STT/TTS environment variables below, then `OPENAI_API_KEY` and `OPENAI_BASE_URL`. Legacy `providers.openai` values fill missing fields and migrate on save. Without an OpenAI site, unused legacy keys are dropped with a warning.

STT uses `/v1/audio/transcriptions`. TTS uses `/v1/audio/speech`.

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
