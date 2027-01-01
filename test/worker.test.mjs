import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { GigaamWorker, normalizeConfig } from '../lib/index.js'

const IS_WINDOWS = process.platform === 'win32'
const SILENT = { info() {}, warn() {}, debug() {}, error() {} }

/** Minimal dictation payload: the host only validates its length. */
const AUDIO = new Uint8Array(64)

/**
 * Fake worker with a Node shebang, model-free and network-free (the pattern of
 * the file-mode test). Behaviors are baked in at write time:
 * - `fatalFirstStart` — the first warm start emits `fatal` and exits 1;
 * - `crashOnRequest` — exits with code 1 right after the first request;
 * - `hang` — never answers a request (inference-timeout scenarios);
 * - `errorCode`/`errorMessage` — answers every request with an error frame;
 * - `--once` — the one-shot fallback spawn: logs `once` and serves the request
 *   (or answers with `onceErrorCode`).
 */
function makeFakeWorker(config = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'gigaam-worker-'))
	const path = join(dir, 'fake-worker.mjs')
	const spawns = join(dir, 'spawns.log')
	const marker = join(dir, 'started.marker')
	const crashMarker = join(dir, 'crashed.marker')
	writeFileSync(path, `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
const CONFIG = ${JSON.stringify({ ...config, spawns, marker, crashMarker })};
const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
const logSpawn = tag => { try { appendFileSync(CONFIG.spawns, tag + '\\n') } catch {} };
const once = process.argv.includes('--once');
if (once) {
	logSpawn('once');
	let buffer = '';
	process.stdin.setEncoding('utf8');
	process.stdin.on('data', chunk => {
		buffer += chunk;
		while (true) {
			const newline = buffer.indexOf('\\n');
			if (newline < 0) break;
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			if (line === '') continue;
			const message = JSON.parse(line);
			if (CONFIG.onceErrorCode) {
				send({ id: message.id, type: 'error', code: CONFIG.onceErrorCode, message: CONFIG.onceErrorMessage ?? 'сбой модели' });
			} else {
				send({ id: message.id, type: 'result', text: CONFIG.onceText ?? 'одноразовый ответ', audioSeconds: 1.2, inferenceSeconds: 0.05 });
			}
			setTimeout(() => process.exit(0), 5);
			return;
		}
	});
} else {
	logSpawn('warm');
	if (CONFIG.fatalFirstStart && !existsSync(CONFIG.marker)) {
		try { writeFileSync(CONFIG.marker, '1') } catch {}
		// Stay alive after the fatal frame: the host is the one that must stop
		// the process, so the frame is always delivered before any kill.
		send({ type: 'fatal', message: CONFIG.fatalMessage ?? 'первый старт падает' });
	} else {
		if (CONFIG.readyDelay) {
			setTimeout(() => send({ type: 'ready' }), CONFIG.readyDelay);
		} else {
			send({ type: 'ready' });
		}
		let buffer = '';
		process.stdin.setEncoding('utf8');
		process.stdin.on('data', chunk => {
			buffer += chunk;
			while (true) {
				const newline = buffer.indexOf('\\n');
				if (newline < 0) break;
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line === '') continue;
				const message = JSON.parse(line);
				if (CONFIG.crashOnRequest && !existsSync(CONFIG.crashMarker)) {
					try { writeFileSync(CONFIG.crashMarker, '1') } catch {}
					setTimeout(() => process.exit(1), 5);
					return;
				}
				if (CONFIG.hang) continue;
				if (CONFIG.errorCode || CONFIG.errorWithoutCode) {
					const frame = { id: message.id, type: 'error', message: CONFIG.errorMessage ?? 'ошибка распознавания' };
					if (CONFIG.errorCode) frame.code = CONFIG.errorCode;
					send(frame);
					continue;
				}
				send({ id: message.id, type: 'result', text: CONFIG.text ?? 'тёплый ответ', audioSeconds: 1.2, inferenceSeconds: 0.05 });
			}
		});
	}
}
`)
	chmodSync(path, 0o755)
	return { dir, workerPath: path, spawns, marker }
}

function spawnLog(fake) {
	return existsSync(fake.spawns) ? readFileSync(fake.spawns, 'utf8') : ''
}

/** Poll until the fake's spawn log matches `pattern` (child startup is async). */
async function untilSpawnLog(fake, pattern, limitMs = 2000) {
	const startedAt = Date.now()
	while (!pattern.test(spawnLog(fake))) {
		if (Date.now() - startedAt > limitMs) throw new Error(`spawn log did not match ${pattern}: ${JSON.stringify(spawnLog(fake))}`)
		await new Promise(resolve => setTimeout(resolve, 20))
	}
	return spawnLog(fake)
}

function makeWorker(fake, overrides = {}) {
	const config = normalizeConfig({
		engineRoot: fake.dir,
		workerPath: fake.workerPath,
		modelDir: join(fake.dir, 'models'),
		modelPath: join(fake.dir, 'models', 'missing.gguf'),
		controlSocket: false,
		startupTimeoutMs: 5_000,
		inferenceTimeoutMs: 5_000,
		...overrides,
	})
	return new GigaamWorker(config, SILENT)
}

test('status before the first start is idle without a pid', async () => {
	const fake = makeFakeWorker()
	const worker = makeWorker(fake)
	try {
		const status = await worker.status()
		assert.equal(status.phase, 'idle')
		assert.equal(status.pid, undefined)
	} finally {
		await worker.dispose()
	}
})

test('fatal on start rejects warm() with standby and no pid; next start recovers', { skip: IS_WINDOWS }, async () => {
	const fake = makeFakeWorker({ fatalFirstStart: true, readyDelay: 200 })
	const worker = makeWorker(fake)
	try {
		await assert.rejects(worker.warm(), /первый старт падает/)
		const failed = await worker.status()
		assert.equal(failed.phase, 'standby')
		assert.equal(failed.pid, undefined)
		assert.equal(spawnLog(fake).trim(), 'warm')

		const warm = worker.warm()
		await untilSpawnLog(fake, /warm\nwarm/)
		assert.equal((await worker.status()).phase, 'starting')
		await warm
		const recovered = await worker.status()
		assert.equal(recovered.phase, 'ready')
		assert.equal(typeof recovered.pid, 'number')
		assert.equal(spawnLog(fake).trim().split('\n').length, 2)
	} finally {
		await worker.dispose()
	}
})

test('crash during a request leaves standby and no pid (fallback disabled)', { skip: IS_WINDOWS }, async () => {
	const fake = makeFakeWorker({ crashOnRequest: true })
	const worker = makeWorker(fake, { oneShotFallback: false })
	try {
		await assert.rejects(worker.transcribe({ audio: AUDIO }), /воркер завершился/)
		const status = await worker.status()
		assert.equal(status.phase, 'standby')
		assert.equal(status.pid, undefined)
		assert.equal(spawnLog(fake).trim(), 'warm')
	} finally {
		await worker.dispose()
	}
})

test('crash during a request: one-shot rescues the dictation, state is standby, next call respawns', { skip: IS_WINDOWS }, async () => {
	const fake = makeFakeWorker({ crashOnRequest: true })
	const worker = makeWorker(fake, { oneShotFallback: true })
	try {
		const rescued = await worker.transcribe({ audio: AUDIO })
		assert.equal(rescued.text, 'одноразовый ответ')
		const status = await worker.status()
		assert.equal(status.phase, 'standby')
		assert.equal(status.pid, undefined)
		assert.match(spawnLog(fake), /once/)

		const next = await worker.transcribe({ audio: AUDIO })
		assert.equal(next.text, 'тёплый ответ')
		assert.equal((await worker.status()).phase, 'ready')
		assert.equal(spawnLog(fake).split('\n').filter(line => line === 'warm').length, 2)
		assert.equal(spawnLog(fake).trim().split('\n').length, 3)
	} finally {
		await worker.dispose()
	}
})

test('inference timeout rejects with the timeout message and leaves standby', { skip: IS_WINDOWS }, async () => {
	const fake = makeFakeWorker({ hang: true })
	const worker = makeWorker(fake, { inferenceTimeoutMs: 300, oneShotFallback: false })
	try {
		await assert.rejects(worker.transcribe({ audio: AUDIO }), /не завершилось за 300 мс/)
		const status = await worker.status()
		assert.equal(status.phase, 'standby')
		assert.equal(status.pid, undefined)
	} finally {
		await worker.dispose()
	}
})

test('a request beyond the queue limit is rejected without spawning a worker', { skip: IS_WINDOWS }, async () => {
	const fake = makeFakeWorker({ hang: true })
	const worker = makeWorker(fake, { maxPending: 1, inferenceTimeoutMs: 300, oneShotFallback: false })
	try {
		const first = worker.transcribe({ audio: AUDIO })
		await untilSpawnLog(fake, /warm/)
		await assert.rejects(worker.transcribe({ audio: AUDIO }), /очередь распознавания заполнена/)
		await new Promise(resolve => setTimeout(resolve, 50))
		assert.equal(spawnLog(fake).trim(), 'warm')
		await assert.rejects(first, /не завершилось за 300 мс/)
		assert.equal((await worker.status()).phase, 'standby')
	} finally {
		await worker.dispose()
	}
})

test('an audio-code error frame rejects the request without a one-shot spawn', { skip: IS_WINDOWS }, async () => {
	const fake = makeFakeWorker({ errorCode: 'audio', errorMessage: 'это не WAV-файл' })
	const warnings = []
	const worker = makeWorker(fake)
	worker.logger = { ...SILENT, warn: message => warnings.push(String(message)) }
	try {
		await assert.rejects(worker.transcribe({ audio: AUDIO }), /не WAV-файл/)
		assert.equal(spawnLog(fake).trim(), 'warm')
		assert.equal(warnings.some(message => message.includes('тёплый воркер недоступен')), false)
		// An input error is not a process failure: the warm worker stays up.
		const status = await worker.status()
		assert.equal(status.phase, 'ready')
		assert.equal(typeof status.pid, 'number')
	} finally {
		await worker.dispose()
	}
})

test('an error frame without a code (old binary) keeps the one-shot chain', { skip: IS_WINDOWS }, async () => {
	const fake = makeFakeWorker({ errorWithoutCode: true, errorMessage: 'что-то сломалось' })
	const warnings = []
	const worker = makeWorker(fake)
	worker.logger = { ...SILENT, warn: message => warnings.push(String(message)) }
	try {
		const result = await worker.transcribe({ audio: AUDIO })
		assert.equal(result.text, 'одноразовый ответ')
		assert.match(spawnLog(fake), /once/)
		assert.equal(warnings.some(message => message.includes('тёплый воркер недоступен')), true)
	} finally {
		await worker.dispose()
	}
})

test('an inference-code error frame keeps the one-shot chain', { skip: IS_WINDOWS }, async () => {
	const fake = makeFakeWorker({ errorCode: 'inference', errorMessage: 'ошибка распознавания' })
	const worker = makeWorker(fake)
	try {
		const result = await worker.transcribe({ audio: AUDIO })
		assert.equal(result.text, 'одноразовый ответ')
		assert.match(spawnLog(fake), /once/)
	} finally {
		await worker.dispose()
	}
})

test('an inference timeout keeps the one-shot chain', { skip: IS_WINDOWS }, async () => {
	const fake = makeFakeWorker({ hang: true })
	const worker = makeWorker(fake, { inferenceTimeoutMs: 300 })
	try {
		// The warm request times out; the fallback runs a one-shot, which
		// answers, so the dictation survives the process-level failure.
		const result = await worker.transcribe({ audio: AUDIO })
		assert.equal(result.text, 'одноразовый ответ')
		assert.match(spawnLog(fake), /once/)
	} finally {
		await worker.dispose()
	}
})
