import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'

import {
	loadSettings, saveSettings, validateSettingsPatch, normalizeSettings,
	resolveOutputDir, settingsPath, DEFAULT_VOICE_NOTES,
} from '../lib/settings.mjs'
import { formatTimestamp, previewOf, resolveMarkdownPath } from '../lib/file-transcribe.mjs'

test('settings defaults and validation', () => {
	const dir = mkdtempSync(join(tmpdir(), 'gigaam-settings-'))
	assert.deepEqual(loadSettings(dir), { ...DEFAULT_VOICE_NOTES })
	assert.throws(() => validateSettingsPatch({ inlineMaxSeconds: -1 }))
	assert.throws(() => validateSettingsPatch({ timestamps: 'yes' }))
	assert.throws(() => validateSettingsPatch({ outputDir: 5 }))
	const saved = saveSettings(dir, { inlineMaxSeconds: 0, outputDir: '~/notes', timestamps: true })
	assert.deepEqual(saved, { inlineMaxSeconds: 0, outputDir: '~/notes', timestamps: true })
	assert.equal(loadSettings(dir).timestamps, true)
	assert.equal(saved.inlineMaxSeconds, 0)
	assert.ok(existsSync(settingsPath(dir)))
})

test('settings corrupt file falls back to defaults', () => {
	const dir = mkdtempSync(join(tmpdir(), 'gigaam-settings-'))
	writeFileSync(settingsPath(dir), '{not json')
	assert.deepEqual(loadSettings(dir), { ...DEFAULT_VOICE_NOTES })
})

test('output dir resolution: workspace, absolute, tilde', () => {
	const workspace = mkdtempSync(join(tmpdir(), 'gigaam-ws-'))
	assert.equal(resolveOutputDir('', workspace), workspace)
	assert.equal(resolveOutputDir('  ', workspace), workspace)
	assert.equal(resolveOutputDir(join(workspace, 'out'), workspace), join(workspace, 'out'))
	assert.equal(resolveOutputDir('~/voice', workspace), join(homedir(), 'voice'))
})

test('timestamp and preview helpers', () => {
	assert.equal(formatTimestamp(0), '[00:00:00]')
	assert.equal(formatTimestamp(3_661_000), '[01:01:01]')
	assert.equal(previewOf('short', 10), 'short')
	const long = 'word '.repeat(300).trim()
	const preview = previewOf(long, 50)
	assert.ok(preview.length <= 51)
	assert.ok(preview.endsWith('…'))
})

test('markdown path defaults to workspace and avoids overwrite', () => {
	const workspace = mkdtempSync(join(tmpdir(), 'gigaam-ws-'))
	const audio = join(workspace, 'audio.m4a')
	writeFileSync(audio, 'x')
	const first = resolveMarkdownPath({ file: audio, settings: { outputDir: '' }, workspaceDir: workspace })
	assert.equal(first.path, join(workspace, 'audio.md'))
	writeFileSync(first.path, 'old')
	const second = resolveMarkdownPath({ file: audio, settings: { outputDir: '' }, workspaceDir: workspace })
	assert.equal(second.path, join(workspace, 'audio (2).md'))
	const configured = resolveMarkdownPath({ file: audio, settings: { outputDir: join(workspace, 'notes') }, workspaceDir: workspace })
	assert.equal(configured.path, join(workspace, 'notes', 'audio.md'))
})

test('normalizeSettings ignores wrong types', () => {
	const out = normalizeSettings({ inlineMaxSeconds: 'bad', timestamps: 1, outputDir: 7 })
	assert.deepEqual(out, { ...DEFAULT_VOICE_NOTES })
})
