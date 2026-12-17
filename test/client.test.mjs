import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

function loadClient() {
	const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
	let contribution
	const sandbox = {
		window: {
			__ModuleLoader__: {
				load(value) { contribution = value },
			},
		},
		console,
	}
	vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })
	assert.equal(contribution.id, 'dsh-plugin-gigaam-stt')
	const React = {
		createElement: () => null,
		useState: () => [undefined, () => {}],
		useEffect: () => {},
		useCallback: fn => fn,
	}
	const exports = contribution.factory(name => {
		if (name === 'react') return React
		throw new Error('unexpected require ' + name)
	})
	return exports
}

test('client module registers bundle config section and ru/en dictionaries', () => {
	const exports = loadClient()
	assert.deepEqual(Array.from(exports.inject), ['slots', 'locale'])
	const locales = []
	const slots = []
	let slotInjected
	const disposers = []
	const ctx = {
		effect(fn) {
			const result = fn()
			if (typeof result === 'function') disposers.push(result)
			return result
		},
		locale: {
			register(ns, dictionaries) { locales.push({ ns, dictionaries }); return () => {} },
		},
		slots: {
			inject(name, callback) {
				slotInjected = name
				return callback()
			},
			register(options, component) {
				slots.push({ options, component })
				return () => {}
			},
		},
	}
	exports.apply(ctx)
	assert.equal(locales.length, 1)
	assert.equal(locales[0].ns, 'gigaam-stt')
	assert.ok(locales[0].dictionaries.ru.title)
	assert.ok(locales[0].dictionaries.en.title)
	assert.equal(slotInjected, 'plugins.bundle.config')
	assert.equal(slots.length, 1)
	assert.equal(slots[0].options.name, 'plugins.bundle.config')
	assert.equal(slots[0].options.key, 'dsh-plugin-gigaam-stt')
	assert.equal(slots[0].options.locale, 'gigaam-stt')
	assert.equal(typeof slots[0].component, 'function')
	assert.equal(slots[0].options.inject().apiBase, '/dsh-plugin-gigaam-stt/api')
})

test('client exposes reusable settings primitives and language note', () => {
	const exports = loadClient()
	const testApi = exports._test
	for (const name of ['SettingsSection', 'FieldRow', 'TextInput', 'NumberInput', 'Toggle', 'SaveBar']) {
		assert.equal(typeof testApi[name], 'function', name)
	}
	assert.match(testApi.ru.languageNote, /автоматически/)
	assert.match(testApi.ru.timestampsHint, /Короткий текст в чате всегда без меток/)
})
