# Changelog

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
