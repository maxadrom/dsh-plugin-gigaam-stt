import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTranscribeAudioTool } from '../lib/tool.mjs'
import { saveSettings, loadSettings } from '../lib/settings.mjs'

function fakeWorker(dir, audioSeconds, text = 'Привет, мир.') {
	const path = join(dir, 'worker.mjs')
	writeFileSync(path, `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'ready' }));
let buffer = '';
process.stdin.on('data', chunk => {
	buffer += chunk;
	while (true) {
		const n = buffer.indexOf('\\n');
		if (n < 0) break;
		const line = buffer.slice(0, n).trim();
		buffer = buffer.slice(n + 1);
		if (!line) continue;
		const message = JSON.parse(line);
		if (message.type === 'cancel') {
			console.log(JSON.stringify({ id: message.id, type: 'cancelled' }));
			setTimeout(() => process.exit(0), 5);
			continue;
		}
		setTimeout(() => {
			console.log(JSON.stringify({ id: message.id, type: 'start', audioSeconds: ${audioSeconds} }));
			console.log(JSON.stringify({ id: message.id, type: 'segment', startMs: 1000, endMs: 2000, text: ${JSON.stringify(text)} }));
			console.log(JSON.stringify({ id: message.id, type: 'result', audioSeconds: ${audioSeconds}, paragraphs: 1, chars: ${text.length}, inferenceSeconds: 0.01 }));
			setTimeout(() => process.exit(0), 5);
		}, 5);
	}
});
`)
	chmodSync(path, 0o755)
	return path
}

function setup(audioSeconds) {
	const dir = mkdtempSync(join(tmpdir(), 'gigaam-tool-'))
	const workspace = join(dir, 'project')
	mkdirSync(workspace, { recursive: true })
	const audio = join(dir, 'note.m4a')
	writeFileSync(audio, 'audio bytes')
	const config = {
		workerPath: fakeWorker(dir, audioSeconds),
		modelDir: dir,
		modelPath: join(dir, 'missing.gguf'),
		backend: 'cpu',
		windowMs: 24_000,
		startupTimeoutMs: 5000,
		fileStallTimeoutMs: 5000,
		maxLogBytes: 4096,
		engineRoot: dir,
	}
	return { dir, workspace, audio, config }
}

function mockCtx(workspace) {
	const calls = []
	return {
		calls,
		get(name) {
			if (name === 'workingDirectory') {
				return { async ensure(agent, signal) { calls.push({ agent, signal }); return workspace } }
			}
			return undefined
		},
	}
}

test('tool schema, description and render', () => {
	const tool = createTranscribeAudioTool({
		ctx: mockCtx('/tmp'), config: {}, preparation: undefined, getSettings: () => ({}), logger: undefined,
	})
	assert.equal(tool.name, 'transcribe_audio')
	assert.equal(tool.parameters.required[0], 'path')
	assert.deepEqual(tool.parameters.properties.mode.enum, ['auto', 'inline', 'file'])
	assert.match(tool.description, /файлом/)
	assert.match(tool.description, /текстом/)
	const inline = tool.output.render({}, { mode: 'inline', text: 'Привет', audioSeconds: 2, paragraphs: 1, chars: 6, reason: 'duration' })
	assert.deepEqual(inline, [{ type: 'text', text: 'Привет' }])
	const silence = tool.output.render({}, { mode: 'inline', text: '', audioSeconds: 3, paragraphs: 0, chars: 0, reason: 'no-speech' })
	assert.deepEqual(silence, [{ type: 'text', text: '(речь не распознана)' }])
	const file = tool.output.render({}, {
		mode: 'file', path: '/tmp/note.md', preview: 'Превью', audioSeconds: 400,
		paragraphs: 3, chars: 900, reason: 'duration', timestamps: true,
	})[0].text
	assert.match(file, /\/tmp\/note\.md/)
	assert.match(file, /Превью/)
	assert.match(file, /метки времени/)
	assert.equal(file.includes('900'), false)
})

test('tool validates args and missing file', async () => {
	const { config, audio, workspace } = setup(10)
	const tool = createTranscribeAudioTool({
		ctx: mockCtx(workspace), config, preparation: undefined,
		getSettings: () => loadSettings(config.engineRoot), logger: undefined,
	})
	await assert.rejects(tool.execute({}, {}), /нужен путь/)
	await assert.rejects(tool.execute({ path: audio, mode: 'bad' }, {}), /mode должен/)
	await assert.rejects(tool.execute({ path: join(workspace, 'nope.m4a') }, {}), /файл не найден/)
})

test('short note returns inline text; long note saves to session workspace', async () => {
	const short = setup(10)
	const shortTool = createTranscribeAudioTool({
		ctx: mockCtx(short.workspace), config: short.config, preparation: { async requireReady() {} },
		getSettings: () => loadSettings(short.config.engineRoot), logger: undefined,
	})
	const inline = await shortTool.execute({ path: short.audio }, { signal: new AbortController().signal, agent: { id: 'a' } })
	assert.equal(inline.mode, 'inline')
	assert.equal(inline.text, 'Привет, мир.')
	assert.equal('path' in inline, false)

	const long = setup(400)
	saveSettings(long.config.engineRoot, { timestamps: true })
	const ctx = mockCtx(long.workspace)
	const longTool = createTranscribeAudioTool({
		ctx, config: long.config, preparation: { async requireReady() {} },
		getSettings: () => loadSettings(long.config.engineRoot), logger: undefined,
	})
	const agent = { id: 'agent-1' }
	const file = await longTool.execute({ path: long.audio }, { signal: new AbortController().signal, agent })
	assert.equal(file.mode, 'file')
	assert.equal(file.path, join(long.workspace, 'note.md'))
	assert.equal(file.timestamps, true)
	assert.equal('text' in file, false)
	assert.equal(ctx.calls.length, 1)
	assert.equal(ctx.calls[0].agent, agent)
	assert.ok(readFileSync(file.path, 'utf8').startsWith('[00:00:01] Привет, мир.'))
})

test('relative path resolves against the session workspace', async () => {
	const { config, workspace } = setup(10)
	writeFileSync(join(workspace, 'note.m4a'), 'audio bytes')
	const tool = createTranscribeAudioTool({
		ctx: mockCtx(workspace), config, preparation: { async requireReady() {} },
		getSettings: () => loadSettings(config.engineRoot), logger: undefined,
	})
	const result = await tool.execute({ path: 'note.m4a' }, { signal: new AbortController().signal, agent: { id: 'a' } })
	assert.equal(result.mode, 'inline')
	assert.equal(result.text, 'Привет, мир.')
})

test('session cwd from header is used when no workingDirectory service is available (DSH 0.4)', async () => {
	const { config, workspace } = setup(10)
	writeFileSync(join(workspace, 'note.m4a'), 'audio bytes')
	const tool = createTranscribeAudioTool({
		ctx: { get() { return undefined } }, config, preparation: { async requireReady() {} },
		getSettings: () => loadSettings(config.engineRoot), logger: undefined,
	})
	const agent = { id: 'a', session: { header: { cwd: workspace } } }
	const result = await tool.execute({ path: 'note.m4a' }, { signal: new AbortController().signal, agent })
	assert.equal(result.mode, 'inline')
	assert.equal(result.text, 'Привет, мир.')
})

test('workingDirectory.get is used when ensure fails', async () => {
	const { config, workspace } = setup(10)
	writeFileSync(join(workspace, 'note.m4a'), 'audio bytes')
	const ctx = {
		get(name) {
			if (name === 'workingDirectory') {
				return {
					async ensure() { throw new Error('unavailable') },
					get(session) { return session === undefined ? undefined : workspace },
				}
			}
			return undefined
		},
	}
	const tool = createTranscribeAudioTool({
		ctx, config, preparation: { async requireReady() {} },
		getSettings: () => loadSettings(config.engineRoot), logger: undefined,
	})
	const agent = { id: 'a', session: { header: { cwd: '/wrong' } } }
	const result = await tool.execute({ path: 'note.m4a' }, { signal: new AbortController().signal, agent })
	assert.equal(result.mode, 'inline')
	assert.equal(result.text, 'Привет, мир.')
})

test('explicit text/file overrides and preparation failure', async () => {
	const { config, audio, workspace } = setup(400)
	const tool = createTranscribeAudioTool({
		ctx: mockCtx(workspace), config, preparation: { async requireReady() { throw new Error('модель не готова') } },
		getSettings: () => loadSettings(config.engineRoot), logger: undefined,
	})
	await assert.rejects(tool.execute({ path: audio }, {}), /модель не готова/)
	const ready = createTranscribeAudioTool({
		ctx: mockCtx(workspace), config, preparation: { async requireReady() {} },
		getSettings: () => loadSettings(config.engineRoot), logger: undefined,
	})
	const inline = await ready.execute({ path: audio, mode: 'inline' }, { agent: { id: 'a' } })
	assert.equal(inline.mode, 'inline')
	const file = await ready.execute({ path: audio, mode: 'file' }, { agent: { id: 'a' } })
	assert.equal(file.mode, 'file')
	assert.equal(file.reason, 'override')
})
