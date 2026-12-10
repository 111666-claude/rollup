const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const rollup = require('../../dist/rollup');

const TEMP_ROOT = path.join(__dirname, '..', '_tmp', 'output-writer');

function memPlugin(modules, name) {
	return {
		name,
		resolveId(id) {
			return Object.prototype.hasOwnProperty.call(modules, id) ? id : null;
		},
		load(id) {
			return Object.prototype.hasOwnProperty.call(modules, id) ? modules[id] : null;
		}
	};
}

function temporaryDirectory(name) {
	const directory = path.join(TEMP_ROOT, `${name}-${process.pid}-${Date.now()}`);
	fs.mkdirSync(directory, { recursive: true });
	return directory;
}

function walkFiles(directory) {
	const files = [];
	const visit = current => {
		for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) visit(full);
			else if (entry.isFile()) files.push(full);
		}
	};
	visit(directory);
	return files;
}

function digestDirectory(directory) {
	const hash = crypto.createHash('sha256');
	for (const file of walkFiles(directory).sort()) {
		hash.update(path.relative(directory, file));
		hash.update('\0');
		hash.update(fs.readFileSync(file));
		hash.update('\0');
	}
	return hash.digest('hex');
}

function runOutput(entryFile) {
	return execFileSync(process.execPath, [entryFile], { encoding: 'utf8' });
}

function noWriterLeftovers(directory) {
	for (const name of fs.readdirSync(directory)) {
		assert.ok(
			!name.startsWith('.rollup-staging-') && !name.startsWith('.rollup-backup-'),
			`temporary writer entry left behind: ${name}`
		);
	}
}

describe('safe output writer', () => {
	before(async () => {
		await fsp.rm(TEMP_ROOT, { recursive: true, force: true });
		await fsp.mkdir(TEMP_ROOT, { recursive: true });
	});

	after(async () => {
		await fsp.rm(TEMP_ROOT, { recursive: true, force: true });
	});

	it('writes a bundle whose side effects run in order and whose chunks and maps work', async () => {
		const directory = temporaryDirectory('happy');
		const out = path.join(directory, 'out');
		const modules = {
			entry: `
				globalThis.__order.push('entry');
				import { value } from './leaf.js';
				const lazy = await import('./lazy.js');
				console.log('RESULT', value, lazy.lazy);
			`,
			'./leaf.js': `(globalThis.__order ??= []).push('leaf'); export const value = 7;`,
			'./lazy.js': `(globalThis.__order ??= []).push('lazy'); export const lazy = 'ok';`
		};
		// The memory plugin keys ids literally; use disk files for relative imports.
		const source = path.join(directory, 'src');
		fs.mkdirSync(source, { recursive: true });
		fs.writeFileSync(path.join(source, 'entry.js'), modules.entry);
		fs.writeFileSync(path.join(source, 'leaf.js'), modules['./leaf.js']);
		fs.writeFileSync(path.join(source, 'lazy.js'), modules['./lazy.js']);

		const bundle = await rollup.rollup({ input: path.join(source, 'entry.js') });
		const { output } = await bundle.write({ dir: out, format: 'es', sourcemap: true });
		await bundle.close();

		assert.ok(output.some(file => file.type === 'chunk' && !file.isEntry));
		assert.ok(fs.existsSync(path.join(out, 'entry.js.map')));
		const stdout = runOutput(path.join(out, 'entry.js')).trim();
		assert.equal(stdout, 'RESULT 7 ok');
		const map = JSON.parse(fs.readFileSync(path.join(out, 'entry.js.map'), 'utf8'));
		assert.equal(map.version, 3);
		assert.ok(map.sources.some(source => source.endsWith('entry.js')));
		noWriterLeftovers(out);
	});

	it('rejects traversal file names and keeps the previous artifact version', async () => {
		const directory = temporaryDirectory('traversal');
		const out = path.join(directory, 'out');
		const modules = { entry: `export const version = 1;` };

		const first = await rollup.rollup({ input: 'entry', plugins: [memPlugin(modules, 'first')] });
		await first.write({ dir: out, format: 'es' });
		await first.close();
		const digestBefore = digestDirectory(out);

		const traversalPlugin = {
			name: 'traversal',
			generateBundle(_options, bundle) {
				bundle['../escape.js'] = {
					type: 'asset',
					fileName: '../escape.js',
					name: undefined,
					needsCodeReference: false,
					names: [],
					originalFileNames: [],
					source: 'escaped'
				};
			}
		};
		const second = await rollup.rollup({
			input: 'entry',
			plugins: [memPlugin(modules, 'second'), traversalPlugin]
		});
		await assert.rejects(
			() => second.write({ dir: out, format: 'es' }),
			error => error.code === 'FILE_NAME_OUTSIDE_OUTPUT_DIRECTORY'
		);
		await second.close().catch(() => {});

		assert.equal(digestDirectory(out), digestBefore);
		assert.ok(!fs.existsSync(path.join(directory, 'escape.js')), 'file escaped the output root');
		noWriterLeftovers(out);
	});

	it('replaces a symlinked output leaf without writing through it', async () => {
		const directory = temporaryDirectory('leaf-symlink');
		const out = path.join(directory, 'out');
		const outside = path.join(directory, 'outside');
		fs.mkdirSync(out, { recursive: true });
		fs.mkdirSync(outside, { recursive: true });
		const victim = path.join(outside, 'victim.js');

		const build = async version => {
			const bundle = await rollup.rollup({
				input: 'entry',
				plugins: [memPlugin({ entry: `export const version = ${version};` }, `v${version}`)]
			});
			await bundle.write({ dir: out, format: 'es' });
			await bundle.close();
		};

		await build(1);
		fs.unlinkSync(path.join(out, 'entry.js'));
		fs.writeFileSync(victim, '// victim original\n');
		fs.symlinkSync(victim, path.join(out, 'entry.js'));

		await build(2);

		assert.equal(fs.readFileSync(victim, 'utf8'), '// victim original\n');
		const stats = fs.lstatSync(path.join(out, 'entry.js'));
		assert.ok(stats.isFile() && !stats.isSymbolicLink());
		assert.match(fs.readFileSync(path.join(out, 'entry.js'), 'utf8'), /version\s*=\s*2/);
		noWriterLeftovers(out);
	});

	it('fails closed when a parent directory is a symlink outside the output root', async () => {
		const directory = temporaryDirectory('parent-symlink');
		const out = path.join(directory, 'out');
		const outside = path.join(directory, 'outside');
		fs.mkdirSync(out, { recursive: true });
		fs.mkdirSync(outside, { recursive: true });
		fs.writeFileSync(path.join(outside, 'marker.txt'), 'sentinel');
		fs.symlinkSync(outside, path.join(out, 'links'));

		const bundle = await rollup.rollup({
			input: 'entry',
			plugins: [memPlugin({ entry: `console.log('through-link');` }, 'parent-symlink')]
		});
		await assert.rejects(
			() =>
				bundle.write({
					dir: out,
					format: 'es',
					entryFileNames: info => `links/${info.name}.js`
				}),
			error => error.code === 'FILE_NAME_OUTSIDE_OUTPUT_DIRECTORY'
		);
		await bundle.close().catch(() => {});

		assert.ok(!fs.existsSync(path.join(outside, 'entry.js')));
		assert.equal(fs.readFileSync(path.join(outside, 'marker.txt'), 'utf8'), 'sentinel');
		assert.ok(fs.lstatSync(path.join(out, 'links')).isSymbolicLink());
		noWriterLeftovers(out);
	});

	it('rolls back the previous version when a commit rename fails', async () => {
		const directory = temporaryDirectory('rollback');
		const source = path.join(directory, 'src');
		const out = path.join(directory, 'out');
		fs.mkdirSync(source, { recursive: true });
		fs.writeFileSync(
			path.join(source, 'entry.js'),
			`import { a } from './a.js'; const lazy = await import('./lazy.js'); console.log('ROLLBACK', a, lazy.lazy);`
		);
		fs.writeFileSync(path.join(source, 'a.js'), `export const a = 1;`);
		fs.writeFileSync(path.join(source, 'lazy.js'), `export const lazy = 'lazy';`);

		const first = await rollup.rollup({ input: path.join(source, 'entry.js') });
		await first.write({ dir: out, format: 'es', sourcemap: true });
		await first.close();
		const digestBefore = digestDirectory(out);
		assert.ok(walkFiles(out).length >= 3);

		let stagingCommitRenames = 0;
		const failingFs = new Proxy(fsp, {
			get(target, property) {
				const value = target[property];
				if (property === 'rename') {
					return async (oldPath, newPath) => {
						if (String(oldPath).includes('.rollup-staging-')) {
							stagingCommitRenames += 1;
							if (stagingCommitRenames === 2) {
								const error = new Error('injected EIO');
								error.code = 'EIO';
								throw error;
							}
						}
						return fsp.rename(oldPath, newPath);
					};
				}
				return typeof value === 'function' ? value.bind(target) : value;
			}
		});

		const second = await rollup.rollup({ input: path.join(source, 'entry.js'), fs: failingFs });
		await assert.rejects(() => second.write({ dir: out, format: 'es', sourcemap: true }));
		await second.close().catch(() => {});

		assert.equal(digestDirectory(out), digestBefore);
		assert.match(runOutput(path.join(out, 'entry.js')).trim(), /^ROLLBACK 1 lazy/);
		noWriterLeftovers(out);
	});

	it('clean removes stale hashed outputs while keeping the current bundle', async () => {
		const directory = temporaryDirectory('clean');
		const source = path.join(directory, 'src');
		const out = path.join(directory, 'out');
		fs.mkdirSync(source, { recursive: true });
		fs.writeFileSync(path.join(source, 'leaf.js'), `export const value = 1;`);
		fs.writeFileSync(
			path.join(source, 'entry.js'),
			`import { value } from './leaf.js'; console.log('CLEAN', value);`
		);

		const build = async (value, entryFileNames) => {
			fs.writeFileSync(path.join(source, 'leaf.js'), `export const value = ${value};`);
			const bundle = await rollup.rollup({ input: path.join(source, 'entry.js') });
			await bundle.write({ dir: out, format: 'es', entryFileNames, clean: true });
			await bundle.close();
		};

		await build(1, 'old-[name].js');
		assert.ok(fs.existsSync(path.join(out, 'old-entry.js')));
		await build(2, 'new-[name].js');

		const entries = fs.readdirSync(out);
		assert.deepEqual(entries.sort(), ['new-entry.js']);
		assert.equal(runOutput(path.join(out, 'new-entry.js')).trim(), 'CLEAN 2');
	});
});
