import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { findSvdForDevice, getSvdCatalogEntries } from '../../svdCatalog';

// out/test/suite -> extension root
const extensionPath = path.resolve(__dirname, '../../../');

suite('SVD catalog', () => {
	test('launch schema "device" enum: the devices the server sets up, each with an SVD', async () => {
		const pkg = JSON.parse(fs.readFileSync(path.join(extensionPath, 'package.json'), 'utf8'));
		const debuggers: any[] = pkg.contributes.debuggers;
		const device = debuggers.find((d) => d.type === 'aurixdbg').configurationAttributes.launch.properties.device;
		const cfgs = fs.readdirSync(path.join(extensionPath, '..', 'aurix-debugger', 'cfg')).filter((f) => /^tc3\d.*x(ext)?\.cfg$/.test(f));
		assert.deepStrictEqual([...device.enum].map((d) => `${d.toLowerCase()}.cfg`).sort(), cfgs.sort());
		const indexed = (await getSvdCatalogEntries(extensionPath)).map((e) => e.device);
		assert.deepStrictEqual(device.enum.filter((d: string) => !indexed.includes(d)), []);
		assert.strictEqual(device.enumDescriptions.length, device.enum.length);
	});

	test('finds the SVD by device name or SVD id, case-insensitive', async () => {
		assert.strictEqual((await findSvdForDevice(extensionPath, 'TC37x'))?.id, 'TC37XPD');
		assert.strictEqual((await findSvdForDevice(extensionPath, 'tc37xext'))?.id, 'TC37XEXTPD');
		assert.strictEqual((await findSvdForDevice(extensionPath, 'TC37XPD'))?.device, 'TC37x');
		assert.strictEqual(await findSvdForDevice(extensionPath, 'TC99x'), undefined);
		assert.strictEqual(await findSvdForDevice(extensionPath, ''), undefined);
	});
});
