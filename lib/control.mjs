#!/usr/bin/env node
/**
 * gigaam-ctl — provider-side control and diagnostics for dsh-plugin-gigaam-stt.
 *
 * The provider exposes a local control socket next to its engine:
 *
 *   status  — phase, pid, live RSS, queue depth, idle release countdown
 *   free    — stop the worker now and report freed bytes (refused while a
 *             transcription is in flight)
 *   wake    — start and warm the worker, report the cold-start time
 *   report  — print a diagnostic snapshot and a pre-filled GitHub issue URL
 *             (works even when the provider is not running)
 *   transcribe — transcribe an audio file in a dedicated file worker
 *             (does not need the plugin host or its control socket)
 *
 * Usage:
 *   node lib/control.mjs [status|free|wake|report] [--engine-root PATH] [--socket PATH]
 *   node lib/control.mjs transcribe <file> [--mode auto|inline|file] [--out path]
 *
 * Exit codes: 0 = command succeeded, 1 = provider answered with an error,
 * 2 = the provider is not running (no control socket).
 */

import { connect } from 'node:net'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir, cpus, totalmem, type as osType, release as osRelease } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { isExecutable, optionalDependencyBinary, resolveWorkerBinary } from './worker-path.mjs'
import { loadSettings } from './settings.mjs'
import { transcribeFile } from './file-transcribe.mjs'

const REPO = 'https://github.com/maxadrom/dsh-plugin-gigaam-stt'
const MODEL_FILE = 'gigaam-v4-e2e-rnnt-Q8_0.gguf'

const args = process.argv.slice(2)
const VALUE_FLAGS = new Set([
	'--engine-root', '--socket', '--mode', '--out', '--worker', '--model',
	'--model-dir', '--backend', '--window-ms', '--file',
])
const positional = []
for (let index = 0; index < args.length; index += 1) {
	const argument = args[index]
	if (argument.startsWith('--')) {
		if (VALUE_FLAGS.has(argument)) index += 1
		continue
	}
	positional.push(argument)
}
const op = positional[0] ?? 'status'

/** Read `--flag value` from the command line. */
function flagValue(name, fallback) {
	const index = args.indexOf(name)
	if (index < 0 || index + 1 >= args.length) return fallback
	return args[index + 1]
}

const engineRoot = flagValue('--engine-root', join(homedir(), '.dsh', 'speech-to-text', 'gigaam'))
const socketPath = flagValue('--socket', join(engineRoot, 'control.sock'))

/**
 * Whether this module is the entry point. `npm`/`npx` run the bin through a
 * symlink, so the comparison happens on real paths; importing the module
 * (`exports["./control"]`) must print nothing and never exit.
 */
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
	if (!['status', 'free', 'wake', 'report', 'transcribe'].includes(op)) {
		console.error(`gigaam-ctl: неизвестная команда "${op}" (status|free|wake|report|transcribe)`)
		process.exit(1)
	}
	if (op === 'report') {
		runReport().catch(error => {
			console.error(`gigaam-ctl: не удалось собрать отчёт: ${error instanceof Error ? error.message : error}`)
			process.exitCode = 1
		})
	} else if (op === 'transcribe') {
		runTranscribe().catch(error => {
			console.error(`gigaam-ctl: ${error instanceof Error ? error.message : error}`)
			process.exitCode = 1
		})
	} else {
		runSocketOp()
	}
}

/** Run one socket command (status/free/wake) and print the answer. */
function runSocketOp() {
	const socket = connect(socketPath)
	let buffer = ''
	let settled = false

	/** Print one answer and exit. */
	function finish(payload, code) {
		if (settled) return
		settled = true
		clearTimeout(timer)
		console.log(JSON.stringify(payload, null, 2))
		socket.destroy()
		process.exit(code)
	}

	const timer = setTimeout(() => {
		finish({ ok: false, code: 'timeout', message: 'провайдер не ответил за 5000 мс' }, 1)
	}, 5000)
	timer.unref?.()

	socket.setEncoding('utf8')
	socket.on('connect', () => {
		socket.write(JSON.stringify({ op }) + '\n')
	})
	socket.on('data', chunk => {
		buffer += chunk
		const newline = buffer.indexOf('\n')
		if (newline < 0) return
		const line = buffer.slice(0, newline).trim()
		if (line === '') return
		try {
			const answer = JSON.parse(line)
			finish(answer, answer.ok === true ? 0 : 1)
		} catch {
			finish({ ok: false, code: 'bad-answer', raw: line.slice(0, 500) }, 1)
		}
	})
	socket.on('error', error => {
		if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
			finish({
				ok: false,
				code: 'not-running',
				message: 'провайдер GigaAM не запущен (нет control.sock); команда wake поднимет его из плагина',
				socketPath,
			}, 2)
			return
		}
		finish({ ok: false, code: error.code ?? 'error', message: error.message }, 1)
	})
}

/** `transcribe`: file mode without the plugin host or control socket. */
async function runTranscribe() {
	const file = positional[1] ?? flagValue('--file', undefined)
	if (typeof file !== 'string' || file.trim() === '') {
		console.error('gigaam-ctl: transcribe: укажите путь к аудиофайлу')
		process.exitCode = 2
		return
	}
	let mode = flagValue('--mode', 'auto')
	if (!['auto', 'inline', 'file'].includes(mode)) {
		console.error('gigaam-ctl: --mode должен быть auto, inline или file')
		process.exitCode = 2
		return
	}
	const outPath = flagValue('--out', undefined)
	if (outPath !== undefined && mode === 'inline') {
		console.error('gigaam-ctl: --out нельзя сочетать с --mode inline')
		process.exitCode = 2
		return
	}
	if (outPath !== undefined && mode === 'auto') mode = 'file'

	const backend = flagValue('--backend', process.platform === 'win32' ? 'cpu' : 'auto')
	if (!['auto', 'gpu', 'cpu'].includes(backend)) {
		console.error('gigaam-ctl: --backend должен быть auto, gpu или cpu')
		process.exitCode = 2
		return
	}
	const modelDir = flagValue('--model-dir', join(engineRoot, 'models'))
	const modelPath = flagValue('--model', join(modelDir, MODEL_FILE))
	const windowMs = Number(flagValue('--window-ms', '24000'))
	const explicitWorkerPath = flagValue('--worker', null)
	const workerPath = resolveWorkerBinary(engineRoot, explicitWorkerPath)
	const workerPathExplicit = typeof explicitWorkerPath === 'string' && explicitWorkerPath !== ''
	const settings = loadSettings(engineRoot)
	const controller = new AbortController()
	let interrupts = 0
	const onSigint = () => {
		interrupts += 1
		if (interrupts === 1) {
			controller.abort()
			return
		}
		process.exit(130)
	}
	process.on('SIGINT', onSigint)
	let lastPercent = -1
	let progressLine = ''
	const clearProgress = () => {
		if (progressLine === '') return
		process.stderr.write('\r' + ' '.repeat(progressLine.length) + '\r')
		progressLine = ''
	}
	const onProgress = progress => {
		if (process.stderr.isTTY !== true) return
		if (progress.phase === 'start') return
		const percent = Number.isFinite(progress.percent)
			? Math.round(progress.percent)
			: (progress.totalMs > 0 ? Math.min(99, Math.round((progress.doneMs / progress.totalMs) * 100)) : undefined)
		if (percent === undefined || percent === lastPercent) return
		lastPercent = percent
		clearProgress()
		progressLine = `Расшифровка: ${percent}%`
		process.stderr.write(progressLine)
	}
	try {
		const result = await transcribeFile({
			config: {
				engineRoot,
				workerPath,
				workerPathExplicit,
				modelDir,
				modelPath,
				backend,
				windowMs: Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 24_000,
				startupTimeoutMs: 120_000,
				fileStallTimeoutMs: 300_000,
				maxLogBytes: 65_536,
			},
			settings,
			file,
			mode,
			outPath,
			workspaceDir: process.cwd(),
			signal: controller.signal,
			onProgress,
			spillOnLimit: false,
		})
		clearProgress()
		if (result.mode === 'file') {
			console.log(result.path)
		} else if (result.text !== '') {
			console.log(result.text)
		} else {
			console.error('gigaam-ctl: речь не распознана')
		}
	} catch (error) {
		clearProgress()
		if (error?.name === 'AbortError' || controller.signal.aborted) {
			console.error('gigaam-ctl: расшифровка отменена')
			process.exitCode = 130
			return
		}
		throw error
	} finally {
		process.off('SIGINT', onSigint)
	}
}

/** Best-effort one-shot query of the control socket; undefined when unreachable. */
function querySocket(request) {
	return new Promise(resolve => {
		const socket = connect(socketPath)
		let buffer = ''
		let done = false
		const settle = value => {
			if (done) return
			done = true
			clearTimeout(timer)
			socket.destroy()
			resolve(value)
		}
		const timer = setTimeout(() => settle(undefined), 2000)
		timer.unref?.()
		socket.setEncoding('utf8')
		socket.on('connect', () => {
			socket.write(JSON.stringify(request) + '\n')
		})
		socket.on('data', chunk => {
			buffer += chunk
			const newline = buffer.indexOf('\n')
			if (newline < 0) return
			const line = buffer.slice(0, newline).trim()
			try {
				settle(JSON.parse(line))
			} catch {
				settle(undefined)
			}
		})
		socket.on('error', () => settle(undefined))
	})
}

function formatBytes(bytes) {
	if (bytes === undefined || bytes === null) return '—'
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
	if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
	return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

/** Human-readable "path (size)" or "path (NOT FOUND)". */
function fileInfo(path) {
	try {
		const stat = statSync(path)
		if (stat.isFile()) return `${path} (${formatBytes(stat.size)})`
	} catch {
		/* fall through to NOT FOUND */
	}
	return `${path} (NOT FOUND)`
}

/**
 * Best-effort `--version` probe of the worker binary, so `gigaam-ctl report`
 * can tell an old binary (unknown-argument, silent) from a new one. Resolves
 * undefined when the binary is missing, silent or does not support the flag;
 * the report must not fail because of it.
 */
function queryWorkerVersion(workerPath, timeoutMs = 2000) {
	return new Promise(resolve => {
		if (!existsSync(workerPath)) {
			resolve(undefined)
			return
		}
		const child = spawn(workerPath, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] })
		let buffer = ''
		let settled = false
		const settle = value => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			try { child.kill('SIGTERM') } catch { /* already gone */ }
			resolve(value)
		}
		const timer = setTimeout(() => settle(undefined), timeoutMs)
		timer.unref?.()
		child.stdout.setEncoding('utf8')
		child.stdout.on('data', chunk => {
			buffer += chunk
			const newline = buffer.indexOf('\n')
			if (newline >= 0) {
				const first = buffer.slice(0, newline).trim()
				settle(first === '' ? undefined : first)
			}
		})
		child.on('error', () => settle(undefined))
		child.on('exit', () => {
			const first = buffer.trim().split('\n')[0]
			settle(first === '' ? undefined : first)
		})
	})
}

async function runReport() {
	const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
	const workerPath = resolveWorkerBinary(engineRoot, null)
	const modelPath = join(engineRoot, 'models', MODEL_FILE)
	const live = await querySocket({ op: 'report' })

	const lines = []
	lines.push('GigaAM STT diagnostic report')
	lines.push('================================')
	lines.push('')
	lines.push('Environment')
	lines.push(`  platform : ${process.platform} ${process.arch}`)
	lines.push(`  os       : ${osType()} ${osRelease()}`)
	lines.push(`  node     : ${process.version}`)
	lines.push(`  cpu      : ${cpus()[0]?.model ?? 'unknown'}`)
	lines.push(`  memory   : ${formatBytes(totalmem())}`)
	lines.push('')
	lines.push('Plugin')
	lines.push(`  version  : ${pkg.version}`)
	lines.push('')
	lines.push('Engine')
	const workerState = existsSync(workerPath) && process.platform !== 'win32'
		? (isExecutable(workerPath) ? ' [executable]' : ' [NOT EXECUTABLE]')
		: ''
	lines.push(`  worker   : ${fileInfo(workerPath)}${workerState}`)
	const workerVersion = await queryWorkerVersion(workerPath)
	lines.push(`  wversion : ${workerVersion ?? '—'}`)
	const packageWorker = optionalDependencyBinary()
	const packageState = packageWorker === undefined
		? 'worker package not installed'
		: fileInfo(packageWorker) + (existsSync(packageWorker) && process.platform !== 'win32'
			? (isExecutable(packageWorker) ? ' [executable]' : ' [NOT EXECUTABLE]')
			: '')
	lines.push(`  package  : ${packageState}`)
	lines.push(`  model    : ${fileInfo(modelPath)}`)
	lines.push('')
	lines.push('Provider')
	if (live === undefined) {
		lines.push('  running  : no (control socket unreachable)')
		lines.push('  note     : start the plugin, then run `gigaam-ctl report` again for live state')
	} else if (live.ok !== true) {
		lines.push(`  running  : error (${live.code ?? 'unknown'}${live.message ? `: ${live.message}` : ''})`)
	} else {
		lines.push('  running  : yes')
		lines.push(`  phase    : ${live.phase ?? '—'}`)
		lines.push(`  pid      : ${live.pid ?? '—'}`)
		lines.push(`  rss      : ${formatBytes(live.rssBytes)}`)
		lines.push(`  backend  : ${live.backend ?? '—'}`)
		const tail = String(live.logTail ?? '').trim()
		if (tail !== '') {
			lines.push('  log tail :')
			for (const tailLine of tail.slice(-1200).split('\n')) lines.push(`    ${tailLine}`)
		}
	}
	lines.push('')

	const text = lines.join('\n')
	const phase = live?.phase ?? 'not-running'
	const title = `[report] ${process.platform}/${process.arch} — ${phase}`
	const body = [
		'### What happened',
		'',
		'<!-- Describe what you did and what you expected. -->',
		'',
		'### Steps to reproduce',
		'',
		'1. ',
		'2. ',
		'',
		'### Diagnostic report',
		'',
		'```text',
		text,
		'```',
	].join('\n')

	console.log(text)
	console.log('')
	console.log('File an issue (pre-filled):')
	console.log(`${REPO}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`)

	process.exitCode = 0
}
