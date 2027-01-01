#!/usr/bin/env node
/**
 * Pre-publish consistency check for the plugin and its worker packages.
 *
 *   node scripts/check-release.mjs [--tag v0.8.1]
 *
 * Validates, relative to this repository:
 * - the main package version equals every worker package version
 *   (`worker/<triple>/package.json`);
 * - the main manifest references each worker package in `optionalDependencies`
 *   at that same version (and no stale worker references remain);
 * - with `--tag`, the tag equals `v<main version>`.
 *
 * Dependency-free on purpose: it runs in the release workflow before the first
 * `npm publish` and in the manual main-package publish, failing the job with
 * one line per problem. The reusable logic lives in `checkRelease()`.
 */

import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Check the release manifests.
 * @param {object} input
 * @param {object} input.main - parsed main `package.json`.
 * @param {Record<string, object>} input.workers - parsed worker manifests keyed by package directory.
 * @param {string | undefined} input.tag - the release tag when publishing by one, e.g. `v0.8.1`.
 * @returns {string[]} one human-readable problem per inconsistency; empty means consistent.
 */
export function checkRelease({ main, workers, tag }) {
	const problems = []
	if (typeof main?.version !== 'string') problems.push('основной манифест: нет поля version')
	if (main?.version !== undefined) {
		for (const [dir, manifest] of Object.entries(workers)) {
			if (manifest?.version !== main.version) {
				problems.push(`worker/${dir}: версия ${manifest?.version} не равна версии основного пакета ${main.version}`)
			}
		}
	}
	const optional = main?.optionalDependencies ?? {}
	const referenced = Object.entries(optional).filter(([name]) => name.includes('gigaam-worker-'))
	for (const [name, version] of referenced) {
		const dir = Object.entries(workers).find(([, manifest]) => manifest?.name === name)
		if (dir === undefined) {
			problems.push(`основной манифест: optionalDependencies ссылается на ${name}, но worker-манифеста с таким именем нет`)
			continue
		}
		if (version !== workers[dir[0]]?.version) {
			problems.push(
				`основной манифест: ${name} указан с версией ${version}, worker/${dir[0]} имеет ${workers[dir[0]]?.version}`,
			)
		}
	}
	for (const [dir, manifest] of Object.entries(workers)) {
		const [, version] = Object.entries(optional).find(([name]) => name === manifest?.name) ?? []
		if (version === undefined) {
			problems.push(`основной манифест: нет ссылки на ${manifest?.name ?? `worker/${dir}`} в optionalDependencies`)
		}
	}
	if (tag !== undefined) {
		if (typeof main?.version === 'string' && tag !== `v${main.version}`) {
			problems.push(`тег ${tag} не совпадает с версией основного пакета ${main.version} (ожидался v${main.version})`)
		}
	}
	return problems
}

/** Load the real manifests from the repository checkout. */
function loadState(root) {
	const main = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
	const workers = {}
	for (const dir of readdirSync(join(root, 'worker'))) {
		workers[dir] = JSON.parse(readFileSync(join(root, 'worker', dir, 'package.json'), 'utf8'))
	}
	return { main, workers }
}

/** Whether this module is the entry point (imports must stay side-effect free). */
function isDirectRun() {
	const entry = process.argv[1]
	if (typeof entry !== 'string' || entry === '') return false
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
	} catch {
		return false
	}
}

if (isDirectRun()) {
	const tagIndex = process.argv.indexOf('--tag')
	const tag = tagIndex >= 0 ? process.argv[tagIndex + 1] : undefined
	const root = fileURLToPath(new URL('..', import.meta.url))
	const { main, workers } = loadState(root)
	const problems = checkRelease({ main, workers, tag })
	for (const problem of problems) console.error(`check-release: ${problem}`)
	if (problems.length > 0) process.exit(1)
	console.log(`check-release: ок — ${main.name} ${main.version}${tag === undefined ? '' : `, тег ${tag}`}`)
}
