import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkRelease } from '../scripts/check-release.mjs'

/** Load the real repository manifests (the state a release publishes). */
function loadRealState() {
	const main = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
	const workers = {}
	const workerRoot = fileURLToPath(new URL('../worker/', import.meta.url))
	for (const dir of readdirSync(workerRoot)) {
		workers[dir] = JSON.parse(readFileSync(join(workerRoot, dir, 'package.json'), 'utf8'))
	}
	return { main, workers }
}

function fakeState(overrides = {}) {
	const main = {
		name: 'dsh-plugin-gigaam-stt',
		version: '0.8.1',
		optionalDependencies: {
			'@maxadrom/gigaam-worker-darwin-arm64': '0.8.1',
			'@maxadrom/gigaam-worker-darwin-x64': '0.8.1',
			'@maxadrom/gigaam-worker-linux-x64-gnu': '0.8.1',
			'@maxadrom/gigaam-worker-linux-arm64-gnu': '0.8.1',
			'@maxadrom/gigaam-worker-win32-x64-msvc': '0.8.1',
		},
		...overrides.main,
	}
	const workers = Object.fromEntries(
		['darwin-arm64', 'darwin-x64', 'linux-x64-gnu', 'linux-arm64-gnu', 'win32-x64-msvc'].map(triple => [
			triple,
			{ name: `@maxadrom/gigaam-worker-${triple}`, version: '0.8.1', ...overrides.workers?.[triple] },
		]),
	)
	return { main, workers }
}

test('the current repository state passes the release check, with and without a tag', () => {
	const { main, workers } = loadRealState()
	assert.deepEqual(checkRelease({ main, workers }), [])
	assert.deepEqual(checkRelease({ main, workers, tag: `v${main.version}` }), [])
})

test('a tag that differs from the main version is rejected', () => {
	const { main, workers } = fakeState()
	const problems = checkRelease({ main, workers, tag: 'v0.9.0' })
	assert.equal(problems.length, 1)
	assert.match(problems[0], /тег v0\.9\.0/)
	assert.deepEqual(checkRelease({ main, workers, tag: `v${main.version}` }), [])
})

test('a desynchronized worker version is rejected', () => {
	const { main, workers } = fakeState({ workers: { 'linux-x64-gnu': { version: '0.7.0' } } })
	const problems = checkRelease({ main, workers })
	// The manifest mismatch and the stale optionalDependencies reference both fire.
	assert.equal(problems.length, 2)
	assert.match(problems.join('\n'), /worker\/linux-x64-gnu/)
	assert.match(problems.join('\n'), /указан с версией 0\.8\.1, worker\/linux-x64-gnu имеет 0\.7\.0/)
})

test('a stale or version-mismatched optionalDependencies reference is rejected', () => {
	const stale = fakeState({ main: { optionalDependencies: {} } })
	const staleProblems = checkRelease(stale)
	assert.equal(staleProblems.length, 5, `expected one per worker: ${JSON.stringify(staleProblems)}`)
	assert.match(staleProblems[0], /нет ссылки/)

	const mismatched = fakeState({ main: { optionalDependencies: { '@maxadrom/gigaam-worker-darwin-arm64': '0.7.0' } } })
	const mismatchProblems = checkRelease(mismatched)
	// The version mismatch plus a missing reference for each of the other four workers.
	assert.equal(mismatchProblems.length, 5)
	assert.match(mismatchProblems.join('\n'), /указан с версией 0\.7\.0/)

	const staleRef = fakeState({
		main: {
			optionalDependencies: {
				'@maxadrom/gigaam-worker-darwin-arm64': '0.8.1',
				'@maxadrom/gigaam-worker-darwin-x64': '0.8.1',
				'@maxadrom/gigaam-worker-linux-x64-gnu': '0.8.1',
				'@maxadrom/gigaam-worker-linux-arm64-gnu': '0.8.1',
				'@maxadrom/gigaam-worker-win32-x64-msvc': '0.8.1',
				'@maxadrom/gigaam-worker-retired-triple': '0.8.1',
			},
		},
	})
	const staleRefProblems = checkRelease(staleRef)
	assert.equal(staleRefProblems.length, 1)
	assert.match(staleRefProblems[0], /retired-triple/)
})

test('the CLI passes on the current checkout and fails on a mismatch', () => {
	const script = fileURLToPath(new URL('../scripts/check-release.mjs', import.meta.url))
	const ok = spawnSync(process.execPath, [script], { encoding: 'utf8' })
	assert.equal(ok.status, 0, ok.stderr)
	assert.match(ok.stdout, /ок — dsh-plugin-gigaam-stt/)

	const bad = spawnSync(process.execPath, [script, '--tag', 'v0.9.0'], { encoding: 'utf8' })
	assert.equal(bad.status, 1)
	assert.match(bad.stderr, /тег v0\.9\.0/)
})
