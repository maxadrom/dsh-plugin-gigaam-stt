import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { isExecutable, resolveWorkerBinary } from '../lib/worker-path.mjs'

const POSIX = process.platform !== 'win32'
const BIN = POSIX ? 'gigaam-worker' : 'gigaam-worker.exe'

function tempDir() {
	return mkdtempSync(join(tmpdir(), 'gigaam-worker-path-'))
}

function makeBinary(path, mode = 0o755) {
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, '#!/bin/sh\nexit 0\n')
	if (POSIX) chmodSync(path, mode)
	return path
}

function engineBinary(engineRoot) {
	return join(engineRoot, 'bin', BIN)
}

function packageBinary(dir) {
	return join(dir, BIN)
}

test('explicit workerPath wins over engine and worker package binaries', () => {
	const dir = tempDir()
	const explicit = makeBinary(join(dir, 'custom', 'worker'))
	const engineRoot = join(dir, 'engine')
	makeBinary(engineBinary(engineRoot))
	const pkg = makeBinary(packageBinary(join(dir, 'pkg')))
	const result = resolveWorkerBinary(engineRoot, explicit, { optionalDependencyBinary: () => pkg })
	assert.equal(result, explicit)
})

test('executable engine/bin keeps priority over the worker package', () => {
	const dir = tempDir()
	const engineRoot = join(dir, 'engine')
	const engine = makeBinary(engineBinary(engineRoot))
	const pkg = makeBinary(packageBinary(join(dir, 'pkg')))
	const result = resolveWorkerBinary(engineRoot, null, { optionalDependencyBinary: () => pkg })
	assert.equal(result, engine)
})

test('missing explicit workerPath falls through to the next candidate', () => {
	const dir = tempDir()
	const engineRoot = join(dir, 'engine')
	const engine = makeBinary(engineBinary(engineRoot))
	const pkg = makeBinary(packageBinary(join(dir, 'pkg')))
	const result = resolveWorkerBinary(engineRoot, join(dir, 'missing-worker'), {
		optionalDependencyBinary: () => pkg,
	})
	assert.equal(result, engine)
})

test('non-executable worker package is chmodded and selected on POSIX', { skip: !POSIX }, () => {
	const dir = tempDir()
	const engineRoot = join(dir, 'engine')
	const pkg = makeBinary(packageBinary(join(dir, 'pkg')), 0o644)
	assert.equal(isExecutable(pkg), false)
	const result = resolveWorkerBinary(engineRoot, null, { optionalDependencyBinary: () => pkg })
	assert.equal(result, pkg)
	assert.equal(isExecutable(pkg), true)
	assert.notEqual(statSync(pkg).mode & 0o111, 0)
})

test('non-executable engine/bin is chmodded and keeps priority on POSIX', { skip: !POSIX }, () => {
	const dir = tempDir()
	const engineRoot = join(dir, 'engine')
	const engine = makeBinary(engineBinary(engineRoot), 0o644)
	const pkg = makeBinary(packageBinary(join(dir, 'pkg')))
	assert.equal(isExecutable(engine), false)
	const result = resolveWorkerBinary(engineRoot, null, { optionalDependencyBinary: () => pkg })
	assert.equal(result, engine)
	assert.equal(isExecutable(engine), true)
})

test('read-only engine/bin is skipped for the executable worker package', { skip: !POSIX }, () => {
	const dir = tempDir()
	const engineRoot = join(dir, 'engine')
	makeBinary(engineBinary(engineRoot), 0o644)
	const pkg = makeBinary(packageBinary(join(dir, 'pkg')))
	const chmodSync = () => {
		const error = new Error('read-only file system')
		error.code = 'EROFS'
		throw error
	}
	const result = resolveWorkerBinary(engineRoot, null, {
		optionalDependencyBinary: () => pkg,
		chmodSync,
	})
	assert.equal(result, pkg)
})

test('non-executable explicit workerPath is returned unchanged on POSIX', { skip: !POSIX }, () => {
	const dir = tempDir()
	const explicit = makeBinary(join(dir, 'custom', 'worker'), 0o644)
	const engineRoot = join(dir, 'engine')
	const engine = makeBinary(engineBinary(engineRoot))
	const pkg = makeBinary(packageBinary(join(dir, 'pkg')))
	const result = resolveWorkerBinary(engineRoot, explicit, { optionalDependencyBinary: () => pkg })
	assert.equal(result, explicit)
	assert.equal(isExecutable(explicit), false)
	assert.equal(isExecutable(engine), true)
})

test('no usable candidate returns the first candidate for a precise caller error', () => {
	const dir = tempDir()
	const engineRoot = join(dir, 'engine')
	const deps = { optionalDependencyBinary: () => undefined }
	assert.equal(resolveWorkerBinary(engineRoot, null, deps), engineBinary(engineRoot))
	const missingExplicit = join(dir, 'missing-worker')
	assert.equal(resolveWorkerBinary(engineRoot, missingExplicit, deps), missingExplicit)
	const pkg = makeBinary(packageBinary(join(dir, 'pkg')))
	assert.equal(
		resolveWorkerBinary(engineRoot, null, { optionalDependencyBinary: () => pkg }),
		packageBinary(join(dir, 'pkg')),
	)
})
