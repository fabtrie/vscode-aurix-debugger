/*
Copyright (C) 2023 Intel Corporation
SPDX-License-Identifier: MIT
*/
import { TCFSymbolContextData, TCFTypeClass } from "../tcf-all";
import { decodeInteger, formatInteger } from "./format";
import { Logger } from "./helper";
import { AbstractVariable, ClientVariable, NameProvider, RawValueProvider } from "./types";

function isCharLikeType(type: TCFSymbolContextData): boolean {
    // By name: 1-byte integer typedefs such as uint8/boolean are numbers, not characters.
    const normalizedName = (type.Name ?? '').trim().toLowerCase();
    return normalizedName.includes('char')
        && (type.TypeClass === TCFTypeClass.integer || type.TypeClass === TCFTypeClass.cardinal);
}

function formatChar(byte: number): string {
    switch (byte) {
        case 0x00:
            return "'\\0'";
        case 0x07:
            return "'\\a'";
        case 0x08:
            return "'\\b'";
        case 0x09:
            return "'\\t'";
        case 0x0A:
            return "'\\n'";
        case 0x0B:
            return "'\\v'";
        case 0x0C:
            return "'\\f'";
        case 0x0D:
            return "'\\r'";
        case 0x27:
            return "'\\\''";
        case 0x5C:
            return "'\\\\'";
        default:
            if (byte >= 0x20 && byte <= 0x7E) {
                return `'${String.fromCharCode(byte)}'`;
            }
            return `'\\x${byte.toString(16).padStart(2, '0')}'`;
    }
}

export class PrimitiveVariable extends AbstractVariable {
    logger: Logger;

    constructor(type: TCFSymbolContextData, symbolDetails: TCFSymbolContextData | undefined, nameProvider: NameProvider, valueProvider: RawValueProvider, log: Logger) {
        super(type, symbolDetails, nameProvider, valueProvider);
        this.logger = log;
    }

    async getChildren(): Promise<ClientVariable[]> {
        return [];
    }

    async displayValue(): Promise<string | undefined> {
        const variableRawValue = await this.valueProvider.value();
        if (!variableRawValue) {
            return undefined;
        }
        let bigEndian = this.valueProvider.isBigEndian();

        switch (this.type.TypeClass) {
            case TCFTypeClass.integer: // SIGNED integer
            case TCFTypeClass.cardinal: { // UNSIGNED integer
                const signed = this.type.TypeClass === TCFTypeClass.integer;
                const length = variableRawValue.length;
                if (length !== 1 && length !== 2 && length !== 4 && length !== 8) {
                    this.logger.log(`Could not parse ${signed ? '' : 'unsigned '}integer variable value for variable ${this.name()}. Expected 1, 2, 4 or 8 bytes, found ${length} bytes`);
                    return undefined;
                }
                const value = decodeInteger(variableRawValue, bigEndian, signed);
                const format = this.numberFormat();
                if (length === 1 && isCharLikeType(this.type)) {
                    const char = formatChar(variableRawValue.readUInt8());
                    // Decimal shows only the character, as before.
                    return format === 'decimal' ? char : `${formatInteger(value, 8, format)} ${char}`;
                }
                return formatInteger(value, length * 8, format);
            }
            case TCFTypeClass.real:
                switch (variableRawValue.length) {
                    case 8: //64 bit
                        const doubleValue = bigEndian ? variableRawValue.readDoubleBE() : variableRawValue.readDoubleLE();

                        return String(doubleValue);
                    case 4: //32bit
                        const floatValue = bigEndian ? variableRawValue.readFloatBE() : variableRawValue.readFloatLE();

                        return String(floatValue);
                    default:
                        this.logger.log(`Could not parse float/double variable value for variable ${this.name()}. Expected 4 or 8 bytes, found ${variableRawValue.length} bytes`);
                        return undefined;
                }
            default:
                this.logger.log(`Could not parse unknown primitive variable value for variable ${this.name()}, type class ${this.type.TypeClass}`);
                return undefined;
        }

    }
}

