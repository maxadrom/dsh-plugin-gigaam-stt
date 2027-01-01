/**
 * dsh-plugin-gigaam-stt — host half.
 *
 * Registers a local Russian/English speech recognizer (`gigaam-local`) with the
 * speech-to-text service and keeps one warm worker alive. The worker is a Rust
 * binary (rust/src, wavo + GGUF) carrying GigaAM v4 from
 * `~/.dsh/speech-to-text/gigaam`; it speaks a line-delimited JSON protocol over
 * stdio. The plugin only spawns it, speaks the protocol and owns the process
 * lifecycle:
 *
 * - a bounded queue (`maxPending`) so several recordings never interleave;
 * - a one-shot fallback (`gigaam-worker --once`) when the warm process dies, so a
 *   crash costs seconds instead of failing the dictation;
 * - an idle release timer, plus a provider-side memory control exposed on a
 *   local control socket (`lib/control.mjs`): live RSS, "free now" with the
 *   freed byte count, and refusal while a transcription is in flight.
 *
 * The plugin deliberately imports nothing but `node:` builtins: a `link:`
 * package in the profile then needs no dependency graph, no peer versions and
 * no build step.
 */

import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveWorkerBinary } from './worker-path.mjs'
import { DEFAULT_VOICE_NOTES, loadSettings, saveSettings } from './settings.mjs'
import { createTranscribeAudioTool } from './tool.mjs'

const IS_MACOS = process.platform === 'darwin'

const DEFAULTS = {
	providerId: 'gigaam-local',
	backend: 'auto',
	windowMs: 24_000,
	recycleAfterRequests: 0,
	allowModelDownload: true,
	maxAudioBytes: 8 * 1024 * 1024,
	maxPending: 4,
	startupTimeoutMs: 120_000,
	inferenceTimeoutMs: 60_000,
	downloadTimeoutMs: 30 * 60_000,
	progressIntervalMs: 100,
	fileStallTimeoutMs: 300_000,
	idleTimeoutMs: 600_000,
	prewarm: true,
	oneShotFallback: true,
	controlSocket: true,
	maxLogBytes: 64 * 1024,
}

/** GGUF model the Rust worker loads by default. */
const DEFAULT_MODEL_FILE = 'gigaam-v4-e2e-rnnt-Q8_0.gguf'
/** Default footprint cap: a runaway worker is released instead of sitting in swap. */
const FOOTPRINT_LIMIT = Math.round(1.5 * 1024 ** 3)

const INFO_NAME = 'GigaAM v4 (RNNT)'
/** Origin wavo's hub downloads from; the single explicit preparation source. */
const DOWNLOAD_SOURCE = 'https://huggingface.co'
/** Preparation steps shown by the speech UI, in order. */
const PREP_STEPS = [{ kind: 'check' }, { kind: 'model' }, { kind: 'load' }]
const PREP_REASONS = ['network', 'dns', 'timeout', 'certificate', 'http', 'integrity', 'storage', 'unknown']

/** Build an AbortError-shaped rejection so callers can tell cancellation apart. */
function abortError() {
	const error = new Error('GigaAM: распознавание отменено')
	error.name = 'AbortError'
	return error
}

/** AbortError-shaped rejection for preparation cancellation. */
function prepareCancelError() {
	const error = new Error('GigaAM: подготовка модели отменена')
	error.name = 'AbortError'
	return error
}

/**
 * Localized Error from a worker `error` frame, carrying the additive `code`
 * (`audio`/`inference`) the host branches on; old binaries send no code and
 * the error passes the fallback chain unchanged.
 */
function workerFrameError(message) {
	const error = new Error(String(message.message ?? 'GigaAM: ошибка распознавания'))
	if (typeof message.code === 'string') error.workerCode = message.code
	return error
}

/** Safe, structured download diagnostics from a `--download` fatal frame. */
function classifyDownloadFailure(message) {
	return {
		resource: String(message.resource ?? DEFAULT_MODEL_FILE),
		source: DOWNLOAD_SOURCE,
		reason: PREP_REASONS.includes(message.reason) ? message.reason : 'unknown',
		...(message.status !== undefined ? { status: Number(message.status) } : {}),
		...(message.code !== undefined ? { code: String(message.code) } : {}),
	}
}

/** Localized preparation error carrying its public `download` diagnostics. */
function downloadError(download) {
	const suffix = [
		download.code === undefined ? '' : ` (${download.code})`,
		download.status === undefined ? '' : ` (HTTP ${download.status})`,
	].join('')
	const error = new Error(
		`GigaAM: не удалось скачать ${download.resource} с ${download.source}: ${download.reason}${suffix}`,
	)
	error.download = download
	return error
}

/** Non-negative finite number, or undefined for a stale worker that omits it. */
function toFinite(value) {
	const number = Number(value)
	return Number.isFinite(number) && number >= 0 ? number : undefined
}

/** Windows native crash codes (NTSTATUS) worth decoding in the toast. */
const WINDOWS_CRASH = {
	3221225477: 'ACCESS_VIOLATION — нативный сбой драйвера GPU или DLL', // 0xC0000005
	3221226505: 'STACK_BUFFER_OVERRUN', // 0xC0000409
	3221225725: 'STACK_OVERFLOW', // 0xC00000FD
	3221225781: 'DLL_NOT_FOUND — не хватает системной DLL', // 0xC0000135
}

/** Human-readable worker exit: decode Windows crash codes, attach stderr and backend. */
function describeWorkerExit(code, logTail, hint) {
	const tail = logTail.trim() === '' ? '' : `\n${logTail.slice(-800)}`
	const suffix = hint === undefined ? '' : ` · ${hint}`
	const unsigned = typeof code === 'number' ? code >>> 0 : undefined
	if (unsigned !== undefined && WINDOWS_CRASH[unsigned] !== undefined) {
		return new Error(`GigaAM: воркер упал: ${WINDOWS_CRASH[unsigned]} (0x${unsigned.toString(16).toUpperCase()})${suffix}${tail}`)
	}
	if (code === null || code === undefined) {
		return new Error(`GigaAM: воркер завершился по сигналу${suffix}${tail}`)
	}
	return new Error(`GigaAM: воркер завершился (код ${code})${suffix}${tail}`)
}

/** Validate deployment configuration without failing composition. */
export function normalizeConfig(raw) {
	const source = raw !== null && typeof raw === 'object' ? raw : {}
	const engineRoot = typeof source.engineRoot === 'string' && source.engineRoot !== ''
		? source.engineRoot
		: join(homedir(), '.dsh', 'speech-to-text', 'gigaam')
	const explicitWorkerPath = typeof source.workerPath === 'string' && source.workerPath !== ''
		? source.workerPath
		: null
	const workerPath = explicitWorkerPath ?? resolveWorkerBinary(engineRoot, null)
	const modelsRoot = join(engineRoot, 'models')
	const modelDir = typeof source.modelDir === 'string' && source.modelDir !== ''
		? source.modelDir
		: modelsRoot
	const modelPath = typeof source.modelPath === 'string' && source.modelPath !== ''
		? source.modelPath
		: join(modelsRoot, DEFAULT_MODEL_FILE)
	const number = (value, fallback, minimum) =>
		typeof value === 'number' && Number.isFinite(value) && value >= minimum ? value : fallback
	return {
		providerId: typeof source.providerId === 'string' && source.providerId !== ''
			? source.providerId
			: DEFAULTS.providerId,
		engineRoot,
		workerPath,
		workerPathExplicit: explicitWorkerPath !== null,
		modelDir,
		modelPath,
		backend: source.backend === 'gpu' || source.backend === 'cpu' || source.backend === 'auto'
			? source.backend
			: (process.platform === 'win32' ? 'cpu' : DEFAULTS.backend),
		windowMs: number(source.windowMs, DEFAULTS.windowMs, 1),
		recycleAfterRequests: number(source.recycleAfterRequests, DEFAULTS.recycleAfterRequests, 0),
		allowModelDownload: source.allowModelDownload !== false,
		maxFootprintBytes: number(source.maxFootprintBytes, FOOTPRINT_LIMIT, 0),
		maxAudioBytes: number(source.maxAudioBytes, DEFAULTS.maxAudioBytes, 1024),
		maxPending: number(source.maxPending, DEFAULTS.maxPending, 1),
		startupTimeoutMs: number(source.startupTimeoutMs, DEFAULTS.startupTimeoutMs, 1),
		inferenceTimeoutMs: number(source.inferenceTimeoutMs, DEFAULTS.inferenceTimeoutMs, 1),
		downloadTimeoutMs: number(source.downloadTimeoutMs, DEFAULTS.downloadTimeoutMs, 1),
		progressIntervalMs: number(source.progressIntervalMs, DEFAULTS.progressIntervalMs, 1),
		fileStallTimeoutMs: number(source.fileStallTimeoutMs, DEFAULTS.fileStallTimeoutMs, 1000),
		idleTimeoutMs: number(source.idleTimeoutMs, DEFAULTS.idleTimeoutMs, 0),
		prewarm: source.prewarm !== false,
		oneShotFallback: source.oneShotFallback !== false,
		controlSocket: source.controlSocket !== false,
		controlSocketPath: typeof source.controlSocketPath === 'string' && source.controlSocketPath !== ''
			? source.controlSocketPath
			: join(engineRoot, 'control.sock'),
		maxLogBytes: number(source.maxLogBytes, DEFAULTS.maxLogBytes, 1024),
	}
}

/** Live resident set size of a process, or undefined when `ps` cannot answer. */
function processRssBytes(pid) {
	return new Promise(resolve => {
		if (pid === undefined) {
			resolve(undefined)
			return
		}
		try {
			execFile('/bin/ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 2000 }, (error, stdout) => {
				if (error) {
					resolve(undefined)
					return
				}
				const kilobytes = Number.parseInt(String(stdout).trim(), 10)
				resolve(Number.isFinite(kilobytes) && kilobytes > 0 ? kilobytes * 1024 : undefined)
			})
		} catch {
			resolve(undefined)
		}
	})
}

/** Units that `/usr/bin/footprint` prints, in bytes. */
const FOOTPRINT_UNITS = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }

/**
 * Physical footprint of a process — the number Activity Monitor shows, which
 * counts Metal/GPU buffers that `ps rss` can miss entirely. macOS only;
 * resolves to undefined when `footprint` is unavailable or too slow.
 */
function processFootprintBytes(pid) {
	return new Promise(resolve => {
		if (pid === undefined || !IS_MACOS) {
			resolve(undefined)
			return
		}
		try {
			execFile('/usr/bin/footprint', ['-p', String(pid)], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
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
				const value = Number.parseFloat(match[1].replace(',', '.'))
				const bytes = Number.isFinite(value) ? Math.round(value * FOOTPRINT_UNITS[match[2].toUpperCase()]) : undefined
				resolve(bytes)
			})
		} catch {
			resolve(undefined)
		}
	})
}

/**
 * Supervise one worker: spawn on demand, serialize recordings, restart after
 * failures, release the process after an idle period.
 */
export class GigaamWorker {
	constructor(config, logger) {
		this.config = config
		this.logger = logger
		this.child = undefined
		this.ready = undefined
		this.resolveReady = undefined
		this.rejectReady = undefined
		this.readyTimer = undefined
		this.pending = new Map()
		this.queued = 0
		this.sequence = 0
		this.output = ''
		this.logTail = ''
		this.tail = Promise.resolve()
		this.idleTimer = undefined
		this.idleReleaseAt = undefined
		this.disposed = false
		this.phase = 'idle'
		this.startedAt = undefined
		this.readyAt = undefined
		this.lastUsedAt = undefined
	}

	/** Resolve once the worker has loaded and warmed the model. */
	async warm() {
		await this.ensureStarted()
	}

	/** Executable, argv and env for the worker. */
	#command(once, backendOverride) {
		const { workerPath, modelPath, modelDir, backend, windowMs, recycleAfterRequests, maxAudioBytes } = this.config
		const args = []
		// The hub stores the GGUF in an HF snapshot layout; pass an explicit path
		// only when it actually exists, otherwise let the worker resolve it.
		if (existsSync(modelPath)) args.push('--model', modelPath)
		args.push(
			'--model-dir', modelDir,
			'--backend', backendOverride ?? backend,
			'--max-audio-bytes', String(maxAudioBytes),
			'--window-ms', String(windowMs),
		)
		if (once) args.push('--once')
		else if (recycleAfterRequests > 0) args.push('--max-requests', String(recycleAfterRequests))
		return { command: workerPath, args, env: { ...process.env } }
	}

	async ensureStarted() {
		if (this.ready !== undefined) return await this.ready
		if (this.disposed) throw new Error('GigaAM: провайдер уже выгружен')
		const { engineRoot, startupTimeoutMs } = this.config
		const cwd = existsSync(engineRoot) ? engineRoot : homedir()
		const { command, args, env } = this.#command(false)
		if (!existsSync(command)) {
			throw new Error(
				`GigaAM: воркер не найден (${command}). Соберите его из rust/ (scripts/build-rust-worker.sh) `
				+ 'или установите платформенный пакет с готовым бинарём.',
			)
		}
		this.output = ''
		this.logTail = ''
		this.phase = 'starting'
		this.startedAt = Date.now()
		const child = spawn(command, args, {
			cwd,
			env,
			stdio: ['pipe', 'pipe', 'pipe'],
		})
		this.child = child
		child.stdin.on('error', () => {
			/* EPIPE while the worker dies is reported by the exit handler */
		})
		child.stdout.setEncoding('utf8')
		child.stderr.setEncoding('utf8')
		child.stdout.on('data', chunk => {
			// Frames from a process the supervisor already replaced are ignored:
			// its exit event may land after a newer worker started.
			if (this.child !== child) return
			this.#onStdout(chunk)
		})
		child.stderr.on('data', chunk => {
			if (this.child !== child) return
			this.logTail = (this.logTail + chunk).slice(-this.config.maxLogBytes)
		})
		child.on('error', error => {
			if (this.child !== child) return
			this.#fail(new Error(
				`GigaAM: не удалось запустить воркер (${command}): ${error.message}`,
			))
		})
		child.on('exit', (code, signal) => {
			if (this.child !== child) return
			// A worker that retires itself (--max-requests) exits 0 with nothing
			// pending: that is a clean standby, not a failure.
			if (code === 0 && signal === null && this.pending.size === 0 && this.ready !== undefined) {
				this.#retire()
				return
			}
			const detail = signal === null || signal === undefined ? `код ${code}` : `сигнал ${signal}`
			this.#fail(new Error(`GigaAM: воркер завершился (${detail})`))
		})
		this.ready = new Promise((resolve, reject) => {
			this.resolveReady = resolve
			this.rejectReady = reject
		})
		this.readyTimer = setTimeout(() => {
			this.#fail(new Error(
				`GigaAM: воркер не загрузился за ${startupTimeoutMs} мс${this.#logHint()}`,
			))
		}, startupTimeoutMs)
		this.readyTimer.unref?.()
		return await this.ready
	}

	#logHint() {
		const tail = this.logTail.trim()
		return tail === '' ? '' : `\n${tail.slice(-800)}`
	}

	#markReady() {
		clearTimeout(this.readyTimer)
		this.readyTimer = undefined
		this.phase = 'ready'
		this.readyAt = Date.now()
		const resolve = this.resolveReady
		this.resolveReady = undefined
		this.rejectReady = undefined
		resolve?.()
	}

	/** Reject startup and every accepted job, then drop the process. */
	#fail(error) {
		clearTimeout(this.readyTimer)
		this.readyTimer = undefined
		const hint = this.#logHint()
		const failure = hint === '' || error.message.includes(hint.trim())
			? error
			: new Error(`${error.message}${hint}`)
		const rejectReady = this.rejectReady
		this.resolveReady = undefined
		this.rejectReady = undefined
		this.ready = undefined
		// Any failure leaves the supervisor without a process: report standby,
		// never a stale starting/ready phase that outlives the child.
		this.phase = 'standby'
		this.#terminateChild()
		rejectReady?.(failure)
		for (const [id, entry] of this.pending) {
			this.pending.delete(id)
			entry.cleanup()
			entry.reject(failure)
		}
	}

	/** Drop a worker that retired itself; the next recording spawns a new one. */
	#retire() {
		clearTimeout(this.readyTimer)
		this.readyTimer = undefined
		this.resolveReady = undefined
		this.rejectReady = undefined
		this.ready = undefined
		this.child = undefined
		this.phase = 'standby'
		this.readyAt = undefined
	}

	#terminateChild() {
		const child = this.child
		this.child = undefined
		if (child === undefined || child.exitCode !== null) return
		try {
			child.kill('SIGTERM')
		} catch {
			/* already gone */
		}
		const escalate = setTimeout(() => {
			try {
				child.kill('SIGKILL')
			} catch {
				/* already gone */
			}
		}, 2000)
		escalate.unref?.()
	}

	#onStdout(chunk) {
		this.output += chunk
		while (true) {
			const newline = this.output.indexOf('\n')
			if (newline < 0) return
			const line = this.output.slice(0, newline).trim()
			this.output = this.output.slice(newline + 1)
			if (line === '') continue
			let message
			try {
				message = JSON.parse(line)
			} catch {
				this.logger?.warn?.('GigaAM: неожиданная строка от воркера', line.slice(0, 200))
				continue
			}
			if (message.type === 'ready') {
				this.#markReady()
				continue
			}
			if (message.type === 'fatal') {
				this.#fail(new Error(String(message.message ?? 'GigaAM: воркер не смог загрузить модель')))
				continue
			}
			const entry = this.pending.get(message.id)
			if (entry === undefined) continue
			this.pending.delete(message.id)
			entry.cleanup()
			if (message.type === 'error') {
				entry.reject(workerFrameError(message))
			} else entry.resolve({
				text: String(message.text ?? ''),
				audioSeconds: message.audioSeconds,
				inferenceSeconds: toFinite(message.inferenceSeconds)
					?? (entry.inferenceStartedAt === undefined ? 0 : (Date.now() - entry.inferenceStartedAt) / 1000),
			})
		}
	}

	#send(payload) {
		const child = this.child
		if (child === undefined || child.stdin === null || child.stdin.destroyed) {
			throw new Error('GigaAM: воркер недоступен')
		}
		child.stdin.write(JSON.stringify(payload) + '\n')
	}

	/** Run recordings one at a time so one worker never interleaves inference. */
	async enqueue(run, signal) {
		if (signal?.aborted) throw abortError()
		if (this.queued >= this.config.maxPending) {
			throw new Error(`GigaAM: очередь распознавания заполнена (максимум ${this.config.maxPending})`)
		}
		this.queued += 1
		const job = this.tail.then(async () => {
			if (signal?.aborted) throw abortError()
			return await run()
		})
		this.tail = job.then(() => undefined, () => undefined)
		try {
			return await job
		} finally {
			this.queued -= 1
		}
	}

	async transcribe(input, signal) {
		const audio = input?.audio
		if (audio === undefined || audio === null || audio.length < 44) {
			throw new Error('GigaAM: пустой аудиофрагмент')
		}
		const wav = Buffer.from(audio)
		if (wav.length > this.config.maxAudioBytes) {
			throw new Error(`GigaAM: аудиофрагмент слишком большой (${wav.length} байт)`)
		}
		const language = typeof input?.language === 'string' ? input.language : 'auto'
		return await this.enqueue(async () => {
			this.lastUsedAt = Date.now()
			try {
				return await this.#request(wav, language, signal)
			} catch (error) {
				if (signal?.aborted || error?.name === 'AbortError') throw error
				// The warm worker itself rejected the input (bad base64, size
				// limit, not a WAV): a fresh process and a CPU retry would fail
				// the same way, so the error reaches the caller immediately.
				if (error?.workerCode === 'audio') throw error
				if (!this.config.oneShotFallback) throw error
				this.logger?.warn?.(
					'GigaAM: тёплый воркер недоступен, пробую одноразовый запуск',
					error instanceof Error ? error.message : error,
				)
				try {
					const result = await this.oneShot(wav, language, signal, this.config.backend)
					this.lastUsedAt = Date.now()
					return result
				} catch (fallbackError) {
					if (signal?.aborted || fallbackError?.name === 'AbortError') throw fallbackError
					if (fallbackError?.workerCode === 'audio') throw fallbackError
					// A native GPU crash never surfaces as an `Err`: the process dies,
					// so a one-shot with the same backend would crash identically.
					if (this.config.backend === 'auto' || this.config.backend === 'gpu') {
						this.logger?.warn?.(
							'GigaAM: GPU-путь упал, пробую CPU',
							fallbackError instanceof Error ? fallbackError.message : fallbackError,
						)
						const result = await this.oneShot(wav, language, signal, 'cpu')
						this.lastUsedAt = Date.now()
						return result
					}
					throw fallbackError
				}
			}
		}, signal)
	}

	/**
	 * Transcribe through a short-lived process (model load included).
	 * Used when the warm worker cannot serve the request.
	 */
	async oneShot(wav, language, signal, backendOverride) {
		signal?.throwIfAborted?.()
		const startedAt = Date.now()
		const { engineRoot, startupTimeoutMs, inferenceTimeoutMs } = this.config
		const effectiveBackend = backendOverride ?? this.config.backend
		const cwd = existsSync(engineRoot) ? engineRoot : homedir()
		const { command, args, env } = this.#command(true, backendOverride)
		const child = spawn(command, args, {
			cwd,
			env,
			stdio: ['pipe', 'pipe', 'pipe'],
		})
		let logTail = ''
		child.stderr.setEncoding('utf8')
		child.stderr.on('data', chunk => {
			logTail = (logTail + chunk).slice(-this.config.maxLogBytes)
		})
		child.stdin.on('error', () => {})
		const id = ++this.sequence
		const timeout = startupTimeoutMs + inferenceTimeoutMs
		return await new Promise((resolve, reject) => {
			let settled = false
			let buffer = ''
			const finish = (callback, value) => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				if (signal !== undefined && signal !== null) signal.removeEventListener('abort', onAbort)
				try {
					child.kill('SIGTERM')
				} catch {
					/* already gone */
				}
				callback(value)
			}
			const onAbort = () => finish(reject, abortError())
			const timer = setTimeout(() => {
				finish(reject, new Error(`GigaAM: одноразовый запуск не уложился в ${timeout} мс${logTail.trim() === '' ? '' : `\n${logTail.slice(-800)}`}`))
			}, timeout)
			timer.unref?.()
			if (signal !== undefined && signal !== null) {
				if (signal.aborted) {
					finish(reject, abortError())
					return
				}
				signal.addEventListener('abort', onAbort, { once: true })
			}
			child.stdout.setEncoding('utf8')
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
					if (message.type === 'error' || message.type === 'fatal') {
						finish(reject, message.type === 'error' ? workerFrameError(message) : new Error(String(message.message ?? 'GigaAM: ошибка распознавания')))
						return
					}
					if (message.id === id && message.type === 'result') {
						finish(resolve, {
							text: String(message.text ?? ''),
							audioSeconds: message.audioSeconds,
							inferenceSeconds: toFinite(message.inferenceSeconds) ?? (Date.now() - startedAt) / 1000,
						})
						return
					}
				}
			})
			child.on('error', error => {
				finish(reject, new Error(`GigaAM: не удалось запустить одноразовый воркер: ${error.message}`))
			})
			child.on('exit', code => {
				finish(reject, describeWorkerExit(code, logTail, `backend=${effectiveBackend}`))
			})
			try {
				child.stdin.write(JSON.stringify({ id, wav: wav.toString('base64'), language }) + '\n')
				child.stdin.end()
			} catch (error) {
				finish(reject, error)
			}
		})
	}

	async #request(wav, language, signal) {
		await this.ensureStarted()
		signal?.throwIfAborted?.()
		clearTimeout(this.idleTimer)
		this.idleTimer = undefined
		this.idleReleaseAt = undefined
		const inferenceStartedAt = Date.now()
		const id = ++this.sequence
		return await new Promise((resolve, reject) => {
			const entry = { cleanup: () => {}, reject, resolve, inferenceStartedAt }
			const finish = () => {
				if (entry.timer !== undefined) clearTimeout(entry.timer)
				if (entry.signal !== undefined) entry.signal.removeEventListener('abort', entry.onAbort)
			}
			entry.cleanup = finish
			entry.timer = setTimeout(() => {
				this.pending.delete(id)
				finish()
				reject(new Error(
					`GigaAM: распознавание не завершилось за ${this.config.inferenceTimeoutMs} мс`,
				))
				this.#fail(new Error('GigaAM: воркер перезапущен после таймаута'))
			}, this.config.inferenceTimeoutMs)
			entry.timer.unref?.()
			if (signal !== undefined && signal !== null) {
				entry.signal = signal
				entry.onAbort = () => {
					this.pending.delete(id)
					finish()
					reject(abortError())
				}
				if (signal.aborted) {
					entry.onAbort()
					return
				}
				signal.addEventListener('abort', entry.onAbort, { once: true })
			}
			this.pending.set(id, entry)
			try {
				this.#send({ id, wav: wav.toString('base64'), language })
			} catch (error) {
				this.pending.delete(id)
				finish()
				reject(error)
			}
		}).finally(() => {
			this.#scheduleIdle()
			void this.#guardFootprint()
		})
	}

	#scheduleIdle() {
		if (this.disposed || this.config.idleTimeoutMs <= 0 || this.pending.size > 0) return
		clearTimeout(this.idleTimer)
		this.idleReleaseAt = Date.now() + this.config.idleTimeoutMs
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined
			this.idleReleaseAt = undefined
			if (this.pending.size === 0) this.stop()
		}, this.config.idleTimeoutMs)
		this.idleTimer.unref?.()
	}

	/**
	 * Release a worker that grew past the configured footprint cap. The model
	 * loads in well under a second, so a cold start is cheaper than letting a
	 * runaway process sit in swap.
	 */
	async #guardFootprint() {
		const limit = this.config.maxFootprintBytes
		if (limit <= 0 || this.pending.size > 0) return
		const pid = this.child?.pid
		if (pid === undefined) return
		const bytes = await processFootprintBytes(pid)
		if (bytes === undefined) return
		this.lastFootprintBytes = bytes
		if (bytes <= limit || this.pending.size > 0 || this.child?.pid !== pid) return
		this.logger?.info?.(
			`GigaAM: воркер занимал ${(bytes / 1024 ** 3).toFixed(1)} ГБ `
			+ `(предел ${(limit / 1024 ** 3).toFixed(1)} ГБ), выгружаю`,
		)
		this.stop()
	}

	/** Report process state and live memory for the control socket. */
	async status() {
		const pid = this.child?.pid
		const [rssBytes, footprintBytes] = await Promise.all([
			processRssBytes(pid),
			processFootprintBytes(pid),
		])
		if (footprintBytes !== undefined) this.lastFootprintBytes = footprintBytes
		return {
			providerId: this.config.providerId,
			phase: this.phase,
			backend: this.config.backend,
			pid,
			rssBytes,
			footprintBytes,
			lastFootprintBytes: this.lastFootprintBytes,
			pending: this.pending.size,
			queued: this.queued,
			modelDir: this.config.modelDir,
			modelPath: this.config.modelPath,
			workerPath: this.config.workerPath,
			startedAt: this.startedAt,
			readyAt: this.readyAt,
			lastUsedAt: this.lastUsedAt,
			idleTimeoutMs: this.config.idleTimeoutMs,
			idleReleaseAt: this.idleReleaseAt,
		}
	}

	/**
	 * Diagnostic snapshot for `gigaam-ctl report`: live status plus the worker's
	 * stderr tail and the effective configuration, so a GitHub issue carries
	 * everything needed to reproduce the problem.
	 */
	async report() {
		const status = await this.status()
		return {
			...status,
			allowModelDownload: this.config.allowModelDownload,
			logTail: this.logTail,
		}
	}

	/**
	 * Release the worker and report the memory it was holding.
	 * Refuses while a transcription is in flight so a dictation is never cut.
	 */
	async freeMemory() {
		if (this.pending.size > 0) {
			const error = new Error('GigaAM: идёт распознавание, освобождение недоступно')
			error.code = 'busy'
			throw error
		}
		const pid = this.child?.pid
		const [beforeRss, beforeFootprint] = await Promise.all([
			processRssBytes(pid),
			processFootprintBytes(pid),
		])
		const wasRunning = this.child !== undefined
		this.stop()
		return {
			wasRunning,
			freedBytes: beforeRss,
			freedFootprintBytes: beforeFootprint,
			pidBefore: pid,
			phase: this.phase,
		}
	}

	/** Release the process but keep the configuration; the next call respawns. */
	stop() {
		if (this.ready === undefined && this.child === undefined) {
			this.phase = 'standby'
			return
		}
		const rejectReady = this.rejectReady
		this.resolveReady = undefined
		this.rejectReady = undefined
		this.ready = undefined
		clearTimeout(this.readyTimer)
		this.readyTimer = undefined
		this.phase = 'standby'
		this.readyAt = undefined
		rejectReady?.(new Error('GigaAM: воркер остановлен'))
		for (const [id, entry] of this.pending) {
			this.pending.delete(id)
			entry.cleanup()
			entry.reject(new Error('GigaAM: воркер остановлен'))
		}
		this.#terminateChild()
	}

	async dispose() {
		this.disposed = true
		clearTimeout(this.idleTimer)
		this.idleTimer = undefined
		this.idleReleaseAt = undefined
		await this.tail
		this.stop()
	}
}

/**
 * Local control socket: `status`, `free`, `wake` for the provider's process.
 * Line-delimited JSON in, line-delimited JSON out.
 *
 * A second DSH session must never take the socket away from the first: before
 * replacing an existing socket file the server probes whether a live provider
 * still answers on it, and a server that never listened (foreign or busy path)
 * does not delete the file on stop. Limitation: the second instance stays
 * without a control socket and `gigaam-ctl` keeps serving the first one;
 * per-instance sockets are out of scope.
 */
export class ControlServer {
	constructor(worker, config, logger) {
		this.worker = worker
		this.config = config
		this.logger = logger
		this.server = undefined
		/** Whether this instance created and is listening on the socket file. */
		this.listening = false
	}

	/** Whether a live peer answers on the socket path (short-lived probe). */
	#peerAlive(socketPath) {
		return new Promise(resolve => {
			const probe = connect(socketPath)
			let settled = false
			const finish = value => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				probe.destroy()
				resolve(value)
			}
			const timer = setTimeout(() => finish(false), 250)
			timer.unref?.()
			probe.on('error', () => finish(false))
			probe.on('connect', () => finish(true))
		})
	}

	async start() {
		if (!this.config.controlSocket) return false
		if (process.platform === 'win32') {
			this.logger?.debug?.('GigaAM: control socket недоступен на Windows (нужен named pipe)')
			return false
		}
		try {
			mkdirSync(this.config.engineRoot, { recursive: true })
		} catch {
			/* the platform will report a real failure on listen */
		}
		if (existsSync(this.config.controlSocketPath) && await this.#peerAlive(this.config.controlSocketPath)) {
			this.logger?.warn?.(
				'GigaAM: контрольный сокет занят другим экземпляром провайдера, '
				+ `команды gigaam-ctl останутся у него (${this.config.controlSocketPath})`,
			)
			return false
		}
		try {
			unlinkSync(this.config.controlSocketPath)
		} catch {
			/* no stale socket */
		}
		return await new Promise(resolve => {
			const server = createServer(socket => this.#handle(socket))
			server.on('error', error => {
				this.logger?.warn?.('GigaAM: control socket недоступен', error)
				resolve(false)
			})
			server.listen(this.config.controlSocketPath, () => {
				try {
					chmodSync(this.config.controlSocketPath, 0o600)
				} catch {
					/* best effort */
				}
				this.server = server
				this.listening = true
				resolve(true)
			})
		})
	}

	#handle(socket) {
		let buffer = ''
		socket.setEncoding('utf8')
		socket.on('error', () => {})
		socket.on('data', chunk => {
			buffer += chunk
			const newline = buffer.indexOf('\n')
			if (newline < 0) {
				if (buffer.length > 8192) socket.destroy()
				return
			}
			const line = buffer.slice(0, newline).trim()
			buffer = buffer.slice(newline + 1)
			void this.#respond(socket, line).finally(() => socket.end())
		})
	}

	async #respond(socket, line) {
		let request
		try {
			request = JSON.parse(line === '' ? '{}' : line)
		} catch {
			socket.write(JSON.stringify({ ok: false, code: 'bad-request' }) + '\n')
			return
		}
		try {
			const op = request.op
			if (op === 'status') {
				socket.write(JSON.stringify({ ok: true, op, ...(await this.worker.status()) }) + '\n')
				return
			}
			if (op === 'free') {
				const result = await this.worker.freeMemory()
				socket.write(JSON.stringify({ ok: true, op, ...result }) + '\n')
				return
			}
			if (op === 'wake') {
				const started = Date.now()
				await this.worker.warm()
				socket.write(JSON.stringify({
					ok: true,
					op,
					coldStartMs: Date.now() - started,
					...(await this.worker.status()),
				}) + '\n')
				return
			}
			if (op === 'report') {
				socket.write(JSON.stringify({ ok: true, op, ...(await this.worker.report()) }) + '\n')
				return
			}
			socket.write(JSON.stringify({ ok: false, code: 'unknown-op' }) + '\n')
		} catch (error) {
			socket.write(JSON.stringify({
				ok: false,
				code: error?.code ?? 'error',
				message: error instanceof Error ? error.message : String(error),
			}) + '\n')
		}
	}

	async stop() {
		const server = this.server
		const listening = this.listening
		this.server = undefined
		this.listening = false
		if (server !== undefined) {
			await new Promise(resolve => server.close(() => resolve()))
		}
		// Only the instance that created the socket file removes it; otherwise
		// a second DSH session closing down would cut the first one's gigaam-ctl.
		if (!listening) return
		try {
			unlinkSync(this.config.controlSocketPath)
		} catch {
			/* already gone */
		}
	}
}

/**
 * Host-owned model preparation for the GigaAM provider: downloads the GGUF
 * through the worker's `--download` protocol with byte progress and
 * cancellation, and publishes the DSH `SpeechPreparation` state machine.
 */
export class GigaamPreparation {
	constructor(worker, config, logger) {
		this.worker = worker
		this.config = config
		this.logger = logger
		this.listeners = new Set()
		this.state = {
			phase: 'checking',
			startedAt: Date.now(),
			steps: PREP_STEPS.map(step => ({ ...step, status: 'pending' })),
		}
		this.preparing = undefined
		this.lifetime = new AbortController()
		this.lastProgressAt = 0
	}

	snapshot() {
		return this.state
	}

	subscribe(listener) {
		this.listeners.add(listener)
		return () => { this.listeners.delete(listener) }
	}

	/** Whether the flat GGUF is on disk — the synchronous fast path. */
	#flatModelPresent() {
		return existsSync(this.config.modelPath)
			|| existsSync(join(this.config.modelDir, DEFAULT_MODEL_FILE))
	}

	/** Authoritative no-network presence check through `--has-model`. */
	#probeModel() {
		const { workerPath, modelDir } = this.config
		if (!existsSync(workerPath)) return Promise.resolve(this.#flatModelPresent())
		return new Promise(resolve => {
			const child = spawn(workerPath, ['--has-model', '--model-dir', modelDir], { stdio: ['ignore', 'pipe', 'ignore'] })
			let buffer = ''
			let settled = false
			const finish = value => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				try { child.kill('SIGTERM') } catch { /* already gone */ }
				resolve(value)
			}
			const timer = setTimeout(() => finish(this.#flatModelPresent()), 10_000)
			timer.unref?.()
			child.stdout.setEncoding('utf8')
			child.stdout.on('data', chunk => {
				buffer += chunk
				const newline = buffer.indexOf('\n')
				if (newline < 0) return
				const line = buffer.slice(0, newline).trim()
				try {
					finish(JSON.parse(line).type === 'present')
				} catch {
					finish(this.#flatModelPresent())
				}
			})
			child.on('error', () => finish(this.#flatModelPresent()))
			child.on('exit', () => finish(this.#flatModelPresent()))
		})
	}

	/** Inspect disk caches on activation; no downloads, no worker start. */
	inspect() {
		if (this.#flatModelPresent()) {
			this.publish({ phase: 'ready' })
			return Promise.resolve(true)
		}
		const inspecting = this.#probeModel().then(present => {
			if (this.inspecting === inspecting) this.inspecting = undefined
			if (this.lifetime.signal.aborted) return present
			this.publish(present
				? { phase: 'ready' }
				: { phase: 'unprepared', steps: PREP_STEPS.map(({ kind }) => ({ kind, status: kind === 'check' ? 'complete' : 'pending' })) })
			return present
		})
		this.inspecting = inspecting
		return inspecting
	}

	/**
	 * Wait until transcription may run: the flat fast path, then the in-flight
	 * inspect() probe (startup race on a hub-cache-only install), else fail.
	 */
	async requireReady() {
		if (this.state.phase === 'ready') return
		if (this.#flatModelPresent()) {
			this.publish({ phase: 'ready' })
			return
		}
		if (this.inspecting !== undefined) await this.inspecting
		if (this.state.phase !== 'ready') {
			throw new Error('GigaAM: модель не готова — подготовьте провайдера или дождитесь окончания скачивания')
		}
	}

	/** Advertised download origins; empty when downloads are disabled. */
	downloadSources() {
		return this.config.allowModelDownload ? [DOWNLOAD_SOURCE] : []
	}

	/**
	 * Start or join one Host-owned preparation task.
	 * @param options - task-local source selection.
	 */
	prepare(options = {}) {
		const source = options.downloadSource
		if (source !== undefined && !this.downloadSources().includes(source)) {
			throw new Error('GigaAM: источник скачивания недоступен')
		}
		this.runPreparation(signal => this.#prepare(signal), source)
	}

	async #prepare(signal) {
		signal.throwIfAborted?.()
		const present = this.#flatModelPresent() ? true : await this.#probeModel()
		if (present) {
			this.publish({ phase: 'ready' })
			return
		}
		if (!this.config.allowModelDownload) {
			throw new Error('GigaAM: скачивание модели отключено (allowModelDownload: false), укажите модель вручную')
		}
		await this.download(signal)
		this.publish({ phase: 'ready' })
	}

	/** Run `gigaam-worker --download` and translate its frames into DSH state. */
	download(signal) {
		const { workerPath, modelDir, downloadTimeoutMs } = this.config
		if (!existsSync(workerPath)) {
			return Promise.reject(new Error(
				`GigaAM: воркер не найден (${workerPath}). Соберите его из rust/ (scripts/build-rust-worker.sh) `
				+ 'или установите платформенный пакет с готовым бинарём.',
			))
		}
		this.publish({ phase: 'checking', step: 'model', startedAt: Date.now() })
		return new Promise((resolve, reject) => {
			const child = spawn(workerPath, ['--download', '--model-dir', modelDir], { stdio: ['ignore', 'pipe', 'pipe'] })
			let buffer = ''
			let logTail = ''
			let settled = false
			const finish = (callback, value) => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				signal.removeEventListener('abort', onAbort)
				callback(value)
			}
			const onAbort = () => {
				try { child.kill('SIGTERM') } catch { /* already gone */ }
				finish(reject, prepareCancelError())
			}
			const timer = setTimeout(() => {
				try { child.kill('SIGTERM') } catch { /* already gone */ }
				finish(reject, new Error(`GigaAM: скачивание модели не завершилось за ${downloadTimeoutMs} мс`))
			}, downloadTimeoutMs)
			timer.unref?.()
			if (signal.aborted) { onAbort(); return }
			signal.addEventListener('abort', onAbort, { once: true })
			child.stderr.setEncoding('utf8')
			child.stderr.on('data', chunk => {
				logTail = (logTail + chunk).slice(-this.config.maxLogBytes)
			})
			child.stdout.setEncoding('utf8')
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
					if (message.type === 'progress') {
						if (message.phase === 'loading') {
							this.publish({ phase: 'loading', step: 'load', startedAt: Date.now() })
						} else {
							this.publish({
								phase: 'downloading',
								step: 'model',
								resource: DEFAULT_MODEL_FILE,
								completedBytes: Number(message.done) || 0,
								totalBytes: Number(message.total) || undefined,
							})
						}
						continue
					}
					if (message.type === 'done') {
						finish(resolve, undefined)
						return
					}
					if (message.type === 'fatal') {
						finish(reject, downloadError(classifyDownloadFailure(message)))
						return
					}
					if (message.type === 'cancelled') {
						finish(reject, prepareCancelError())
						return
					}
				}
			})
			child.on('error', error => {
				finish(reject, new Error(`GigaAM: не удалось запустить скачивание: ${error.message}`))
			})
			child.on('exit', code => {
				if (settled) return
				finish(reject, new Error(
					`GigaAM: скачивание прервалось (код ${code})${logTail.trim() === '' ? '' : `\n${logTail.slice(-800)}`}`,
				))
			})
		})
	}

	/** Queue one preparation run; rejections land as `failed`/`cancelled`. */
	runPreparation(run, downloadSource) {
		if (this.preparing && !this.preparing.completed && this.preparing.downloadSource !== downloadSource) {
			throw new Error('GigaAM: отмените подготовку перед сменой источника скачивания')
		}
		if (this.preparing && !this.preparing.completed) return
		this.lifetime.signal.throwIfAborted?.()
		const abort = new AbortController()
		const task = { abort, settled: Promise.resolve(), completed: false, downloadSource }
		this.preparing = task
		task.settled = Promise.resolve()
			.then(() => run(abort.signal))
			.catch(error => {
				if (this.lifetime.signal.aborted) return
				this.publish(abort.signal.aborted
					? { phase: 'cancelled' }
					: {
						phase: 'failed',
						message: error instanceof Error ? error.message : String(error),
						...(error !== null && typeof error === 'object' && 'download' in error ? { download: error.download } : {}),
					})
			})
			.finally(() => {
				if (this.preparing === task) this.preparing = undefined
				if (this.config.prewarm && this.state.phase === 'ready') {
					void this.worker.warm().catch(() => {})
				}
			})
	}

	/** Cancel the active preparation task; @returns after its resources settle. */
	async cancel() {
		const task = this.preparing
		if (!task) return
		if (!task.completed) {
			this.publish({ phase: 'cancelling', startedAt: Date.now() })
			task.abort.abort(prepareCancelError())
		}
		await task.settled
	}

	async dispose() {
		this.listeners.clear()
		this.lifetime.abort(prepareCancelError())
		const task = this.preparing
		if (task !== undefined) {
			task.abort.abort(prepareCancelError())
			await task.settled
		}
	}

	/** Advance the state, merge steps, and notify listeners (throttled while downloading). */
	publish(state) {
		if (this.preparing && ['ready', 'standby', 'unprepared', 'failed', 'cancelled'].includes(state.phase)) {
			this.preparing.completed = true
		}
		const previous = this.state
		const steps = state.steps ?? previous.steps.map(item => {
			if (state.phase === 'ready') return { ...item, status: 'complete' }
			if (state.step === 'check' && item.kind !== 'check') return { kind: item.kind, status: 'pending' }
			if (state.step === item.kind) return item.status === 'running' ? item : { kind: item.kind, status: 'running', startedAt: Date.now() }
			if (state.step === 'model' && item.kind === 'check') return { ...item, status: 'complete' }
			if (item.status !== 'running') return item
			if (state.phase === 'failed' || state.phase === 'cancelled') return { ...item, status: state.phase }
			return state.step === undefined ? item : { ...item, status: 'complete' }
		})
		this.state = { ...state, steps }
		const now = Date.now()
		if (state.phase === 'downloading' && previous.phase === 'downloading' && state.resource === previous.resource
			&& state.completedBytes !== state.totalBytes && now - this.lastProgressAt < this.config.progressIntervalMs) return
		this.lastProgressAt = now
		for (const listener of this.listeners) listener()
	}
}

/**
 * Register the local GigaAM recognizer.
 * @param ctx - host context providing `speechToText` and effect disposal.
 * @param rawConfig - profile configuration for this entry.
 */
export function apply(ctx, rawConfig) {
	const config = normalizeConfig(rawConfig)
	const platformSupported = process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32'
	if (!platformSupported) {
		ctx.logger?.warn?.('GigaAM: платформа не поддерживается (ожидается macOS, Linux или Windows)')
	}
	const worker = new GigaamWorker(config, ctx.logger)
	const control = new ControlServer(worker, config, ctx.logger)
	const preparation = new GigaamPreparation(worker, config, ctx.logger)
	ctx.effect(() => {
		const unregister = ctx.speechToText.register({
			info: {
				id: config.providerId,
				name: INFO_NAME,
				location: 'host-local',
				languages: ['auto'],
				setupEstimate: {
					recommendedDiskBytes: 256 * 1024 ** 2,
					expectedMemoryBytes: 400 * 1024 ** 2,
					minimumMinutes: 1,
					maximumMinutes: 10,
				},
				downloadSources: preparation.downloadSources(),
			},
			preparation,
			transcribe: async (input, signal) => {
				await preparation.requireReady()
				return await worker.transcribe(input, signal)
			},
			// Forward-compatible half of a host-level memory control: a future
			// client UI can call these without a provider-specific transport.
			memory: {
				status: async () => await worker.status(),
				free: async () => await worker.freeMemory(),
			},
		})
		control.start().catch(error => {
			ctx.logger?.warn?.('GigaAM: control socket не запустился', error)
		})
		void preparation.inspect().then(present => {
			if (present) {
				if (config.prewarm) {
					worker.warm().catch(error => {
						ctx.logger?.warn?.('GigaAM: прогрев воркера не удался', error)
					})
				}
			} else if (config.allowModelDownload) {
				try {
					preparation.prepare()
				} catch (error) {
					ctx.logger?.warn?.('GigaAM: подготовка модели не запустилась', error)
				}
			}
		})
		return async () => {
			await unregister()
			await control.stop()
			await preparation.dispose()
			await worker.dispose()
		}
	})

	// Voice-note settings endpoint and agent tool are optional: the bundle still
	// provides dictation in compositions without tools/webServer.
	ctx.inject(['tools'], toolsCtx => {
		toolsCtx.effect(() => {
			const tool = createTranscribeAudioTool({
				ctx,
				config,
				preparation,
				getSettings: () => loadSettings(config.engineRoot),
				logger: ctx.logger,
			})
			return toolsCtx.tools.register(tool)
		})
	})

	ctx.inject(['webServer'], webCtx => {
		// DSH contract (deepseek-ai/deepseek-harness, verified against
		// 0.2.2-rc.5 … 0.4.x, packages/host/webserver + client/connection):
		// - from 0.3.0 on, every named route admits through `webserver/authorize`,
		//   where the connection's request fence rejects DNS-rebinding Hosts,
		//   `sec-fetch-site: cross-site` and foreign `Origin` with 403 BEFORE the
		//   handler runs, and a `required` route (the default) passes a live
		//   PeerScope whose principal names the caller (owner for the DSH web UI);
		// - 0.2.2-rc.5 has neither: named-route handlers run with `peer ===
		//   undefined` and no source fence. The checks below therefore keep the
		//   allowing branch for a missing peer (source checks still apply to
		//   changes) and repeat the same-source gate for PUT/POST themselves —
		//   a no-op on 0.3.0+, the only fence on 0.2.2.
		const isOwner = peer => peer === undefined
			|| peer === null
			|| peer.principal === undefined
			|| peer.principal?.kind === 'owner'
		/**
		 * Whether a mutation (PUT/POST) comes from this origin. A browser marks
		 * cross-site mutations with `sec-fetch-site: cross-site` or a foreign
		 * `Origin` (the opaque `null` of sandboxed frames is refused too); an
		 * absent marker is a same-origin browser or a local non-browser client,
		 * as the Host header already binds the request.
		 */
		const isCrossSite = req => {
			const header = name => {
				const value = req.headers?.[name]
				return typeof value === 'string' ? value : undefined
			}
			if (header('sec-fetch-site') === 'cross-site') return true
			const origin = header('origin')
			if (origin === undefined) return false
			let originUrl
			try { originUrl = new URL(origin) } catch { return true }
			if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return true
			const host = header('host')
			if (host === undefined) return true
			let hostUrl
			try { hostUrl = new URL(`${originUrl.protocol}//${host}`) } catch { return true }
			return originUrl.host !== hostUrl.host
		}
		const json = (res, status, value) => {
			try {
				res.writeHead(status, {
					'content-type': 'application/json; charset=utf-8',
					'cache-control': 'no-store',
				})
				res.end(JSON.stringify(value))
			} catch { /* client gone */ }
		}
		const readJson = req => new Promise((resolveBody, rejectBody) => {
			let size = 0
			const chunks = []
			req.on('data', chunk => {
				size += chunk.length
				if (size > 16 * 1024) {
					rejectBody(Object.assign(new Error('тело запроса слишком большое'), { status: 413 }))
					req.destroy()
					return
				}
				chunks.push(chunk)
			})
			req.on('end', () => {
				try {
					const text = Buffer.concat(chunks).toString('utf8').trim()
					resolveBody(text === '' ? {} : JSON.parse(text))
				} catch {
					rejectBody(Object.assign(new Error('некорректный JSON'), { status: 400 }))
				}
			})
			req.on('error', rejectBody)
		})
		webCtx.effect(() => webCtx.webServer.register({
			kind: 'exact',
			path: '/dsh-plugin-gigaam-stt/api/settings',
			async handler(req, res, peer) {
				if (!isOwner(peer)) { json(res, 403, { ok: false, error: 'доступно только владельцу' }); return }
				if (req.method === 'GET') {
					try {
						json(res, 200, {
							ok: true,
							settings: loadSettings(config.engineRoot),
							defaults: DEFAULT_VOICE_NOTES,
						})
					} catch (error) {
						json(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
					}
					return
				}
				if (req.method !== 'PUT' && req.method !== 'POST') {
					json(res, 405, { ok: false, error: 'метод не поддерживается' })
					return
				}
				if (isCrossSite(req)) {
					json(res, 403, { ok: false, error: 'изменение настроек с чужого источника отклонено' })
					return
				}
				const contentType = String(req.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase()
				if (contentType !== 'application/json') {
					json(res, 415, { ok: false, error: 'нужен content-type: application/json' })
					return
				}
				try {
					const body = await readJson(req)
					const patch = body !== null && typeof body === 'object' && body.settings !== undefined ? body.settings : body
					const settings = saveSettings(config.engineRoot, patch)
					json(res, 200, { ok: true, settings })
				} catch (error) {
					const status = Number(error?.status) || 400
					json(res, status, { ok: false, error: error instanceof Error ? error.message : String(error) })
				}
			},
		}))
	})
}

export const name = 'gigaam-stt'
export const inject = ['speechToText']
