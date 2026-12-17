// Copies aurix-hub.exe and aurix-dbg.exe into bin/ so they are packaged with the extension. The
// extension installs them from there to %LOCALAPPDATA%\aurix-dbg (aurix-hub install).
//
// aurix-dbg.exe, first match wins:
//   1. the environment variable AURIX_DBG_EXE
//   2. ../aurix-debugger/server/target/release/aurix-dbg.exe
//   3. ../aurix-debugger/server/target/debug/aurix-dbg.exe
// aurix-hub.exe: AURIX_HUB_EXE, else next to the aurix-dbg.exe that was found.
//
// The license texts of the third-party code in aurix-dbg.exe -> bin/THIRD_PARTY_LICENSES.txt,
// generated from ../aurix-debugger/server by third-party-licenses.js.
const fs = require('fs');
const path = require('path');
const { generate: generateLicenses } = require('./third-party-licenses');

function main() {
	const projectRoot = path.resolve(__dirname, '..');
	const serverTarget = path.resolve(projectRoot, '..', 'aurix-debugger', 'server', 'target');
	const candidates = process.env.AURIX_DBG_EXE
		? [path.resolve(process.env.AURIX_DBG_EXE)]
		: [path.join(serverTarget, 'release', 'aurix-dbg.exe'), path.join(serverTarget, 'debug', 'aurix-dbg.exe')];
	const src = candidates.find((p) => fs.existsSync(p));
	if (!src) {
		console.error(`aurix-dbg.exe not found. Looked in:\n  ${candidates.join('\n  ')}\nSet AURIX_DBG_EXE to its path.`);
		process.exit(1);
	}

	const dest = path.join(projectRoot, 'bin', 'aurix-dbg.exe');
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	fs.copyFileSync(src, dest);
	console.log(`Copied ${src} -> ${dest}`);

	const hubSrc = process.env.AURIX_HUB_EXE ? path.resolve(process.env.AURIX_HUB_EXE) : path.join(path.dirname(src), 'aurix-hub.exe');
	if (!fs.existsSync(hubSrc)) {
		console.error(`aurix-hub.exe not found at ${hubSrc}
Build the server (cargo build -p hub) or set AURIX_HUB_EXE.`);
		process.exit(1);
	}
	const hubDest = path.join(projectRoot, 'bin', 'aurix-hub.exe');
	fs.copyFileSync(hubSrc, hubDest);
	console.log(`Copied ${hubSrc} -> ${hubDest}`);

	// OpenOCD's scripts, which older builds packaged.
	fs.rmSync(path.join(projectRoot, 'bin', 'openocd'), { recursive: true, force: true });

	const licenses = path.join(projectRoot, 'bin', 'THIRD_PARTY_LICENSES.txt');
	try {
		const r = generateLicenses(path.dirname(serverTarget), licenses);
		console.log(`Wrote ${licenses}: ${r.components} components, ${r.texts} license texts`);
	} catch (e) {
		console.error(`Third-party license texts not written: ${e.message || e}`);
		process.exit(1);
	}
}

main();
