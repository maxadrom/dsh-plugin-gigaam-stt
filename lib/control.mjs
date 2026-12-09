#!/usr/bin/env node
/**
 * gigaam-ctl — provider-side memory control for dsh-plugin-gigaam-stt.
 *
 * The provider exposes a local control socket next to its engine:
 *
 *   status  — phase, pid, live RSS, queue depth, idle release countdown
 *   free    — stop the worker now and report freed bytes (refused while a
 *             transcription is in flight)
 *   wake    — start and warm the worker, report the cold-start time
 *
 * Usage:
 *   node lib/control.mjs [status|free|wake] [--engine-root PATH] [--socket PATH]
 *
 * Exit codes: 0 = command succeeded, 1 = provider answered with an error,
 * 2 = the provider is not running (no control socket).
 */

import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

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

if (!['status', 'free', 'wake'].includes(op)) {
	console.error(`gigaam-ctl: неизвестная команда "${op}" (status|free|wake)`)
	process.exit(1)
}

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
