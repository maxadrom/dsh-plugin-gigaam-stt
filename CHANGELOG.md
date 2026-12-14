# Changelog

## 0.6.1 — 2026-12-14

- Linux x64 отмечен как проверенный на CPU-фолбэке в `README.md` / `README.ru.md`;
  добавлен раздел «Linux x64» и сравнение v4/v3 на одинаковых WAV в `rust/VERIFICATION.md`.
- Добавлен Linux CPU smoke-тест (`test/linux-smoke.sh`, `.github/workflows/linux-smoke.yml`)
  и прогон в `release.yml` для `linux-x64-gnu`.
- Документация: интеграция с Hermes через `local_command` (`docs/HERMES.md`), ограничения
  по формату входа (только несжатый PCM/float WAV), `maxAudioBytes` и полю `language`.

## 0.6.0 — 2026-12-13

- Подготовка модели через контракт DSH `preparation`: прогресс скачивания в байтах, отмена (частичный файл остаётся в hub-кэше и докачивается при следующей попытке), шаги `check → model → load` и фазы `unprepared/downloading/loading/ready/failed/cancelled`.
- `info` теперь отдаёт `setupEstimate` (диск ~256 МБ, память ~400 МБ, 1–10 мин) и `downloadSources` (`https://huggingface.co`, пусто при `allowModelDownload: false`).
- `transcribe()` возвращает `inferenceSeconds` (замеряет Rust-воркер; fallback на замер в JS для старого бинаря).
- Воркер получил режимы `--download` (структурированный прогресс/ошибки на stdout) и `--has-model` (проверка модели без сети); `resolve_model` теперь находит модель в hub-снапшоте без перекачивания.
- Скачивание больше не запускается скрыто из тёплого воркера: `--allow-download` убран из его argv, загрузкой владеет `preparation`.
- Воркер-пакеты `@maxadrom/gigaam-worker-*` обновлены до 0.6.0 (требуются для `--download`/`--has-model`); публикуются вместе с плагином.

## 0.5.3 — 2026-12-13

- DSH 0.3.x compatibility: widened `engines.dsh` from `<0.3.0` to `<0.4.0`, so the plugin loads on 0.3.0-rc.1 today and stays enabled when 0.3.0 stable ships. Declaration-only change; no code or worker changes.

## 0.5.2 — 2026-12-09

- `gigaam-ctl report`: prints a diagnostic snapshot (platform, versions, worker/model, live state, worker stderr tail) and a pre-filled GitHub issue URL — works even when the provider is not running.
- `gigaam-ctl status` now reports the effective `backend`.
- GitHub issue forms (bug report / feature request) for structured feedback.
- READMEs: platform-status table (Linux and Intel Mac marked as CI-built, not runtime-tested) and a Feedback section.

## 0.5.1 — 2026-12-09

- Windows defaults to the CPU backend (`auto`/`gpu` can crash inside some Intel Vulkan drivers — `igvk64.dll` ACCESS_VIOLATION — before the CPU fallback can run).
- One-shot fallback now survives a native GPU crash: if `auto`/`gpu` dies, it retries on CPU.
- Windows native crash codes are decoded in the error message (e.g. `ACCESS_VIOLATION`, `DLL_NOT_FOUND`).
- Control socket is cleanly disabled on Windows (no named pipe yet).
- Explicit `--model` is passed only when the flat GGUF path exists, so a hub-downloaded model is found without re-downloading.

## 0.5.0 — 2026-12-09

- Cross-platform prebuilt worker binaries via `optionalDependencies` and a GitHub Actions release matrix: macOS arm64/x64, Linux x64/arm64, Windows x64. No local Rust toolchain required to install.
- First-run model auto-download: `allowModelDownload` now defaults to `true`, and the warm worker passes `--allow-download` so a missing GGUF is fetched on demand.
- Plugin display metadata: English and Russian `meta.title` / `meta.description`, an original icon, and a single-image detail document.
- `engines.dsh` pins compatibility to DSH `>=0.2.2-rc.5 <0.3.0`.
- English primary `README.md`; Russian `README.ru.md`; `NOTICE` with model and wavo attribution.
- Bundle platforms widened from macOS to `darwin`, `linux`, `win32`.

## 0.4.0 — 2026-12-07

- Switched to the GigaAM v4 model (Zapformer). The Python/MLX engine was removed; only the Rust worker remains.

## 0.3.x and earlier

- Rust worker (wavo + GGUF) replacing the Python/MLX engine: warm worker, one-shot failover, provider-side memory control, idle release.
