/**
 * Voice-notes settings shared by the DSH host, the transcribe_audio tool and
 * the gigaam-ctl CLI. Stored as JSON under the engine root; imports only node:
 * builtins.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

export const SETTINGS_FILE = 'voice-notes.json'

export const DEFAULT_VOICE_NOTES = Object.freeze({
	inlineMaxSeconds: 300,
	outputDir: '',
	timestamps: false,
})

const MAX_SECONDS = 365 * 24 * 60 * 60
const cache = new Map()

export function settingsPath(engineRoot) {
	return join(engineRoot, SETTINGS_FILE)
}

function normalizeSeconds(value, fallback = DEFAULT_VOICE_NOTES.inlineMaxSeconds) {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback
	return Math.min(MAX_SECONDS, Math.floor(value))
}

export function normalizeSettings(raw, base = DEFAULT_VOICE_NOTES) {
	const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
	const outputDir = typeof source.outputDir === 'string' ? source.outputDir.trim() : base.outputDir
	return {
		inlineMaxSeconds: normalizeSeconds(
			source.inlineMaxSeconds,
			normalizeSeconds(base.inlineMaxSeconds),
		),
		outputDir: outputDir === '' || outputDir === '~'
			? (outputDir === '~' ? '~' : '')
			: outputDir,
		timestamps: typeof source.timestamps === 'boolean' ? source.timestamps : base.timestamps === true,
	}
}

/** Validate a partial update: wrong types are rejected, unknown keys ignored. */
export function validateSettingsPatch(patch) {
	if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
		throw new Error('настройки должны быть JSON-объектом')
	}
	const out = {}
	if ('inlineMaxSeconds' in patch) {
		const value = patch.inlineMaxSeconds
		if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_SECONDS) {
			throw new Error('inlineMaxSeconds: нужно число от 0 до 31536000')
		}
		out.inlineMaxSeconds = Math.floor(value)
	}
	if ('outputDir' in patch) {
		if (typeof patch.outputDir !== 'string') throw new Error('outputDir: нужна строка')
		const value = patch.outputDir.trim()
		if (value.length > 4096) throw new Error('outputDir: слишком длинный путь')
		if (value.includes('\0')) throw new Error('outputDir: недопустимый символ')
		out.outputDir = value
	}
	if ('timestamps' in patch) {
		if (typeof patch.timestamps !== 'boolean') throw new Error('timestamps: нужно true или false')
		out.timestamps = patch.timestamps
	}
	return out
}

function readCached(path) {
	try {
		const stat = statSync(path)
		const hit = cache.get(path)
		if (hit !== undefined && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
			return hit.value
		}
		const parsed = JSON.parse(readFileSync(path, 'utf8'))
		const value = normalizeSettings(parsed)
		cache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, value })
		return value
	} catch {
		return null
	}
}

export function loadSettings(engineRoot) {
	const path = settingsPath(engineRoot)
	return readCached(path) ?? { ...DEFAULT_VOICE_NOTES }
}

export function saveSettings(engineRoot, patch) {
	const clean = validateSettingsPatch(patch)
	const current = loadSettings(engineRoot)
	const next = normalizeSettings({ ...current, ...clean })
	const path = settingsPath(engineRoot)
	mkdirSync(engineRoot, { recursive: true })
	const temp = `${path}.tmp-${process.pid}-${Date.now()}`
	try {
		writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
		renameSync(temp, path)
	} catch (error) {
		try { unlinkSync(temp) } catch { /* best effort */ }
		throw error
	}
	try {
		const stat = statSync(path)
		cache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, value: next })
	} catch {
		cache.delete(path)
	}
	return next
}

/** Expand ~ and resolve an output directory; empty means the workspace/cwd. */
export function resolveOutputDir(outputDir, workspaceDir) {
	const base = typeof workspaceDir === 'string' && workspaceDir !== ''
		? workspaceDir
		: process.cwd()
	if (typeof outputDir !== 'string' || outputDir.trim() === '') return resolve(base)
	const value = outputDir.trim()
	if (value === '~') return homedir()
	if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
	return isAbsolute(value) ? resolve(value) : resolve(base, value)
}

export function settingsExist(engineRoot) {
	return existsSync(settingsPath(engineRoot))
}
