#!/usr/bin/env node
/**
 * Manual end-to-end checks for dsh-plugin-gigaam-stt.
 *
 *   node test/e2e.mjs <audio.wav> [--repeat N] [--abort] [--prewarm]
 *   node test/e2e.mjs --rust <audio.wav>       # talk to the Rust worker directly
 *   node test/e2e.mjs --memory <audio.wav>     # control socket: status/free
 *   node test/e2e.mjs --memory-growth <audio>  # footprint across five requests
 *   node test/e2e.mjs --footprint-guard <audio> # worker released by the cap
 *   node test/e2e.mjs --failover <audio.wav>   # warm worker broken -> one-shot
 *   node test/e2e.mjs --queue <audio.wav>      # bounded queue
 *   node test/e2e.mjs --fetch-model            # download the GGUF once
 *   node test/e2e.mjs --make-fixtures [dir]    # macOS `say` + `ffmpeg` fixture
 *
 * The harness builds a tiny fake Cordis context, so `apply()` runs exactly the
 * code the Host mounts — only speechToText.register/effect/logger are stubbed.
 */

import { execFile, execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { apply, ControlServer, GigaamWorker, normalizeConfig } from '../lib/index.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const SENTENCE = 'Привет, это проверка распознавания русской речи в Дипсик Харнессе.'
const DEFAULT_ENGINE = join(homedir(), '.dsh', 'speech-to-text', 'gigaam')
const CONTROL_CLI = join(HERE, '..', 'lib', 'control.mjs')
/** Worker and GGUF: the installed engine first, the build output while developing. */
const INSTALLED_WORKER = join(DEFAULT_ENGINE, 'bin', 'gigaam-worker')
const BUILT_WORKER = join(HERE, '..', 'rust', 'target', 'release', 'gigaam-worker')
const RUST_WORKER = existsSync(INSTALLED_WORKER) ? INSTALLED_WORKER : BUILT_WORKER
const INSTALLED_MODEL = join(DEFAULT_ENGINE, 'models', 'gigaam-v4-e2e-rnnt-Q8_0.gguf')
const RUST_MODEL = process.env.GIGAAM_MODEL ?? INSTALLED_MODEL

const args = process.argv.slice(2)
const flag = name => args.includes(name)
const flagValue = name => {
	const index = args.indexOf(name)
	return index < 0 ? undefined : args[index + 1]
}
/** Flags that take a separate value, so the value is not mistaken for a path. */
const VALUE_FLAGS = new Set(['--repeat', '--model', '--model-dir', '--socket', '--engine-root'])
const positional = []
for (let index = 0; index < args.length; index++) {
	if (args[index].startsWith('--')) {
		if (VALUE_FLAGS.has(args[index])) index++
		continue
	}
	positional.push(args[index])
}

function log(line) {
	console.log(line)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const logger = { info: () => {}, debug: () => {}, warn: (...values) => log(`[warn] ${values.join(' ')}`) }

/** Build a canonical 16 kHz mono PCM16 WAV from float samples. */
function wavFromSamples(samples) {
	const data = Buffer.alloc(samples.length * 2)
	for (let i = 0; i < samples.length; i++) {
		const value = Math.max(-1, Math.min(1, samples[i]))
		data.writeInt16LE(Math.round(value * 32767), i * 2)
	}
	const header = Buffer.alloc(44)
	header.write('RIFF', 0)
	header.writeUInt32LE(36 + data.length, 4)
	header.write('WAVE', 8)
	header.write('fmt ', 12)
	header.writeUInt32LE(16, 16)
	header.writeUInt16LE(1, 20)
	header.writeUInt16LE(1, 22)
	header.writeUInt32LE(16000, 24)
	header.writeUInt32LE(32000, 28)
	header.writeUInt16LE(2, 32)
	header.writeUInt16LE(16, 34)
	header.write('data', 36)
	header.writeUInt32LE(data.length, 40)
	return Buffer.concat([header, data])
}

/** Read a canonical WAV into float samples (enough for fixtures we create). */
function samplesFromWav(buffer) {
	const offset = buffer.indexOf('data')
	if (offset < 0) throw new Error('WAV without data chunk')
	const size = buffer.readUInt32LE(offset + 4)
	const data = buffer.subarray(offset + 8, offset + 8 + size)
	const out = new Float32Array(Math.floor(data.length / 2))
	for (let i = 0; i < out.length; i++) out[i] = data.readInt16LE(i * 2) / 32768
	return out
}

function concatSamples(chunks) {
	const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
	const merged = new Float32Array(total)
	let offset = 0
	for (const chunk of chunks) {
		merged.set(chunk, offset)
		offset += chunk.length
	}
	return merged
}

function makeFixtures(directory) {
	mkdirSync(directory, { recursive: true })
	const aiff = join(directory, 'gigaam-fixture.aiff')
	const wav = join(directory, 'gigaam-fixture.wav')
	execFileSync('say', ['-v', 'Milena', '-o', aiff, SENTENCE])
	execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', aiff, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav])
	log(`fixture: ${wav}`)
	return wav
}

/** Minimal Cordis context: registration, effect disposal, logger. */
function fakeContext() {
	const providers = []
	const warnings = []
	const disposers = []
	const ctx = {
		logger: {
			info: () => {},
			debug: () => {},
			warn: (...values) => warnings.push(values.map(value => String(value)).join(' ')),
		},
		speechToText: {
			register(provider) {
				providers.push(provider)
				return async () => {
					const index = providers.indexOf(provider)
					if (index >= 0) providers.splice(index, 1)
				}
			},
		},
		effect(callback) {
			const dispose = callback()
			disposers.push(dispose)
			return dispose
		},
		// Optional services (tools/webServer) are absent in this minimal harness.
		inject() {},
	}
	return { ctx, providers, warnings, disposers }
}

function assert(condition, message) {
	if (!condition) throw new Error(message)
}

async function providerRun(wavPath) {
	const { ctx, providers, warnings, disposers } = fakeContext()
	const prewarm = flag('--prewarm')
	apply(ctx, {
		engineRoot: DEFAULT_ENGINE,
		workerPath: RUST_WORKER,
		modelPath: flagValue('--model') ?? RUST_MODEL,
		prewarm,
		idleTimeoutMs: 0,
	})
	const provider = providers[0]
	assert(provider !== undefined, 'provider was not registered')
	assert(provider.info.id === 'gigaam-local', `unexpected provider id: ${provider.info.id}`)
	assert(provider.info.languages.includes('auto'), 'provider does not advertise auto')
	assert(typeof provider.memory?.status === 'function', 'provider does not expose memory.status')
	assert(typeof provider.memory?.free === 'function', 'provider does not expose memory.free')
	assert(provider.info.setupEstimate?.recommendedDiskBytes > 0, 'provider has no setupEstimate.recommendedDiskBytes')
	assert(Array.isArray(provider.info.downloadSources), 'provider has no downloadSources')
	assert(typeof provider.preparation?.snapshot === 'function', 'provider has no preparation.snapshot')
	// The probe is asynchronous when the model sits only in the hub cache:
	// wait for the inspect() pass instead of asserting 'ready' right away.
	for (let i = 0; i < 200 && provider.preparation.snapshot().phase !== 'ready'; i++) await sleep(50)
	assert(provider.preparation.snapshot().phase === 'ready', `unexpected preparation phase: ${provider.preparation.snapshot().phase}`)
	log(`provider: ${provider.info.id} / ${provider.info.name} / ${provider.info.location}`)
	if (prewarm) {
		await new Promise(resolve => setTimeout(resolve, 5000))
		log('prewarm: waited 5 s for the background warm-up')
	}

	const wav = readFileSync(wavPath)
	assert(wav.subarray(0, 4).toString() === 'RIFF', 'fixture is not a RIFF/WAVE file')

	const coldStart = Date.now()
	const first = await provider.transcribe({ audio: wav, language: 'ru' }, new AbortController().signal)
	const cold = Date.now() - coldStart
	log(`cold: ${cold} ms -> ${JSON.stringify(first.text)}`)
	assert(typeof first.inferenceSeconds === 'number' && first.inferenceSeconds >= 0, 'first transcript has no inferenceSeconds')

	const warmStart = Date.now()
	const second = await provider.transcribe({ audio: wav, language: 'ru' }, new AbortController().signal)
	const warm = Date.now() - warmStart
	log(`warm: ${warm} ms -> ${JSON.stringify(second.text)}`)
	assert(first.text !== '', 'empty transcript for a Russian fixture')

	if (flag('--repeat')) {
		const index = args.indexOf('--repeat')
		const times = Number(args[index + 1] ?? 4)
		const merged = wavFromSamples(concatSamples(Array.from({ length: times }, () => samplesFromWav(wav))))
		const started = Date.now()
		const result = await provider.transcribe({ audio: merged, language: 'ru' }, new AbortController().signal)
		log(`repeat x${times}: ${Date.now() - started} ms -> ${JSON.stringify(result.text)}`)
	}

	if (flag('--abort')) {
		const controller = new AbortController()
		const promise = provider.transcribe({ audio: wav, language: 'ru' }, controller.signal)
		controller.abort()
		await promise.then(
			() => { throw new Error('abort did not reject') },
			error => log(`abort rejected with ${error.name}: ${error.message}`),
		)
	}

	if (warnings.length > 0) log(`warnings: ${warnings.join(' | ')}`)
	for (const dispose of disposers) await dispose()
	return 0
}

/** Control socket: status -> free, plus refusal while a dictation is running. */
async function memoryRun(wavPath) {
	const socketPath = join('/tmp', `gigaam-ctl-test-${process.pid}.sock`)
	const config = normalizeConfig({
		engineRoot: DEFAULT_ENGINE,
		modelType: 'rnnt',
		idleTimeoutMs: 0,
		controlSocketPath: socketPath,
	})
	const worker = new GigaamWorker(config, logger)
	const control = new ControlServer(worker, config, logger)
	const runCli = promisify(execFile)
	const cli = async (operation) => JSON.parse((await runCli(process.execPath, [CONTROL_CLI, operation, '--socket', socketPath])).stdout)
	assert(await control.start(), 'control socket did not start')
	try {
		await worker.warm()
		const status = await cli('status')
		assert(status.ok === true, 'status failed')
		assert(status.phase === 'ready', `unexpected phase: ${status.phase}`)
		assert(typeof status.pid === 'number' && status.pid > 0, 'status has no pid')
		assert(
			typeof status.footprintBytes === 'number' || typeof status.rssBytes === 'number',
			'status has neither footprint nor rss',
		)
		log(
			`status: phase=${status.phase} pid=${status.pid} `
			+ `rss=${mb(status.rssBytes)} footprint=${mb(status.footprintBytes)} `
			+ `idleReleaseAt=${status.idleReleaseAt ?? 'n/a'}`,
		)

		const wav = readFileSync(wavPath)
		const longWav = wavFromSamples(concatSamples(Array.from({ length: 20 }, () => samplesFromWav(wav))))
		const running = worker.transcribe({ audio: longWav, language: 'ru' }, new AbortController().signal)
		await new Promise(resolve => setTimeout(resolve, 300))
		const refusal = await worker.freeMemory().then(
			() => { throw new Error('free while transcribing did not refuse') },
			error => error,
		)
		assert(refusal.code === 'busy', `unexpected refusal: ${refusal.code ?? refusal.message}`)
		log(`busy refusal: ${refusal.message}`)
		await running

		const freed = await cli('free')
		assert(freed.ok === true, 'free failed')
		assert(freed.wasRunning === true, 'free reported no running worker')
		assert(
			(freed.freedBytes ?? 0) > 0 || (freed.freedFootprintBytes ?? 0) > 0,
			'free reported no freed bytes',
		)
		log(
			`free: wasRunning=${freed.wasRunning} freedRss=${mb(freed.freedBytes)} `
			+ `freedFootprint=${mb(freed.freedFootprintBytes)} phase=${freed.phase}`,
		)

		const after = await cli('status')
		assert(after.ok === true && after.phase === 'standby', `unexpected phase after free: ${after.phase}`)
		assert(after.pid === undefined || after.pid === null, 'worker still has a pid after free')
		log(`after free: phase=${after.phase}`)

		const woken = await cli('wake')
		assert(woken.ok === true && woken.phase === 'ready', 'wake did not reach ready')
		log(`wake: coldStartMs=${woken.coldStartMs}`)
	} finally {
		await control.stop()
		await worker.dispose()
	}
	return 0
}

/** Warm worker is dead -> the request must still succeed through `--once`. */
async function failoverRun(wavPath) {
	const wrapper = join('/tmp', 'gigaam-warm-broken.sh')
	writeFileSync(wrapper, [
		'#!/bin/bash',
		'for arg in "$@"; do',
		'  if [ "$arg" = "--once" ]; then exec "' + RUST_WORKER + '" "$@"; fi',
		'done',
		'exit 7',
		'',
	].join('\n'))
	chmodSync(wrapper, 0o755)
	const config = normalizeConfig({
		engineRoot: DEFAULT_ENGINE,
		workerPath: wrapper,
		modelPath: flagValue('--model') ?? RUST_MODEL,
		idleTimeoutMs: 0,
	})
	const worker = new GigaamWorker(config, logger)
	try {
		const wav = readFileSync(wavPath)
		const started = Date.now()
		const result = await worker.transcribe({ audio: wav, language: 'ru' }, new AbortController().signal)
		log(`failover: ${Date.now() - started} ms -> ${JSON.stringify(result.text)}`)
		assert(result.text !== '', 'failover produced an empty transcript')
	} finally {
		await worker.dispose()
	}
	return 0
}

/** maxPending: 1 -> the second concurrent recording is refused, not queued. */
async function queueRun(wavPath) {
	const config = normalizeConfig({ engineRoot: DEFAULT_ENGINE, modelType: 'rnnt', maxPending: 1, idleTimeoutMs: 0 })
	const worker = new GigaamWorker(config, logger)
	try {
		await worker.warm()
		const wav = readFileSync(wavPath)
		const longWav = wavFromSamples(concatSamples(Array.from({ length: 20 }, () => samplesFromWav(wav))))
		const first = worker.transcribe({ audio: longWav, language: 'ru' }, new AbortController().signal)
		await new Promise(resolve => setTimeout(resolve, 50))
		const error = await worker.transcribe({ audio: wav, language: 'ru' }, new AbortController().signal).then(
			() => { throw new Error('queue overflow was accepted') },
			failure => failure,
		)
		assert(error.message.includes('очередь'), `unexpected queue error: ${error.message}`)
		log(`queue refusal: ${error.message}`)
		await first
	} finally {
		await worker.dispose()
	}
	return 0
}

/** Start a long-running worker and expose request/response over its stdio. */
function startWorker(command, argv, label) {
	const child = spawn(command, argv, { stdio: ['pipe', 'pipe', 'pipe'] })
	const pending = new Map()
	let buffer = ''
	let sequence = 0
	let settleReady
	let failReady
	const ready = new Promise((resolve, reject) => {
		settleReady = resolve
		failReady = reject
	})
	child.stdout.setEncoding('utf8')
	child.stderr.setEncoding('utf8')
	child.stderr.on('data', chunk => process.stderr.write(`${label} ${chunk}`))
	child.on('error', error => failReady(error))
	child.on('exit', code => failReady(new Error(`${label} exited ${code}`)))
	child.stdout.on('data', chunk => {
		buffer += chunk
		while (true) {
			const newline = buffer.indexOf('\n')
			if (newline < 0) return
			const line = buffer.slice(0, newline).trim()
			buffer = buffer.slice(newline + 1)
			if (line === '') continue
			let message
			try {
				message = JSON.parse(line)
			} catch {
				continue
			}
			if (message.type === 'ready') {
				settleReady()
				continue
			}
			const entry = pending.get(message.id)
			if (entry === undefined) continue
			pending.delete(message.id)
			entry(message)
		}
	})
	return {
		child,
		ready,
		async request(wav) {
			const id = ++sequence
			const answer = new Promise(resolve => pending.set(id, resolve))
			child.stdin.write(JSON.stringify({ id, wav: wav.toString('base64'), language: 'ru' }) + '\n')
			const message = await answer
			if (message.type === 'error') throw new Error(message.message)
			return message
		},
		close() {
			try {
				child.kill('SIGTERM')
			} catch {
				/* already gone */
			}
		},
	}
}

/** Physical footprint of a pid, as Activity Monitor shows it. */
function footprintOf(pid) {
	return new Promise(resolve => {
		execFile('/usr/bin/footprint', ['-p', String(pid)], { timeout: 5000 }, (error, stdout, stderr) => {
			if (error) {
				resolve(undefined)
				return
			}
			const text = `${stdout}\n${stderr}`
			const match = /phys_footprint:\s*([\d.,]+)\s*(B|KB|MB|GB|TB)/i.exec(text)
				?? /Footprint:\s*([\d.,]+)\s*(B|KB|MB|GB|TB)/i.exec(text)
			if (match === null) {
				resolve(undefined)
				return
			}
			const units = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }
			resolve(Math.round(Number.parseFloat(match[1].replace(',', '.')) * units[match[2].toUpperCase()]))
		})
	})
}

function mb(bytes) {
	return bytes === undefined ? 'n/a' : `${(bytes / 1024 ** 2).toFixed(0)} MB`
}

function rustArgv(extra = []) {
	const model = flagValue('--model') ?? RUST_MODEL
	return ['--model', model, '--backend', flag('--cpu') ? 'cpu' : 'auto', ...extra]
}

/** Rust worker, direct: cold/warm latency and the text it returns. */
async function rustWorkerRun(wavPath) {
	const worker = startWorker(RUST_WORKER, rustArgv(), '[rust]')
	try {
		const started = Date.now()
		await worker.ready
		log(`rust ready in ${Date.now() - started} ms`)
		const wav = readFileSync(wavPath)
		const coldStart = Date.now()
		const first = await worker.request(wav)
		log(`rust cold: ${Date.now() - coldStart} ms -> ${JSON.stringify(first.text)}`)
		const warmStart = Date.now()
		const second = await worker.request(wav)
		log(`rust warm: ${Date.now() - warmStart} ms -> ${JSON.stringify(second.text)}`)
		assert(first.text !== '', 'rust worker returned an empty transcript')
		assert(second.text !== '', 'rust worker returned an empty transcript on the warm call')
	} finally {
		worker.close()
	}
	return 0
}

/** Five recordings of different lengths: footprint must stay flat. */
async function memoryGrowthRun(wavPath) {
	const worker = startWorker(RUST_WORKER, rustArgv(), '[rust]')
	try {
		await worker.ready
		const base = samplesFromWav(readFileSync(wavPath))
		const durations = [1, 4, 10, 20, 4]
		const rows = []
		for (const seconds of durations) {
			const wav = wavFromSamples(repeatSamples(base, seconds * 16_000))
			const started = Date.now()
			const answer = await worker.request(wav)
			const bytes = await footprintOf(worker.child.pid)
			rows.push({ seconds, ms: Date.now() - started, bytes })
			log(`rust ${seconds}s: ${rows.at(-1).ms} ms, chars=${answer.text.length}, footprint=${mb(bytes)}`)
		}
		const last = rows.at(-1).bytes
		const growth = rows.at(-1).bytes === undefined || rows[1].bytes === undefined
			? undefined
			: rows.at(-1).bytes - rows[1].bytes
		log(`footprint growth 4s -> last: ${mb(growth)}`)
		if (last !== undefined) assert(last <= 1.2 * 1024 ** 3, `footprint grew to ${mb(last)}`)
		if (growth !== undefined) assert(growth <= 200 * 1024 ** 2, `footprint grew by ${mb(growth)}`)
	} finally {
		worker.close()
	}
	return 0
}

function repeatSamples(samples, length) {
	const out = new Float32Array(length)
	for (let index = 0; index < length; index++) out[index] = samples[index % samples.length]
	return out
}

/** A runaway worker must be released by the footprint guard. */
async function footprintGuardRun(wavPath) {
	const { ctx, providers, warnings, disposers } = fakeContext()
	apply(ctx, {
		engineRoot: DEFAULT_ENGINE,
		engine: 'rust',
		workerPath: RUST_WORKER,
		modelPath: flagValue('--model') ?? RUST_MODEL,
		maxFootprintBytes: 200 * 1024 ** 2,
		controlSocket: false,
		idleTimeoutMs: 0,
		prewarm: false,
	})
	const provider = providers[0]
	try {
		await provider.transcribe(
			{ audio: readFileSync(wavPath), language: 'ru' },
			new AbortController().signal,
		)
		await new Promise(resolve => setTimeout(resolve, 4000))
		const status = await provider.memory.status()
		log(`guard: phase=${status.phase} footprint=${mb(status.footprintBytes)}`)
		assert(status.phase === 'standby', `guard did not release the worker: ${status.phase}`)
		if (warnings.length > 0) log(`warnings: ${warnings.join(' | ')}`)
	} finally {
		for (const dispose of disposers) await dispose()
	}
	return 0
}

/** One-off GGUF download through the worker itself. */
async function fetchModelRun() {
	const modelDir = flagValue('--model-dir') ?? join(DEFAULT_ENGINE, 'models')
	const output = execFileSync(RUST_WORKER, ['--fetch-model', '--model-dir', modelDir], {
		encoding: 'utf8',
		timeout: 30 * 60 * 1000,
	})
	log(`model: ${output.trim()}`)
	return 0
}

/** Preparation contract: inspect -> unprepared, transcribe guard, prepare -> download -> cancel. */
async function preparationRun() {
	const modelDir = join('/tmp', `gigaam-prep-test-${process.pid}`)
	rmSync(modelDir, { recursive: true, force: true })
	mkdirSync(modelDir, { recursive: true })

	// Downloads disabled: inspect reports unprepared, transcribe refuses, prepare fails.
	{
		const { ctx, providers, disposers } = fakeContext()
		apply(ctx, {
			engineRoot: DEFAULT_ENGINE,
			workerPath: RUST_WORKER,
			modelDir,
			modelPath: join(modelDir, 'gigaam-v4-e2e-rnnt-Q8_0.gguf'),
			allowModelDownload: false,
			prewarm: false,
			idleTimeoutMs: 0,
			controlSocket: false,
		})
		const provider = providers[0]
		const prep = provider.preparation
		assert(prep !== undefined, 'provider has no preparation')
		for (let i = 0; i < 200 && prep.snapshot().phase === 'checking'; i++) await sleep(50)
		assert(prep.snapshot().phase === 'unprepared', `expected unprepared, got ${prep.snapshot().phase}`)

		const refusal = await provider.transcribe(
			{ audio: wavFromSamples(new Float32Array(16000)), language: 'ru' },
			new AbortController().signal,
		).then(() => undefined, error => error)
		assert(refusal instanceof Error && refusal.message.includes('не готов'), `transcribe did not refuse: ${refusal?.message}`)
		log(`guard: ${refusal.message}`)

		prep.prepare()
		for (let i = 0; i < 200 && prep.snapshot().phase === 'unprepared'; i++) await sleep(50)
		assert(prep.snapshot().phase === 'failed', `expected failed, got ${prep.snapshot().phase}`)
		log(`downloads disabled: ${prep.snapshot().message}`)
		for (const dispose of disposers) await dispose()
	}

	// Downloads enabled: activation auto-prepares; cancel mid-download.
	{
		const { ctx, providers, disposers } = fakeContext()
		apply(ctx, {
			engineRoot: DEFAULT_ENGINE,
			workerPath: RUST_WORKER,
			modelDir,
			modelPath: join(modelDir, 'gigaam-v4-e2e-rnnt-Q8_0.gguf'),
			prewarm: false,
			idleTimeoutMs: 0,
			controlSocket: false,
		})
		const prep = providers[0].preparation
		const phases = []
		const off = prep.subscribe(() => phases.push(prep.snapshot().phase))
		// Activation auto-prepares; a transient network failure gets one retry.
		for (let attempt = 0; attempt < 3 && prep.snapshot().phase !== 'downloading'; attempt++) {
			for (let i = 0; i < 400 && prep.snapshot().phase !== 'downloading' && prep.snapshot().phase !== 'failed'; i++) await sleep(50)
			if (prep.snapshot().phase === 'downloading') break
			log(`prepare failed (attempt ${attempt + 1}): ${prep.snapshot().message}; retrying`)
			prep.prepare()
		}
		assert(prep.snapshot().phase === 'downloading', `expected downloading, got ${prep.snapshot().phase} (${phases.join(',')})`)
		const progress = prep.snapshot()
		assert(typeof progress.completedBytes === 'number' && progress.totalBytes > 0, 'downloading state has no bytes')
		log(`prepare: downloading ${progress.completedBytes}/${progress.totalBytes}`)

		await sleep(500)
		await prep.cancel()
		assert(prep.snapshot().phase === 'cancelled', `expected cancelled, got ${prep.snapshot().phase}`)
		log(`cancel: phases ${JSON.stringify(phases)}`)
		off()
		for (const dispose of disposers) await dispose()
	}
	return 0
}

async function main() {
	if (flag('--make-fixtures')) {
		makeFixtures(positional[0] ?? join(DEFAULT_ENGINE, 'fixtures'))
		return 0
	}
	if (flag('--fetch-model')) return await fetchModelRun()
	if (flag('--preparation')) return await preparationRun()
	const fallbackWav = join(DEFAULT_ENGINE, 'fixtures', 'gigaam-fixture.wav')
	const wavPath = positional[0]
	if (flag('--memory-growth')) return await memoryGrowthRun(wavPath ?? fallbackWav)
	if (flag('--footprint-guard')) return await footprintGuardRun(wavPath ?? fallbackWav)
	if (flag('--memory')) return await memoryRun(wavPath ?? fallbackWav)
	if (wavPath === undefined) {
		console.error(
			'usage: node test/e2e.mjs <audio.wav> [--repeat N] [--abort] [--prewarm] '
			+ '[--rust|--memory|--memory-growth|--footprint-guard|--failover|--queue|--preparation] '
			+ '[--model PATH] [--cpu] [--fetch-model]',
		)
		process.exit(2)
	}
	if (flag('--rust')) return await rustWorkerRun(wavPath)
	if (flag('--failover')) return await failoverRun(wavPath)
	if (flag('--queue')) return await queueRun(wavPath)
	return await providerRun(wavPath)
}

process.on('unhandledRejection', error => {
	console.error('unhandled rejection:', error)
	process.exit(1)
})

main().then(code => process.exit(code), error => {
	console.error('FAILED:', error)
	process.exit(1)
})
