import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLI = new URL('../lib/control.mjs', import.meta.url).pathname

function fakeWorker(dir, audioSeconds = 400, text = 'Привет из CLI.') {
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
		if (message.type === 'cancel') { console.log(JSON.stringify({ id: message.id, type: 'cancelled' })); setTimeout(() => process.exit(0), 5); continue; }
		setTimeout(() => {
			console.log(JSON.stringify({ id: message.id, type: 'start', audioSeconds: ${audioSeconds} }));
			console.log(JSON.stringify({ id: message.id, type: 'segment', startMs: 61000, endMs: 62000, text: ${JSON.stringify(text)} }));
			console.log(JSON.stringify({ id: message.id, type: 'result', audioSeconds: ${audioSeconds}, paragraphs: 1, chars: ${text.length}, inferenceSeconds: 0.01 }));
			setTimeout(() => process.exit(0), 5);
		}, 5);
	}
});
`)
	chmodSync(path, 0o755)
	return path
}

function setup(audioSeconds = 400) {
	const dir = mkdtempSync(join(tmpdir(), 'gigaam-cli-'))
	const workspace = join(dir, 'project')
	const engineRoot = join(dir, 'engine')
	mkdirSync(workspace, { recursive: true })
	mkdirSync(engineRoot, { recursive: true })
	writeFileSync(join(dir, 'stub'), 'x')
	const audio = join(dir, 'memo.m4a')
	writeFileSync(audio, 'audio')
	const worker = fakeWorker(dir, audioSeconds)
	return { dir, workspace, engineRoot, audio, worker }
}

function run(args, cwd, engineRoot) {
	return spawnSync(process.execPath, [CLI, ...args, '--engine-root', engineRoot], {
		cwd,
		encoding: 'utf8',
		timeout: 15000,
	})
}

test('CLI inline prints text and ignores timestamps', () => {
	const { workspace, engineRoot, audio, worker } = setup()
	const result = run(['transcribe', audio, '--mode', 'inline', '--worker', worker], workspace, engineRoot)
	assert.equal(result.status, 0, result.stderr)
	assert.equal(result.stdout.trim(), 'Привет из CLI.')
})

test('CLI auto uses threshold from settings and saves md to cwd', () => {
	const { workspace, engineRoot, audio, worker } = setup(400)
	writeFileSync(join(engineRoot, 'voice-notes.json'), JSON.stringify({ inlineMaxSeconds: 300, outputDir: '', timestamps: true }))
	const result = run(['transcribe', audio, '--worker', worker], workspace, engineRoot)
	assert.equal(result.status, 0, result.stderr)
	const path = result.stdout.trim()
	assert.equal(path, join(realpathSync(workspace), 'memo.md'))
	assert.ok(readFileSync(path, 'utf8').startsWith('[00:01:01] Привет из CLI.'))
})

test('CLI --out forces file mode and overwrites explicit destination', () => {
	const { dir, workspace, engineRoot, audio, worker } = setup(5)
	const out = join(dir, 'custom.md')
	writeFileSync(out, 'old')
	const result = run(['transcribe', audio, '--out', out, '--worker', worker], workspace, engineRoot)
	assert.equal(result.status, 0, result.stderr)
	assert.equal(result.stdout.trim(), out)
	assert.ok(readFileSync(out, 'utf8').includes('Привет из CLI.'))
})

test('CLI report shows worker executability and worker-package candidate', () => {
	const { workspace, engineRoot } = setup()
	const binDir = join(engineRoot, 'bin')
	mkdirSync(binDir, { recursive: true })
	const binary = join(binDir, process.platform === 'win32' ? 'gigaam-worker.exe' : 'gigaam-worker')
	writeFileSync(binary, '#!/bin/sh\nexit 0\n')
	chmodSync(binary, 0o755)
	const result = run(['report'], workspace, engineRoot)
	assert.equal(result.status, 0, result.stderr)
	assert.match(result.stdout, /worker\s+:/)
	assert.match(result.stdout, /package\s+:/)
	// A silent binary reports a dash instead of failing the report.
	assert.match(result.stdout, /version\s+:\s+—/)
	if (process.platform !== 'win32') assert.match(result.stdout, /\[executable\]/)
})

test('CLI report prints the installed worker version', { skip: process.platform === 'win32' }, () => {
	const { workspace, engineRoot } = setup()
	const binDir = join(engineRoot, 'bin')
	mkdirSync(binDir, { recursive: true })
	const binary = join(binDir, process.platform === 'win32' ? 'gigaam-worker.exe' : 'gigaam-worker')
	writeFileSync(binary, '#!/bin/sh\necho "gigaam-worker 0.8.1"\n')
	chmodSync(binary, 0o755)
	const result = run(['report'], workspace, engineRoot)
	assert.equal(result.status, 0, result.stderr)
	assert.match(result.stdout, /version\s+:\s+gigaam-worker 0\.8\.1/)
})

test('CLI explicit --worker is not replaced when it lacks --file-worker', () => {
	const { workspace, engineRoot, audio, dir } = setup()
	const oldWorker = join(dir, 'old-worker.mjs')
	writeFileSync(oldWorker, `#!/usr/bin/env node
process.stderr.write('[gigaam] неизвестный аргумент --file-worker\\n')
process.exit(2)
`)
	chmodSync(oldWorker, 0o755)
	const result = run(['transcribe', audio, '--mode', 'inline', '--worker', oldWorker], workspace, engineRoot)
	assert.equal(result.status, 1)
	assert.match(result.stderr, /не поддерживает файловый режим/)
})

test('CLI argument errors and missing file', () => {
	const { workspace, engineRoot, audio, worker } = setup()
	const badMode = run(['transcribe', audio, '--mode', 'wat', '--worker', worker], workspace, engineRoot)
	assert.equal(badMode.status, 2)
	const outInline = run(['transcribe', audio, '--mode', 'inline', '--out', join(workspace, 'x.md'), '--worker', worker], workspace, engineRoot)
	assert.equal(outInline.status, 2)
	const missing = run(['transcribe', join(workspace, 'none.m4a'), '--worker', worker], workspace, engineRoot)
	assert.equal(missing.status, 1)
	assert.match(missing.stderr, /файл не найден/)
})

function noSpeechWorker(dir) {
	const path = join(dir, 'no-speech-worker.mjs')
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
		if (message.type === 'cancel') { console.log(JSON.stringify({ id: message.id, type: 'cancelled' })); setTimeout(() => process.exit(0), 5); continue; }
		setTimeout(() => {
			console.log(JSON.stringify({ id: message.id, type: 'start', audioSeconds: 400 }));
			console.log(JSON.stringify({ id: message.id, type: 'result', audioSeconds: 400, paragraphs: 0, chars: 0, inferenceSeconds: 0.01 }));
			setTimeout(() => process.exit(0), 5);
		}, 5);
	}
});
`)
	chmodSync(path, 0o755)
	return path
}

test('CLI reports "речь не распознана" and creates no Markdown for silence', () => {
	const { dir, workspace, engineRoot, audio } = setup()
	const result = run(['transcribe', audio, '--worker', noSpeechWorker(dir)], workspace, engineRoot)
	assert.equal(result.status, 0, result.stderr)
	assert.equal(result.stdout.trim(), '')
	assert.match(result.stderr, /речь не распознана/)
	assert.equal(existsSync(join(workspace, 'memo.md')), false)
})

test('importing the CLI module prints nothing and does not exit', () => {
	setup()
	const result = spawnSync(process.execPath, [
		'-e',
		`await import(${JSON.stringify(CLI)}); console.log('imported-ok')`,
	], { encoding: 'utf8', timeout: 15000 })
	assert.equal(result.status, 0, result.stderr)
	assert.equal(result.stdout.trim(), 'imported-ok')
})

test('CLI runs through a symlink like npm/npx bin', { skip: process.platform === 'win32' }, () => {
	const { dir, engineRoot } = setup()
	const link = join(dir, 'gigaam-ctl-link')
	symlinkSync(CLI, link)
	// A temp engine root keeps the test off any real provider's control socket.
	const result = spawnSync(process.execPath, [link, 'status', '--engine-root', engineRoot], { encoding: 'utf8', timeout: 15000 })
	assert.equal(result.status, 2, result.stderr)
	assert.match(result.stdout, /not-running/)
})
