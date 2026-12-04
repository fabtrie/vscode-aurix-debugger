/**
 * How integers are shown in the Variables, Watch and Live Watch views and in hovers.
 *
 * `decimal`, `hex` and `binary` show one form; `both` shows the decimal value with the hex one
 * after it (`42 (0x0000002a)`). Hex and binary are padded to the width of the type, and negative
 * values show as two's complement of that width.
 */
export type NumberFormat = 'decimal' | 'hex' | 'binary' | 'both';

export const NUMBER_FORMATS: readonly NumberFormat[] = ['decimal', 'hex', 'binary', 'both'];

export function isNumberFormat(value: unknown): value is NumberFormat {
	return typeof value === 'string' && (NUMBER_FORMATS as readonly string[]).includes(value);
}

let defaultFormat: NumberFormat = 'decimal';

/** The format of variables without one of their own: the `aurix-debugger.numberFormat` setting. */
export function defaultNumberFormat(): NumberFormat {
	return defaultFormat;
}

export function setDefaultNumberFormat(format: NumberFormat): void {
	defaultFormat = format;
}

/** The integer in `raw` (any length), sign-extended for a signed type. */
export function decodeInteger(raw: Buffer, bigEndian: boolean, signed: boolean): bigint {
	let result = 0n;
	const bytes = bigEndian ? raw : Buffer.from(raw).reverse();
	for (const byte of bytes) {
		result = (result << 8n) | BigInt(byte);
	}
	if (signed && raw.length > 0) {
		const bitCount = BigInt(raw.length * 8);
		if ((result & (1n << (bitCount - 1n))) !== 0n) {
			result -= 1n << bitCount;
		}
	}
	return result;
}

/**
 * An integer of `bits` bits (`value` already sign-extended for a signed type) in `format`.
 * Hex and binary show the bits of the value, so -1 in 32 bits is 0xffffffff.
 */
export function formatInteger(value: bigint, bits: number, format: NumberFormat): string {
	const width = Math.max(1, bits);
	const unsigned = value < 0n ? value + (1n << BigInt(width)) : value;
	switch (format) {
		case 'hex':
			return `0x${unsigned.toString(16).padStart(Math.ceil(width / 4), '0')}`;
		case 'binary':
			return `0b${unsigned.toString(2).padStart(width, '0')}`;
		case 'both':
			return `${value.toString()} (0x${unsigned.toString(16).padStart(Math.ceil(width / 4), '0')})`;
		default:
			return value.toString();
	}
}

/**
 * Splits a format suffix off an expression, as in Visual Studio and cppdbg: `counter,x` (hex),
 * `counter,d` (decimal), `counter,b` (binary). Without one, `format` is undefined.
 */
export function splitFormatSuffix(expression: string): { expression: string; format: NumberFormat | undefined } {
	const m = /^([\s\S]*?)\s*,\s*([xXhdbB])\s*$/.exec(expression);
	if (!m || m[1].trim() === '') {
		return { expression, format: undefined };
	}
	const letter = m[2].toLowerCase();
	const format: NumberFormat = letter === 'd' ? 'decimal' : letter === 'b' ? 'binary' : 'hex';
	return { expression: m[1].trim(), format };
}
