# GigaAM v4: local dictation and audio transcription (Rust)

![GigaAM: local dictation and audio transcription on a Rust worker using a fraction of the Python engine's memory](preview.svg)

**Local dictation and audio-file transcription on GigaAM v4 — in Russian and English, without the cloud.**

`dsh-plugin-gigaam-stt` runs entirely on your computer: a Rust worker with the GigaAM v4 model
(GGUF Q8_0) recognizes speech right inside DeepSeek Harness. Audio never leaves the machine;
only the model itself (243 MB) is downloaded once on first use.

- **Dictation** — speak a message into the chat composer and get ready text with punctuation and capitalization.
- **Audio-file transcription** — drop a WAV, MP3, M4A/AAC, FLAC, or OGG/Vorbis file into chat and ask to transcribe it: short files come back as text, long ones are saved as Markdown.
- **Fast and lean** — ~400 MB of memory instead of the ~11 GB the previous Python engine peaked at: ~1 s cold start, a 4.2 s phrase in ~35 ms, a minute of audio in under a second.
- **Smart** — GigaAM v4 punctuates, capitalizes, and tells Russian, English, and mixed speech apart on its own.

## Installation

1. Open **Plugins** in the left sidebar.
2. Click **Add plugin** and enter `dsh-plugin-gigaam-stt`.
3. Wait for it to finish, then turn the plugin **on**.
4. Open **Voice input** settings → **Recognition service** → **GigaAM v4 (RNNT)**. The bundle already makes GigaAM the default recognizer.

On the first dictation the 243 MB model downloads with live progress and a cancel button. To
download it ahead of time:

```bash
npx gigaam-worker --fetch-model
```

Install from the command line:

```bash
dsh plugin --profile <name> add dsh-plugin-gigaam-stt
```

## Usage

| Surface | What it gives you |
|---|---|
| **Dictation in the composer** | Fills the message by voice: punctuation, capitalization, Russian/English/mixed speech. |
| **`transcribe_audio` tool** | The agent transcribes an attached or referenced audio file: short files as text in chat, long ones as a Markdown file. |
| **`gigaam-ctl transcribe` CLI** | Transcribe a file from the terminal, without the UI or a running plugin. |
| **“Voice notes” section** | Settings: text/file threshold, folder for long transcripts, timestamps. |
| **`gigaam-ctl` diagnostics** | Worker status, memory release, and a report for bug reports. |

### Example 1. Dictate a message into chat

Click the microphone button in the composer and say:

> Remind me to call the service tomorrow at nine and ask about the delivery dates

The text appears in the composer already punctuated and capitalized — just send it. Mixed
speech works too: “add a FastAPI endpoint for `/health` to the task.” The language is detected
automatically; there is no language picker to set.

### Example 2. Short voice note as text

Drop `note.m4a` into the chat and write:

> Transcribe this recording as text.

The agent calls the `transcribe_audio` tool with `mode="inline"`. A recording shorter than the
threshold (300 seconds by default) comes back as full text right in the chat.

### Example 3. Long recording → Markdown file

Drop `meeting.mp3` (or `interview.flac`, `call.ogg`) into the chat and ask:

> Transcribe the meeting and save it as a file in the project folder.

A recording longer than the threshold is saved as `meeting.md` in the project working folder (or
the folder from settings). The agent gets the path and a short preview so it doesn't bloat the
context. If the name is already taken, a unique suffix is added — existing files are never
overwritten. With **“Timestamps in files”** enabled, paragraphs get `[HH:MM:SS]` marks.

You can set the mode explicitly: “as text” / “into chat” → `inline`, “as a file” / “to a file” → `file`.

### Example 4. Transcribe from the command line

```bash
# Auto: short files to stdout, long ones to a .md file
npx gigaam-ctl transcribe meeting.m4a

# Always a file at the given path
npx gigaam-ctl transcribe interview.mp3 --mode file --out ~/notes/interview.md

# Always text to stdout
npx gigaam-ctl transcribe note.ogg --mode inline
```

Supported formats: WAV, MP3, M4A/AAC, FLAC, and OGG/Vorbis. OGG/Opus and AMR are not supported —
the command returns a clear error suggesting re-saving the file.

### Example 5. “Voice notes” settings

On the plugin page under **“Voice notes”**:

- **Send as text up to, sec** — duration threshold for `transcribe_audio` (default 300; `0` — always save to a file);
- **Folder for long transcripts** — empty means the project working folder; an absolute path or `~/…` is accepted;
- **Timestamps in files** — add `[HH:MM:SS]` to paragraphs in saved Markdown files; short text in chat never has timestamps.

Settings apply without restarting the plugin.

### Example 6. Diagnostics and memory

```bash
npx gigaam-ctl status   # phase, pid, memory, idle-release timer
npx gigaam-ctl free     # stop the worker and release memory
npx gigaam-ctl wake     # start and warm up the worker
npx gigaam-ctl report   # diagnostic snapshot and a GitHub Issues link
```

## Good to know

- **Everything is local.** Audio never goes to the cloud; the model is downloaded once from a pinned Hugging Face source.
- **Dictation is not streaming:** DSH sends the whole recording; long recordings are split at pauses (~25 s) and rejoined.
- **Language is detected automatically** (Russian, English, mixed speech); there is no forced language selection.
- **File mode** runs in a separate process and does not block dictation.
- **Platforms:** prebuilt binaries for macOS (arm64/x64), Linux (x64/arm64), and Windows (x64); Windows defaults to the CPU backend.
- **Requirements:** DeepSeek Harness `>=0.2.2-rc.5 <0.5.0` (verified on 0.4.0-rc.1); Node.js `^24.22.3 || >=26.13.1` for CLI/source installs.

Details are in [README](../README.en.md) and [ARCHITECTURE.md](ARCHITECTURE.md); Hermes
integration is in [HERMES.md](HERMES.md).

**Author:** [maxadrom](https://vk.ru/maxadrom) — VK.
