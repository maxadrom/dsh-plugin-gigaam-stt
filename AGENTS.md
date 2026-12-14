# AGENTS.md

**Отвечай пользователю по-русски** — он не понимает по-английски (код, коммиты и служебные файлы могут оставаться на английском).

`dsh-plugin-gigaam-stt` — a **DeepSeek Harness (DSH) speech-to-text plugin** (Cordis bundle), not a standalone app or npm library. Local Russian/English dictation via a **Rust worker** (`gigaam-worker`, wavo 0.7.2 + GigaAM v4 GGUF Q8_0) that the JS host spawns and drives over line-delimited JSON on stdio.

## Layout

- `lib/index.js` — host half and entrypoint (`main` / `exports["."]`). Exports `apply(ctx, rawConfig)`, `name = 'gigaam-stt'`, `inject = ['speechToText']`. Imports **only `node:` builtins** on purpose (a `link:` package with no dependency graph).
- `lib/worker-path.mjs` — resolves the worker binary: `workerPath` → engine `bin/` → the platform `optionalDependency`.
- `lib/control.mjs` — the `gigaam-ctl` CLI (`bin`) and control-socket client.
- `rust/` — the worker binary (source of truth for the CLI/protocol). `wavo` is pinned exact `"=0.7.2"`.
- `worker/<triple>/` — five prebuilt-binary npm packages (`@maxadrom/gigaam-worker-<triple>`), published as `optionalDependencies`. They contain **only `package.json`** in-repo; binaries are built and staged by CI, never committed.
- `test/e2e.mjs` — manual end-to-end harness (not an automated suite). `cordis.patch.yml` — bundle patch that registers the provider and makes GigaAM the default recognizer.

## Commands

There is **no `scripts` field in `package.json`** — no `npm test`, lint, typecheck, or build step for JS. Rust is the only compiled artifact.

- Build worker: `./scripts/build-rust-worker.sh` (needs Rust ≥1.85; uses `$CARGO`, `$CARGO_HOME/bin/cargo`, workspace `.toolchains/cargo/bin/cargo`, else `cargo`). `GIGAAM_INSTALL_BIN=... ./scripts/build-rust-worker.sh` builds **and** installs.
- E2E: `node test/e2e.mjs <audio.wav> [--rust] [--cpu] [--memory] [--memory-growth] [--footprint-guard] [--failover] [--queue] [--preparation] [--fetch-model] [--model PATH] [--make-fixtures [dir]]`. `--make-fixtures` needs macOS `say` + `ffmpeg`.
- Diagnostics / control: `npx gigaam-ctl status|free|wake|report` (via the Unix control socket at `~/.dsh/speech-to-text/gigaam/control.sock`).
- Pre-download model: `npx gigaam-worker --fetch-model`.
- Worker directly: `gigaam-worker --model <gguf> --model-dir <dir> --backend auto|gpu|cpu --max-audio-bytes N --window-ms N [--once | --max-requests N] [--download] [--has-model]`.

## Version coupling (easy to get wrong)

- `package.json` version must match all five `worker/*/package.json`. `npm version` **does not** touch the worker packages — bump them by hand.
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
- User-facing strings in `lib/` and `rust/` (errors, logs) are **Russian**; UI text lives in `locale/{en,ru}.json`. Keep `README.md` and `README.ru.md` in sync.
- No streaming: DSH sends the whole recording; recordings longer than the model window (~25 s) are split by pauses and rejoined.
