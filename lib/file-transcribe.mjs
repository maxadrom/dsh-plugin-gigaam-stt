/**
 * Voice-note file transcription core shared by the DSH tool and gigaam-ctl.
 *
 * Spawns a dedicated `gigaam-worker --file-worker` process (the warm dictation
 * worker is never used), reads progress/paragraph frames, decides inline vs
 * Markdown by audio duration, and guards the model context with a character
 * limit and a short preview. Imports only node: builtins.
 */

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'

import { resolveOutputDir } from './settings.mjs'
import { isExecutable, workerPackageBinary } from './worker-path.mjs'

export const MAX_INLINE_CHARS = 16_000
export const PREVIEW_CHARS = 1_000
const CANCEL_GRACE_MS = 3_000
const EXIT_GRACE_MS = 1_500

export function abortError(message = 'GigaAM: расшифровка отменена') {
	const error = new Error(message)
	error.name = 'AbortError'
	return error
}

export function formatTimestamp(ms) {
	const total = Math.max(0, Math.floor(Number(ms) / 1000))
	const h = Math.floor(total / 3600)
	const m = Math.floor((total % 3600) / 60)
	const s = total % 60
	const pad = value => String(value).padStart(2, '0')
	return `[${pad(h)}:${pad(m)}:${pad(s)}]`
}

export function previewOf(text, limit = PREVIEW_CHARS) {
	const value = String(text ?? '')
	if (limit <= 0) return ''
	if (value.length <= limit) return value
	const cut = value.slice(0, limit)
	const space = cut.lastIndexOf(' ')
	const end = space > Math.floor(limit * 0.6) ? space : cut.length
	return cut.slice(0, end).trimEnd() + '…'
}

/** Resolve the Markdown output path (default: workspace/cwd; configured dir overrides). */
export function resolveMarkdownPath({ file, settings, workspaceDir, outPath }) {
	if (typeof outPath === 'string' && outPath.trim() !== '') {
		return { path: resolve(outPath), explicit: true }
	}
	const dir = resolveOutputDir(settings?.outputDir, workspaceDir)
	const base = basename(file, extname(file)) || 'transcript'
	let candidate = join(dir, `${base}.md`)
	if (!existsSync(candidate)) return { path: candidate, explicit: false }
	for (let index = 2; index < 10_000; index += 1) {
		candidate = join(dir, `${base} (${index}).md`)
		if (!existsSync(candidate)) return { path: candidate, explicit: false }
	}
	return { path: join(dir, `${base} (${Date.now()}).md`), explicit: false }
}

class MarkdownWriter {
	constructor({ file, settings, workspaceDir, outPath }) {
		const resolved = resolveMarkdownPath({ file, settings, workspaceDir, outPath })
		this.path = resolved.path
		this.explicit = resolved.explicit
		this.dir = dirname(this.path)
		mkdirSync(this.dir, { recursive: true })
		this.temp = join(
			this.dir,
			`.${basename(this.path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
		)
		this.fd = openSync(this.temp, 'wx', 0o600)
		this.timestamps = settings?.timestamps === true
		this.count = 0
		this.closed = false
	}

	append(segment) {
		if (this.closed) return
		const prefix = this.timestamps ? `${formatTimestamp(segment.startMs)} ` : ''
		const text = `${prefix}${String(segment.text ?? '').trim()}\n\n`
		writeSync(this.fd, text, null, 'utf8')
		this.count += 1
	}

	finish() {
		if (this.closed) return this.path
		this.closed = true
		try { closeSync(this.fd) } catch { /* already closed */ }
		try {
			if (this.explicit && existsSync(this.path)) unlinkSync(this.path)
			renameSync(this.temp, this.path)
		} catch (error) {
			try { unlinkSync(this.temp) } catch { /* best effort */ }
			throw error
		}
		return this.path
	}

	abort() {
		if (this.closed) return
		this.closed = true
		try { closeSync(this.fd) } catch { /* already closed */ }
		try { unlinkSync(this.temp) } catch { /* best effort */ }
	}
}

function decideMode(requested, settings, audioSeconds) {
	if (requested === 'file') return { mode: 'file', reason: 'override' }
	if (requested === 'inline') return { mode: 'inline', reason: 'override' }
	if (!Number.isFinite(audioSeconds) || audioSeconds <= 0) return { mode: 'inline', reason: 'duration' }
	if (settings.inlineMaxSeconds === 0) return { mode: 'file', reason: 'duration' }
	if (audioSeconds <= settings.inlineMaxSeconds) return { mode: 'inline', reason: 'duration' }
	return { mode: 'file', reason: 'duration' }
}

function workerArgs(config) {
	const args = []
	if (typeof config.modelPath === 'string' && config.modelPath !== '' && existsSync(config.modelPath)) {
		args.push('--model', config.modelPath)
	}
	args.push(
		'--model-dir', config.modelDir,
		'--backend', config.backend ?? (process.platform === 'win32' ? 'cpu' : 'auto'),
		'--window-ms', String(config.windowMs ?? 24_000),
		'--file-worker',
	)
	return args
}

/**
 * Alternative worker package binary for a non-explicit `engine/bin` worker that
 * lacks `--file-worker` support. An explicit `workerPath` is never replaced;
 * `config.workerPackagePath` is a test seam (undefined → ask the resolver).
 */
function fallbackWorkerPath(config, currentWorkerPath) {
	if (config.workerPathExplicit === true) return undefined
	const candidate = Object.prototype.hasOwnProperty.call(config, 'workerPackagePath')
		? config.workerPackagePath
		: workerPackageBinary()
	if (typeof candidate !== 'string' || candidate === '') return undefined
	if (resolve(candidate) === resolve(currentWorkerPath)) return undefined
	if (!existsSync(candidate) || !isExecutable(candidate)) return undefined
	return candidate
}

function killChild(child) {
	try { child.stdin?.end() } catch { /* already gone */ }
	try { child.kill('SIGTERM') } catch { /* already gone */ }
	const timer = setTimeout(() => {
		try { child.kill('SIGKILL') } catch { /* already gone */ }
	}, EXIT_GRACE_MS)
	timer.unref?.()
}

/**
 * Transcribe one audio file.
 *
 * @param {object} options
 * @param {object} options.config provider/CLI config (workerPath, modelDir, modelPath, backend, windowMs, ...)
 * @param {object} options.settings voice-notes settings
 * @param {string} options.file absolute audio path
 * @param {'auto'|'inline'|'file'} [options.mode]
 * @param {string} [options.workspaceDir] project/session directory for default output
 * @param {string} [options.outPath] explicit Markdown path (CLI --out)
 * @param {AbortSignal} [options.signal]
 * @param {(progress: object) => void} [options.onProgress]
 * @param {boolean} [options.spillOnLimit] spill inline to file over maxInlineChars
 * @param {number} [options.maxInlineChars]
 * @param {number} [options.previewChars]
 */
export async function transcribeFile(options) {
	const {
		config,
		settings,
		file,
		mode: requestedMode = 'auto',
		workspaceDir,
		outPath,
		signal,
		onProgress,
		logger,
		spillOnLimit = true,
		maxInlineChars = MAX_INLINE_CHARS,
		previewChars = PREVIEW_CHARS,
	} = options
	if (requestedMode !== 'auto' && requestedMode !== 'inline' && requestedMode !== 'file') {
		throw new Error('GigaAM: mode должен быть auto, inline или file')
	}
	if (typeof file !== 'string' || file.trim() === '') throw new Error('GigaAM: не указан путь к аудиофайлу')
	const sourcePath = resolve(file)
	if (!existsSync(sourcePath)) {
		const error = new Error(`GigaAM: файл не найден: ${sourcePath}`)
		error.code = 'file-not-found'
		throw error
	}
	let stat
	try { stat = statSync(sourcePath) } catch (error) {
		throw new Error(`GigaAM: не удалось прочитать файл ${sourcePath}: ${error.message}`)
	}
	if (!stat.isFile()) throw new Error(`GigaAM: путь не является файлом: ${sourcePath}`)
	if (stat.size === 0) throw new Error(`GigaAM: файл пустой: ${sourcePath}`)
	if (typeof outPath === 'string' && outPath.trim() !== '' && resolve(outPath) === sourcePath) {
		throw new Error('GigaAM: нельзя сохранять расшифровку поверх исходного аудиофайла')
	}
	if (signal?.aborted) throw abortError()

	const workerPath = config.workerPath
	if (typeof workerPath !== 'string' || !existsSync(workerPath)) {
		throw new Error(
			`GigaAM: воркер не найден (${workerPath ?? 'не задан'}). Соберите его из rust/ (scripts/build-rust-worker.sh) `
			+ 'или установите платформенный пакет с готовым бинарём.',
		)
	}
	const startupTimeoutMs = Number.isFinite(config.startupTimeoutMs) && config.startupTimeoutMs > 0
		? config.startupTimeoutMs
		: 120_000
	const stallTimeoutMs = Number.isFinite(config.fileStallTimeoutMs) && config.fileStallTimeoutMs > 0
		? config.fileStallTimeoutMs
		: 300_000
	const maxLogBytes = Number.isFinite(config.maxLogBytes) && config.maxLogBytes > 0
		? config.maxLogBytes
		: 64 * 1024
	const cwd = typeof config.engineRoot === 'string' && existsSync(config.engineRoot)
		? config.engineRoot
		: homedir()

	const runWorker = workerBinary => new Promise((resolvePromise, rejectPromise) => {
		let settled = false
		let writer
		let started = false
		let targetMode // 'inline' | 'file'
		let reason
		let audioSeconds = 0
		let startProgress = 0
		let paragraphs = []
		let inlineChars = 0
		let previewText = ''
		let previewTruncated = false
		let segCount = 0
		let logTail = ''
		let buffer = ''
		let startupTimer
		let stallTimer
		let cancelTimer
		let exitTimer

		const child = spawn(workerBinary, workerArgs(config), {
			cwd,
			env: { ...process.env },
			stdio: ['pipe', 'pipe', 'pipe'],
		})

		const clearTimers = () => {
			clearTimeout(startupTimer)
			clearTimeout(stallTimer)
			clearTimeout(cancelTimer)
			clearTimeout(exitTimer)
		}

		const cleanupWriter = (keep) => {
			if (writer === undefined) return
			if (!keep) {
				try { writer.abort() } catch { /* best effort */ }
			}
			writer = undefined
		}

		const settleReject = (error, { kill = false } = {}) => {
			if (settled) return
			settled = true
			clearTimers()
			signal?.removeEventListener('abort', onAbort)
			cleanupWriter(false)
			if (kill) killChild(child)
			rejectPromise(error)
		}

		const settleResolve = value => {
			if (settled) return
			settled = true
			clearTimers()
			signal?.removeEventListener('abort', onAbort)
			try { child.stdin?.end() } catch { /* already gone */ }
			exitTimer = setTimeout(() => killChild(child), EXIT_GRACE_MS)
			exitTimer.unref?.()
			resolvePromise(value)
		}

		const resetStall = () => {
			clearTimeout(stallTimer)
			stallTimer = setTimeout(() => {
				settleReject(new Error(
					`GigaAM: файловый воркер не присылает прогресс более ${Math.round(stallTimeoutMs / 1000)} с`,
				), { kill: true })
			}, stallTimeoutMs)
			stallTimer.unref?.()
		}

		const onAbort = () => {
			if (settled) return
			if (!started) {
				settleReject(abortError(), { kill: true })
				return
			}
			try {
				child.stdin.write(JSON.stringify({ id: 1, type: 'cancel' }) + '\n')
			} catch { /* worker may already be gone */ }
			clearTimeout(cancelTimer)
			cancelTimer = setTimeout(() => {
				settleReject(abortError(), { kill: true })
			}, CANCEL_GRACE_MS)
			cancelTimer.unref?.()
		}

		const ensureWriter = () => {
			if (writer !== undefined) return writer
			writer = new MarkdownWriter({
				file: sourcePath,
				settings,
				workspaceDir,
				outPath,
			})
			return writer
		}

		const appendPreview = text => {
			if (!text || previewText.length > previewChars * 2) return
			const piece = (previewText === '' ? '' : '\n\n') + text
			const remaining = previewChars + 1 - previewText.length
			if (piece.length <= remaining && previewText.length + piece.length <= previewChars) {
				previewText += piece
				return
			}
			const room = previewChars - previewText.length
			if (room > 0) previewText += piece.slice(0, room)
			previewTruncated = true
		}

		const addSegment = segment => {
			const text = String(segment.text ?? '').trim()
			if (text === '') return
			segCount += 1
			appendPreview(text)
			if (targetMode === 'file') {
				ensureWriter().append({ ...segment, text })
				return
			}
			// inline
			const addition = (paragraphs.length === 0 ? '' : '\n\n') + text
			if (spillOnLimit && inlineChars + addition.length > maxInlineChars) {
				// Spill accumulated paragraphs and the rest into a file.
				reason = 'too-long'
				targetMode = 'file'
				const w = ensureWriter()
				for (const paragraph of paragraphs) {
					w.append({ startMs: paragraph.startMs, endMs: paragraph.endMs, text: paragraph.text })
				}
				w.append({ ...segment, text })
				paragraphs = []
				inlineChars = 0
				return
			}
			paragraphs.push({ startMs: segment.startMs, endMs: segment.endMs, text })
			inlineChars += addition.length
		}

		const finalize = frame => {
			const actualSeconds = Number.isFinite(Number(frame.audioSeconds))
				? Number(frame.audioSeconds)
				: audioSeconds
			const totalChars = Number.isFinite(Number(frame.chars))
				? Number(frame.chars)
				: (targetMode === 'file'
					? paragraphs.reduce((sum, p) => sum + p.text.length, 0)
					: inlineChars)
			if (segCount === 0) {
				// Nothing was recognized: no empty Markdown file is created (the
				// temp writer is removed) and the caller gets an empty text result.
				cleanupWriter(false)
				settleResolve({
					mode: 'inline',
					text: '',
					audioSeconds: actualSeconds,
					paragraphs: 0,
					chars: 0,
					reason: 'no-speech',
				})
				return
			}
			if (targetMode === 'file') {
				const w = ensureWriter()
				const path = w.finish()
				writer = undefined
				settleResolve({
					mode: 'file',
					path,
					audioSeconds: actualSeconds,
					paragraphs: segCount,
					chars: totalChars,
					preview: previewText + (previewTruncated ? '…' : ''),
					reason,
					timestamps: settings?.timestamps === true,
				})
				return
			}
			const text = paragraphs.map(paragraph => paragraph.text).join('\n\n')
			settleResolve({
				mode: 'inline',
				text,
				audioSeconds: actualSeconds,
				paragraphs: segCount,
				chars: totalChars,
				reason,
			})
		}

		const onFrame = frame => {
			if (frame === null || typeof frame !== 'object') return
			if (signal?.aborted) {
				if (frame.type === 'cancelled') settleReject(abortError())
				else settleReject(abortError(), { kill: true })
				return
			}
			resetStall()
			if (frame.type === 'ready') {
				clearTimeout(startupTimer)
				started = true
				try {
					child.stdin.write(JSON.stringify({ id: 1, file: sourcePath }) + '\n')
				} catch (error) {
					settleReject(new Error(`GigaAM: не удалось отправить файл воркеру: ${error.message}`), { kill: true })
				}
				return
			}
			if (frame.type === 'start') {
				audioSeconds = Number(frame.audioSeconds) || 0
				startProgress = audioSeconds
				const decision = decideMode(requestedMode, settings, audioSeconds)
				targetMode = decision.mode
				reason = decision.reason
				if (targetMode === 'file') {
					try {
						ensureWriter()
					} catch (error) {
						settleReject(error, { kill: true })
						return
					}
				}
				try { onProgress?.({ phase: 'start', audioSeconds, mode: targetMode }) } catch { /* observer must not break transcription */ }
				return
			}
			if (frame.type === 'progress') {
				try {
					onProgress?.({
						phase: frame.phase ?? 'transcribe',
						doneMs: Number(frame.doneMs) || 0,
						totalMs: Number(frame.totalMs) || Math.round(startProgress * 1000),
						percent: Number(frame.percent),
					})
				} catch { /* observer must not break transcription */ }
				return
			}
			if (frame.type === 'segment') {
				if (targetMode === undefined) return
				try {
					addSegment(frame)
				} catch (error) {
					settleReject(error, { kill: true })
				}
				return
			}
			if (frame.type === 'result') {
				try {
					finalize(frame)
				} catch (error) {
					settleReject(error, { kill: true })
				}
				return
			}
			if (frame.type === 'error') {
				const error = new Error(String(frame.message ?? 'GigaAM: ошибка файловой расшифровки'))
				if (typeof frame.code === 'string') error.code = frame.code
				settleReject(error)
				return
			}
			if (frame.type === 'cancelled') {
				settleReject(abortError())
				return
			}
			if (frame.type === 'fatal') {
				settleReject(new Error(String(frame.message ?? 'GigaAM: воркер не смог загрузить модель')))
			}
		}

		child.stdin.on('error', () => { /* reported by exit handler */ })
		child.stdout.setEncoding('utf8')
		child.stderr.setEncoding('utf8')
		child.stderr.on('data', chunk => {
			logTail = (logTail + chunk).slice(-maxLogBytes)
		})
		child.stdout.on('data', chunk => {
			buffer += chunk
			while (true) {
				const newline = buffer.indexOf('\n')
				if (newline < 0) break
				const line = buffer.slice(0, newline).trim()
				buffer = buffer.slice(newline + 1)
				if (line === '') continue
				let frame
				try { frame = JSON.parse(line) } catch {
					logger?.warn?.('GigaAM: неожиданная строка файлового воркера', line.slice(0, 200))
					continue
				}
				if (!settled) onFrame(frame)
			}
		})
		child.on('error', error => {
			settleReject(new Error(`GigaAM: не удалось запустить файловый воркер (${workerBinary}): ${error.message}`))
		})
		child.on('exit', (code, exitSignal) => {
			if (settled) return
			const tail = logTail.trim() === '' ? '' : `\n${logTail.slice(-800)}`
			if (signal?.aborted) {
				settleReject(abortError())
				return
			}
			if (/--file-worker|неизвестный аргумент/.test(logTail)) {
				const error = new Error(
					'GigaAM: установленный воркер не поддерживает файловый режим (--file-worker). '
					+ 'Обновите платформенный worker-пакет или соберите воркер из rust/.',
				)
				error.code = 'file-worker-unsupported'
				settleReject(error)
				return
			}
			const detail = exitSignal ? `сигнал ${exitSignal}` : `код ${code}`
			settleReject(new Error(
				`GigaAM: файловый воркер завершился (${detail}) до результата${started ? '' : ' (старт)'}${tail}`,
			))
		})

		startupTimer = setTimeout(() => {
			settleReject(new Error(
				`GigaAM: файловый воркер не загрузился за ${startupTimeoutMs} мс`
				+ (logTail.trim() === '' ? '' : `\n${logTail.slice(-800)}`),
			), { kill: true })
		}, startupTimeoutMs)
		startupTimer.unref?.()

		if (signal !== undefined && signal !== null) {
			if (signal.aborted) {
				onAbort()
				return
			}
			signal.addEventListener('abort', onAbort, { once: true })
		}
	})

	try {
		return await runWorker(workerPath)
	} catch (error) {
		if (error?.code !== 'file-worker-unsupported') throw error
		const fallback = fallbackWorkerPath(config, workerPath)
		if (fallback === undefined) throw error
		logger?.warn?.(`GigaAM: воркер ${workerPath} не поддерживает --file-worker, пробую ${fallback}`)
		return await runWorker(fallback)
	}
}
