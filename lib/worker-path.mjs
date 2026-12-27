/**
 * Resolve the platform GigaAM worker binary.
 *
 * Order: an explicit `workerPath` → the engine's `bin/` (manual/dev installs)
 * → the prebuilt binary shipped in the matching optionalDependency
 * (`@maxadrom/gigaam-worker-<triple>`).
 *
 * On POSIX a candidate is usable only when it is executable: non-explicit
 * candidates get a best-effort chmod, and an unusable `bin/` falls through to
 * the prebuilt package. An explicit `workerPath` is never modified. The first
 * candidate is returned when none is usable, so the caller can report a
 * precise, actionable error.
 */

import { accessSync, chmodSync, constants, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
/**
 * npm scope of the prebuilt worker packages. Change to your own scope when you
 * publish under a different one (also update `optionalDependencies` and the
 * `worker/` package manifests).
 */
const WORKER_SCOPE = '@maxadrom'
const IS_WINDOWS = process.platform === 'win32'
const BIN = IS_WINDOWS ? 'gigaam-worker.exe' : 'gigaam-worker'

/** platform/arch → prebuilt package triple; Linux is glibc, musl is not shipped. */
const TRIPLE = {
	'darwin-arm64': ['darwin', 'arm64'],
	'darwin-x64': ['darwin', 'x64'],
	'linux-x64-gnu': ['linux', 'x64'],
	'linux-arm64-gnu': ['linux', 'arm64'],
	'win32-x64-msvc': ['win32', 'x64'],
}

function currentTriple() {
	for (const [triple, [os, arch]] of Object.entries(TRIPLE)) {
		if (os === process.platform && arch === process.arch) return triple
	}
	return undefined
}

/** Whether `path` exists and can be executed (existence is enough on Windows). */
export function isExecutable(path) {
	if (IS_WINDOWS) return existsSync(path)
	try {
		accessSync(path, constants.X_OK)
		return true
	} catch {
		return false
	}
}

/**
 * Make a worker binary executable on POSIX. Existing permissions are kept when
 * the file is already executable; chmod failures (read-only installs, Nix,
 * pnpm-store) are reported as false instead of throwing.
 */
function makeExecutable(path, chmod = chmodSync) {
	if (IS_WINDOWS) return existsSync(path)
	if (isExecutable(path)) return true
	try {
		chmod(path, 0o755)
	} catch {
		return false
	}
	return isExecutable(path)
}

/** Absolute path of the prebuilt binary inside its installed optionalDependency. */
export function optionalDependencyBinary() {
	const triple = currentTriple()
	if (triple === undefined) return undefined
	const spec = `${WORKER_SCOPE}/gigaam-worker-${triple}/package.json`
	try {
		const manifest = require.resolve(spec)
		const candidate = join(dirname(manifest), BIN)
		return existsSync(candidate) ? candidate : undefined
	} catch {
		return undefined
	}
}

/**
 * Prebuilt worker from the platform optionalDependency when installed and
 * usable; POSIX binaries published before 0.8.0 may lack +x, so self-heal.
 */
export function workerPackageBinary() {
	const candidate = optionalDependencyBinary()
	if (candidate === undefined) return undefined
	if (IS_WINDOWS) return candidate
	return makeExecutable(candidate) ? candidate : undefined
}

/**
 * @param {string} engineRoot provider engine directory (holds `bin/`)
 * @param {string|null} explicitWorkerPath config `workerPath`, when the user set one
 * @param {{optionalDependencyBinary?: () => string|undefined, chmodSync?: Function}} [deps] test seams
 * @returns {string} best available binary path (may not be usable; caller reports it)
 */
export function resolveWorkerBinary(engineRoot, explicitWorkerPath, deps = {}) {
	const lookupOptional = typeof deps.optionalDependencyBinary === 'function'
		? deps.optionalDependencyBinary
		: optionalDependencyBinary
	const chmod = typeof deps.chmodSync === 'function' ? deps.chmodSync : chmodSync
	const candidates = []
	if (typeof explicitWorkerPath === 'string' && explicitWorkerPath !== '') {
		candidates.push({ path: explicitWorkerPath, explicit: true })
	}
	candidates.push({ path: join(engineRoot, 'bin', BIN), explicit: false })
	const optional = lookupOptional()
	if (typeof optional === 'string' && optional !== '') {
		candidates.push({ path: optional, explicit: false })
	}
	for (const candidate of candidates) {
		if (!existsSync(candidate.path)) continue
		if (candidate.explicit) return candidate.path
		if (IS_WINDOWS) return candidate.path
		if (makeExecutable(candidate.path, chmod)) return candidate.path
	}
	return candidates[0].path
}
