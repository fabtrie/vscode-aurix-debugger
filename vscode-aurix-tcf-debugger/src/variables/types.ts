/*
Copyright (C) 2023 Intel Corporation
SPDX-License-Identifier: MIT
*/
import { SimpleCommand, TCFSymbolContextData } from "../tcf-all";
import { defaultNumberFormat, NumberFormat } from "./format";

export interface NameProvider {
    name(): string | undefined;
}
export interface RawValueProvider {
    value(): Promise<Buffer | undefined>;
    isBigEndian(): boolean;
}

export interface ClientVariable extends RawValueProvider, NameProvider {
    type: TCFSymbolContextData,

    getChildren(): Promise<ClientVariable[]>; //for array/struct

    displayValue(): Promise<string | undefined>;

    isRegister(): boolean;

    /**
     * How the integers of this variable and its children are shown; the default format (the
     * `aurix-debugger.numberFormat` setting) when unset.
     */
    format?: NumberFormat;
}

export interface VariableHelper {
    sendCommand<T>(c: SimpleCommand<T>): Promise<T>;
    createVariable(type: TCFSymbolContextData, symbolDetails: TCFSymbolContextData | undefined, nameProvider: NameProvider, valueProvider: RawValueProvider): ClientVariable | undefined;
}

export class SymbolNameProvider implements NameProvider {
    _name: string;
    constructor(symbolDetails: TCFSymbolContextData) {
        this._name = symbolDetails.Name || (symbolDetails.Register || "");
    }

    name() {
        return this._name;
    }
}

export class FixedNameProvider implements NameProvider {
    _name: string;

    constructor(name: string) {
        this._name = name;
    }

    name(): string | undefined {
        return this._name;
    }
}

export abstract class AbstractVariable implements ClientVariable {
    type: TCFSymbolContextData;
    valueProvider: RawValueProvider;
    nameProvider: NameProvider;
    register: boolean = false;
    format?: NumberFormat;

    constructor(type: TCFSymbolContextData, symbolDetails: TCFSymbolContextData | undefined, nameProvider: NameProvider, valueProvider: RawValueProvider) {
        this.type = type;
        this.valueProvider = valueProvider;
        this.nameProvider = nameProvider;
        this.register = symbolDetails?.Register !== undefined;
    }

    value(): Promise<Buffer | undefined> {
        return this.valueProvider.value();
    }

    isBigEndian(): boolean {
        return this.valueProvider.isBigEndian();
    }

    abstract getChildren(): Promise<ClientVariable[]>;
    abstract displayValue(): Promise<string | undefined>;

    /** The format integers are shown in now: the variable's own or the default one. */
    numberFormat(): NumberFormat {
        return this.format ?? defaultNumberFormat();
    }

    /** Children take the format of their parent (`s,x` shows every member in hex). */
    protected inheritFormat(children: ClientVariable[]): ClientVariable[] {
        for (const c of children) {
            c.format = this.format;
        }
        return children;
    }
    isRegister(): boolean {
        return this.register;
    }

    name() {
        return this.nameProvider.name();
    }
}

export class UndefinedRawValueProvider implements RawValueProvider {
    async value(): Promise<Buffer | undefined> {
        return undefined;
    }
    isBigEndian(): boolean {
        return false; //doesn't matter.
    }
}
