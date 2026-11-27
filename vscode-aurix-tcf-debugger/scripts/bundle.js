// Bundles the extension into dist/extension.js (the package.json "main") and the uninstall hook
// into dist/uninstall.js, each one file with its dependencies (@vscode/debugadapter included).
//
// VS Code loads an extension's main file synchronously and counts that time as the extension's
// activation time. Unbundled, that is about 85 files read and compiled one by one, which at a
// cold VS Code start on Windows takes seconds. tsc still compiles to out/ for type checking and
// the tests.
//
//   node scripts/bundle.js              minified, with a source map (packaging, compile)
//   node scripts/bundle.js --watch      rebuilds on every change, not minified
const path = require('path');
const esbuild = require('esbuild');

const watch = process.argv.includes('--watch');
const projectRoot = path.resolve(__dirname, '..');

/** @type {import('esbuild').BuildOptions} */
const options = {
	absWorkingDir: projectRoot,
	entryPoints: { extension: 'src/extension.ts', uninstall: 'src/uninstall.ts' },
	outdir: 'dist',
	bundle: true,
	platform: 'node',
	format: 'cjs',
	target: 'node20',
	external: ['vscode'],
	minify: !watch,
	// Class and function names stay readable in stack traces and logs.
	keepNames: true,
	sourcemap: true,
	logLevel: 'info',
};

async function main() {
	if (watch) {
		const ctx = await esbuild.context(options);
		await ctx.watch();
	} else {
		await esbuild.build(options);
	}
}

main().catch(() => process.exit(1));
