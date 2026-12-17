/**
 * dsh-plugin-gigaam-stt — browser half.
 *
 * Prebuilt by hand: no bundler, no npm dependencies, React comes from the DSH
 * module loader. Registers the "Голосовые заметки" section on the plugin's
 * bundle page (plugins.bundle.config) and talks to the host settings endpoint.
 */
window.__ModuleLoader__.load({
	id: 'dsh-plugin-gigaam-stt',
	factory: (require) => {
		var module = { exports: {} }
		var exports = module.exports

		let React = null
		try { React = require('react') } catch (_) { React = null }
		const INJECT = ['slots', 'locale']
		if (!React) {
			exports.apply = () => {}
			exports.inject = INJECT
			return module.exports
		}

		const h = React.createElement
		const { useCallback, useEffect, useState } = React
		const NS = 'gigaam-stt'
		const API_BASE = '/dsh-plugin-gigaam-stt/api'
		const defaultT = key => (ru[key] || key)

		const ru = {
			title: 'Голосовые заметки',
			intro: 'Настройки расшифровки аудиофайлов, которые пользователь перетаскивает в чат или просит расшифровать.',
			threshold: 'Отправлять текстом до, сек',
			thresholdHint: 'Записи не длиннее этого значения приходят в чат полным текстом. 0 — всегда сохранять файлом.',
			outputDir: 'Папка для длинных расшифровок',
			outputDirHint: 'Пусто — рабочая папка проекта. Можно указать абсолютный путь или ~/…',
			timestamps: 'Метки времени в файлах',
			timestampsHint: 'Добавлять [ЧЧ:ММ:СС] к абзацам в сохранённых Markdown-файлах. Короткий текст в чате всегда без меток.',
			languageNote: 'Язык распознаётся автоматически: русский, английский и смешанная речь. Выбор языка не нужен.',
			save: 'Сохранить',
			reset: 'Сбросить',
			saving: 'Сохранение…',
			loading: 'Загрузка настроек…',
			saved: 'Сохранено',
			loadError: 'Не удалось загрузить настройки',
			saveError: 'Не удалось сохранить настройки',
			badSeconds: 'Укажите число секунд не меньше 0',
		}

		const en = {
			title: 'Voice notes',
			intro: 'Transcription settings for audio files the user drops into chat or asks to transcribe.',
			threshold: 'Send as text up to, sec',
			thresholdHint: 'Recordings no longer than this come back as full text in chat. 0 — always save to a file.',
			outputDir: 'Folder for long transcripts',
			outputDirHint: 'Empty — the project working folder. Absolute path or ~/… is accepted.',
			timestamps: 'Timestamps in files',
			timestampsHint: 'Add [HH:MM:SS] to paragraphs in saved Markdown files. Short text in chat never has timestamps.',
			languageNote: 'Language is detected automatically: Russian, English and mixed speech. No language selection is needed.',
			save: 'Save',
			reset: 'Reset',
			saving: 'Saving…',
			loading: 'Loading settings…',
			saved: 'Saved',
			loadError: 'Could not load settings',
			saveError: 'Could not save settings',
			badSeconds: 'Enter a number of seconds, 0 or more',
		}

		async function readSettings(apiBase) {
			const response = await fetch(apiBase + '/settings', {
				credentials: 'same-origin',
				cache: 'no-store',
			})
			const body = await response.json().catch(() => ({}))
			if (!response.ok || body.ok !== true) {
				throw new Error(body.error || ('HTTP ' + response.status))
			}
			return body
		}

		async function writeSettings(apiBase, settings) {
			const response = await fetch(apiBase + '/settings', {
				method: 'PUT',
				credentials: 'same-origin',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(settings),
			})
			const body = await response.json().catch(() => ({}))
			if (!response.ok || body.ok !== true) {
				throw new Error(body.error || ('HTTP ' + response.status))
			}
			return body
		}

		// Reusable settings primitives for 0.8.0 (dictionary section) as well.
		function SettingsSection(props) {
			return h('section', {
				style: {
					border: '1px solid var(--dsh-border-color, rgba(127,127,127,0.25))',
					borderRadius: 12,
					padding: '16px 18px',
					margin: '12px 0',
					display: 'flex',
					flexDirection: 'column',
					gap: 12,
				},
				'data-gigaam-settings-section': props.id || 'voice-notes',
			},
			h('h3', { style: { margin: 0, fontSize: 15, fontWeight: 600 } }, props.title),
			props.intro ? h('p', { style: { margin: 0, opacity: 0.75, lineHeight: 1.45 } }, props.intro) : null,
			props.children)
		}

		function FieldRow(props) {
			return h('label', {
				style: { display: 'flex', flexDirection: 'column', gap: 4 },
				htmlFor: props.htmlFor,
			},
			h('span', { style: { fontWeight: 500 } }, props.label),
			props.control,
			props.hint ? h('small', { style: { opacity: 0.7, lineHeight: 1.4 } }, props.hint) : null)
		}

		function TextInput(props) {
			return h('input', {
				id: props.id,
				type: 'text',
				value: props.value,
				disabled: props.disabled,
				placeholder: props.placeholder,
				spellCheck: false,
				onChange: event => props.onChange(event.target.value),
				style: {
					boxSizing: 'border-box',
					width: '100%',
					padding: '7px 9px',
					borderRadius: 8,
					border: '1px solid var(--dsh-border-color, rgba(127,127,127,0.3))',
					background: 'var(--dsh-input-background, transparent)',
					color: 'inherit',
					font: 'inherit',
				},
			})
		}

		function NumberInput(props) {
			return h('input', {
				id: props.id,
				type: 'number',
				min: 0,
				step: 1,
				value: props.value,
				disabled: props.disabled,
				onChange: event => props.onChange(event.target.value),
				style: {
					boxSizing: 'border-box',
					width: 160,
					padding: '7px 9px',
					borderRadius: 8,
					border: '1px solid var(--dsh-border-color, rgba(127,127,127,0.3))',
					background: 'var(--dsh-input-background, transparent)',
					color: 'inherit',
					font: 'inherit',
				},
			})
		}

		function Toggle(props) {
			return h('label', {
				style: { display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer' },
				htmlFor: props.id,
			},
			h('input', {
				id: props.id,
				type: 'checkbox',
				checked: props.checked,
				disabled: props.disabled,
				onChange: event => props.onChange(event.target.checked),
			}),
			h('span', null, props.label))
		}

		function SaveBar(props) {
			return h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
				h('button', {
					type: 'button',
					disabled: props.disabled,
					onClick: props.onSave,
					style: {
						padding: '7px 14px',
						borderRadius: 8,
						border: '1px solid var(--dsh-accent-color, #3b82f6)',
						background: 'var(--dsh-accent-color, #3b82f6)',
						color: '#fff',
						cursor: props.disabled ? 'default' : 'pointer',
						opacity: props.disabled ? 0.6 : 1,
						font: 'inherit',
					},
				}, props.saving ? props.savingLabel : props.saveLabel),
				props.onReset ? h('button', {
					type: 'button',
					disabled: props.disabled,
					onClick: props.onReset,
					style: {
						padding: '7px 14px',
						borderRadius: 8,
						border: '1px solid var(--dsh-border-color, rgba(127,127,127,0.3))',
						background: 'transparent',
						color: 'inherit',
						cursor: props.disabled ? 'default' : 'pointer',
						font: 'inherit',
					},
				}, props.resetLabel) : null,
				props.status ? h('span', {
					role: props.statusError ? 'alert' : 'status',
					style: { fontSize: 13, color: props.statusError ? '#dc2626' : 'inherit', opacity: props.statusError ? 1 : 0.75 },
				}, props.status) : null)
		}

		function VoiceNotesSettings(props) {
			const t = typeof props.t === 'function' ? props.t : defaultT
			const apiBase = (props.apiBase || API_BASE).replace(/\/$/, '')
			const [loading, setLoading] = useState(true)
			const [saving, setSaving] = useState(false)
			const [error, setError] = useState('')
			const [notice, setNotice] = useState('')
			const [seconds, setSeconds] = useState('300')
			const [outputDir, setOutputDir] = useState('')
			const [timestamps, setTimestamps] = useState(false)
			const [defaults, setDefaults] = useState({ inlineMaxSeconds: 300, outputDir: '', timestamps: false })

			const applySettings = useCallback(settings => {
				setSeconds(String(settings.inlineMaxSeconds ?? 300))
				setOutputDir(typeof settings.outputDir === 'string' ? settings.outputDir : '')
				setTimestamps(settings.timestamps === true)
			}, [])

			useEffect(() => {
				let active = true
				setLoading(true)
				setError('')
				readSettings(apiBase).then(body => {
					if (!active) return
					if (body.defaults) setDefaults(body.defaults)
					applySettings(body.settings || body.defaults || {})
				}).catch(failure => {
					if (!active) return
					setError(t('loadError') + ': ' + (failure && failure.message ? failure.message : String(failure)))
				}).finally(() => {
					if (active) setLoading(false)
				})
				return () => { active = false }
			}, [apiBase, applySettings])

			const save = useCallback(async () => {
				const raw = String(seconds).trim().replace(',', '.')
				const parsed = raw === '' ? NaN : Number(raw)
				if (!Number.isFinite(parsed) || parsed < 0) {
					setNotice('')
					setError(t('badSeconds'))
					return
				}
				setSaving(true)
				setNotice('')
				setError('')
				try {
					const body = await writeSettings(apiBase, {
						inlineMaxSeconds: Math.floor(parsed),
						outputDir: outputDir.trim(),
						timestamps,
					})
					applySettings(body.settings || {})
					setNotice(t('saved'))
				} catch (failure) {
					setError(t('saveError') + ': ' + (failure && failure.message ? failure.message : String(failure)))
				} finally {
					setSaving(false)
				}
			}, [apiBase, applySettings, outputDir, seconds, t, timestamps])

			const reset = useCallback(() => {
				applySettings(defaults)
				setNotice('')
				setError('')
			}, [applySettings, defaults])

			if (props.view === 'summary') return null

			const disabled = loading || saving
			const status = error || notice
			return h(SettingsSection, { id: 'voice-notes', title: t('title'), intro: t('intro') },
				loading ? h('p', { style: { margin: 0, opacity: 0.75 }, role: 'status' }, t('loading')) : null,
				h(FieldRow, {
					htmlFor: 'gigaam-inline-max-seconds',
					label: t('threshold'),
					hint: t('thresholdHint'),
					control: h(NumberInput, {
						id: 'gigaam-inline-max-seconds',
						value: seconds,
						disabled,
						onChange: value => { setSeconds(value); setNotice('') },
					}),
				}),
				h(FieldRow, {
					htmlFor: 'gigaam-output-dir',
					label: t('outputDir'),
					hint: t('outputDirHint'),
					control: h(TextInput, {
						id: 'gigaam-output-dir',
						value: outputDir,
						disabled,
						placeholder: '',
						onChange: value => { setOutputDir(value); setNotice('') },
					}),
				}),
				h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
					h(Toggle, {
						id: 'gigaam-timestamps',
						label: t('timestamps'),
						checked: timestamps,
						disabled,
						onChange: value => { setTimestamps(value); setNotice('') },
					}),
					h('small', { style: { opacity: 0.7, lineHeight: 1.4 } }, t('timestampsHint'))),
				h('p', { style: { margin: 0, fontSize: 13, opacity: 0.7, lineHeight: 1.4 } }, t('languageNote')),
				h(SaveBar, {
					disabled,
					saving,
					saveLabel: t('save'),
					savingLabel: t('saving'),
					resetLabel: t('reset'),
					onSave: () => { void save() },
					onReset: reset,
					status,
					statusError: error !== '',
				}))
		}

		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, { ru, en }))
			ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
				name: 'plugins.bundle.config',
				key: 'dsh-plugin-gigaam-stt',
				locale: NS,
				inject: () => ({ apiBase: API_BASE }),
			}, VoiceNotesSettings)))
		}

		exports.apply = apply
		exports.inject = INJECT
		exports._test = {
			SettingsSection, FieldRow, TextInput, NumberInput, Toggle, SaveBar,
			VoiceNotesSettings, readSettings, writeSettings, ru, en,
		}
		return module.exports
	},
})
