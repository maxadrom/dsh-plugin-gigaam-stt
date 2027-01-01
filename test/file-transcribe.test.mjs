import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { transcribeFile } from '../lib/file-transcribe.mjs'

function makeFake(config) {
	const dir = mkdtempSync(join(tmpdir(), 'gigaam-fake-'))
	const path = join(dir, 'fake-worker.mjs')
	writeFileSync(path, `#!/usr/bin/env node
const CONFIG = ${JSON.stringify(config)};
let started = false;
let cancelled = false;
const timers = [];
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const schedule = (fn, ms) => { const timer = setTimeout(fn, ms); timers.push(timer); };
const ready = () => {
	process.stdout.write(JSON.stringify({ type: 'ready' }) + '\\n');
};
if (CONFIG.readyDelay) schedule(ready, CONFIG.readyDelay); else ready();
let buffer = '';
process.stdin.on('data', chunk => {
	buffer += chunk;
	while (true) {
		const newline = buffer.indexOf('\\n');
		if (newline < 0) break;
		const line = buffer.slice(0, newline).trim();
		buffer = buffer.slice(newline + 1);
		if (line === '') continue;
		let message;
		try { message = JSON.parse(line); } catch { continue; }
		if (message.type === 'cancel') {
			if (cancelled) continue;
			cancelled = true;
			for (const timer of timers) clearTimeout(timer);
			if (CONFIG.resultOnCancel) {
				send({ id: message.id, type: 'result', audioSeconds: CONFIG.audioSeconds, paragraphs: 1, chars: 1, inferenceSeconds: 0.01 });
				setTimeout(() => process.exit(0), 5);
				continue;
			}
			send({ id: message.id, type: 'cancelled' });
			setTimeout(() => process.exit(0), 5);
			continue;
		}
		if (started) continue;
		started = true;
		if (CONFIG.error) {
			send({ id: message.id, type: 'error', code: CONFIG.error.code, message: CONFIG.error.message });
			setTimeout(() => process.exit(1), 5);
			continue;
		}
		send({ id: message.id, type: 'start', audioSeconds: CONFIG.audioSeconds });
		schedule(() => send({ id: message.id, type: 'progress', phase: 'transcribe', doneMs: 100, totalMs: CONFIG.audioSeconds * 1000, percent: 1 }), CONFIG.progressDelay ?? 5);
		let index = 0;
		const segments = CONFIG.segments;
		const tick = () => {
			if (cancelled) return;
			if (index < segments.length) {
				const segment = segments[index];
				const number = index + 1;
				index += 1;
				send({
					id: message.id,
					type: 'segment',
					startMs: segment.startMs ?? number * 1000,
					endMs: segment.endMs ?? number * 1000 + 500,
					text: segment.text,
				});
				schedule(tick, CONFIG.segmentDelay ?? 5);
				return;
			}
			schedule(() => {
				if (cancelled) return;
				send({
					id: message.id,
					type: 'result',
					audioSeconds: CONFIG.audioSeconds,
					paragraphs: segments.length,
					chars: segments.reduce((sum, item) => sum + item.text.length, 0),
					inferenceSeconds: 0.01,
				});
				setTimeout(() => process.exit(0), 5);
			}, CONFIG.finishDelay ?? 5);
		};
		schedule(tick, CONFIG.startDelay ?? 5);
	}
});
`)
	chmodSync(path, 0o755)
	const workspace = join(dir, 'ws')
	mkdirSync(workspace, { recursive: true })
	writeFileSync(join(dir, 'placeholder'), 'x')
	return { dir, workspace, workerPath: path, audio: join(dir, 'audio.m4a') }
}

function makeUnsupportedWorker() {
	const dir = mkdtempSync(join(tmpdir(), 'gigaam-old-worker-'))
	const path = join(dir, 'old-worker.mjs')
	writeFileSync(path, `#!/usr/bin/env node
process.stderr.write('[gigaam] неизвестный аргумент --file-worker\\n')
process.exit(2)
`)
	chmodSync(path, 0o755)
	return path
}

function setup(config) {
	const fake = makeFake({
		audioSeconds: 10,
		segments: [{ text: 'Первая фраза.' }, { text: 'Вторая фраза.' }],
		...config,
	})
	writeFileSync(fake.audio, 'fake audio')
	// create workspace after makeFake; mkdir not needed until writer runs, but settings tests resolve paths
	return {
		...fake,
		config: {
			workerPath: fake.workerPath,
			modelDir: fake.dir,
			modelPath: join(fake.dir, 'missing.gguf'),
			backend: 'cpu',
			windowMs: 24_000,
			startupTimeoutMs: 5_000,
			fileStallTimeoutMs: 5_000,
			maxLogBytes: 4096,
			engineRoot: fake.dir,
		},
		settings: { inlineMaxSeconds: 300, outputDir: '', timestamps: false },
	}
}

function tempFiles(dir) {
	const out = []
	const walk = current => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const full = join(current, entry.name)
			if (entry.isDirectory()) walk(full)
			else if (entry.name.endsWith('.tmp')) out.push(full)
		}
	}
	walk(dir)
	return out
}

test('short recording returns inline text', async () => {
	const { config, settings, audio, workspace } = setup({ audioSeconds: 10 })
	const result = await transcribeFile({ config, settings, file: audio, mode: 'auto', workspaceDir: workspace })
	assert.equal(result.mode, 'inline')
	assert.equal(result.text, 'Первая фраза.\n\nВторая фраза.')
	assert.equal(result.reason, 'duration')
	assert.equal('path' in result, false)
})

test('threshold uses audio duration, not runtime', async () => {
	const short = setup({ audioSeconds: 10, startDelay: 80, segmentDelay: 40 })
	const shortResult = await transcribeFile({ config: short.config, settings: short.settings, file: short.audio, workspaceDir: short.workspace })
	assert.equal(shortResult.mode, 'inline')
	const long = setup({ audioSeconds: 301 })
	const longResult = await transcribeFile({ config: long.config, settings: long.settings, file: long.audio, workspaceDir: long.workspace })
	assert.equal(longResult.mode, 'file')
	assert.equal(longResult.reason, 'duration')
	assert.equal(longResult.path.endsWith('audio.md'), true)
	assert.equal(readFileSync(longResult.path, 'utf8').includes('Первая фраза.'), true)
	assert.equal('text' in longResult, false)
})

test('threshold 0 always saves a file; explicit overrides win', async () => {
	const { config, settings, audio, workspace } = setup({ audioSeconds: 2 })
	const file = await transcribeFile({ config, settings: { ...settings, inlineMaxSeconds: 0 }, file: audio, workspaceDir: workspace })
	assert.equal(file.mode, 'file')
	const inline = await transcribeFile({ config, settings: { ...settings, inlineMaxSeconds: 0 }, file: audio, mode: 'inline', workspaceDir: workspace })
	assert.equal(inline.mode, 'inline')
	assert.equal(inline.reason, 'override')
	const fileOverride = await transcribeFile({ config, settings, file: audio, mode: 'file', workspaceDir: workspace })
	assert.equal(fileOverride.mode, 'file')
	assert.equal(fileOverride.reason, 'override')
})

test('timestamps apply only to files, not inline text', async () => {
	const { config, audio, workspace } = setup({ audioSeconds: 2, segments: [{ startMs: 61_000, text: 'Текст.' }] })
	const timestamps = { inlineMaxSeconds: 300, outputDir: '', timestamps: true }
	const inline = await transcribeFile({ config, settings: timestamps, file: audio, mode: 'inline', workspaceDir: workspace })
	assert.equal(inline.text, 'Текст.')
	const file = await transcribeFile({ config, settings: { ...timestamps, inlineMaxSeconds: 0 }, file: audio, workspaceDir: workspace })
	assert.ok(readFileSync(file.path, 'utf8').startsWith('[00:01:01] Текст.'))
	assert.equal(file.timestamps, true)
})

test('output dir setting overrides workspace; unique suffix avoids overwriting', async () => {
	const { config, settings, audio, workspace, dir } = setup({ audioSeconds: 400 })
	const notes = join(dir, 'notes')
	const first = await transcribeFile({ config, settings: { ...settings, outputDir: notes }, file: audio, workspaceDir: workspace })
	assert.equal(first.path, join(notes, 'audio.md'))
	const second = await transcribeFile({ config, settings: { ...settings, outputDir: notes }, file: audio, workspaceDir: workspace })
	assert.equal(second.path, join(notes, 'audio (2).md'))
	assert.equal(readFileSync(first.path, 'utf8').includes('Вторая фраза.'), true)
})

test('inline cap spills accumulated text to a file', async () => {
	const { config, settings, audio, workspace } = setup({ audioSeconds: 5 })
	const result = await transcribeFile({
		config, settings, file: audio, mode: 'inline', workspaceDir: workspace,
		spillOnLimit: true, maxInlineChars: 15,
	})
	assert.equal(result.mode, 'file')
	assert.equal(result.reason, 'too-long')
	assert.equal('text' in result, false)
	const text = readFileSync(result.path, 'utf8')
	assert.ok(text.includes('Первая фраза.'))
	assert.ok(text.includes('Вторая фраза.'))
	assert.equal(tempFiles(workspace).length, 0)
})

test('explicit inline without spill keeps full text (CLI mode)', async () => {
	const { config, settings, audio, workspace } = setup({ audioSeconds: 5 })
	const result = await transcribeFile({
		config, settings, file: audio, mode: 'inline', workspaceDir: workspace,
		spillOnLimit: false, maxInlineChars: 5,
	})
	assert.equal(result.mode, 'inline')
	assert.ok(result.text.length > 5)
})

test('preview is bounded and has no full transcript in file mode', async () => {
	const { config, settings, audio, workspace } = setup({
		audioSeconds: 400,
		segments: [{ text: 'очень длинный текст '.repeat(200) }],
	})
	const result = await transcribeFile({ config, settings, file: audio, workspaceDir: workspace, previewChars: 80 })
	assert.equal(result.mode, 'file')
	assert.ok(result.preview.length <= 81)
	assert.equal('text' in result, false)
})

test('explicit out path is overwritten atomically', async () => {
	const { config, settings, audio, workspace } = setup({ audioSeconds: 400 })
	const out = join(workspace, 'custom.md')
	writeFileSync(out, 'old')
	const result = await transcribeFile({ config, settings, file: audio, mode: 'file', outPath: out, workspaceDir: workspace })
	assert.equal(result.path, out)
	assert.ok(readFileSync(out, 'utf8').includes('Первая фраза.'))
})

test('missing file and output-equals-input are rejected before spawn', async () => {
	const { config, settings, audio, workspace, dir } = setup({ audioSeconds: 10 })
	await assert.rejects(
		transcribeFile({ config, settings, file: join(dir, 'nope.m4a'), workspaceDir: workspace }),
		/файл не найден/,
	)
	await assert.rejects(
		transcribeFile({ config, settings, file: audio, mode: 'file', outPath: audio, workspaceDir: workspace }),
		/поверх исходного/,
	)
})

test('worker error frame removes temporary file and propagates code', async () => {
	const { config, settings, audio, workspace } = setup({
		audioSeconds: 400,
		error: { code: 'unsupported-format', message: 'формат не поддерживается' },
	})
	await assert.rejects(
		transcribeFile({ config, settings, file: audio, workspaceDir: workspace }),
		error => error.code === 'unsupported-format' && /не поддерживается/.test(error.message),
	)
	assert.equal(tempFiles(workspace).length, 0)
})

test('a recording without recognized speech returns no-speech text and creates no file', async () => {
	const { config, settings, audio, workspace } = setup({ audioSeconds: 400, segments: [] })
	const result = await transcribeFile({ config, settings, file: audio, workspaceDir: workspace })
	assert.equal(result.mode, 'inline')
	assert.equal(result.text, '')
	assert.equal(result.reason, 'no-speech')
	assert.equal(existsSync(join(workspace, 'audio.md')), false)
	assert.equal(tempFiles(workspace).length, 0)
})

test('explicit --out with no speech leaves the destination untouched', async () => {
	const { config, settings, audio, workspace } = setup({ audioSeconds: 400, segments: [] })
	const out = join(workspace, 'custom.md')
	writeFileSync(out, 'old')
	const result = await transcribeFile({ config, settings, file: audio, mode: 'file', outPath: out, workspaceDir: workspace })
	assert.equal(result.mode, 'inline')
	assert.equal(result.reason, 'no-speech')
	assert.equal(readFileSync(out, 'utf8'), 'old')
	assert.equal(tempFiles(workspace).length, 0)
})

test('abort sends cancel, rejects with AbortError and cleans temp files', async () => {
	const { config, settings, audio, workspace } = setup({
		audioSeconds: 400,
		segments: [{ text: 'раз ' }, { text: 'два ' }, { text: 'три ' }],
		segmentDelay: 300,
	})
	const controller = new AbortController()
	const promise = transcribeFile({ config, settings, file: audio, mode: 'file', workspaceDir: workspace, signal: controller.signal })
	setTimeout(() => controller.abort(), 80)
	await assert.rejects(promise, error => error.name === 'AbortError')
	assert.equal(tempFiles(workspace).length, 0)
	assert.equal(existsSync(join(workspace, 'audio.md')), false)
})

test('abort rejects even when a result frame arrives after cancellation', async () => {
	const { config, settings, audio, workspace } = setup({
		audioSeconds: 10,
		segments: [],
		finishDelay: 5000,
		resultOnCancel: true,
	})
	const controller = new AbortController()
	const promise = transcribeFile({ config, settings, file: audio, mode: 'inline', workspaceDir: workspace, signal: controller.signal })
	setTimeout(() => controller.abort(), 80)
	await assert.rejects(promise, error => error.name === 'AbortError')
})

test('abort before worker ready rejects promptly', async () => {
	const { config, settings, audio, workspace } = setup({ audioSeconds: 10, readyDelay: 2000 })
	const controller = new AbortController()
	const promise = transcribeFile({ config, settings, file: audio, workspaceDir: workspace, signal: controller.signal })
	setTimeout(() => controller.abort(), 30)
	const startedAt = Date.now()
	await assert.rejects(promise, error => error.name === 'AbortError')
	assert.ok(Date.now() - startedAt < 1500)
})

test('unsupported engine/bin worker falls back to the worker package binary', async () => {
	const fake = setup({ audioSeconds: 10 })
	const oldWorker = makeUnsupportedWorker()
	const config = { ...fake.config, workerPath: oldWorker, workerPackagePath: fake.workerPath }
	const result = await transcribeFile({
		config, settings: fake.settings, file: fake.audio, mode: 'auto', workspaceDir: fake.workspace,
	})
	assert.equal(result.mode, 'inline')
	assert.equal(result.text, 'Первая фраза.\n\nВторая фраза.')
})

test('explicit workerPath is not replaced when it lacks --file-worker', async () => {
	const fake = setup({ audioSeconds: 10 })
	const oldWorker = makeUnsupportedWorker()
	const config = {
		...fake.config,
		workerPath: oldWorker,
		workerPathExplicit: true,
		workerPackagePath: fake.workerPath,
	}
	await assert.rejects(
		transcribeFile({ config, settings: fake.settings, file: fake.audio, workspaceDir: fake.workspace }),
		/не поддерживает файловый режим/,
	)
})

test('unsupported worker without a package binary keeps the clear error', async () => {
	const fake = setup({ audioSeconds: 10 })
	const oldWorker = makeUnsupportedWorker()
	const config = { ...fake.config, workerPath: oldWorker, workerPackagePath: '' }
	await assert.rejects(
		transcribeFile({ config, settings: fake.settings, file: fake.audio, workspaceDir: fake.workspace }),
		/не поддерживает файловый режим/,
	)
})

test('comments in fake worker compile and workspace is writable', async () => {
	const { config, settings, audio, workspace } = setup({ audioSeconds: 400 })
	await transcribeFile({ config, settings, file: audio, workspaceDir: workspace })
	assert.ok(statSync(workspace).isDirectory())
})
