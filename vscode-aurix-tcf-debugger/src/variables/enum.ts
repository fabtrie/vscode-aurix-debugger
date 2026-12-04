/*
Copyright (C) 2023 Intel Corporation
SPDX-License-Identifier: MIT
*/
import { GetChildrenSymbolsCommand, GetContextSymbolsCommand, TCFSymbolContextData, TCFTypeClass } from "../tcf-all";
import { decodeInteger, formatInteger } from "./format";
import { Logger } from "./helper";
import { AbstractVariable, ClientVariable, NameProvider, RawValueProvider, VariableHelper } from "./types";

type IntegerDisplayKind = 'signed' | 'unsigned';

function normalizeIntegerBuffer(rawValue: Buffer | undefined): Buffer | undefined {
    if (!rawValue || rawValue.length === 0) {
        return undefined;
    }
    return rawValue;
}

export class EnumVariable extends AbstractVariable {
    helper: VariableHelper;
    logger: Logger;
    private loadedValue = false;
    /** The enumerator name, or the number when no enumerator has the value. */
    private resolved: { name: string } | { value: bigint; bits: number } | undefined;
    private underlyingType: TCFSymbolContextData | undefined;

    constructor(type: TCFSymbolContextData, symbolDetails: TCFSymbolContextData | undefined, helper: VariableHelper, nameProvider: NameProvider, valueProvider: RawValueProvider, logger: Logger) {
        super(type, symbolDetails, nameProvider, valueProvider);
        this.helper = helper;
        this.logger = logger;
    }

    async getChildren(): Promise<ClientVariable[]> {
        return [];
    }

    async displayValue(): Promise<string | undefined> {
        if (!this.loadedValue) {
            this.loadedValue = true;
            this.resolved = await this.loadValue();
        }
        const r = this.resolved;
        if (!r) {
            return undefined;
        }
        return 'name' in r ? r.name : formatInteger(r.value, r.bits, this.numberFormat());
    }

    private async getUnderlyingType(): Promise<TCFSymbolContextData | undefined> {
        if (this.underlyingType !== undefined || !this.type.BaseTypeID) {
            return this.underlyingType;
        }
        try {
            this.underlyingType = await this.helper.sendCommand(new GetContextSymbolsCommand(this.type.BaseTypeID));
        } catch (e) {
            this.logger.log(`Could not load enum base type for ${this.name()}: ${String(e)}`);
        }
        return this.underlyingType;
    }

    private async getDisplayKind(): Promise<IntegerDisplayKind> {
        const underlyingType = await this.getUnderlyingType();
        if (underlyingType?.TypeClass === TCFTypeClass.cardinal) {
            return 'unsigned';
        }
        return 'signed';
    }

    private async loadValue(): Promise<{ name: string } | { value: bigint; bits: number } | undefined> {
        const rawValue = normalizeIntegerBuffer(await this.valueProvider.value());
        if (!rawValue) {
            return undefined;
        }

        const bigEndian = this.valueProvider.isBigEndian();
        const displayKind = await this.getDisplayKind();
        const currentValue = decodeInteger(rawValue, bigEndian, displayKind === 'signed');

        try {
            const children = await this.helper.sendCommand(new GetChildrenSymbolsCommand(this.type.ID)) || [];
            for (const childId of children) {
                const child = await this.helper.sendCommand(new GetContextSymbolsCommand(childId));
                const childRawValue = normalizeIntegerBuffer(child.Value ? Buffer.from(Buffer.from(child.Value).toString(), "base64") : undefined);
                if (!childRawValue || !child.Name) {
                    continue;
                }

                const childValue = decodeInteger(childRawValue, bigEndian, displayKind === 'signed');
                if (childValue === currentValue) {
                    return { name: child.Name };
                }
            }
        } catch (e) {
            this.logger.log(`Could not resolve enum name for ${this.name()}: ${String(e)}`);
        }

        return { value: currentValue, bits: rawValue.length * 8 };
    }
}