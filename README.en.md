[🇬🇧 English](README.en.md) · [🇷🇺 Русский](README.md)

# Lightweight, fast, and smart local dictation on GigaAM v4 (Rust)

Russian and English speech recognition for DeepSeek Harness — right on your computer,
nothing leaves your machine.

## Lightweight

The Rust worker uses **~400 MB** of memory (footprint 304–421 MB) instead of the **~11 GB**
the previous Python/MLX engine peaked at. The 243 MB model downloads once, with live progress
and a cancel button.

## Fast

Cold start is **~1 s**. A minute of audio transcribes in **under a second** (120 s in ~1.3 s),
a 4.2 s phrase in ~35 ms. Several times faster than the previous Python engine.

## Smart

GigaAM v4 punctuates and capitalizes on its own and tells Russian, English, and mixed speech
apart: English words inside a Russian phrase are recognized correctly, not transliterated.

## Transcribe audio files

Beyond mic dictation — file transcription: WAV, MP3, M4A/AAC, FLAC, OGG/Vorbis. Short files
return text; long ones are saved as `.md`. Works as the `transcribe_audio` chat tool and as
the `gigaam-ctl transcribe <file>` CLI.

## Install

Prebuilt binaries for macOS, Linux, and Windows — no Rust toolchain required.

1. Open **Plugins** in the left sidebar.
2. Click **Add plugin**.
3. Enter `dsh-plugin-gigaam-stt` and confirm.
4. Wait for it to finish, then turn the plugin **on**.
5. Open **Voice input** settings → **Recognition service** → **GigaAM v4 (RNNT)**.

The bundle already sets GigaAM as the default recognizer; the first recording downloads the
243 MB model. SenseVoice stays available as a fallback.

From the command line:

```bash
dsh plugin --profile <name> add dsh-plugin-gigaam-stt@0.8.1
```

To download the model ahead of the first dictation:

```bash
npx gigaam-worker --fetch-model
```

## Links

- GigaAM v4 (Sber AI / ai-sage, MIT): https://huggingface.co/ai-sage/GigaAM-v4
- GGUF conversion `vladkens/gigaam-v4-e2e-rnnt-gguf` (MIT)
- wavo 0.7.2 (MIT): https://crates.io/crates/wavo
- Repository: https://github.com/maxadrom/dsh-plugin-gigaam-stt

MIT — see `LICENSE` and `NOTICE`.

## Feedback

Bug or feature request — [GitHub Issues](https://github.com/maxadrom/dsh-plugin-gigaam-stt/issues/new/choose).
One-command diagnostic: `npx gigaam-ctl report`.

---

Technical details — requirements, architecture, configuration, limits, memory control, and
troubleshooting — live in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
The full documentation map is in [docs/README.md](docs/README.md).

**Author:** [maxadrom](https://vk.ru/maxadrom) — VK.
