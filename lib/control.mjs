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
 *
 * Usage:
 *   node lib/control.mjs [status|free|wake|report] [--engine-root PATH] [--socket PATH]
 *
 * Exit codes: 0 = command succeeded, 1 = provider answered with an error,
 * 2 = the provider is not running (no control socket).
 */

import { connect } from 'node:net'
import { readFileSync, statSync } from 'node:fs'
import { homedir, cpus, totalmem, type as osType, release as osRelease } from 'node:os'
import { join } from 'node:path'

import { resolveWorkerBinary } from './worker-path.mjs'

const REPO = 'https://github.com/maxadrom/dsh-plugin-gigaam-stt'
const MODEL_FILE = 'gigaam-v4-e2e-rnnt-Q8_0.gguf'

const args = process.argv.slice(2)
const positional = args.filter(argument => !argument.startsWith('--'))
const op = positional[0] ?? 'status'

/** Read `--flag value` from the command line. */
function flagValue(name, fallback) {
	const index = args.indexOf(name)
	if (index < 0 || index + 1 >= args.length) return fallback
	return args[index + 1]
}

const engineRoot = flagValue('--engine-root', join(homedir(), '.dsh', 'speech-to-text', 'gigaam'))
const socketPath = flagValue('--socket', join(engineRoot, 'control.sock'))

if (!['status', 'free', 'wake', 'report'].includes(op)) {
	console.error(`gigaam-ctl: неизвестная команда "${op}" (status|free|wake|report)`)
	process.exit(1)
}

if (op === 'report') {
	runReport().catch(error => {
		console.error(`gigaam-ctl: не удалось собрать отчёт: ${error instanceof Error ? error.message : error}`)
		process.exitCode = 1
	})
} else {
	runSocketOp()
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
	lines.push(`  worker   : ${fileInfo(workerPath)}`)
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
