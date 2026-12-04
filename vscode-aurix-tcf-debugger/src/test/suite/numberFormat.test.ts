import * as assert from 'assert';
import { LiveWatchEvaluator, withFormatSuffix } from '../../liveWatchEvaluator';
import { CreateExpressionsCommand } from '../../tcf/expressions';
import { GetMemoryCommand } from '../../tcf/memory';
import { TCFSymbolContextData, TCFTypeClass } from '../../tcf/symbols';
import type { TCFClient } from '../../tcfclient';
import type { SimpleCommand } from '../../tcf/tcfutils';
import { CompositeVariable } from '../../variables/composite';
import { EnumVariable } from '../../variables/enum';
import { defaultNumberFormat, formatInteger, setDefaultNumberFormat, splitFormatSuffix } from '../../variables/format';
import { PrimitiveVariable } from '../../variables/primitive';
import { DefaultVariableHelper } from '../../variables/helper';
import { FixedNameProvider, NameProvider, RawValueProvider } from '../../variables/types';

const logger = { log: () => undefined };

function bytes(...b: number[]): RawValueProvider {
	return { value: async () => Buffer.from(b), isBigEndian: () => false };
}

function primitive(type: Partial<TCFSymbolContextData>, ...b: number[]): PrimitiveVariable {
	return new PrimitiveVariable(type as TCFSymbolContextData, undefined, new FixedNameProvider('v'), bytes(...b), logger);
}

/** A 4-byte unsigned `counter` whose value is 42; records the expressions created. */
function fakeClient(created: string[]): TCFClient {
	return {
		sendCommand: async (command: unknown) => {
			if (command instanceof CreateExpressionsCommand) {
				created.push(command.expression);
				return `expr${created.length}`;
			}
			if (command instanceof GetMemoryCommand) {
				return { base64: Buffer.from([0x2a, 0, 0, 0]).toString('base64') };
			}
			if (command?.constructor?.name === 'EvaluateExpressionsCommand') {
				return { value: Buffer.from([0x2a, 0, 0, 0]), properties: { Type: 'type1' } };
			}
			if (command?.constructor?.name === 'GetContextSymbolsCommand') {
				return { ID: 'type1', TypeClass: TCFTypeClass.cardinal, Size: 4 };
			}
			throw new Error(`unexpected command ${command?.constructor?.name}`);
		},
	} as unknown as TCFClient;
}

suite('Number format', () => {
	teardown(() => setDefaultNumberFormat('decimal'));

	test('integers in each format, padded to the type and two\'s complement when negative', () => {
		assert.strictEqual(formatInteger(42n, 32, 'decimal'), '42');
		assert.strictEqual(formatInteger(42n, 32, 'hex'), '0x0000002a');
		assert.strictEqual(formatInteger(42n, 8, 'binary'), '0b00101010');
		assert.strictEqual(formatInteger(42n, 16, 'both'), '42 (0x002a)');
		assert.strictEqual(formatInteger(-1n, 32, 'hex'), '0xffffffff');
		assert.strictEqual(formatInteger(-2n, 8, 'both'), '-2 (0xfe)');
		assert.strictEqual(formatInteger(0xffffffffffffffffn, 64, 'hex'), '0xffffffffffffffff');
		assert.strictEqual(formatInteger(5n, 3, 'hex'), '0x5');
	});

	test('format suffixes are split off watch expressions', () => {
		assert.deepStrictEqual(splitFormatSuffix('counter,x'), { expression: 'counter', format: 'hex' });
		assert.deepStrictEqual(splitFormatSuffix(' s.a[2] , X '), { expression: 's.a[2]', format: 'hex' });
		assert.deepStrictEqual(splitFormatSuffix('counter,h'), { expression: 'counter', format: 'hex' });
		assert.deepStrictEqual(splitFormatSuffix('counter,d'), { expression: 'counter', format: 'decimal' });
		assert.deepStrictEqual(splitFormatSuffix('counter,b'), { expression: 'counter', format: 'binary' });
		assert.deepStrictEqual(splitFormatSuffix('counter'), { expression: 'counter', format: undefined });
		assert.deepStrictEqual(splitFormatSuffix('f(a, bc)'), { expression: 'f(a, bc)', format: undefined });
		assert.deepStrictEqual(splitFormatSuffix(',x'), { expression: ',x', format: undefined });
	});

	test('Live Watch items: the suffix becomes the format, also before a core', () => {
		assert.deepStrictEqual(withFormatSuffix({ expression: 'counter,x' }), { expression: 'counter', format: 'hex' });
		assert.deepStrictEqual(withFormatSuffix({ expression: 'counter,b@1' }), { expression: 'counter@1', format: 'binary' });
		assert.deepStrictEqual(withFormatSuffix({ expression: 'counter@hsm,x' }), { expression: 'counter@hsm', format: 'hex' });
		// The suffix wins over the item's format.
		assert.deepStrictEqual(withFormatSuffix({ expression: 'counter,d', format: 'hex' }), { expression: 'counter', format: 'decimal' });
		const plain = { expression: 'counter', format: 'binary' as const };
		assert.strictEqual(withFormatSuffix(plain), plain);
	});

	test('primitives follow their own format, else the default', async () => {
		const int32 = { TypeClass: TCFTypeClass.integer, Name: 'int' };
		const v = primitive(int32, 0xff, 0xff, 0xff, 0xff);
		assert.strictEqual(await v.displayValue(), '-1');
		setDefaultNumberFormat('hex');
		assert.strictEqual(defaultNumberFormat(), 'hex');
		assert.strictEqual(await v.displayValue(), '0xffffffff');
		v.format = 'decimal';
		assert.strictEqual(await v.displayValue(), '-1');
		v.format = 'binary';
		assert.strictEqual(await v.displayValue(), `0b${'1'.repeat(32)}`);
		assert.strictEqual(await primitive({ TypeClass: TCFTypeClass.cardinal, Name: 'uint8' }, 5).displayValue(), '0x05');
	});

	test('a char shows the character, and its number in hex', async () => {
		const char = { TypeClass: TCFTypeClass.integer, Name: 'char' };
		const v = primitive(char, 0x41);
		assert.strictEqual(await v.displayValue(), "'A'");
		v.format = 'hex';
		assert.strictEqual(await v.displayValue(), "0x41 'A'");
		v.format = 'both';
		assert.strictEqual(await v.displayValue(), "65 (0x41) 'A'");
	});

	test('an enum without a matching enumerator shows the number in the current format', async () => {
		const helper = new class extends DefaultVariableHelper {
			log(): void { /* quiet */ }
			async sendCommand<T>(c: SimpleCommand<T>): Promise<T> {
				const name = c.constructor.name;
				if (name === 'GetChildrenSymbolsCommand') {
					return [] as unknown as T;
				}
				if (name === 'GetContextSymbolsCommand') {
					return { ID: 'base', TypeClass: TCFTypeClass.cardinal, Size: 4 } as unknown as T;
				}
				throw new Error(`unexpected command ${name}`);
			}
		}();
		const type = { ID: 'enum', TypeClass: TCFTypeClass.enumeration, BaseTypeID: 'base', Size: 4 } as TCFSymbolContextData;
		const v = new EnumVariable(type, undefined, helper, new FixedNameProvider('e'), bytes(7, 0, 0, 0), helper);
		assert.strictEqual(await v.displayValue(), '7');
		v.format = 'hex';
		assert.strictEqual(await v.displayValue(), '0x00000007');
	});

	test('struct members take the format of the struct', async () => {
		const memberType = { ID: 'u16', TypeClass: TCFTypeClass.cardinal, Size: 2, Name: 'uint16' };
		const helper = new class extends DefaultVariableHelper {
			log(): void { /* quiet */ }
			async sendCommand<T>(c: SimpleCommand<T>): Promise<T> {
				const cmd = c as unknown as { contextID?: string };
				switch (c.constructor.name) {
					case 'GetChildrenSymbolsCommand':
						return ['a', 'b'] as unknown as T;
					case 'GetContextSymbolsCommand':
						if (cmd.contextID === 'a' || cmd.contextID === 'b') {
							return { ID: cmd.contextID, Name: cmd.contextID, TypeID: 'u16', Offset: cmd.contextID === 'a' ? 0 : 2, Size: 2 } as unknown as T;
						}
						return memberType as unknown as T;
				}
				throw new Error(`unexpected command ${c.constructor.name}`);
			}
		}();
		const s = { ID: 's', TypeClass: TCFTypeClass.composite, Size: 4 } as TCFSymbolContextData;
		const names: NameProvider = new FixedNameProvider('s');
		const v = new CompositeVariable(s, s, helper, names, bytes(1, 0, 0x10, 0));
		assert.strictEqual(await v.displayValue(), '[a] = 1 [b] = 16');
		v.format = 'hex';
		assert.strictEqual(await v.displayValue(), '[a] = 0x0001 [b] = 0x0010');
		const children = await v.getChildren();
		assert.strictEqual(await children[1].displayValue(), '0x0010');
	});

	test('Live Watch: suffix, item format and default format', async () => {
		const created: string[] = [];
		const evaluator = new LiveWatchEvaluator(fakeClient(created), () => undefined);
		const [suffixed, own, plain] = await evaluator.evaluate('ctx', [
			{ expression: 'counter,x' },
			{ expression: 'counter', format: 'binary' },
			{ expression: 'other' },
		]);
		assert.strictEqual(suffixed.value, '0x0000002a');
		// The node is named by the plain expression, which is what children and writes use.
		assert.strictEqual(suffixed.expression, 'counter');
		assert.strictEqual(own.value, '0b00000000000000000000000000101010');
		assert.strictEqual(plain.value, '42');
		assert.ok(!created.some((e) => e.includes(',')), `created ${created.join(' ')}`);
		setDefaultNumberFormat('both');
		const [again] = await evaluator.evaluate('ctx', [{ expression: 'other' }]);
		assert.strictEqual(again.value, '42 (0x0000002a)');
	});

	test('Live Watch peripheral registers are hex unless the item says otherwise', async () => {
		const evaluator = new LiveWatchEvaluator(fakeClient([]), () => undefined);
		const register = { expression: 'STM0.TIM0', hex: true, address: 0xf0001010, size: 4 };
		const [hex, decimal, field] = await evaluator.evaluate('ctx', [
			register,
			{ ...register, format: 'decimal' as const },
			{ ...register, bitOffset: 1, bitWidth: 4, format: 'binary' as const },
		]);
		assert.strictEqual(hex.value, '0x0000002a');
		assert.strictEqual(decimal.value, '42');
		assert.strictEqual(field.value, '0b0101');
	});
});
