/**
 * Whether the module with `moduleUrl` is the process entry point. `npm`/`npx`
 * run bin scripts through a symlink, so the comparison happens on real paths.
 * Modules that double as a CLI and a library guard their command execution
 * with this, so importing them prints nothing and never exits.
 */

import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** @param {string} moduleUrl - the caller's own `import.meta.url`. */
export function isDirectRun(moduleUrl) {
	const entry = process.argv[1]
	if (typeof entry !== 'string' || entry === '') return false
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl))
	} catch {
		return false
	}
}
