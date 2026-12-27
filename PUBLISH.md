# Publishing dsh-plugin-gigaam-stt

This plugin is published as **one main bundle** plus **five prebuilt worker packages**
installed as `optionalDependencies`. The prebuilt binaries are built by a GitHub Actions
matrix on tag push; you only need to push a tag (and have `NPM_TOKEN` configured) for a
full release.

## One-time setup

1. Create the public GitHub repository `maxadrom/dsh-plugin-gigaam-stt` and push this
   directory as the root.
2. Check the npm scope used by the worker packages:
   - `package.json` `optionalDependencies` lists `@maxadrom/gigaam-worker-*`.
   - `lib/worker-path.mjs` has the same scope in `WORKER_SCOPE`.
   - Each `worker/<triple>/package.json` declares the matching `@maxadrom/...` name.
   If you publish under a different scope, change all four places together.
3. `npm login` (or `npm whoami`) to verify the account that owns the scope.
4. Add a repository secret `NPM_TOKEN` (a `publish`-scope automation token) on GitHub.

## Release (automated)

```bash
# bump package.json + the five worker/*/package.json by hand (npm version only bumps the main package)
# commit and tag:
git add -A && git commit -m "release v0.8.1"
git tag v0.8.1
git push origin main --tags
```

The `release` workflow builds `darwin-arm64`, `darwin-x64`, `linux-x64-gnu`,
`linux-arm64-gnu` and `win32-x64-msvc`, stages each binary into its `worker/<triple>/`
directory, then publishes the five worker packages and the main package to npm.

> The `version` must match across `package.json` and the five `worker/*/package.json`.
> `npm version` does not touch the worker packages, so bump them by hand or with a small
> script before committing.
>
> The worker packages **must** ship with the plugin whenever the worker CLI protocol
> changes (`--download`, `--has-model`, `inferenceSeconds`): the host JS depends on the
> new flags, so an old binary would fail preparation with "unknown argument".

## Release (manual, without CI)

> If the automated release uploaded a worker package but the registry lost the
> version, publish just that package from the run's artifact:
> `gh workflow run publish-worker.yml -f triple=<triple> -f run-id=<run id>`.

When CI is not available, build each target and copy the binary into its package, then
publish in dependency order:

```bash
cd rust
cargo build --release --target aarch64-apple-darwin   # etc. for each triple
# copy rust/target/<triple>/release/gigaam-worker(.exe) into worker/<triple>/
cd ..
for d in worker/darwin-arm64 worker/darwin-x64 worker/linux-x64-gnu worker/linux-arm64-gnu worker/win32-x64-msvc; do
  (cd "$d" && npm publish --access public)
done
npm publish --access public
```

## Plugin market (Discover)

Host `market-index.json` where it can be served over https (for example the repository
itself, via the raw file URL), then in DSH add that URL as a plugin-market index:

- Plugins → Discover → add index `https://raw.githubusercontent.com/maxadrom/dsh-plugin-gigaam-stt/main/market-index.json`

The index is format 1 and was validated with `parseMarketIndex`; keep `icon.svg` in the
same location as the index so the relative `icon` reference resolves.

## Notes

- The 243 MB model is **not** published; it downloads on first use from the pinned
  `vladkens/gigaam-v4-e2e-rnnt-gguf` source (MIT). See `NOTICE`.
- `engines.dsh` pins compatibility to `>=0.2.2-rc.5 <0.5.0`; bump it in `package.json`
  and `market-index.json` together when a new DSH range is supported.
