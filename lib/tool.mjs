/**
 * Agent tool transcribe_audio: transcribe a local audio file (for example a
 * file the user dropped into the chat), returning either full text for short
 * notes or a saved Markdown path + preview for long ones.
 *
 * Registered as a plain ToolDefinition object, without importing any
 * @deepseek-ai package: the plugin host imports only node: builtins. DSH 0.4
 * accepts this shape directly (`output.schema` + `output.render`), so
 * `defineTool` is not required.
 */

import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

import { transcribeFile } from './file-transcribe.mjs'

const MODES = ['auto', 'inline', 'file']
const DESCRIPTION = [
	'Расшифровать локальный аудиофайл (голосовую заметку) в текст. Форматы: WAV, MP3, M4A/AAC, FLAC, OGG/Vorbis.',
	'Используй, когда пользователь перетащил запись в чат или просит расшифровать аудиофайл по пути.',
	'Короткая запись возвращается полным текстом в чат; длинная сохраняется в Markdown-файл в рабочей папке проекта, а инструмент возвращает путь и краткое превью.',
	'Если пользователь явно просит «файлом» / «в файл» — передай mode="file"; если «текстом» / «в чат» — mode="inline"; иначе не указывай mode (auto).',
	'Решение о формате принимается по длительности аудио, а не по времени работы.',
].join(' ')

const OUTPUT_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['mode', 'audioSeconds', 'paragraphs', 'chars', 'reason'],
	properties: {
		mode: { type: 'string' },
		text: { type: 'string' },
		path: { type: 'string' },
		preview: { type: 'string' },
		audioSeconds: { type: 'number' },
		paragraphs: { type: 'integer' },
		chars: { type: 'integer' },
		reason: { type: 'string' },
		timestamps: { type: 'boolean' },
	},
}

function validateArgs(args) {
	if (args === null || typeof args !== 'object' || Array.isArray(args)) {
		throw new Error('transcribe_audio: аргументы должны быть объектом')
	}
	if (typeof args.path !== 'string' || args.path.trim() === '') {
		throw new Error('transcribe_audio: нужен путь к аудиофайлу (path)')
	}
	if (args.mode !== undefined && !MODES.includes(args.mode)) {
		throw new Error('transcribe_audio: mode должен быть auto, inline или file')
	}
	return { path: args.path.trim(), mode: args.mode ?? 'auto' }
}

function nonEmptyString(value) {
	return typeof value === 'string' && value !== '' ? value : undefined
}

async function tryDirectory(read) {
	try {
		return nonEmptyString(await read())
	} catch {
		return undefined
	}
}

async function workspaceDirFor(ctx, exec) {
	const agent = exec?.agent
	// DSH 0.4 keeps the Session cwd in the workingDirectory service; Cordis
	// `get()` is safe when this optional service is not mounted.
	let workingDirectory
	if (typeof ctx?.get === 'function') workingDirectory = ctx.get('workingDirectory')
	if (workingDirectory === undefined) {
		try { workingDirectory = ctx?.workingDirectory } catch { /* not injected in Cordis */ }
	}
	if (workingDirectory !== undefined && agent !== undefined && typeof workingDirectory.ensure === 'function') {
		const ensured = await tryDirectory(() => workingDirectory.ensure(agent, exec.signal))
		if (ensured !== undefined) return ensured
	}
	if (workingDirectory !== undefined && agent?.session !== undefined && typeof workingDirectory.get === 'function') {
		const current = await tryDirectory(() => workingDirectory.get(agent.session))
		if (current !== undefined) return current
	}
	const session = agent?.session
	// 0.4 exposes the original project as session.header.cwd; older releases
	// carried cwd/workingDirectory directly on the Session.
	return nonEmptyString(session?.header?.cwd)
		?? nonEmptyString(session?.cwd)
		?? nonEmptyString(session?.workingDirectory)
		?? process.cwd()
}

function formatDuration(seconds) {
	const total = Math.max(0, Math.round(Number(seconds) || 0))
	const m = Math.floor(total / 60)
	const s = total % 60
	return m > 0 ? `${m} мин ${s} с` : `${s} с`
}

export function createTranscribeAudioTool({ ctx, config, preparation, getSettings, logger }) {
	return {
		name: 'transcribe_audio',
		description: DESCRIPTION,
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['path'],
			properties: {
				path: {
					type: 'string',
					description: 'Путь к аудиофайлу на этой машине (например, путь к вложению из сообщения пользователя).',
				},
				mode: {
					type: 'string',
					enum: MODES,
					description: 'auto — по длительности из настроек; inline — текстом в чат; file — сохранить Markdown-файл.',
				},
			},
		},
		output: {
			schema: OUTPUT_SCHEMA,
			render(_args, value) {
				if (value.mode === 'file') {
					const lines = [
						`Расшифровка сохранена в файл: ${value.path}`,
						`Длительность: ${formatDuration(value.audioSeconds)}${value.timestamps ? ' · метки времени включены' : ''}`,
					]
					if (value.preview) {
						lines.push('', 'Превью:', value.preview)
					}
					return [{ type: 'text', text: lines.join('\n') }]
				}
				return [{ type: 'text', text: value.text && value.text.length > 0 ? value.text : '(речь не распознана)' }]
			},
		},
		host: 'independent',
		isConcurrencySafe() {
			return false
		},
		async execute(rawArgs, exec) {
			const args = validateArgs(rawArgs)
			const workspaceDir = await workspaceDirFor(ctx, exec)
			const file = resolve(workspaceDir, args.path)
			if (!existsSync(file)) throw new Error(`GigaAM: файл не найден: ${file}`)
			let stat
			try { stat = statSync(file) } catch (error) {
				throw new Error(`GigaAM: не удалось прочитать файл ${file}: ${error.message}`)
			}
			if (!stat.isFile()) throw new Error(`GigaAM: путь не является файлом: ${file}`)
			if (typeof preparation?.requireReady === 'function') {
				try {
					await preparation.requireReady()
				} catch (error) {
					throw new Error(
						error instanceof Error
							? error.message
							: 'GigaAM: модель не готова — подготовьте её в голосовом вводе или командой gigaam-worker --fetch-model',
					)
				}
			}
			const settings = getSettings()
			const result = await transcribeFile({
				config,
				settings,
				file,
				mode: args.mode,
				workspaceDir,
				signal: exec?.signal,
				logger,
				spillOnLimit: true,
			})
			return result
		},
	}
}
