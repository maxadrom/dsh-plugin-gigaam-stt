import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { apply, name, inject } from '../lib/index.js'
import { loadSettings } from '../lib/settings.mjs'

function boot(engineRoot) {
	const providers = []
	const tools = []
	const routes = []
	const ctx = {
		logger: { info() {}, warn() {}, debug() {}, error() {} },
		get() { return undefined },
		effect(fn) { return fn() },
		speechToText: { register(provider) { providers.push(provider); return () => {} } },
		inject(deps, callback) {
			const child = {
				effect: ctx.effect,
				get: ctx.get,
				logger: ctx.logger,
				tools: { register(tool) { tools.push(tool); return () => {} } },
				webServer: { register(route) { routes.push(route); return () => {} } },
			}
			callback(child)
		},
	}
	apply(ctx, {
		engineRoot,
		workerPath: join(engineRoot, 'missing-worker'),
		modelDir: join(engineRoot, 'models'),
		modelPath: join(engineRoot, 'models', 'missing.gguf'),
		allowModelDownload: false,
		prewarm: false,
		controlSocket: false,
	})
	return { providers, tools, routes }
}

function request(route, { method = 'GET', body, peer, headers = {} } = {}) {
	return new Promise((resolve, reject) => {
		const payload = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
		const req = Readable.from(payload)
		req.method = method
		// Mutations default to the content-type the plugin client sends.
		req.headers = { ...(method === 'PUT' || method === 'POST' ? { 'content-type': 'application/json' } : {}), ...headers }
		const res = {
			status: undefined,
			headers: undefined,
			writeHead(status, headers) { this.status = status; this.headers = headers },
			end(text) {
				try { resolve({ status: this.status, headers: this.headers, body: JSON.parse(text) }) } catch (error) { reject(error) }
			},
		}
		Promise.resolve(route.handler(req, res, peer)).catch(reject)
	})
}

test('apply registers provider with auto-only language, tool and settings route without breaking dictation', () => {
	const engineRoot = mkdtempSync(join(tmpdir(), 'gigaam-index-'))
	const { providers, tools, routes } = boot(engineRoot)
	assert.equal(name, 'gigaam-stt')
	assert.deepEqual(inject, ['speechToText'])
	assert.equal(providers.length, 1)
	assert.deepEqual(providers[0].info.languages, ['auto'])
	assert.equal(providers[0].info.id, 'gigaam-local')
	assert.equal(typeof providers[0].transcribe, 'function')
	assert.equal(typeof providers[0].preparation.snapshot, 'function')
	assert.equal(tools.length, 1)
	assert.equal(tools[0].name, 'transcribe_audio')
	assert.equal(routes.length, 1)
	assert.equal(routes[0].path, '/dsh-plugin-gigaam-stt/api/settings')
})

test('settings endpoint: owner can read and write, others are refused, validation errors are 400', async () => {
	const engineRoot = mkdtempSync(join(tmpdir(), 'gigaam-index-'))
	const { routes } = boot(engineRoot)
	const route = routes[0]
	const owner = { principal: { kind: 'owner' } }
	const initial = await request(route, { peer: owner })
	assert.equal(initial.status, 200)
	assert.deepEqual(initial.body.settings, { inlineMaxSeconds: 300, outputDir: '', timestamps: false })
	assert.equal(initial.body.defaults.inlineMaxSeconds, 300)

	const updated = await request(route, {
		method: 'PUT',
		peer: owner,
		body: { inlineMaxSeconds: 120, outputDir: '~/notes', timestamps: true },
	})
	assert.equal(updated.status, 200)
	assert.deepEqual(updated.body.settings, { inlineMaxSeconds: 120, outputDir: '~/notes', timestamps: true })
	assert.deepEqual(loadSettings(engineRoot), { inlineMaxSeconds: 120, outputDir: '~/notes', timestamps: true })

	const denied = await request(route, { peer: { principal: { kind: 'guest' } } })
	assert.equal(denied.status, 403)
	assert.equal(denied.body.ok, false)

	const bad = await request(route, { method: 'PUT', peer: owner, body: { inlineMaxSeconds: -5 } })
	assert.equal(bad.status, 400)
	assert.equal(bad.body.ok, false)

	const badJson = await request(route, { method: 'PUT', peer: owner, body: '{bad' })
	assert.equal(badJson.status, 400)

	const method = await request(route, { method: 'DELETE', peer: owner })
	assert.equal(method.status, 405)
})

test('settings endpoint refuses cross-site changes, non-JSON bodies and keeps the DSH 0.2 branch', async () => {
	const engineRoot = mkdtempSync(join(tmpdir(), 'gigaam-index-'))
	const { routes } = boot(engineRoot)
	const route = routes[0]
	const HOST = '127.0.0.1:3080'
	const ORIGIN = `http://${HOST}`

	// DSH 0.2.2 passes no peer at all: reads stay open, and a same-origin
	// change still saves.
	const anonymousRead = await request(route)
	assert.equal(anonymousRead.status, 200)
	const noPeerSameOrigin = await request(route, {
		method: 'PUT',
		headers: { host: HOST, origin: ORIGIN },
		body: { timestamps: true },
	})
	assert.equal(noPeerSameOrigin.status, 200)
	assert.equal(loadSettings(engineRoot).timestamps, true)

	const crossSite = await request(route, {
		method: 'PUT',
		headers: { host: HOST, origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' },
		body: { outputDir: '~/evil' },
	})
	assert.equal(crossSite.status, 403)
	const foreignOrigin = await request(route, {
		method: 'PUT',
		headers: { host: HOST, origin: 'http://evil.example' },
		body: { outputDir: '~/evil' },
	})
	assert.equal(foreignOrigin.status, 403)
	const opaqueOrigin = await request(route, {
		method: 'PUT',
		headers: { host: HOST, origin: 'null' },
		body: { outputDir: '~/evil' },
	})
	assert.equal(opaqueOrigin.status, 403)
	assert.deepEqual(loadSettings(engineRoot), { inlineMaxSeconds: 300, outputDir: '', timestamps: true })

	const plainBody = await request(route, {
		method: 'PUT',
		headers: { 'content-type': 'text/plain', host: HOST },
		body: '{bad',
	})
	assert.equal(plainBody.status, 415)
	const noContentType = await request(route, {
		method: 'PUT',
		headers: { host: HOST, 'content-type': undefined },
		body: '{"timestamps": false}',
	})
	assert.equal(noContentType.status, 415)
	assert.equal(loadSettings(engineRoot).timestamps, true)

	// A request shaped like the plugin client's: same-origin PUT with JSON.
	const clientLike = await request(route, {
		method: 'PUT',
		headers: { host: HOST, origin: ORIGIN },
		body: { settings: { inlineMaxSeconds: 60 } },
	})
	assert.equal(clientLike.status, 200)
	assert.deepEqual(clientLike.body.settings, { inlineMaxSeconds: 60, outputDir: '', timestamps: true })
})
