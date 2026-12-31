---
title: 语音
description: Clisbot 的语音架构、本地优先的模型执行以及 Provider 配置。
nav: 语音
---

# 语音 {#voice}

口述将语音转成草稿。语音模式可与 Agent 对话。

## 设计理念 {#philosophy}

口述、聆听和朗读可分别选择本地或 OpenAI 服务。本地识别在所选主机上执行。连接远程主机时，音频会传到该主机。发送后的文本仍会交给配置的 Agent 服务。

## 架构 {#architecture}

本地语音在 CPU 上使用 ONNX 或 WebAssembly。语音模式通过隐藏的 Agent 会话与 MCP stdio 调用工具。

## 本地语音 {#local-speech}

进入**设置 → 主机 → 语音**。默认开启口述，关闭语音模式。主机启动时会将已启用功能缺少的模型下载至 `$CLISBOT_HOME/models/local-speech`。也可在设置里下载或删除模型。

### 本地 STT 模型与语言支持 {#local-stt-models-and-language-support}

默认的 `parakeet-tdt-0.6b-v2-int8` 仅支持英语。欧洲语言可用 `parakeet-tdt-0.6b-v3-int8`，多语言可用 `whisper-base`。语音合成默认使用 `kokoro-en-v0_19` 的 0 号说话人。

### 可选 TinyASR 模型（WebAssembly） {#opt-in-tinyasr-models-webassembly}

越南语可选**口述 → 语音转文字 → 本地 → TinyASR Vietnamese**。首次下载包含模型（35.1 MiB）和共享运行时（7.2 MiB）。设置中列出支持的 [TinyASR](https://github.com/dkaraush/tinyasr) 模型与语言。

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

语音模式请另设 `features.voiceMode.stt`，语言默认沿用口述语言，未指定时使用 `en`。多语言 TinyASR 模型可设为 `auto` 自动识别。Parakeet 忽略语言设置。

TinyASR 在录音结束后返回文本。发送前请核对姓名、金额和技术术语。暂不支持聊天渠道中的语音消息。

在 `packages/server` 目录运行：

```bash
npm run speech:download -- --model tinyasr-vi
npm run speech:transcribe:local -- a.wav --model tinyasr-vi --language vi
```

`CLISBOT_TINYASR_WASM_PATH` 可指定可信模块的绝对路径。`CLISBOT_TINYASR_BASE_URL` 可指定 HTTPS 镜像（回环地址可用 HTTP）。解压后校验 SHA-256，不接受重定向。

## OpenAI 语音选项 {#openai-voice-option}

把 Provider 字段设置为 `openai` 并提供 OpenAI 凭据，即可把口述、语音 STT 和语音 TTS 切换到 OpenAI。

```json
{
  "version": 1,
  "features": {
    "dictation": { "stt": { "provider": "openai" } },
    "voiceMode": {
      "stt": { "provider": "openai" },
      "tts": { "provider": "openai" }
    }
  },
  "providers": {
    "openai": {
      "stt": {
        "apiKey": "...",
        "baseUrl": "https://api.openai.com/v1"
      },
      "tts": {
        "apiKey": "...",
        "baseUrl": "https://api.openai.com/v1"
      }
    }
  }
}
```

`providers.openai.stt` 用于口述和语音模式的语音转文字，`providers.openai.tts` 用于语音模式的文字转语音。由于两者独立解析，你可以把 STT 和 TTS 指向不同的端点。未设置时，各自先退回到 `providers.openai.apiKey`/`baseUrl`，再退回到 `OPENAI_API_KEY`/`OPENAI_BASE_URL`。这些设置只配置 Clisbot 的 OpenAI 语音流量，不会改变 Codex 或其他基于 OpenAI 的工具。

Clisbot 在配置的 OpenAI base URL 下使用以下路径：

- 口述 STT：`/v1/audio/transcriptions`
- 语音模式 STT：`/v1/audio/transcriptions`
- 语音模式 TTS：`/v1/audio/speech`

## 环境变量 {#environment-variables}

- `CLISBOT_VOICE_LLM_PROVIDER`：覆盖语音 Agent 的 Provider
- `CLISBOT_DICTATION_STT_PROVIDER`、`CLISBOT_VOICE_STT_PROVIDER`、`CLISBOT_VOICE_TTS_PROVIDER`：选择语音 Provider（`local` 或 `openai`）
- `OPENAI_STT_API_KEY`、`OPENAI_STT_BASE_URL`：OpenAI 语音转文字端点（口述 + 语音模式 STT）
- `OPENAI_TTS_API_KEY`、`OPENAI_TTS_BASE_URL`：OpenAI 文字转语音端点（语音模式 TTS）
- `CLISBOT_LOCAL_MODELS_DIR`：本地模型存储目录
- `CLISBOT_DICTATION_LOCAL_STT_MODEL`：本地口述 STT 模型 ID
- `CLISBOT_VOICE_LOCAL_STT_MODEL`、`CLISBOT_VOICE_LOCAL_TTS_MODEL`：本地语音 STT/TTS 模型 ID
- `CLISBOT_DICTATION_LANGUAGE`：口述 STT 语言（Parakeet 忽略此设置）
- `CLISBOT_VOICE_LANGUAGE`：语音模式 STT 语言；未设置时退回到 `CLISBOT_DICTATION_LANGUAGE`（Parakeet 忽略此设置）
- `CLISBOT_VOICE_LOCAL_TTS_SPEAKER_ID`、`CLISBOT_VOICE_LOCAL_TTS_SPEED`：可选的本地语音 TTS 调优

## 使用须知 {#operational-notes}

语音模式可以启动和控制 Agent。请像对待直接的 Agent 指令一样谨慎对待语音提示词，尤其是在指定工作目录或执行破坏性操作时。
