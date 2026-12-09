/**
 * Resolve the platform GigaAM worker binary.
 *
 * Order: an explicit `workerPath` → the engine's `bin/` (manual/dev installs)
 * → the prebuilt binary shipped in the matching optionalDependency
 * (`@maxadrom/gigaam-worker-<triple>`). The first candidate is returned even
 * when nothing exists, so the caller can report a precise, actionable error.
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
/**
 * npm scope of the prebuilt worker packages. Change to your own scope when you
 * publish under a different one (also update `optionalDependencies` and the
 * `worker/` package manifests).
 */
const WORKER_SCOPE = '@maxadrom'
const BIN = process.platform === 'win32' ? 'gigaam-worker.exe' : 'gigaam-worker'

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

/** Absolute path of the prebuilt binary inside its installed optionalDependency. */
function optionalDependencyBinary() {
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
 * @param {string} engineRoot provider engine directory (holds `bin/`)
 * @param {string|null} explicitWorkerPath config `workerPath`, when the user set one
 * @returns {string} best available binary path (may not exist; caller reports it)
 */
export function resolveWorkerBinary(engineRoot, explicitWorkerPath) {
	const candidates = []
	if (typeof explicitWorkerPath === 'string' && explicitWorkerPath !== '') {
		candidates.push(explicitWorkerPath)
	}
	candidates.push(join(engineRoot, 'bin', BIN))
	const optional = optionalDependencyBinary()
	if (optional !== undefined) candidates.push(optional)
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate
	}
	return candidates[0]
}
