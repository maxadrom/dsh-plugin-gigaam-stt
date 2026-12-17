#!/usr/bin/env node
/**
 * Manual real-worker harness for the 0.7.0 file mode.
 *
 *   node test/file-mode.mjs [--worker PATH] [--model PATH]
 *
 * Converts the checked-in WAV fixture to M4A, MP3, FLAC and OGG with ffmpeg,
 * runs gigaam-worker --file-worker on each format, and checks results and the
 * explicit Opus/AMR errors.
 */

import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const flag = (name, fallback) => {
	const index = args.indexOf(name)
	return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback
}
const worker = resolve(flag('--worker', join(ROOT, 'rust/target/release/gigaam-worker')))
const model = resolve(flag('--model', process.env.GIGAAM_MODEL
	?? join(homedir(), '.dsh/speech-to-text/gigaam/models/gigaam-v4-e2e-rnnt-Q8_0.gguf')))
const fixture = join(ROOT, 'test/fixtures/gigaam-fixture.wav')

if (!existsSync(worker)) { console.error('worker not found: ' + worker); process.exit(1) }
if (!existsSync(fixture)) { console.error('fixture not found: ' + fixture); process.exit(1) }
if (!existsSync(model)) { console.error('model not found: ' + model); process.exit(1) }

const tmp = mkdtempSync(join(tmpdir(), 'gigaam-file-mode-'))

function convert(extension, extra = []) {
	const out = join(tmp, `fixture.${extension}`)
	const result = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', fixture, ...extra, out], { encoding: 'utf8' })
	return result.status === 0 ? out : undefined
}

function run(file, { cancel = false } = {}) {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(worker, ['--file-worker', '--model', model, '--backend', 'auto'], {
			stdio: ['pipe', 'pipe', 'pipe'],
		})
		const frames = []
		let buffer = ''
		let log = ''
		let timer
		child.stdin.on('error', () => {})
		child.stderr.setEncoding('utf8')
		child.stderr.on('data', chunk => { log += chunk })
		child.stdout.setEncoding('utf8')
		child.stdout.on('data', chunk => {
			buffer += chunk
			while (true) {
				const newline = buffer.indexOf('\n')
				if (newline < 0) break
				const line = buffer.slice(0, newline).trim()
				buffer = buffer.slice(newline + 1)
				if (line === '') continue
				try { frames.push(JSON.parse(line)) } catch { /* ignore */ }
				const frame = frames[frames.length - 1]
				if (cancel && frame.type === 'progress' && timer === undefined) {
					timer = setTimeout(() => {
						try { child.stdin.write(JSON.stringify({ id: 1, type: 'cancel' }) + '\n') } catch { /* gone */ }
					}, 100)
				}
			}
		})
		child.on('error', rejectRun)
		child.on('exit', code => {
			if (timer !== undefined) clearTimeout(timer)
			resolveRun({ code, frames, log })
		})
		child.stdin.write(JSON.stringify({ id: 1, file }) + '\n')
	})
}

let failed = false
try {
	const cases = [
		['wav', fixture],
		['m4a', convert('m4a', ['-c:a', 'aac', '-b:a', '128k'])],
		['mp3', convert('mp3', ['-b:a', '128k'])],
		['flac', convert('flac')],
		['ogg', convert('ogg')],
	]
	for (const [name, file] of cases) {
		if (file === undefined) { console.log(`SKIP ${name}: ffmpeg did not create the fixture`); continue }
		const { code, frames } = await run(file)
		const errors = frames.filter(frame => frame.type === 'error')
		const result = frames.find(frame => frame.type === 'result')
		const text = frames.filter(frame => frame.type === 'segment').map(frame => frame.text).join(' ')
		const ok = code === 0 && result !== undefined && errors.length === 0 && /проверка/.test(text)
		console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}: ${text.slice(0, 100)}`)
		if (!ok) failed = true
	}
	const opus = convert('opus', ['-c:a', 'libopus'])
	if (opus !== undefined) {
		const { frames } = await run(opus)
		const error = frames.find(frame => frame.type === 'error')
		const ok = error?.code === 'unsupported-format' && /Opus/.test(error?.message ?? '')
		console.log(`${ok ? 'OK  ' : 'FAIL'} opus error: ${error?.message ?? 'no error'}`)
		if (!ok) failed = true
	}
	const amr = join(tmp, 'fake.amr')
	writeFileSync(amr, '#!AMR\n')
	const amrError = (await run(amr)).frames.find(frame => frame.type === 'error')
	const amrOk = amrError?.code === 'unsupported-format' && /AMR/.test(amrError?.message ?? '')
	console.log(`${amrOk ? 'OK  ' : 'FAIL'} amr error: ${amrError?.message ?? 'no error'}`)
	if (!amrOk) failed = true
} finally {
	try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
}
process.exit(failed ? 1 : 0)
