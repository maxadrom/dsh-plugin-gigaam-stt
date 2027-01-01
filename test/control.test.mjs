import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:net'

import { ControlServer, normalizeConfig } from '../lib/index.js'

const IS_WINDOWS = process.platform === 'win32'

/** Minimal worker the control server reports about. */
const workerStub = {
	status: async () => ({ phase: 'ready', pid: 4242 }),
	warm: async () => {},
	report: async () => ({ phase: 'ready', logTail: '' }),
	freeMemory: async () => ({ wasRunning: false, freedBytes: 0 }),
}

function makeServer(dir, logger, overrides = {}) {
	const config = normalizeConfig({
		engineRoot: dir,
		workerPath: join(dir, 'missing-worker'),
		controlSocket: true,
		...overrides,
	})
	return new ControlServer(workerStub, config, logger)
}

/** One request over the real Unix socket; resolves with the parsed answer. */
function ask(socketPath, request) {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath)
		let buffer = ''
		const timer = setTimeout(() => {
			socket.destroy()
			reject(new Error('control socket did not answer'))
		}, 2000)
		timer.unref?.()
		socket.setEncoding('utf8')
		socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'))
		socket.on('data', chunk => {
			buffer += chunk
			const newline = buffer.indexOf('\n')
			if (newline < 0) return
			clearTimeout(timer)
			socket.destroy()
			resolve(JSON.parse(buffer.slice(0, newline)))
		})
		socket.on('error', error => {
			clearTimeout(timer)
			reject(error)
		})
	})
}

test('a second server never takes a live socket; stopping it keeps the first alive', { skip: IS_WINDOWS }, async () => {
	const dir = mkdtempSync(join(tmpdir(), 'gigaam-control-'))
	const warnings = []
	const logger = { info() {}, warn: message => warnings.push(String(message)), debug() {}, error() {} }
	const first = makeServer(dir, logger)
	const second = makeServer(dir, logger)
	try {
		assert.equal(await first.start(), true)
		const path = first.config.controlSocketPath
		const live = await ask(path, { op: 'status' })
		assert.equal(live.ok, true)
		assert.equal(live.phase, 'ready')

		assert.equal(await second.start(), false)
		assert.equal(existsSync(path), true, 'the live socket file must survive')
		assert.equal(warnings.some(message => message.includes('контрольный сокет')), true)

		await second.stop()
		assert.equal(existsSync(path), true, 'a non-listening stop must not delete a foreign socket')

		const stillLive = await ask(path, { op: 'status' })
		assert.equal(stillLive.ok, true, 'the first server must keep answering')

		await first.stop()
		assert.equal(existsSync(path), false, 'the listening server removes its own socket')
	} finally {
		await first.stop()
		await second.stop()
	}
})

test('a stale socket file without a listener is replaced', { skip: IS_WINDOWS }, async () => {
	const dir = mkdtempSync(join(tmpdir(), 'gigaam-control-'))
	const server = makeServer(dir, { info() {}, warn() {}, debug() {}, error() {} })
	try {
		const path = server.config.controlSocketPath
		// A listener that died without removing its file: a child listening on
		// the path is SIGKILLed, which leaves the socket file behind (a graceful
		// close would unlink it, a crash does not).
		const holder = spawn(process.execPath, [
			'-e',
			`import { createServer } from 'node:net'; createServer(() => {}).listen(${JSON.stringify(path)})`,
		], { stdio: 'ignore' })
		try {
			const startedAt = Date.now()
			while (!existsSync(path)) {
				if (Date.now() - startedAt > 3000) throw new Error('stale socket was never created')
				await new Promise(resolve => setTimeout(resolve, 20))
			}
			holder.kill('SIGKILL')
			await new Promise(resolve => holder.once('exit', resolve))
			assert.equal(existsSync(path), true)

			assert.equal(await server.start(), true)
			const live = await ask(path, { op: 'status' })
			assert.equal(live.ok, true)

			await server.stop()
			assert.equal(existsSync(path), false)
		} finally {
			if (holder.exitCode === null && !holder.killed) holder.kill('SIGKILL')
		}
	} finally {
		await server.stop()
	}
})

test('the socket file is created with 0600 permissions', { skip: IS_WINDOWS }, async () => {
	const dir = mkdtempSync(join(tmpdir(), 'gigaam-control-'))
	const server = makeServer(dir, { info() {}, warn() {}, debug() {}, error() {} })
	try {
		assert.equal(await server.start(), true)
		const mode = statSync(server.config.controlSocketPath).mode & 0o777
		assert.equal(mode, 0o600)
	} finally {
		await server.stop()
	}
})
