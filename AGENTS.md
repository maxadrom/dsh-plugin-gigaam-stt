# AGENTS.md

**Отвечай пользователю по-русски** — он не понимает по-английски (код, коммиты и служебные файлы могут оставаться на английском).

`dsh-plugin-gigaam-stt` — a **DeepSeek Harness (DSH) speech-to-text plugin** (Cordis bundle), not a standalone app or npm library. Local Russian/English dictation via a **Rust worker** (`gigaam-worker`, wavo 0.7.2 + GigaAM v4 GGUF Q8_0) that the JS host spawns and drives over line-delimited JSON on stdio.

## Layout

- `lib/index.js` — host half and entrypoint (`main` / `exports["."]`). Exports `apply(ctx, rawConfig)`, `name = 'gigaam-stt'`, `inject = ['speechToText']`. Imports **only `node:` builtins** (+ relative modules) on purpose (a `link:` package with no dependency graph). Optionally injects `tools` (agent tool `transcribe_audio`) and `webServer` (voice-notes settings endpoint).
- `lib/settings.mjs` — voice-notes settings (`<engineRoot>/voice-notes.json`): threshold, output dir, timestamps.
- `lib/file-transcribe.mjs` — shared file-transcription core (dedicated `--file-worker` process, progress/cancel, inline/file decision, Markdown writer, context guard).
- `lib/tool.mjs` — the agent tool `transcribe_audio` (plain ToolDefinition, no DSH imports).
- `lib/client.js` — prebuilt browser half (no build step): `plugins.bundle.config` section «Голосовые заметки»; uses `window.__ModuleLoader__` and `require('react')`.
- `lib/worker-path.mjs` — resolves the worker binary: `workerPath` → engine `bin/` → the platform `optionalDependency`.
- `lib/control.mjs` — the `gigaam-ctl` CLI (`bin`), control-socket client and `transcribe` command.
- `rust/` — the worker binary (source of truth for the CLI/protocol). `wavo` is pinned exact `"=0.7.2"`.
- `worker/<triple>/` — five prebuilt-binary npm packages (`@maxadrom/gigaam-worker-<triple>`), published as `optionalDependencies`. They contain **only `package.json`** in-repo; binaries are built and staged by CI, never committed.
- `test/e2e.mjs` — manual end-to-end harness (not an automated suite). `cordis.patch.yml` — bundle patch that registers the provider and makes GigaAM the default recognizer.

## Commands

There is **no `scripts` field in `package.json`** — no `npm test`, lint, typecheck, or build step for JS. Rust is the only compiled artifact.

- Build worker: `./scripts/build-rust-worker.sh` (needs Rust ≥1.85; uses `$CARGO`, `$CARGO_HOME/bin/cargo`, workspace `.toolchains/cargo/bin/cargo`, else `cargo`). `GIGAAM_INSTALL_BIN=... ./scripts/build-rust-worker.sh` builds **and** installs.
- E2E: `node test/e2e.mjs <audio.wav> [--rust] [--cpu] [--memory] [--memory-growth] [--footprint-guard] [--failover] [--queue] [--preparation] [--fetch-model] [--model PATH] [--make-fixtures [dir]]`. `--make-fixtures` needs macOS `say` + `ffmpeg`.
- File-mode harness: `node test/file-mode.mjs [--worker PATH] [--model PATH]` (converts the WAV fixture with ffmpeg to m4a/mp3/flac/ogg and checks Opus/AMR errors).
- Diagnostics / control: `npx gigaam-ctl status|free|wake|report` (via the Unix control socket at `~/.dsh/speech-to-text/gigaam/control.sock`).
- File transcription CLI: `npx gigaam-ctl transcribe <file> [--mode auto|inline|file] [--out path]` (spawns `--file-worker` directly; no plugin host needed).
- Pre-download model: `npx gigaam-worker --fetch-model`.
- Worker directly: `gigaam-worker --model <gguf> --model-dir <dir> --backend auto|gpu|cpu --max-audio-bytes N --window-ms N [--once | --max-requests N] [--file-worker] [--download] [--has-model] [--version]`.
- JS tests: `node --test test/*.test.mjs` (no `scripts` field).

## Version coupling (easy to get wrong)

- `package.json` version must match all five `worker/*/package.json`. `npm version` **does not** touch the worker packages — bump them by hand.
- The Rust crate version in `rust/Cargo.toml` must match `package.json` too (`gigaam-worker --version` and `gigaam-ctl report` print it); update `rust/Cargo.lock` together with it.
- Worker packages **must ship together** whenever the worker CLI/protocol changes (e.g. `--download`, `--has-model`, `inferenceSeconds`); an old binary fails preparation with `unknown argument`.
- Changing the npm scope means updating four places together: `WORKER_SCOPE` in `lib/worker-path.mjs`, `optionalDependencies` in `package.json`, and the worker package `name`s.
- `engines.dsh` in `package.json` and the version range in `market-index.json` must be bumped together.

## Release

- Push a `v*` tag → `.github/workflows/release.yml` builds 5 triples (linux-arm64 via `cross`/Docker), stages binaries into `worker/<triple>/`, then publishes the five worker packages **before** the main package. Requires `NPM_TOKEN`.
- `.github/workflows/publish-main.yml` is a manual (`workflow_dispatch`) publish of just the main bundle; `.github/workflows/publish-worker.yml` re-publishes one worker package from a release run's artifact (`triple` + `run-id` inputs).
- The 243 MB model is **not published** — it downloads on first use from the pinned `vladkens/gigaam-v4-e2e-rnnt-gguf` HF source (wavo hub). See `PUBLISH.md`.

## Gotchas

- Defaults: engine root `~/.dsh/speech-to-text/gigaam`, model file `gigaam-v4-e2e-rnnt-Q8_0.gguf`, Windows `backend` defaults to `cpu` (Intel Vulkan drivers crash on `gpu`).
- The control socket is a **Unix socket** — disabled on Windows (`lib/control.mjs` `ControlServer.start` returns false), so `gigaam-ctl` reports `not-running` there.
- Memory `footprintBytes` is macOS-only (`/usr/bin/footprint`); other platforms fall back to `rssBytes`/`undefined`.
- The Rust worker loads the GGUF from the wavo hub's HF snapshot layout; JS passes `--model <path>` only when the flat file already exists.
- User-facing strings in `lib/` and `rust/` (errors, logs) are **Russian**; UI text lives in `locale/{en,ru}.json`. Keep `README.md` (Russian, primary on npm) and `README.en.md` (English) in sync.
- No streaming for dictation: DSH sends the whole recording; recordings longer than the model window (~25 s) are split by pauses and rejoined.
- File mode (`--file-worker`) is separate from the warm dictation worker: it reads a file path (no base64), decodes in bounded chunks with Symphonia, emits paragraph frames with timestamps, and exits after one job. Formats: WAV, MP3, M4A/AAC, FLAC, OGG/Vorbis; OGG/Opus and AMR are rejected with a clear error.
- Language is auto-detected by GigaAM (ru/en/mixed). `info.languages` is `['auto']`; the worker protocol accepts `language` only for compatibility and ignores it.
- Voice-notes settings live in `<engineRoot>/voice-notes.json`; the client section is on the bundle page (`plugins.bundle.config`, key `dsh-plugin-gigaam-stt`), and settings are served by an owner-only exact route `/dsh-plugin-gigaam-stt/api/settings` when `webServer` is available.
- **Description length limit:** the npm registry truncates `package.json → description` at **255 characters** (it cuts mid-word with no ellipsis). Keep it ≤ 255 chars and keep the synced descriptions in `locale/en.json` / `locale/ru.json` (`meta.description`) and `market-index.json` (`plugins[0].description.en/ru`) ≤ 255 chars and identical to it.
