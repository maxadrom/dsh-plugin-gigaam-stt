[🇬🇧 English](README.md) · [🇷🇺 Русский](README.ru.md)

# dsh-plugin-gigaam-stt

Local Russian and English speech recognition for DeepSeek Harness dictation, powered by
**GigaAM v4** (Zapformer, e2e RNNT) running in a **Rust worker** on
[wavo](https://docs.rs/wavo) 0.7.2 (wgpu: Metal / Vulkan / DX12, with a CPU fallback)
and a **Q8_0 GGUF** model.

**Author:** [maxadrom](https://vk.ru/maxadrom) — VK.

## Why Rust

The previous Python/MLX engine idled around 3 GB and ballooned to almost **11 GB**
(10.8 GB of Metal cache) during use, pushing the machine into swap. The Rust worker
stays around **400 MB** (measured physical footprint 304–421 MB) and can be released
instantly.

It is also faster: after a ~1 s cold start (model load), warm transcription is
**several times faster** than Python — a 4.2 s phrase transcribes in ~35–50 ms.

## Highlights

- **Prebuilt binaries** for macOS (arm64/x64), Linux (x64/arm64) and Windows (x64) —
  installed as platform-specific `optionalDependencies`; no Rust toolchain required.
- The **243 MB model downloads once on first use** (MIT, revision-pinned by wavo), with
  live progress and a cancel button in the Voice input UI (`preparation` contract).
- Warm worker, one-shot failover, bounded queue, footprint guard, idle release and a
  local control socket.
- Audio never leaves the machine and is never written to disk.
- **Voice notes**: the worker's file mode (`--file-worker`) and the `transcribe_audio` chat tool for audio files, plus `gigaam-ctl transcribe <file>`. Short recordings (up to 300 s by default) return full text; long ones are saved as `.md` in the project working folder or a configured folder. Audio is decoded in bounded streaming chunks, so memory does not grow with duration; each file runs in a dedicated worker process without blocking dictation.

## Requirements

- DeepSeek Harness `>=0.2.2-rc.5 <0.5.0` (verified on 0.4.0-rc.1).
- Node.js `^24.22.3 || >=26.13.1` for CLI/source installs (DSH 0.4 minimum).
- macOS, Linux or Windows. GPU is optional: Metal on macOS, Vulkan/DX12 on Linux/Windows,
  CPU everywhere.
- ~400 MB of RAM for the worker and ~250 MB of disk for the model.

## Platform status

Prebuilt binaries are published for all of the platforms below, but not all of them
have been runtime-tested yet.

| Platform | Binaries | Runtime-tested |
|---|---|---|
| macOS (Apple Silicon, arm64) | ✅ shipped | ✅ verified |
| Windows x64 | ✅ shipped | ✅ verified (CPU backend) |
| Linux x64 | ✅ shipped | ✅ verified (CPU fallback; GPU/Vulkan untested) |
| Linux arm64 | ✅ shipped | ⚠️ built in CI, not tested |
| macOS (Intel, x64) | ✅ shipped | ⚠️ built in CI, not tested |
| Windows arm64 | ❌ not shipped | build from source |

Linux x64 was verified with the published 0.6.0 binary on Ubuntu 24.04 x64 without a GPU:
`--backend auto` fell back to CPU (AVX2+FMA) and the transcripts matched macOS. The
GPU/Vulkan path and Linux arm64 have not been runtime-tested. If you run it on an Intel
Mac, Linux arm64, or Linux with a GPU, please tell us how it went — see
[Feedback](#feedback).

## Quick install

1. Open **Plugins** in the left sidebar.
2. Click **Add plugin**.
3. Enter `dsh-plugin-gigaam-stt` and confirm.
4. Wait for it to finish, then turn the plugin **on**.
5. Open the **Voice input** settings.
6. Under **Recognition service**, select **GigaAM v4 (RNNT)**.

The bundle already sets GigaAM as the default recognizer; the first recording
downloads the 243 MB model. SenseVoice stays available as a fallback.

## Install from the command line

```bash
dsh plugin --profile <name> add dsh-plugin-gigaam-stt@0.7.0
```

To download the model ahead of the first dictation:

```bash
npx gigaam-worker --fetch-model
```

The plugin also appears in the **Discover** tab after you add the plugin-market index
URL (see `PUBLISH.md`).

## How it works

```
browser (microphone) → speech-to-text API (validates base64/WAV)
                     → ctx.speechToText.transcribe()
                     → provider.transcribe({ audio, language })
                     → lib/index.js (queue, one warm worker, failover, footprint guard)
                     → gigaam-worker (line-delimited JSON over stdio)
                     → wavo: wgpu (Metal/Vulkan/DX12) or CPU + GGUF Q8_0
                     → { text, audioSeconds, inferenceSeconds }
```

- Warm worker: ~35–50 ms for a 4.2 s phrase; ~1.3 s for 120 s.
- Cold start (model load): ~1 s.
- Recordings longer than the model window (~25 s) are split by pauses and the text is
  joined.
- One-shot failover: if the warm worker dies, the request retries in a short-lived
  `gigaam-worker --once` process (~0.8 s) instead of failing the dictation.

## Hermes integration (command-provider)

Hermes Agent v1.0.3 can use the worker without a Hermes plugin, through the built-in
`local_command` provider and a wrapper that normalizes input with ffmpeg and calls
`gigaam-worker --once`. See [docs/HERMES.md](docs/HERMES.md) for configuration, the
wrapper contract and limitations.

## Configuration

The bundle patch sets `engineRoot` through `dshHomePath`, so the path follows `DSH_HOME`.
Fields of the `gigaam-stt` entry:

| Field | Default | Meaning |
|---|---|---|
| `providerId` | `gigaam-local` | provider id in the catalog |
| `engineRoot` | `~/.dsh/speech-to-text/gigaam` | root with `bin/`, `models/`, `control.sock` |
| `workerPath` | resolved from `bin/` or the prebuilt package | worker binary path |
| `modelPath` | `<engineRoot>/models/gigaam-v4-e2e-rnnt-Q8_0.gguf` | GGUF file |
| `backend` | `auto` (Windows: `cpu`) | `auto` (GPU, else CPU), `gpu`, `cpu`. Windows defaults to CPU because some Intel Vulkan drivers crash the worker; opt into GPU with `gpu` + `WGPU_BACKEND=dx12` |
| `windowMs` | `24000` | slicing window for long recordings |
| `recycleAfterRequests` | `0` | restart the worker every N requests (`0` = never) |
| `allowModelDownload` | `true` | download the GGUF on startup/first use when missing |
| `maxFootprintBytes` | `1610612736` (1.5 GiB) | release the worker above this footprint; `0` disables |
| `modelDir` | `<engineRoot>/models` | directory holding the GGUF |
| `maxAudioBytes` | `8388608` | WAV size limit |
| `maxPending` | `4` | concurrent requests in the queue |
| `startupTimeoutMs` | `120000` | startup and model-load deadline |
| `inferenceTimeoutMs` | `60000` | per-dictation deadline |
| `downloadTimeoutMs` | `1800000` | model-download deadline for `prepare()` |
| `progressIntervalMs` | `100` | minimum interval between download-progress updates |
| `fileStallTimeoutMs` | `300000` | how long to wait for a file-worker progress frame before treating it as stalled |
| `idleTimeoutMs` | `600000` | idle time before releasing the process (`0` = keep) |
| `prewarm` | `true` | warm the worker at plugin start |
| `oneShotFallback` | `true` | allow fallback to a one-shot process |
| `controlSocket` | `true` | open the control socket |
| `controlSocketPath` | `<engineRoot>/control.sock` | socket path |
| `maxLogBytes` | `65536` | how much worker output to keep for diagnostics |

### Voice notes

Settings are stored in `<engineRoot>/voice-notes.json` and edited in the **Voice notes**
section on the plugin page: `inlineMaxSeconds` (default 300, `0` — always a file),
`outputDir` (empty — the project working folder), `timestamps` (timestamps only in saved
Markdown files, never in short chat text). The `transcribe_audio` tool saves long
transcripts as `<name>.md`, uses a unique suffix if the name exists, and returns the path
plus a preview to the agent. CLI on the same core:

```bash
npx gigaam-ctl transcribe <file> [--mode auto|inline|file] [--out path]
```

## Memory control

While the plugin runs, a local control socket (mode `0600`) is open next to the engine:

```bash
npx gigaam-ctl status   # phase, pid, rss/footprint, idle countdown
npx gigaam-ctl free     # stop the worker, report freed bytes (refused during dictation)
npx gigaam-ctl wake     # start and warm the worker, report cold-start time
```

The same operations are available in code through `provider.memory.status()` and
`provider.memory.free()`. `footprintBytes` is read with `/usr/bin/footprint` on macOS;
on other platforms it falls back to `rssBytes` or is `undefined`.

## Building from source (optional)

Only needed if you want a local binary or an unsupported platform (e.g. Linux musl).
Requires Rust 1.85+ (tested on 1.100.1):

```bash
cd dsh-plugin-gigaam-stt
./scripts/build-rust-worker.sh
GIGAAM_INSTALL_BIN="$HOME/.dsh/speech-to-text/gigaam/bin/gigaam-worker" \
  ./scripts/build-rust-worker.sh
```

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| No `GigaAM v4 (RNNT)` in the list | bundle is off: Plugins → dsh-plugin-gigaam-stt → On; restart if `restart-required` |
| "worker not found" | no prebuilt binary for this platform and none in `bin/`: build from source |
| "model file not found" | download the GGUF: `npx gigaam-worker --fetch-model` |
| "GPU not available … trying CPU" | no GPU adapter — the worker falls back to CPU (~5–10× slower) |
| First dictation is slow | the worker was released by `idleTimeoutMs`; enable `prewarm`, raise the timeout, or `wake` |
| Empty text | a recording without speech (silence) — expected |
| Worker is released right after dictation | `maxFootprintBytes` fired: raise the limit or set `0` |
| `gigaam-ctl` answers `not-running` | the provider is not running or the plugin is off |

## Feedback

Found a bug or missing a feature? The fastest way to get it fixed:

- **Report a problem / suggest a feature**:
  [GitHub Issues](https://github.com/maxadrom/dsh-plugin-gigaam-stt/issues/new/choose).
- **One-command diagnostic**: run `npx gigaam-ctl report` — it prints a snapshot
  (platform, versions, worker/model, live state, worker log tail) and a
  pre-filled issue URL you can paste into your browser.

## Limitations

- Language: GigaAM v4 detects Russian, English and mixed speech itself. The DSH provider
  declares only `auto` (`info.languages = ['auto']`), so DSH offers no language selection.
  The `language` request field is accepted for compatibility but ignored by the worker;
  forced language selection is not supported.
- Regular dictation (`speechToText`) still accepts uncompressed PCM/float WAV only
  (RIFF/WAVE, PCM 8/16/24/32-bit or float 32/64, including `WAVE_FORMAT_EXTENSIBLE`);
  sample rate and channel count are arbitrary (the worker downmixes to 16 kHz mono). File
  mode (`transcribe_audio`, `gigaam-ctl transcribe`) additionally reads M4A/AAC, MP3, FLAC,
  OGG/Vorbis and WAV from disk, without base64. OGG/Opus and AMR are not supported in 0.7.0
  and return a clear error suggesting conversion.
- `maxAudioBytes` defaults to 8 MiB — about 4 minutes of 16 kHz mono PCM16 WAV; the JSON
  line limit is 16 MiB. File mode is not subject to this limit.
- No streaming recognition: DSH passes the whole recording at once.
- Linux musl and Windows arm64 are not shipped as prebuilt binaries; build from source
  there.
- The control socket is a provider-side feature; the DSH UI does not show provider
  memory yet. Model download progress and cancel **are** shown through `preparation`.

## License and attribution

MIT — see `LICENSE`. GigaAM v4 weights (Sber AI / ai-sage) and the GGUF conversion
(`vladkens/gigaam-v4-e2e-rnnt-gguf`) are MIT; wavo is MIT. See `NOTICE`.
