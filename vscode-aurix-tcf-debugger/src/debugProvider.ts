/*
 * Aurix TCF Debug Provider
 *
 * This debug adapter is based on the Intel TCF architecture included in this repo,
 * but adapted to the local project APIs (LifetimeDebugSession + TCFClient).
 * 
 * It implements the Debug Adapter Protocol (DAP) surface for AURIX debugging and bridges requests
 * and events to/from the TCF agent via the TCFClient.
 * Key responsibilities include: breakpoint management, thread/context mapping, stack trace and variable, 
 * disassembly, memory access, multi-core coordination, etc.
 */

import { TraceCommand, TraceConfig, TraceOp } from './tcf/trace';
import { describeRestore, ReverseCommand, reverseEnableArgs, ReverseLaunchConfig, ReverseOp, reverseWanted } from './tcf/reverse';
import * as path from 'path';
import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import {
	Breakpoint,
	BreakpointEvent,
	ContinuedEvent,
	Event,
	InvalidatedEvent,
	InitializedEvent,
	OutputEvent,
	Scope,
	Source,
	StackFrame,
	StoppedEvent,
	TerminatedEvent,
	Thread,
	ThreadEvent,
	Variable,
} from '@vscode/debugadapter';
import { DebugProtocol } from '@vscode/debugprotocol';
import { LifetimeDebugSession } from './lifetimeDebugSession';
import { TCFClient } from './tcfclient';
import {
	ACCESS_READ,
	ACCESS_WRITE,
	AddBreakpointsCommand,
	BreakpointData,
	BreakpointType,
	ContextSuspendedData,
	GetIDsBreakpointsCommand,
	GetPropertiesBreakpointsCommand,
	GetStatusBreakpointsCommand,
	RemoveBreakpointsCommand,
	DebugCommandStamper,
	InstanceStatusData,
	NEVER_CANCELLED,
	SmallCommandStamper,
	TCFLogger,
} from './tcf-all';
import { GetChildrenRegistersCommand, GetContextRegistersCommand, GetRegistersCommand, SetRegistersCommand } from './tcf/registers';
import { TCL_SERVICE, TclEvalCommand } from './tcf/tcl';
import { SearchSymbolsAurixTargetCommand, TargetHealth } from './tcf/aurixtarget';
import { AssignExpressionsCommand, CreateExpressionsCommand, DisposeExpressionsCommand, EvaluateExpressionsCommand, GetContextExpressionsCommand } from './tcf/expressions';
import { FindByAddrSymbolsCommand, FindByNameSymbolsCommand, GetChildrenSymbolsCommand, GetContextSymbolsCommand } from './tcf/symbols';
import { encodeVariableValue } from './variables/encode';
import { isNumberFormat, NumberFormat, setDefaultNumberFormat, splitFormatSuffix } from './variables/format';
import type { ClientVariable } from './variables/types';
import { GetChildrenStackTraceCommand } from './tcf/stacktrace';
import { SetMemoryMapCommand } from './tcf/memorymap';
import { DisassembleDisassemblyCommand, GetCapabilitiesDisassemblyCommand } from './tcf/disassembly';
import { GetMemoryCommand, MemoryErrorAddress, SetMemoryCommand } from './tcf/memory';
import { MapToSourceLineNumbersCommand, TCFCodeAreaLineNumbers } from './tcf/linenumbers';
import { GetInfoOsCommand, GetObjectsOsCommand, GetRunningOsCommand, GetProfileOsCommand, GetStacksOsCommand, LoadOsCommand, StartProfileOsCommand, StopProfileOsCommand, TaskFilter } from './tcf/osaware';
import { LiveWatchEvaluator, LiveWatchRequestItem, splitLiveWatchCore } from './liveWatchEvaluator';
import { BreakpointUi, ExternalBreakpoint, ExternalBreakpointChange } from './breakpointUi';
import { CoreRef, describeCores, capitalize, parseBreakpointCondition, splitCoreSuffix, withCoreSuffix } from './breakpointCondition';
import * as arch from './coreArchitecture';
import { SerialQueue } from './serialQueue';
import { BreakpointsManager, sourceKey } from './breakpointsManager';
import { deriveMapping, isAbsolutePath, SourceFileResolver, SourceMappingStore } from './sourceFileMap';
import { cppVariableName } from './cppNames';
import { StoppedDetailsMirror } from './stoppedDetailsMirror';

type ElfSymbol = { name: string; address: number; size: number; file?: string };
type FlashFile = { path: string; offset?: number | string; type?: string };

/**
 * Splits a .symtab name into the source-level name and, for file-local symbols, the defining file.
 * The compiler appends a suffix to local symbols: `name..<file>` with the file path escaped as `.XX`
 * hex bytes (e.g. `counter..C.3A.5Capp.5Cmain.2Ec.2Eo`), or `name.<n>` for function-local statics.
 */
function splitElfSymbolName(raw: string): { name: string; file?: string } {
	const dot = raw.indexOf('.');
	if (dot <= 0) {
		return { name: raw };
	}
	const name = raw.slice(0, dot);
	if (!raw.startsWith('..', dot)) {
		return { name };
	}
	const file = raw.slice(dot + 2).replace(/\.([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
	return { name, file: file || undefined };
}

export interface InternalLaunchArguments {
	/** The hub flashed and reset at launch (the extension sets it); the adapter does not flash again. */
	hubFlashed?: boolean;
	debugTCFMessages?: boolean;
	commandToken?: 'debug' | 'default';
	debugUIFocus?: boolean;
}

// We intentionally do not strictly validate these args because this extension
// accepts AURIX-specific properties beyond the upstream Intel schema.
export interface AurixTCFLaunchRequestArguments extends DebugProtocol.LaunchRequestArguments {
	/** TCF endpoint of the session's worker; set by the extension from the hub session. */
	host?: string;
	port?: number;
	timeout?: number;
	debugTCFMessages?: boolean;
	debugUIFocus?: boolean;
	breakpointPrefix?: string;
	pathMapper?: string;
	/** Debug-information path prefix -> local path, e.g. {"c:/git/project": "${workspaceFolder}"}. */
	sourceFileMap?: Record<string, string>;
	/** Folders searched for sources whose debug-information path does not exist locally. */
	sourceSearchPaths?: string[];
	internal?: InternalLaunchArguments;
	stackTraceDepth?: number;
	stopOnEntry?: boolean;
	resumeOtherCoresOnEntry?: boolean;
	globals?: string[];

	// AURIX extras
	core?: number;
	/** AURIX device (e.g. "TC37x"); selects the bundled SVD file. */
	device?: string;
	workspace?: string;
	globalAccess?: boolean;

	// Per-core ELF paths (PPU/CDSP/SCR) for multi-core memory mappings
	ppuElfPath?: string;
	cdspElfPaths?: string[];
	scrElfPath?: string;
	// ELF files for symbols (application, bootmanager, FBL, HSM, ...). A file applies to the cores
	// whose architecture matches the ELF, or to the cores listed in "cores".
	symbolFiles?: Array<string | { path: string; cores?: string[] }>;
	// The ORTI file the AUTOSAR OS generator wrote beside the ELF. Loaded after the symbols, so
	// the AUTOSAR OS view and task-aware thread names work without any further setup.
	ortiFile?: string;
	/** miniMCDS trace armed once the session is set up (TraceConfig). */
	trace?: TraceConfig;
	/** Reverse debugging on the hardware (exclusive with `trace`). */
	reverse?: ReverseLaunchConfig | boolean;

	// Optional reset behavior (no GUI; can be set in launch.json)
	resetType?: string;
	resetSuspend?: boolean;

	// Mitigation for multi-core "stop storms": delay pause-type stopped events slightly so a breakpoint
	// stopped event can arrive first and become the primary UI context.
	stopStormPauseDelayMs?: number;
	refocusOnWrongContext?: boolean;
	instructionStepping?: boolean;

	// Images to flash: a path, or a path with an offset (the load address of a binary file) and
	// its type.
	flashFiles?: Array<string | FlashFile>;
	enableFlashing?: boolean;
	verifyFlash?: boolean;
	/** Allow writing UCBs in this session (the hub starts the worker with --ucb-write). */
	ucbWrite?: boolean;
	// Debugger Actions toolbar button; handled in the extension (debuggerActions.ts).
	actions?: unknown[];
}

const DEFAULT_TCF_HOST = 'localhost';
const DEFAULT_TCF_PORT = 1534;
const DEFAULT_BREAKPOINTS_PREFIX = 'aurix-';
// After the focused core resumed: long enough for the other cores' resume events of a resume of
// all cores (or of a reset) to arrive first.
const REFOCUS_DELAY_MS = 300;
const BREAKPOINT_INVALID = -1;
const MEMORY_READ_FALLBACK_MIN_BYTES = 8;
const MEMORY_READ_FALLBACK_MAX_BYTES = 512;
const MEMORY_READ_FALLBACK_CHUNK_BYTES = 4;

/**
 * What a data breakpoint watches, as its DAP `dataId` carries it (JSON): an expression the server
 * resolves on each core (and again after a rebuild), or a fixed address for what has no name
 * outside a stack frame (a local variable, or what a local pointer points to).
 */
interface DataBreakpointTarget {
	expression?: string;
	address?: number;
	size: number;
	/** The only core to watch on; none: every TriCore core. */
	context?: string;
}

/** Core-local scratchpad RAM (`0xD000_0000` DSPR, `0xC000_0000` PSPR): each TriCore core's own. */
function isCoreLocalAddress(addr: number): boolean {
	const a = addr >>> 0;
	return (a >= 0xD000_0000 && a < 0xD010_0000) || (a >= 0xC000_0000 && a < 0xC010_0000);
}

enum BreakpointEventReason {
	removed = 'removed',
	changed = 'changed',
}

enum StoppedEventReason {
	breakpoint = 'breakpoint',
	dataBreakpoint = 'data breakpoint',
	pause = 'pause',
	entry = 'entry',
	step = 'step',
}

/** A Set that calls `onChange` whenever its contents change. */
export class NotifyingSet<T> extends Set<T> {
	constructor(private readonly onChange: () => void) {
		super();
	}

	override add(value: T): this {
		if (!this.has(value)) {
			super.add(value);
			this.onChange();
		}
		return this;
	}

	override delete(value: T): boolean {
		const removed = super.delete(value);
		if (removed) {
			this.onChange();
		}
		return removed;
	}

	override clear(): void {
		if (this.size > 0) {
			super.clear();
			this.onChange();
		}
	}
}

class DebugLogger implements TCFLogger {
	private debugTCF = false;
	private prefix = '';

	constructor(private session: LifetimeDebugSession) { }

	setDebugTCFMessages(debugTCF: boolean) {
		this.debugTCF = debugTCF;
	}

	setPrefix(prefix: string) {
		this.prefix = prefix;
	}

	private time(): string {
		const d = new Date();
		return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}:${d.getSeconds().toString().padStart(2, '0')}`;
	}

	received(message: string): void {
		if (this.debugTCF) {
			this.log(message);
		}
	}

	sent(message: string): void {
		if (this.debugTCF) {
			this.log(message);
		}
	}

	log(message: string): void {
		if (this.debugTCF) {
			this.session.sendEvent(new OutputEvent(`${this.prefix}${this.time()} ${message}\n`, 'console'));
		}
	}

	error(message: string): void {
		if (this.debugTCF) {
			this.session.sendEvent(new OutputEvent(`${this.prefix}${this.time()} ${message}\n`, 'stderr'));
		}
	}

	stdout(message: string): void {
		this.session.sendEvent(new OutputEvent(message, 'stdout'));
	}
}

/** `contextId` is the core whose disassembly the breakpoint was set in: an MCS program address
 *  means nothing to a TriCore, so the breakpoint has to be planted on that core only. */
type InstructionBreakpointTuple = { id: number; address: number; verified: boolean; contextId?: string };
/** `variable`: what `result` was shown from, to show it again in another number format. */
type WatchExpressionState = { result: string; variable?: ClientVariable };

class InstructionBreakpointsManager {
	private byAddress = new Map<number, InstructionBreakpointTuple>();
	private byId = new Map<number, InstructionBreakpointTuple>();

	setVerified(id: number, verified: boolean) {
		const b = this.byId.get(id);
		if (b) {
			b.verified = verified;
		}
	}

	/** Returns whether the breakpoint was still known. */
	deleteById(id: number): boolean {
		const b = this.byId.get(id);
		if (!b) {
			return false;
		}
		this.byId.delete(id);
		this.byAddress.delete(b.address);
		return true;
	}

	updateAddresses(addresses: number[], allocateId: () => number, contextId?: string): InstructionBreakpointTuple[] {
		const next = new Set(addresses);
		// Remove deleted addresses
		for (const [addr, tuple] of Array.from(this.byAddress.entries())) {
			if (!next.has(addr)) {
				this.byAddress.delete(addr);
				this.byId.delete(tuple.id);
			}
		}
		// Add new addresses
		for (const addr of addresses) {
			if (!this.byAddress.has(addr)) {
				const tuple: InstructionBreakpointTuple = { id: allocateId(), address: addr, verified: false, contextId };
				this.byAddress.set(addr, tuple);
				this.byId.set(tuple.id, tuple);
			}
		}
		return Array.from(this.byAddress.values()).sort((a, b) => a.address - b.address);
	}

	getAll(): InstructionBreakpointTuple[] {
		return Array.from(this.byId.values());
	}

	getById(id: number): InstructionBreakpointTuple | undefined {
		return this.byId.get(id);
	}
}

/** Where the Disassembly view shows the opcode bytes of an instruction. */
export type DisassemblyOpcodeBytes = 'left' | 'right' | 'hidden';

export function isDisassemblyOpcodeBytes(value: unknown): value is DisassemblyOpcodeBytes {
	return value === 'left' || value === 'right' || value === 'hidden';
}

/** "xx xx xx xx": TriCore instructions are at most 4 bytes. */
const DISASSEMBLY_BYTES_WIDTH = 11;
/** Instruction text width before the opcode bytes when they are shown on the right. */
const DISASSEMBLY_INSTRUCTION_WIDTH = 32;
/** Gap between the opcode bytes and the instruction text. */
const DISASSEMBLY_COLUMN_GAP = ' '.repeat(5);

export class AurixTCFDebugSession extends LifetimeDebugSession {
	private enabledPathMapper: boolean;
	private stackTraceDepth: number = -1;
	private instructionSteppingEnabled = false;
	private execRanges: Array<{ start: number; end: number }> = [];
	/** Architecture per RunControl context, filled by initMemoryMap (see contextMachine). */
	private contextMachines = new Map<string, number>();
	private breakpointPrefix = DEFAULT_BREAKPOINTS_PREFIX;
	private pathMapper: (p: string) => string = (p) => p;
	private sourceResolverBaseDir: string | undefined;
	private workspaceBaseDir: string | undefined;
	private projectRootDir: string | undefined;
	private librariesBasenameIndex: Map<string, string> | undefined;
	private sourceResolver: SourceFileResolver | undefined;
	/** ELF files ("symbolFiles"). */
	private symbolFilePaths: string[] = [];
	// Disassembly ISAs per core context (TriCore cores, Thumb for the HSM).
	private disassemblyCapabilities = new Map<string, string[]>();
	// Core context of the frame focused last (scopes request): disassembly decodes with its ISA.
	private focusedCoreContext: string | undefined;
	// Moves the focus to a halted core after the focused one resumed (refocusOnHaltedCore).
	private refocusTimer: NodeJS.Timeout | undefined;
	/** Context IDs of the TriCore cores by core number (`expr@N`). */
	private readonly coreContextIds = new Map<number, string>();
	/** A core paused on its own (MCS channel) whose coming suspend event should take the focus. */
	private pendingFocusContext: string | undefined;
	/**
	 * Address picked with "Go to Address or Symbol". VS Code's Disassembly view can only be moved by
	 * focusing a stack frame, so the target is shown as an extra frame at the bottom of the suspended
	 * cores' call stacks until a core resumes. It is added to every core because refreshing the call
	 * stacks may move the focus to another core - every core that shares the address space of `ctx`,
	 * the core it was resolved for: an MCS channel's or the SCR's addresses mean nothing elsewhere.
	 */
	private disassemblyJumpTarget: { address: number; label: string; ctx?: string } | undefined;
	/** Architecture of the symbol files (ELF e_machine), read once per session. */
	private readonly symbolFileMachines = new Map<string, number>();
	/** Symbol files the server has loaded for this session. It reads them at its start and when flashing only. */
	private readonly mappedSymbolFiles = new Set<string>();
	private elfSymbols: { functions: ElfSymbol[]; variables: ElfSymbol[] } | undefined;
	private disassemblyOpcodeBytes: DisassemblyOpcodeBytes;

	private breakpointsManager = new BreakpointsManager();
	private instructionBreakpointsManager = new InstructionBreakpointsManager();

	private contextToThreadId = new Map<string, number>();
	private threadIdToContext = new Map<number, string>();

	private tcfLogger: DebugLogger;
	private tcfClient: TCFClient;
	/** Every change is reported to the live views as `aurix/runState` (see reportRunState). */
	private suspendedContextIds = new NotifyingSet<string>(() => this.reportRunState());
	private lastAllHalted: boolean | undefined;
	private pendingStepThreads = new Set<number>();
	private configuredGlobals: string[] = [];
	private liveWatchEvaluator: LiveWatchEvaluator;
	/** Context the Live Watch evaluates in; picked again after a core suspends or resumes. */
	private liveWatchContextId: string | undefined;
	private watchExpressionStates = new Map<string, WatchExpressionState>();
	private launchArgs: AurixTCFLaunchRequestArguments | undefined;
	private launchCore: number | undefined;
	private launchResetType: string | undefined;
	private launchResetSuspend: boolean = true;
	private startupDiagnosticsEnabled: boolean = false;
	private uiFocusDiagnosticsEnabled: boolean = false;
	private stopStormPauseDelayMs: number = 30;
	private stopStormStackSuppressMs: number = 500;
	private pendingPauseStoppedTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/** The stops VS Code remembers (see invalidateStacks). */
	private vscodeStops = new StoppedDetailsMirror();
	private pendingBreakpointStoppedTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private breakpointStopDelayMs: number = 60;
	private suppressPauseStoppedUntilMs: number = 0;
	// Whether the last breakpoint stop was reported with allThreadsStopped. When it was not (a GTM
	// MCS channel kept running), the pause stops of the other TL1 cores in the suppress window are
	// still reported, focus preserving, or VS Code would keep showing them as running.
	private breakpointStopCoversAll: boolean = true;
	// Thread VS Code has focused (aurix/activeThread from the extension). VS Code's toolbar pause
	// button pauses the focused thread; a pause for any other thread comes from its Call Stack entry.
	private activeThreadId: number | undefined;
	// Explicit pause in progress: suspend events of the cores TL1 stopped with it must not take the
	// focus, only the core chosen by pauseRequestAsync.
	private userPauseUntilMs: number = 0;
	private refocusOnWrongContext: boolean = true;
	private primaryBreakpointStop:
		| { threadId: number; ctx: string; untilMs: number; refocused: boolean; stackSuppressUntilMs: number }
		| undefined;
	private frameIdToMeta = new Map<number, { threadId: number; ctx: string; stack?: string; source?: { path: string; line: number } }>();
	private threadIdToFrameIds = new Map<number, Set<number>>();
	private liveWatchSuspendFallbackBlockedUntilMs: number = 0;
	private postResetStackTrimUntilMs: number = 0;
	private cachedCoreContextId: string | undefined;
	private cachedCoreContextKey: number | undefined | null = null; // null = not yet cached

	/**
	 * Breakpoints of other clients of the debug server (e.g. its REST/MCP API) shown in VS Code,
	 * by TCF ID; `id` is their DAP breakpoint ID.
	 */
	private externalBreakpoints = new Map<string, { shown: ExternalBreakpoint; props: BreakpointData; id: number }>();
	/** External breakpoints being looked up before they are shown (a removal cancels them). */
	private externalPending = new Set<string>();
	/** Function breakpoints set in VS Code: name (symbol, address or file:line) -> DAP ID. */
	private functionBreakpoints = new Map<string, number>();
	/** `AurixTarget.healthChanged` events so far: a getHealth answer older than one is dropped. */
	private targetHealthEvents = 0;
	/** The session already ended because the probe was lost. */
	private probeLostTerminated = false;

	/** `breakpointUi`: shows the breakpoints of other clients in VS Code (none outside VS Code). */
	/** `sourceMappingStore`: keeps the learned source path mappings across sessions. */
	constructor(
		enablePathMapper: boolean,
		disassemblyOpcodeBytes: DisassemblyOpcodeBytes = 'left',
		private breakpointUi?: BreakpointUi,
		private sourceMappingStore?: SourceMappingStore
	) {
		super();
		this.enabledPathMapper = enablePathMapper;
		this.disassemblyOpcodeBytes = disassemblyOpcodeBytes;
		breakpointUi?.onUserChange(c => void this.onExternalBreakpointUserChange(c));
		this.tcfLogger = new DebugLogger(this);

		const outer = this;
		this.tcfClient = new class extends TCFClient {
			constructor(logger: TCFLogger) {
				super(logger, new SmallCommandStamper());
			}

			setCommandToken(kind: string) {
				this.tokenIdGenerator = kind === 'debug' ? new DebugCommandStamper() : new SmallCommandStamper();
			}

			protected onBreakpoint(breakpointID: string, status: InstanceStatusData[]): void {
				outer.onBreakpointHit(breakpointID, status);
			}
			protected onBreakpointRemoved(breakpointIDs: string[]): void {
				outer.onBreakpointRemoved(breakpointIDs);
			}
			protected onBreakpointAdded(breakpointIDs: string[]): void {
				outer.onBreakpointAddedOrChanged(breakpointIDs);
			}
			protected onBreakpointChanged(breakpointIDs: string[]): void {
				outer.onBreakpointAddedOrChanged(breakpointIDs);
			}
			protected onBreakpointProperties(breakpoints: BreakpointData[]): void {
				outer.onExternalBreakpoints(breakpoints);
			}
			protected onRunControlContextSuspended(info: ContextSuspendedData) {
				outer.onContextSuspended(info);
			}
			protected onRunControlContextResumed(contextID: string) {
				outer.onContextResumed(contextID);
			}
			protected onTargetDataChanged(): void {
				outer.onTargetDataChanged();
			}
			protected onSymbolsChanged(): void {
				outer.liveWatchEvaluator.clear();
				outer.invalidateLiveWatchContext();
			}
			protected onReverseChanged(status: any): void {
				outer.onReverseStatus(status);
			}
			protected onRunControlContextAdded(contextIDs: string[]) {
				void outer.onContextsAdded(contextIDs);
			}
			protected onRunControlContextRemoved(contextIDs: string[]) {
				outer.onContextsRemoved(contextIDs);
			}
			protected onSocketError(err: any) {
				outer.tcfLogger.error(`Debug server connection error: ${String(err)}`);
				outer.sendEvent(new TerminatedEvent());
			}
			protected onTargetHealth(body: TargetHealth | null): void {
				outer.targetHealthEvents++;
				outer.sendEvent(new Event('aurix/targetHealth', body));
			}
			protected onProbeLost(why: string): void {
				outer.onProbeLost(why);
			}
		}(this.tcfLogger);
		this.liveWatchEvaluator = new LiveWatchEvaluator(this.tcfClient, (message) => this.tcfLogger.log(message), (core) => this.contextIdOfCoreRef(core));

		this.setDebuggerLinesStartAt1(true);
		this.setDebuggerColumnsStartAt1(true);
	}

	/**
	 * The probe/target health right after connecting, for the status bar; later changes come as
	 * `AurixTarget.healthChanged` events. Servers without the AurixTarget service send nothing.
	 */
	private async sendInitialTargetHealth(): Promise<void> {
		const eventsBefore = this.targetHealthEvents;
		let health: TargetHealth | null | undefined;
		try {
			health = await this.tcfClient.getTargetHealth();
		} catch (e) {
			this.tcfLogger.log(`AurixTarget.getHealth failed: ${AurixTCFDebugSession.formatError(e)}`);
			return;
		}
		if (health === undefined || this.targetHealthEvents !== eventsBefore) {
			return;
		}
		this.sendEvent(new Event('aurix/targetHealth', health));
	}

	/** The debug probe has been gone for more than 1 s: end the session like a lost connection. */
	private onProbeLost(why: string) {
		if (this.probeLostTerminated) {
			return;
		}
		this.probeLostTerminated = true;
		const reason = why.trim() !== '' ? why : 'unknown reason';
		this.tcfLogger.error(`Debug probe lost: ${reason}`);
		this.sendEvent(new OutputEvent(`Debug probe lost: ${reason}\n`, 'stderr'));
		this.sendEvent(new Event('aurix/probeLost', { why: reason }));
		this.sendEvent(new TerminatedEvent());
	}

	private focusLog(message: string) {
		if (!this.uiFocusDiagnosticsEnabled) {
			return;
		}
		this.sendEvent(new OutputEvent(`[focus] ${message}\n`, 'console'));
		try {
			const dir = process.env.TEMP || process.env.TMPDIR || '/tmp';
			fs.appendFileSync(path.join(dir, 'aurix-debugger-focus.log'), `${new Date().toISOString()} [adapter] ${message}\n`);
		} catch {
			// diagnostics only
		}
	}

	private startupLog(message: string) {
		if (!this.startupDiagnosticsEnabled) {
			return;
		}
		this.tcfLogger.log(`[startup] ${message}`);
	}

	private formatThreadsSnapshot(infos: any[]): string {
		return infos
			.map(t => {
				const id = String(t?.info?.ID ?? '');
				const name = t?.info?.Name ? String(t.info.Name) : '';
				const suspended = Boolean(t?.state?.suspended);
				return `${id}${name ? `(${name})` : ''}:${suspended ? 'S' : 'R'}`;
			})
			.filter(s => s.trim() !== '')
			.join(', ');
	}

	private async startupLogThreads(tag: string): Promise<void> {
		if (!this.startupDiagnosticsEnabled) {
			return;
		}
		try {
			const infos = await this.tcfClient.getThreads();
			this.tcfLogger.log(`[startup] ${tag}: threads=${infos.length}${infos.length ? ` ${this.formatThreadsSnapshot(infos)}` : ''}`);
		} catch (e) {
			this.tcfLogger.log(`[startup] ${tag}: failed to query threads: ${String(e)}`);
		}
	}

	private async pauseAllCoresBestEffort(tag: string): Promise<void> {
		// Query all threads/contexts and pause any that are running.
		// Retries a second time to catch any cores that were still starting up.
		// Used for pauseOnEntry and reset+halt scenarios.
		//
		// Only the cores that break together anyway (the TriCores and the HSM, through TL1) are
		// paused. A GTM MCS channel is left running: disabling it stops the sequencer the
		// application drives its PWM with, which changes the machine's behaviour rather than just
		// observing it. Pausing a single channel stays possible from its own thread. The SCR (an
		// independent core as well) is left running too: it may be the standby supervisor.
		try {
			for (let attempt = 0; attempt < 2; attempt++) {
				const infos = await this.tcfClient.getThreads();
				this.noteContextMachines(infos);
				const running = infos
					.filter(t => !t.state?.suspended && this.stopsAllCores(t.info.ID))
					.map(t => t.info.ID);
				const suspended = infos.filter(t => Boolean(t.state?.suspended)).map(t => t.info.ID);
				this.startupLog(
					`pauseAllCoresBestEffort(${tag}) attempt=${attempt + 1}: running=${running.length ? running.join(', ') : '(none)'} suspended=${suspended.length ? suspended.join(', ') : '(none)'}`
				);

				if (running.length === 0) {
					return;
				}

				for (const id of running) {
					try {
						await this.tcfClient.pause(id);
					} catch {
						// Best-effort: tolerate agent quirks/timeouts for individual cores.
					}
				}

				// Give the agent a moment to publish updated states/events.
				await new Promise(resolve => setTimeout(resolve, 150));
			}
		} catch (e) {
			this.tcfLogger.error(`pauseAllCoresBestEffort(${tag}) failed: ${String(e)}`);
		}
	}

	private sendStoppedEvent(
		reason: string,
		threadId: number,
		opts?: { allThreadsStopped?: boolean; preserveFocus?: boolean; hitBreakpointIds?: number[]; description?: string }
	) {
		if (this.traceReplay) {
			// The target stopped again: the server ended the replay.
			this.traceReplay = undefined;
			this.sendEvent(new Event('aurix/traceReplay', { active: false }));
		}
		const ctx = this.threadIdToContext.get(threadId);
		this.focusLog(
			`StoppedEvent: reason=${reason} threadId=${threadId} ctx=${String(ctx ?? '')} allThreadsStopped=${String(Boolean(opts?.allThreadsStopped))} preserveFocusHint=${String(opts?.preserveFocus)}`
		);
		if (this.startupDiagnosticsEnabled) {
			this.tcfLogger.log(
				`[dap] StoppedEvent reason=${reason} threadId=${threadId} ctx=${String(ctx ?? '')} allThreadsStopped=${String(Boolean(opts?.allThreadsStopped))}`
			);
		}
		// A stop that takes the focus makes its core the focused one right away. VS Code may ask for
		// the disassembly before it asks for the frame's scopes (where the focus used to be updated),
		// and a request for the old core would decode e.g. an MCS address as TriCore code.
		if (!opts?.preserveFocus && ctx) {
			this.focusedCoreContext = /^(.*?\.C\d+)/.exec(ctx)?.[1] ?? ctx;
		}
		const ev = new StoppedEvent(reason, threadId);
		if (opts?.allThreadsStopped) {
			(ev.body as any).allThreadsStopped = true;
		}
		if (opts?.preserveFocus !== undefined) {
			(ev.body as DebugProtocol.StoppedEvent['body']).preserveFocusHint = opts.preserveFocus;
		}
		if (opts?.hitBreakpointIds && opts.hitBreakpointIds.length > 0) {
			(ev.body as DebugProtocol.StoppedEvent['body']).hitBreakpointIds = opts.hitBreakpointIds;
		}
		if (opts?.description) {
			(ev.body as DebugProtocol.StoppedEvent['body']).description = opts.description;
		}
		this.vscodeStops.stopped(threadId, Boolean(opts?.allThreadsStopped));
		this.sendEvent(ev);
	}

	/**
	 * Has VS Code fetch its threads and call stacks again. VS Code rebuilds its threads from the
	 * stops it remembers, and a TL1 core that was stopped only by another core's allThreadsStopped
	 * is no longer among them once that core continued (a step, a Step Back): it would show as
	 * running although it is halted, and stay so, since its next suspend events are repeats. Such
	 * cores get a stop of their own first (focus preserving, the trace replay untouched).
	 */
	private invalidateStacks(areas: DebugProtocol.InvalidatedAreas[]): void {
		const halted = Array.from(this.suspendedContextIds, ctx => this.getOrAssignThreadId(ctx));
		for (const threadId of this.vscodeStops.uncovered(halted)) {
			this.focusLog(`stop of its own for threadId=${threadId} before the threads are fetched again`);
			const ev = new StoppedEvent(StoppedEventReason.pause, threadId);
			(ev.body as DebugProtocol.StoppedEvent['body']).preserveFocusHint = true;
			this.vscodeStops.stopped(threadId, false);
			this.sendEvent(ev);
		}
		this.sendEvent(new InvalidatedEvent(areas));
	}

	private cancelPendingPauseStoppedTimers(tag: string) {
		if (this.pendingPauseStoppedTimers.size === 0) {
			return;
		}
		for (const t of this.pendingPauseStoppedTimers.values()) {
			clearTimeout(t);
		}
		this.pendingPauseStoppedTimers.clear();
		this.focusLog(`cancelPendingPauseStoppedTimers(${tag})`);
	}

	private cancelPendingBreakpointStoppedTimer(contextId: string, tag: string) {
		const timer = this.pendingBreakpointStoppedTimers.get(contextId);
		if (!timer) {
			return;
		}
		clearTimeout(timer);
		this.pendingBreakpointStoppedTimers.delete(contextId);
		this.focusLog(`cancelPendingBreakpointStoppedTimer(${contextId}, ${tag})`);
	}

	private notePrimaryBreakpointStop(threadId: number, ctx: string) {
		this.primaryBreakpointStop = {
			threadId,
			ctx,
			untilMs: Date.now() + 2_000,
			refocused: false,
			stackSuppressUntilMs: Date.now() + this.stopStormStackSuppressMs,
		};
	}

	private maybeRefocusToBreakpointThread(from: string, requested: { threadId?: number; ctx?: string }) {
		if (!this.refocusOnWrongContext) {
			return;
		}
		const p = this.primaryBreakpointStop;
		if (!p) {
			return;
		}
		if (Date.now() > p.untilMs) {
			return;
		}
		if (p.refocused) {
			return;
		}
		if (requested.threadId === undefined || requested.ctx === undefined) {
			return;
		}
		if (requested.threadId === p.threadId) {
			return;
		}

		p.refocused = true;
		this.tcfLogger.log(
			`[dap] Refocus: from=${from} requestedThreadId=${requested.threadId} requestedCtx=${requested.ctx} -> breakpointThreadId=${p.threadId} breakpointCtx=${p.ctx}`
		);
		this.sendStoppedEvent(StoppedEventReason.breakpoint, p.threadId, { allThreadsStopped: p.ctx ? this.stopCoversAllThreads(p.ctx) : true });
	}

	private tryResolveFrame(frameId: number): { threadId?: number; ctx?: string; stack?: string } {
		const cached = this.frameIdToMeta.get(frameId);
		if (cached) {
			return { threadId: cached.threadId, ctx: cached.ctx, stack: cached.stack };
		}
		try {
			const localRef = this.getLocalScopeVariableReference(frameId);
			const [ctx, stack] = this.getStackFrameDetails(localRef);
			const threadId = this.contextToThreadId.get(ctx) ?? this.getOrAssignThreadId(ctx);
			return { threadId, ctx, stack };
		} catch {
			return {};
		}
	}

	private rememberFrameMeta(frameId: number, threadId: number, ctx: string, stack?: string, source?: { path: string; line: number }) {
		this.frameIdToMeta.set(frameId, { threadId, ctx, stack, source });
		let set = this.threadIdToFrameIds.get(threadId);
		if (!set) {
			set = new Set<number>();
			this.threadIdToFrameIds.set(threadId, set);
		}
		set.add(frameId);
	}

	private clearFrameMetaForThread(threadId: number) {
		const ids = this.threadIdToFrameIds.get(threadId);
		if (!ids) {
			return;
		}
		for (const frameId of ids.values()) {
			this.frameIdToMeta.delete(frameId);
		}
		this.threadIdToFrameIds.delete(threadId);
	}

	private clearAllFrameMeta(): void {
		for (const threadId of Array.from(this.threadIdToFrameIds.keys())) {
			this.clearFrameMetaForThread(threadId);
		}
	}

	private beginResetTransition(): void {
		const now = Date.now();
		this.liveWatchSuspendFallbackBlockedUntilMs = now + 1500;
		this.liveWatchEvaluator.clear();
		this.invalidateLiveWatchContext();
		this.postResetStackTrimUntilMs = now + 2000;
		this.primaryBreakpointStop = undefined;
		this.suppressPauseStoppedUntilMs = 0;
		this.cancelPendingPauseStoppedTimers('reset');
		for (const contextId of Array.from(this.pendingBreakpointStoppedTimers.keys())) {
			this.cancelPendingBreakpointStoppedTimer(contextId, 'reset');
		}
		this.clearAllFrameMeta();
	}

	private trimPostResetStack<T extends { mapToSource?: TCFCodeAreaLineNumbers }>(stack: T[]): T[] {
		if (Date.now() > this.postResetStackTrimUntilMs || stack.length <= 1) {
			return stack;
		}
		const trimmed: T[] = [stack[0]];
		for (const frame of stack.slice(1)) {
			if (frame?.mapToSource?.File && frame?.mapToSource?.SLine) {
				trimmed.push(frame);
				continue;
			}
			break;
		}
		return trimmed;
	}

	protected override onThreadSuspended(thread: number) {
		this.clearFrameMetaForThread(thread);
		this.invalidateLiveWatchContext();
		super.onThreadSuspended(thread);
	}

	protected override onThreadResumed(thread: number) {
		this.clearFrameMetaForThread(thread);
		this.invalidateLiveWatchContext();
		super.onThreadResumed(thread);
	}

	private getOrAssignThreadId(contextId: string): number {
		// Core contextId -> threadId mapping to keep thread IDs stable across sessions.
		// TCF agent context IDs: S0.D0.C0, S0.D0.C1, S0.D0.C2, ...
		// VS Code needs numeric thread IDs.
		// For example, core 0 and core 1 paused at the same time and first event arrives for core 1: we still want core 0 to be thread 1.
		const existing = this.contextToThreadId.get(contextId);
		if (existing) {
			this.threadIdToContext.set(existing, contextId);
			return existing;
		}

		// Deterministic thread IDs for AURIX multi-core contexts. This reduces UI "core highlight"
		// instability caused by threadId ordering depending on event arrival order.
		// Examples: S0.D0.C0 -> 1, S0.D0.C1 -> 2, S0.D0.C2 -> 3.
		let desiredId: number | undefined;
		const m = /(?:^|\.)C(\d+)(?:$|\b)/i.exec(contextId);
		if (m) {
			const coreNum = Number(m[1]);
			if (Number.isFinite(coreNum) && coreNum >= 0) {
				desiredId = coreNum + 1;
			}
		}

		let id: number;
		if (desiredId !== undefined && desiredId > 0) {
			const occupiedBy = this.threadIdToContext.get(desiredId);
			if (!occupiedBy || occupiedBy === contextId) {
				id = desiredId;
			} else {
				// Collision (unexpected): fall back to next free ID.
				id = 1;
				while (this.threadIdToContext.has(id)) {
					id++;
				}
			}
		} else {
			id = 1;
			while (this.threadIdToContext.has(id)) {
				id++;
			}
		}

		this.contextToThreadId.set(contextId, id);
		this.threadIdToContext.set(id, contextId);
		return id;
	}

	protected override convertClientPathToDebugger(p: string): string {
		// A file of a checkout mapped by "sourceFileMap" or a learned mapping: send the path below the
		// mapping root, which the debugger matches as a suffix of the debug-information path. This finds
		// the file whether its object was compiled here or (compiler cache) in the other checkout. The
		// shorter suffix wins: a path relative to the ELF folder inside the checkout is one as well.
		// The TCF side commonly uses '/' path separators even on Windows.
		const mapped = this.pathMapper(p).replace(/\\/g, '/');
		const belowMapping = this.sourceResolver?.toDebugger(p);
		const suffixLength = (s: string) => s.split('/').filter(c => c !== '' && c !== '.' && c !== '..').length;
		if (belowMapping && (isAbsolutePath(mapped) || suffixLength(belowMapping) < suffixLength(mapped))) {
			return belowMapping;
		}
		return mapped;
	}

	protected override convertDebuggerPathToClient(p: string): string {
		const normalized = p.replace(/\\/g, '/');
		const isWindowsAbs = /^[a-zA-Z]:\//.test(normalized);
		const isAbs = path.isAbsolute(normalized) || isWindowsAbs;
		if (isAbs) {
			// Keep the absolute path shape but normalize separators for local FS.
			const localAbs = isWindowsAbs ? normalized.replace(/\//g, '\\') : normalized;
			// Paths of another checkout (compiler cache, build server, vendor examples such as
			// "C:\Infineon\...\TC375_CE\Libraries\...") are mapped onto the local one: "sourceFileMap",
			// learned mappings, then the path without its leading folders under the search roots.
			return this.sourceResolver?.toLocal(localAbs) ?? localAbs;
		}

		// Fix: debug info often reports project-relative paths (e.g. "Libraries/..."),
		// so resolve them to an existing local file by probing a few likely roots.
		const candidateBases: string[] = [];
		for (const base of [this.workspaceBaseDir, this.sourceResolverBaseDir].filter(Boolean) as string[]) {
			candidateBases.push(base);
		}
		// Also try parent folders of the ELF directory (common: <project>/TriCore Debug (GCC)/<elf>).
		// This helps open headers like "Libraries/..." when args.workspace is not the project root.
		if (this.sourceResolverBaseDir) {
			let dir = this.sourceResolverBaseDir;
			for (let i = 0; i < 6; i++) {
				dir = path.dirname(dir);
				candidateBases.push(dir);
				if (dir === path.dirname(dir)) {
					break;
				}
			}
		}
		// De-dup while keeping order.
		const seen = new Set<string>();
		const uniqueBases = candidateBases.filter((b) => {
			if (!b) {
				return false;
			}
			const key = path.resolve(b);
			if (seen.has(key)) {
				return false;
			}
			seen.add(key);
			return true;
		});
		for (const base of uniqueBases) {
			const candidate = path.resolve(base, normalized);
			if (fs.existsSync(candidate)) {
				return candidate;
			}
		}

		// Fix: some LineNumbers providers return only a basename (e.g. "Ifx_Ssw_CompilersGcc.h")
		// with no directory info. In that case, try to locate it under <projectRoot>/Libraries.
		if (this.projectRootDir && !normalized.includes('/') && normalized.trim() !== '') {
			const found = this.lookupLibrariesFileByBasename(normalized);
			if (found) {
				return found;
			}
		}
		return normalized;
	}

	private lookupLibrariesFileByBasename(basename: string): string | undefined {
		if (!this.projectRootDir) {
			return undefined;
		}
		if (!this.librariesBasenameIndex) {
			this.librariesBasenameIndex = new Map<string, string>();

			// Best-effort: index a limited number of files so this never blocks the debug adapter.
			// We only scan under "Libraries" because that's where missing headers typically live.
			const root = path.join(this.projectRootDir, 'Libraries');
			try {
				if (fs.existsSync(root) && fs.statSync(root).isDirectory()) {
					const stack: string[] = [root];
					let visited = 0;
					const maxVisited = 30000;
					while (stack.length > 0 && visited < maxVisited) {
						const dir = stack.pop()!;
						let entries: fs.Dirent[];
						try {
							entries = fs.readdirSync(dir, { withFileTypes: true });
						} catch {
							continue;
						}
						for (const ent of entries) {
							visited++;
							if (visited >= maxVisited) {
								break;
							}
							const full = path.join(dir, ent.name);
							if (ent.isDirectory()) {
								stack.push(full);
								continue;
							}
							if (!ent.isFile()) {
								continue;
							}
							const ext = path.extname(ent.name).toLowerCase();
							if (ext !== '.h' && ext !== '.hpp' && ext !== '.c' && ext !== '.cpp') {
								continue;
							}
							// Prefer the first hit to keep it deterministic.
							if (!this.librariesBasenameIndex.has(ent.name)) {
								this.librariesBasenameIndex.set(ent.name, full);
							}
						}
					}
				}
			} catch {
				// ignore
			}
		}

		return this.librariesBasenameIndex.get(basename);
	}

	private resolveMappedSourcePath(mapped: TCFCodeAreaLineNumbers): string | undefined {
		if (!mapped.File) {
			return undefined;
		}
		let fileFromDwarf: string = mapped.File;
		if (mapped.Dir && mapped.Dir.trim() !== '' && !path.isAbsolute(fileFromDwarf) && !/^[a-zA-Z]:[\\/]/.test(fileFromDwarf)) {
			const dir = mapped.Dir;
			const looksWindows = /^[a-zA-Z]:[\\/]/.test(dir) || dir.includes('\\');
			const joinedCandidate = looksWindows
				? path.win32.normalize(path.win32.join(dir, fileFromDwarf))
				: path.posix.normalize(path.posix.join(dir.replace(/\\/g, '/'), fileFromDwarf.replace(/\\/g, '/')));
			if (joinedCandidate) {
				if (looksWindows || fs.existsSync(joinedCandidate)) {
					fileFromDwarf = joinedCandidate;
				}
			}
		}
		return this.convertDebuggerPathToClient(fileFromDwarf);
	}

	private async initDefaultPathMapper(args: AurixTCFLaunchRequestArguments): Promise<void> {
		// If the user didn't provide a custom mapper, default to a DWARF-typical
		// layout: sources referenced relative to the build output directory.
		//
		// For AURIX ADS/GCC projects, the compiler commonly invokes sources like
		// "../Cpu0_Main.c" from the build directory (where the .elf lives). In that
		// case, sending an absolute Windows path to TCF Breakpoints/LineNumbers will
		// produce "No debug information for this source line" even when DWARF exists.
		// The build directory is taken from the first ELF in "symbolFiles".
		if (args.pathMapper && args.pathMapper.trim() !== '') {
			return;
		}
		const firstElf = AurixTCFDebugSession.getSymbolFiles(args).find(f => arch.symbolFileMachine(f.path) === undefined);
		if (!firstElf) {
			return;
		}

		const programDir = path.dirname(firstElf.path);
		this.sourceResolverBaseDir = programDir;

		// Map client paths to paths relative to the .elf directory.
		// Keep already-relative paths as-is.
		this.pathMapper = (p: string) => {
			if (!p) {
				return p;
			}

			const normalized = p.replace(/\\/g, '/');
			const alreadyRelative = !path.isAbsolute(normalized) && !/^[a-zA-Z]:\//.test(normalized);
			if (alreadyRelative) {
				return normalized;
			}

			try {
				// Use OS-specific path APIs for correctness (drive letters, etc.)
				const rel = path.relative(programDir, p);
				// If drives differ, path.relative returns an absolute-ish path containing ':'; ignore it.
				if (!rel || /^[a-zA-Z]:/.test(rel) || path.isAbsolute(rel)) {
					return normalized;
				}
				return rel.replace(/\\/g, '/');
			} catch {
				return normalized;
			}
		};
	}

	/**
	 * Detect core type from a RunControl context ID or Name.
	 * Returns { type, index } or undefined if it's a plain TriCore context.
	 */
	private static extractCoreType(idOrName: string): { type: 'PPU' | 'CDSP' | 'SCR'; index: number } | undefined {
		if (/\bPPU\b/i.test(idOrName)) {
			return { type: 'PPU', index: 0 };
		}
		const cdspMatch = idOrName.match(/\bCDSP(\d+)\b/i);
		if (cdspMatch) {
			return { type: 'CDSP', index: parseInt(cdspMatch[1], 10) };
		}
		if (/\bSCR\b/i.test(idOrName)) {
			return { type: 'SCR', index: 0 };
		}
		return undefined;
	}

	/**
	 * Resolve the ELF path for a PPU, CDSP or SCR core. TriCore cores get their ELF files from "symbolFiles".
	 */
	private getElfPathForCore(
		coreInfo: { type: 'PPU' | 'CDSP' | 'SCR'; index: number } | undefined,
		args: AurixTCFLaunchRequestArguments,
	): string | undefined {
		if (coreInfo) {
			switch (coreInfo.type) {
				case 'PPU':
					if (args.ppuElfPath && args.ppuElfPath.trim() !== '') { return args.ppuElfPath; }
					break;
				case 'CDSP':
					if (Array.isArray(args.cdspElfPaths) && args.cdspElfPaths[coreInfo.index]?.trim()) {
						return args.cdspElfPaths[coreInfo.index];
					}
					break;
				case 'SCR':
					if (args.scrElfPath && args.scrElfPath.trim() !== '') { return args.scrElfPath; }
					break;
			}
		}
		return undefined;
	}

	/**
	 * The "symbolFiles" launch option as paths with an optional core filter. A path may end in
	 * "@N" or "@N,M": the TriCore cores that run the file, whose core-local memory (DSPR/PSPR
	 * alias 0xD0000000/0xC0000000) holds its variables. The file is still mapped to the other cores.
	 */
	static getSymbolFiles(args: any): Array<{ path: string; cores?: string[]; localCores?: number[] }> {
		const list: unknown[] = Array.isArray(args?.symbolFiles) ? args.symbolFiles : [];
		const out: Array<{ path: string; cores?: string[]; localCores?: number[] }> = [];
		const split = (p: string) => {
			const m = /^(.*\S)@(\d+(?:\s*,\s*\d+)*)$/.exec(p.trim());
			return m
				? { path: m[1], localCores: m[2].split(',').map(n => Number(n.trim())) }
				: { path: p.trim(), localCores: undefined };
		};
		for (const f of list) {
			if (typeof f === 'string' && f.trim() !== '') {
				out.push(split(f));
			} else if (f && typeof f === 'object' && typeof (f as any).path === 'string' && (f as any).path.trim() !== '') {
				const cores = Array.isArray((f as any).cores)
					? (f as any).cores.filter((c: unknown): c is string => typeof c === 'string' && c.trim() !== '')
					: undefined;
				out.push({ ...split((f as any).path), cores: cores && cores.length > 0 ? cores : undefined });
			}
		}
		return out;
	}

	/** ELF e_machine of a file (44: TriCore, 40: ARM), or undefined if it is no readable ELF. */
	private static async readElfMachine(file: string): Promise<number | undefined> {
		let fh: fsPromises.FileHandle | undefined;
		try {
			fh = await fsPromises.open(file, 'r');
			const buf = Buffer.alloc(20);
			const { bytesRead } = await fh.read(buf, 0, 20, 0);
			if (bytesRead < 20 || buf.readUInt32BE(0) !== 0x7f454c46) {
				return undefined;
			}
			return buf[5] === 2 ? buf.readUInt16BE(18) : buf.readUInt16LE(18);
		} catch {
			return undefined;
		} finally {
			await fh?.close();
		}
	}

	/** Symbol file kind of GTM MCS assembler sources (no ELF: the server assembles them). */
	private static readonly MACHINE_MCS_ASM = arch.MACHINE_MCS_ASM;
	/** The TC3xx standby controller (SCR), an XC800 (8051) core: EM_8051. */
	private static readonly MACHINE_XC800 = arch.MACHINE_XC800;

	/** ELF e_machine of a RunControl context's architecture ("Architecture" property; default TriCore). */
	private static contextMachine(info: any): number {
		return arch.contextMachine(info);
	}

	/** Whether a stop of this context also stops the other cores.
	 *
	 *  The TriCores (and the HSM) break together through the OTGS trigger line TL1, so reporting
	 *  allThreadsStopped keeps the UI in step with the hardware. A GTM MCS breakpoint stops only its
	 *  own channel, an SCR breakpoint only the SCR (both are independent cores, not on TL1) -
	 *  claiming all threads stopped would make VS Code show the still running TriCores as paused
	 *  and ask the user to resume each of them by hand.
	 */
	private stopsAllCores(contextId: string): boolean {
		return !arch.isIndependentCore(this.contextMachines.get(contextId));
	}

	/** Whether a stop of this context leaves no thread running, so allThreadsStopped is true.
	 *
	 *  TL1 does not reach the GTM nor the SCR: the MCS channels and the SCR run on while the
	 *  TriCores are halted (and the GTM is not suspended). Claiming all threads stopped then makes
	 *  VS Code show them as paused, without a call stack, since no stop was ever fetched for them.
	 */
	private stopCoversAllThreads(contextId: string): boolean {
		if (!this.stopsAllCores(contextId)) {
			return false;
		}
		for (const [id, machine] of this.contextMachines) {
			if (arch.isIndependentCore(machine) && id !== contextId && !this.suspendedContextIds.has(id)) {
				return false;
			}
		}
		return true;
	}

	/** Reports a breakpoint stop. When a channel keeps running (no allThreadsStopped), the other
	 *  TL1 cores that are suspended already get their own focus preserving stop. */
	private sendBreakpointStoppedEvent(reason: StoppedEventReason, threadId: number, contextId: string, hitBreakpointIds?: number[]): void {
		const all = this.stopCoversAllThreads(contextId);
		this.breakpointStopCoversAll = all;
		this.sendStoppedEvent(reason, threadId, { allThreadsStopped: all, hitBreakpointIds });
		if (!all && this.stopsAllCores(contextId)) {
			for (const ctx of this.suspendedContextIds) {
				if (ctx !== contextId && this.stopsAllCores(ctx)) {
					this.sendStoppedEvent(StoppedEventReason.pause, this.getOrAssignThreadId(ctx), { preserveFocus: true });
				}
			}
		}
	}

	/** Records each context's architecture, so stopsAllCores() also knows contexts that appeared
	 *  after initMemoryMap ran (or when no symbol files are configured at all). */
	private noteContextMachines(infos: Array<{ info: any }>): void {
		for (const t of infos) {
			if (typeof t.info?.ID === 'string') {
				this.contextMachines.set(t.info.ID, AurixTCFDebugSession.contextMachine(t.info));
			}
		}
		this.reportRunState();
	}

	/**
	 * Tells the extension (`aurix/runState`) whether every TriCore core is halted, when that
	 * changes: the live views rest meanwhile (`aurix-debugger.liveWatch.pauseWhileHalted`). The
	 * HSM, the MCS channels and the SCR do not count; they often run on while the TriCores are halted.
	 */
	private reportRunState(): void {
		const tricores = Array.from(this.contextMachines).filter(([, machine]) => machine === arch.MACHINE_TRICORE).map(([id]) => id);
		const allHalted = tricores.length > 0 && tricores.every((id) => this.suspendedContextIds.has(id));
		if (allHalted === this.lastAllHalted) {
			return;
		}
		this.lastAllHalted = allHalted;
		this.sendEvent(new Event('aurix/runState', { allHalted }));
	}

	/** Whether a "cores" entry names the context: ID, name or name without the chip prefix, `*` and `?` as wildcards. */
	private static coreMatches(pattern: string, contextId: string, contextName: string): boolean {
		const re = new RegExp('^' + pattern.toLowerCase().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
		const names = [contextId, contextName, contextName.split('.').pop() ?? '', contextName.split('.').slice(1).join('.')];
		return names.some(n => n !== '' && re.test(n.toLowerCase()));
	}

	/** Maps the symbol files to the execution contexts (all, or only `onlyContexts`). */
	private async initMemoryMap(args: AurixTCFLaunchRequestArguments, onlyContexts?: string[]): Promise<void> {
		// Enumerate leaf execution contexts (HasState === true) from the agent,
		// identify each core type (PPU/CDSPx/SCR/TriCore), and set a MemoryMap
		// entry pointing to the core-specific ELF plus the additional symbol files
		// ("symbolFiles") that apply to the core.
		// Only leaf contexts with HasState are valid MemoryMap targets; container
		// contexts (e.g. S0, S0.D0) must be skipped or the agent may reset the connection.
		try {
			const threads = await this.tcfClient.getThreads();
			if (threads.length === 0) {
				this.tcfLogger.log('initMemoryMap: no execution contexts found');
				return;
			}

			const machines = this.symbolFileMachines;
			const machineOf = async (file: string) => {
				const named = arch.symbolFileMachine(file);
				if (named !== undefined) {
					return named;
				}
				const machine = machines.get(file) ?? await AurixTCFDebugSession.readElfMachine(file);
				if (machine !== undefined) {
					machines.set(file, machine);
				}
				return machine;
			};
			const symbolFiles = AurixTCFDebugSession.getSymbolFiles(args);

			let mappedCount = 0;
			for (const thread of threads) {
				const contextId = thread.info.ID;
				const contextName = thread.info.Name ?? '';
				if (onlyContexts && !onlyContexts.includes(contextId)) {
					continue;
				}
				// Try ID first, then Name for core type detection
				const coreInfo = AurixTCFDebugSession.extractCoreType(contextId)
					?? AurixTCFDebugSession.extractCoreType(contextName);
				const machine = AurixTCFDebugSession.contextMachine(thread.info);
				this.contextMachines.set(contextId, machine);
				this.reportRunState();

				// Primary ELF first, then the matching symbol files. A file of another
				// architecture (e.g. the TriCore program on the HSM) is left out.
				const files: string[] = [];
				const scr = machine === AurixTCFDebugSession.MACHINE_XC800;
				const primary = this.getElfPathForCore(coreInfo, args);
				if (primary) {
					const m = await machineOf(primary);
					// The SCR's file ("scrElfPath") must not be a TriCore ELF: the SCR is an XC800 core
					// whose code space starts at 0, so TriCore symbols would only mislabel its code.
					if ((coreInfo && !scr) || m === undefined || m === machine) {
						files.push(primary);
					}
				}
				for (const f of symbolFiles) {
					if (f.cores) {
						// Still the architecture must fit: an MCS source is never mapped to a TriCore core.
						const m = await machineOf(f.path);
						if (!f.cores.some(c => AurixTCFDebugSession.coreMatches(c, contextId, contextName))
							|| (m !== undefined && m !== machine)) {
							continue;
						}
						// SCR programs (SDCC output) are no ELF; a file of unknown kind is only the
						// SCR's when a "cores" entry names the SCR itself, not by a wildcard.
						if (scr && m === undefined
							&& !f.cores.some(c => !/[*?]/.test(c) && AurixTCFDebugSession.coreMatches(c, contextId, contextName))) {
							continue;
						}
					} else if ((await machineOf(f.path)) !== machine) {
						continue;
					}
					if (!files.includes(f.path)) {
						files.push(f.path);
					}
				}

				// Verify the files exist locally before trying to set the mapping. The server has read
				// those mapped before, and a build may be writing them.
				const existing: string[] = [];
				for (const file of files) {
					if (this.mappedSymbolFiles.has(file)) {
						existing.push(file.replace(/\\/g, '/'));
						continue;
					}
					try {
						const st = await fsPromises.stat(file);
						if (st.isFile()) {
							existing.push(file.replace(/\\/g, '/'));
						} else {
							this.tcfLogger.error(`MemoryMap: ${file} is not a file`);
						}
					} catch {
						this.tcfLogger.error(`MemoryMap: ${file} not found`);
					}
				}
				if (existing.length === 0) {
					continue;
				}

				const coreLabel = coreInfo ? `${coreInfo.type}${coreInfo.type === 'CDSP' ? coreInfo.index : ''}` : (contextName || 'TriCore');
				try {
					const localCores = (fileName: string) =>
						symbolFiles.find(f => f.path.replace(/\\/g, '/') === fileName)?.localCores;
					await this.tcfClient.sendCommand(
						new SetMemoryMapCommand(contextId, existing.map(fileName => {
							const lc = localCores(fileName);
							return lc ? { ['FileName']: fileName, ['ID']: contextId, ['LocalCores']: lc } : { ['FileName']: fileName, ['ID']: contextId };
						}))
					);
					files.filter(f => existing.includes(f.replace(/\\/g, '/'))).forEach(f => this.mappedSymbolFiles.add(f));
					mappedCount++;
					this.tcfLogger.log(`MemoryMap: ${contextId} (${coreLabel}) → ${existing.join(', ')}`);
				} catch (e) {
					this.tcfLogger.error(`MemoryMap failed for ${contextId} (${coreLabel}): ${String(e)}`);
				}
			}

			this.tcfLogger.log(`MemoryMap initialized: ${mappedCount} context(s) mapped`);
		} catch (e) {
			this.tcfLogger.error(`MemoryMap initialization failed: ${String(e)}`);
		}
	}

	private async pickContextIdForCore(core: number | undefined): Promise<string | undefined> {
		// Pick a context ID matching the requested core number.
		// If core is undefined, pick the first available context.
		// If no matching core is found, fall back to the first available context.
		// For example, core=0 -> S0.D0.C0

		// Use cached result when available (core-to-context mapping is stable within a session).
		const coreKey = core ?? undefined;
		if (this.cachedCoreContextKey === coreKey && this.cachedCoreContextId !== undefined) {
			return this.cachedCoreContextId;
		}

		const infos = await this.tcfClient.getThreads();
		if (infos.length === 0) {
			this.startupLog(`pickContextIdForCore(core=${String(core)}): no threads from agent`);
			return undefined;
		}
		if (core === undefined || core === null) {
			this.startupLog(`pickContextIdForCore(core=undefined): picked first=${infos[0].info.ID}`);
			this.cachedCoreContextKey = undefined;
			this.cachedCoreContextId = infos[0].info.ID;
			return this.cachedCoreContextId;
		}

		const idRe = new RegExp(`(?:^|\\.)C${core}(?:$|\\b)`, 'i');
		const nameRe = new RegExp(`\\bcore\\s*${core}\\b|\\bC${core}\\b`, 'i');
		const found = infos.find(t => idRe.test(t.info.ID) || (t.info.Name ? nameRe.test(t.info.Name) : false));
		const picked = (found ?? infos[0]).info.ID;
		this.startupLog(`pickContextIdForCore(core=${core}): picked=${picked}${found ? '' : ' (fallback)'}`);
		this.focusLog(`pickContextIdForCore(core=${String(core)}): picked=${picked}${found ? ' (matched)' : ' (fallback)'}`);
		this.cachedCoreContextKey = coreKey;
		this.cachedCoreContextId = picked;
		return picked;
	}

	private async emitStoppedIfSuspended(contextId: string, reason: StoppedEventReason): Promise<void> {
		const infos = await this.tcfClient.getThreads();
		const match = infos.find(t => t.info.ID === contextId);
		if (!match) {
			this.startupLog(`emitStoppedIfSuspended(${contextId}, reason=${reason}): context not found; ${this.formatThreadsSnapshot(infos)}`);
			return;
		}
		if (!match.state?.suspended) {
			this.startupLog(`emitStoppedIfSuspended(${contextId}, reason=${reason}): not suspended`);
			return;
		}
		const threadId = this.getOrAssignThreadId(contextId);
		this.onThreadSuspended(threadId);
		this.sendStoppedEvent(reason, threadId);
		this.startupLog(`emitStoppedIfSuspended(${contextId}, reason=${reason}): emitted StoppedEvent(threadId=${threadId})`);
	}

	private async emitSourceLocation(contextId: string): Promise<void> {
		try {
			const findMapped = (frames: Array<{ mapToSource?: TCFCodeAreaLineNumbers }>): TCFCodeAreaLineNumbers | undefined => {
				for (const frame of frames) {
					if (frame?.mapToSource?.File && frame.mapToSource.SLine) {
						return frame.mapToSource;
					}
				}
				return undefined;
			};

			// Fast path: only query the top frame first.
			let stack = await this.tcfClient.getStackTrace(contextId, NEVER_CANCELLED, 1);
			let mapped = findMapped(stack);

			// Fallback: if top frame has no mapping, query full stack.
			if (!mapped) {
				stack = await this.tcfClient.getStackTrace(contextId, NEVER_CANCELLED, -1);
				mapped = findMapped(stack);
			}
			if (!mapped?.File || !mapped.SLine) {
				return;
			}
			const sourcePath = this.resolveMappedSourcePath(mapped);
			if (!sourcePath) {
				return;
			}
			this.focusLog(`sourceLocation ctx=${contextId} ${sourcePath}:${mapped.SLine}`);
			this.sendEvent(new Event('aurix/sourceLocation', { path: sourcePath, line: mapped.SLine }));
		} catch (e) {
			if (this.startupDiagnosticsEnabled) {
				this.tcfLogger.log(`[source] failed to resolve source location for ${contextId}: ${String(e)}`);
			}
		}
	}

	private async emitStoppedForAllSuspendedAtStartup(
		// The targetContextId is the one the user requested to stop on (if any).
		// We prefer to emit the stopped event for that core if it's suspended,
		// otherwise we pick any other suspended core.
		// This helps keep the UI stable during startup (no core switching).
		targetContextId: string | undefined,
		opts?: { targetReason?: StoppedEventReason; otherReason?: StoppedEventReason }
	): Promise<void> {
		try {
			const infos = await this.tcfClient.getThreads();
			this.noteContextMachines(infos);
			const suspended = infos.filter(t => Boolean(t.state?.suspended)).map(t => t.info.ID);
			this.startupLog(`emitStoppedForAllSuspendedAtStartup: suspended=${suspended.length ? suspended.join(', ') : '(none)'}`);
			const targetReason = opts?.targetReason ?? StoppedEventReason.entry;

			// Mark all suspended cores in our internal state and invalidate per-thread cached references.
			for (const ctx of suspended) {
				const threadId = this.getOrAssignThreadId(ctx);
				this.suspendedContextIds.add(ctx);
				this.onThreadSuspended(threadId);
			}

			// DAP: Emit a single stopped event with allThreadsStopped=true. This keeps the UI stable and
			// prevents VS Code from opening sources for other cores during startup.
			let focusCtx = targetContextId;
			if (!focusCtx || !suspended.includes(focusCtx)) {
				focusCtx = suspended.length > 0 ? suspended[0] : undefined;
			}
			// allThreadsStopped is only true when nothing is left running - a GTM MCS channel keeps
			// going while the TriCores are halted, and claiming otherwise makes VS Code show it as
			// paused and demand a resume for it. With a channel still running, the other suspended
			// cores get their own (focus preserving) event instead.
			const allStopped = infos.every(t => Boolean(t.state?.suspended));
			if (focusCtx) {
				const threadId = this.getOrAssignThreadId(focusCtx);
				this.sendStoppedEvent(targetReason, threadId, { allThreadsStopped: allStopped, preserveFocus: false });
				this.startupLog(`emitStoppedForAllSuspendedAtStartup: emitted ${targetReason} for ${focusCtx} (threadId=${threadId}) allThreadsStopped=${String(allStopped)}`);
				if (!allStopped) {
					const otherReason = opts?.otherReason ?? targetReason;
					for (const ctx of suspended) {
						if (ctx !== focusCtx) {
							this.sendStoppedEvent(otherReason, this.getOrAssignThreadId(ctx), { preserveFocus: true });
						}
					}
				}
			}
		} catch (e) {
			this.startupLog(`emitStoppedForAllSuspendedAtStartup: failed: ${String(e)}`);
		}
	}

	private async resumeOtherCoresIfNeeded(targetContextId: string | undefined, args: AurixTCFLaunchRequestArguments): Promise<void> {
		// User expectation: stop on one core while other cores keep running.
		if (!args.stopOnEntry || targetContextId === undefined) {
			return;
		}
		if (args.resumeOtherCoresOnEntry !== true) {
			return;
		}

		try {
			const infos = await this.tcfClient.getThreads();
			const othersSuspended = infos
				.filter(t => t.info.ID !== targetContextId)
				.filter(t => Boolean(t.state?.suspended))
				.map(t => t.info.ID);
			this.startupLog(`resumeOtherCoresOnEntry: target=${targetContextId}, othersSuspended=${othersSuspended.length ? othersSuspended.join(', ') : '(none)'}`);

			for (const other of othersSuspended) {
				try {
					await this.tcfClient.continue(other);
					this.startupLog(`resumeOtherCoresOnEntry: continued ${other}`);
				} catch {
					// best-effort; some contexts might not be resumable
					this.startupLog(`resumeOtherCoresOnEntry: failed to continue ${other}`);
				}
			}
		} catch {
			// best-effort only
		}
	}

	private async getRegisterContextChildren(parentId: string): Promise<string[]> {
		return (await this.tcfClient.sendCommand(new GetChildrenRegistersCommand(parentId))) || [];
	}

	private normalizeRegisterGroupName(v: unknown): string {
		return (typeof v === 'string' ? v : '').trim().toLowerCase();
	}

	/**
	 * Filters the top-level register groups to only those whose group/peripheral name is "CORE".
	 *
	 * NOTE: Some agents expose a single container node at the top; in that case we peek one level
	 * deeper and try to return only its CORE children.
	 */
	private async filterRegisterRootIdsToCoreName(threadContextId: string, rootIds: string[]): Promise<string[]> {
		if (rootIds.length === 0) {
			return rootIds;
		}

		const wanted = new Set(['core', 'core registers']);

		const describe = async (id: string): Promise<{ id: string; name: string }> => {
			try {
				const ctx = await this.tcfClient.sendCommand(new GetContextRegistersCommand(id));
				return { id, name: this.normalizeRegisterGroupName(ctx?.Name) };
			} catch {
				return { id, name: '' };
			}
		};

		const entries = await Promise.all(rootIds.map(describe));
		if (this.startupDiagnosticsEnabled) {
			const preview = entries
				.slice(0, 20)
				.map(e => `${e.id}:${e.name || '(no-name)'}`)
				.join(', ');
		}
		const directMatches = entries.filter(e => wanted.has(e.name) || e.name === 'core');
		if (directMatches.length > 0) {
			return directMatches.map(e => e.id);
		}

		// If we only got a container group at the top, try its children.
		if (entries.length === 1) {
			try {
				const childIds = await this.getRegisterContextChildren(entries[0].id);
				if (childIds.length > 0) {
					const childEntries = await Promise.all(childIds.map(describe));
					if (this.startupDiagnosticsEnabled) {
						const childPreview = childEntries
							.slice(0, 20)
							.map(e => `${e.id}:${e.name || '(no-name)'}`)
							.join(', ');
					}
					const childMatches = childEntries.filter(e => wanted.has(e.name) || e.name === 'core');
					if (childMatches.length > 0) {
						return childMatches.map(e => e.id);
					}
				}
			} catch {
				// best-effort
			}
		}

		// No CORE group detected. Keep existing behavior (show everything), but log when diagnostics are enabled.
		if (this.startupDiagnosticsEnabled) {
			this.tcfLogger?.log?.(
				`[dap] filterRegisterRootIdsToCoreName: no CORE group found for ctx=${threadContextId}; leaving unfiltered`
			);
		}
		return rootIds;
	}

	private async registersContextToVariable(registerContextId: string, parentRef: number): Promise<any> {
		const ctx = await this.tcfClient.sendCommand(new GetContextRegistersCommand(registerContextId));
		const name = ctx?.Name || registerContextId;

		const childrenIds = await this.getRegisterContextChildren(registerContextId);
		if (childrenIds.length > 0) {
			return {
				name: () => name,
				displayValue: async () => '',
				getChildren: async () => {
					const children = [];
					for (const childId of childrenIds) {
						try {
							children.push(await this.registersContextToVariable(childId, parentRef));
						} catch (e) {
							// One unreadable register must not hide the whole group.
							const childName = childId.split('.').pop() || childId;
							const message = AurixTCFDebugSession.formatError(e);
							children.push({
								name: () => childName,
								displayValue: async () => `<${message}>`,
								getChildren: async () => [],
							});
						}
					}
					return children;
				},
			};
		}

		if (ctx?.Readable && typeof ctx.Size === 'number' && ctx.Size > 0) {
			const size = ctx.Size;
			const bigEndian = (ctx as any).BigEndian;
			const format = (buf: Buffer): string => {
				// Agents that declare the byte order (BigEndian: false for TriCore) get a
				// numeric value. Otherwise show raw bytes, since endianness varies by target.
				if (bigEndian === false && buf.length > 0 && buf.length <= 8) {
					let hex = '';
					for (let i = buf.length - 1; i >= 0; i--) {
						hex += buf[i].toString(16).padStart(2, '0');
					}
					return `0x${hex}`;
				}
				const hex = buf.toString('hex');
				return hex.length ? `0x${hex}` : '';
			};
			let value = format(await this.tcfClient.sendCommand(new GetRegistersCommand(registerContextId)));
			const writeable = (ctx as any).Writeable === true;
			return {
				name: () => name,
				displayValue: async () => value,
				getChildren: async () => [],
				setValue: writeable
					? async (text: string) => {
						const buf = AurixTCFDebugSession.parseRegisterValue(text, size, bigEndian === true);
						await this.tcfClient.sendCommand(new SetRegistersCommand(registerContextId, buf));
						value = format(await this.tcfClient.sendCommand(new GetRegistersCommand(registerContextId)));
						return value;
					}
					: undefined,
			};
		}

		return {
			name: () => name,
			displayValue: async () => '',
			getChildren: async () => [],
		};
	}

	/**
	 * Parses a register value typed in the Variables view: hex (0x...), binary (0b...)
	 * or decimal, negative values as two's complement of the register size.
	 */
	private static parseRegisterValue(text: string, size: number, bigEndian: boolean): Buffer {
		const t = text.trim().replace(/_/g, '');
		let n: number;
		if (/^-?0x[0-9a-f]+$/i.test(t)) {
			n = Number.parseInt(t.replace(/0x/i, ''), 16);
		} else if (/^0b[01]+$/i.test(t)) {
			n = Number.parseInt(t.substring(2), 2);
		} else if (/^-?[0-9]+$/.test(t)) {
			n = Number.parseInt(t, 10);
		} else {
			throw new Error(`Invalid register value '${text}' (use decimal, 0x hex or 0b binary)`);
		}
		const bytes = Math.min(size, 6);
		if (!Number.isSafeInteger(n) || Math.abs(n) >= 2 ** (8 * bytes)) {
			throw new Error(`Value '${text}' does not fit into ${size} byte(s)`);
		}
		let u = n < 0 ? 2 ** (8 * bytes) + n : n;
		const buf = Buffer.alloc(size);
		for (let i = 0; i < bytes; i++) {
			buf[i] = u % 256;
			u = Math.floor(u / 256);
		}
		if (bigEndian) {
			buf.reverse();
		}
		return buf;
	}

	private static formatError(e: unknown): string {
		if (e instanceof Error) {
			return e.message;
		}
		if (Array.isArray(e)) {
			return e.map(x => AurixTCFDebugSession.formatError(x)).join('; ');
		}
		if (e && typeof e === 'object' && typeof (e as any).Format === 'string') {
			return (e as any).Format;
		}
		return typeof e === 'object' ? JSON.stringify(e) : String(e);
	}

	/**
	 * Resets the target with ContextReset.reset (Reset button, after flashing). Throws if every
	 * reset type fails. "type", "suspend" and "core" default to the launch options resetType,
	 * resetSuspend and core; "pauseAll" (pause all cores after a running reset) defaults to !suspend.
	 */
	private async resetTarget(opts: { type?: string; suspend?: boolean; core?: number; pauseAll?: boolean } = {}): Promise<void> {
		this.beginResetTransition();
		// NOTE: ContextReset.getCapabilities is unreliable on some AURIX agents (can time out).
		// We therefore skip capability probing and use a configured resetType or a conservative default.
		const candidateTypes = [opts.type ?? '', this.launchResetType ?? '', 'reset']
			.map(t => t.trim())
			.filter(t => t !== '')
			.filter((t, i, a) => a.indexOf(t) === i);

		// Default: run after reset (agent should stop at first breakpoint / stop-at-function).
		const suspend = opts.suspend ?? this.launchResetSuspend;
		const ctx = await this.pickContextIdForCore(opts.core ?? this.launchCore);
		if (!ctx) {
			throw new Error('No target context available for reset.');
		}
		// A running reset is paused afterwards unless the caller says otherwise; a halting reset
		// (resetSuspend) is already stopped.
		const pauseAllAfterReset = opts.pauseAll ?? !suspend;

		// Temporarily increase timeout for reset; reset can legitimately take longer.
		const oldTimeout = (this.tcfClient as any).commandTimeout;
		try {
			this.tcfClient.setCommandTimeout(Math.max(30_000, Number(oldTimeout) || 0));

			let lastError: unknown;
			for (const type of candidateTypes) {
				try {
					this.tcfLogger.log(`Reset: type='${type}', suspend=${suspend}`);
					await this.tcfClient.reset(ctx, type, suspend);
					lastError = undefined;
					break;
				} catch (e) {
					lastError = e;
					this.tcfLogger.error(`Reset attempt failed for type='${type}': ${AurixTCFDebugSession.formatError(e)}`);
				}
			}
			if (lastError) {
				throw lastError;
			}

			if (pauseAllAfterReset) {
				// Some resets will cause one core to start running immediately.
				// If the user requested a paused post-reset state, explicitly pause all cores.
				await new Promise(resolve => setTimeout(resolve, 200));
				try {
					await this.pauseAllCoresBestEffort('post-reset');
				} catch (e) {
					this.tcfLogger.error(`Post-reset pause-all failed: ${String(e)}`);
				}
				this.beginResetTransition();
				await new Promise(resolve => setTimeout(resolve, 200));
				await this.emitStoppedForAllSuspendedAtStartup(ctx, { targetReason: StoppedEventReason.pause, otherReason: StoppedEventReason.pause });
			}
		} finally {
			if (typeof oldTimeout === 'number') {
				this.tcfClient.setCommandTimeout(oldTimeout);
			}
		}
	}

	/** Images to flash: the "flashFiles" launch option. */
	private static getFlashFiles(args: any): FlashFile[] {
		if (!Array.isArray(args?.flashFiles)) {
			return [];
		}
		return args.flashFiles
			.map((f: any): FlashFile | undefined => typeof f === 'string' ? { path: f } : typeof f?.path === 'string' ? f : undefined)
			.filter((f: FlashFile | undefined): f is FlashFile => f !== undefined && f.path.trim() !== '');
	}

	/** A flash file for the console: its path, with the offset when it has one. */
	private static describeFlashFile(f: FlashFile): string {
		const offset = typeof f.offset === 'number' ? `0x${f.offset.toString(16)}` : f.offset;
		return offset === undefined ? f.path : `${f.path} at ${offset}`;
	}

	/**
	 * The Tcl command that flashes the images: all files are merged by the server (later files win)
	 * and written in one go, so files sharing a 16 KB sector do not erase each other's data.
	 * - "incremental": sectors that already hold the image are not erased and rewritten.
	 * - "verify" (launch option "verifyFlash", default true): reads the programmed sectors back afterwards.
	 * - "-offset" and "-type" apply to the file that follows them.
	 */
	private static flashCommand(files: FlashFile[], args: any): string {
		const verify = args?.verifyFlash === false ? '' : ' verify';
		return `flash write_images erase incremental${verify} ${AurixTCFDebugSession.imageWords(files)}`;
	}

	/** The files as Tcl words: "-offset" and "-type" before the file they apply to. */
	private static imageWords(files: FlashFile[]): string {
		return files.map(f => [
			...(f.offset !== undefined ? [`-offset {${f.offset}}`] : []),
			...(f.type ? [`-type {${f.type}}`] : []),
			`{${f.path.replace(/\\/g, '/')}}`,
		].join(' ')).join(' ');
	}

	/** Runs the Tcl commands, printing each with its output. */
	private async runFlashSteps(steps: string[]): Promise<void> {
		if (!this.tcfClient.supportedServices?.includes(TCL_SERVICE)) {
			throw new Error('The debug server has no Tcl service: flashing needs aurix-dbg');
		}
		const oldTimeout = (this.tcfClient as any).commandTimeout;
		try {
			this.tcfClient.setCommandTimeout(15 * 60 * 1000);
			for (const step of steps) {
				this.sendEvent(new OutputEvent(`> ${step}\n`, 'console'));
				const out = await this.tcfClient.sendCommand(new TclEvalCommand(step));
				if (out) {
					this.sendEvent(new OutputEvent(`${out}\n`, 'console'));
				}
			}
		} catch (e) {
			this.sendEvent(new OutputEvent(`${AurixTCFDebugSession.formatError(e)}\n`, 'stderr'));
			throw e;
		} finally {
			if (typeof oldTimeout === 'number') {
				this.tcfClient.setCommandTimeout(oldTimeout);
			}
		}
	}

	/**
	 * Flashes the images at launch (enableFlashing), then resets the target into the software.
	 * "reset init" first: PFLASH can only be erased while the cores are halted right after a
	 * reset; once the software has run, the DMU rejects erases with a protection error.
	 * The final reset honors resetType and resetSuspend like the Reset button. It does not pause
	 * the cores afterwards: the session is not initialized yet, stopOnEntry does that.
	 */
	private async flashWithAurixDbg(files: FlashFile[], args: any): Promise<void> {
		this.sendEvent(new OutputEvent(`aurix-dbg: flashing ${files.map(AurixTCFDebugSession.describeFlashFile).join(', ')}\n`, 'console'));
		await this.runFlashSteps(['reset init', AurixTCFDebugSession.flashCommand(files, args)]);
		await this.resetTarget({ pauseAll: false });
	}

	/**
	 * Flashes the images during a debug session (Flash Target toolbar button). The caller resets
	 * the target afterwards like the Reset button does.
	 */
	private async flashInSession(files: FlashFile[]): Promise<void> {
		this.sendEvent(new OutputEvent(`aurix-dbg: flashing ${files.map(AurixTCFDebugSession.describeFlashFile).join(', ')}\n`, 'console'));
		this.beginResetTransition();
		await this.runFlashSteps(['reset init', AurixTCFDebugSession.flashCommand(files, this.launchArgs)]);
		this.elfSymbols = undefined;
		// The server has loaded the symbols of the flashed program; map them to cores without any yet.
		if (this.launchArgs) {
			await this.initMemoryMap(this.launchArgs);
		}
	}

	protected override initializeRequestAsync(response: DebugProtocol.InitializeResponse, args: DebugProtocol.InitializeRequestArguments): Promise<void> {
		response.body = response.body || {};
		response.body.supportsConfigurationDoneRequest = true;
		response.body.supportsEvaluateForHovers = true;
		(response.body as any).supportsInvalidatedEvent = true;
		response.body.supportsSetVariable = true;
		response.body.supportsSetExpression = true;
		response.body.supportSuspendDebuggee = true;
		response.body.supportTerminateDebuggee = true;
		response.body.supportsInstructionBreakpoints = true;
		response.body.supportsFunctionBreakpoints = true;
		// `task == NAME` and `@core` are applied here; any other condition is a C expression the
		// server evaluates when the breakpoint hits.
		response.body.supportsConditionalBreakpoints = true;
		response.body.supportsDataBreakpoints = true;
		// "Add Data Breakpoint at Address" (DAP 1.66, VS Code 1.90).
		(response.body as any).supportsDataBreakpointBytes = true;
		response.body.supportsReadMemoryRequest = true;
		response.body.supportsWriteMemoryRequest = true;
		(response.body as any).supportsDisassembleRequest = true;
		// Step Back / Reverse Continue replay a program trace that ended at the halt.
		response.body.supportsStepBack = true;
		this.sendResponse(response);
		return Promise.resolve();
	}


	private parseMemoryReference(ref: string): number | undefined {
		const s = ref.trim();
		if (s === '') {
			return undefined;
		}
		if (/^0x[0-9a-f]+$/i.test(s)) {
			const n = Number.parseInt(s.substring(2), 16);
			return Number.isFinite(n) ? n : undefined;
		}
		if (/^[0-9]+$/.test(s)) {
			const n = Number.parseInt(s, 10);
			return Number.isFinite(n) ? n : undefined;
		}
		const n = Number(s);
		return Number.isFinite(n) ? n : undefined;
	}

	private sumErrorBytes(errors?: MemoryErrorAddress[] | null): number {
		if (!errors || errors.length === 0) {
			return 0;
		}
		return errors.reduce((sum, e) => sum + (Number.isFinite(e?.size) ? e.size : 0), 0);
	}

	private computeWriteWordSize(address: number, length: number): number {
		if (!Number.isFinite(address) || !Number.isFinite(length) || length <= 0) {
			return 1;
		}
		if (address % 4 === 0 && length % 4 === 0) {
			return 4;
		}
		if (address % 2 === 0 && length % 2 === 0) {
			return 2;
		}
		return 1;
	}

	private async readMemoryBestEffort(
		// Read memory in chunks to maximize the amount of data read even if some regions are unreadable.
		// For example, read 1 KiB in 64-byte chunks.
		// Returns null if the request is out of bounds for fallback reading.
		// Some memory regions cannot be read at all (e.g. peripheral registers).
		ctx: string,
		address: number,
		count: number
	): Promise<{ base64: string; unreadableBytes?: number } | null> {
		if (count < MEMORY_READ_FALLBACK_MIN_BYTES || count > MEMORY_READ_FALLBACK_MAX_BYTES) {
			return null;
		}

		const buffer = Buffer.alloc(count);
		let unreadableBytes = 0;

		for (let offset = 0; offset < count; offset += MEMORY_READ_FALLBACK_CHUNK_BYTES) {
			const chunkSize = Math.min(MEMORY_READ_FALLBACK_CHUNK_BYTES, count - offset);
			try {
				const result = await this.tcfClient.sendCommand(new GetMemoryCommand(ctx, address + offset, 1, chunkSize, 0));
				const data = result?.base64 ? Buffer.from(result.base64, 'base64') : Buffer.alloc(0);
				if (data.length > 0) {
					data.copy(buffer, offset, 0, Math.min(data.length, chunkSize));
				}
				const missing = Math.max(0, chunkSize - data.length);
				const errorBytes = this.sumErrorBytes(result?.errorAddresses);
				const chunkUnreadable = Math.min(chunkSize, Math.max(missing, errorBytes));
				unreadableBytes += chunkUnreadable;
			} catch {
				unreadableBytes += chunkSize;
			}
		}

		return {
			base64: buffer.toString('base64'),
			unreadableBytes: unreadableBytes > 0 ? unreadableBytes : undefined,
		};
	}

	protected override async readMemoryRequestAsync(response: DebugProtocol.ReadMemoryResponse, args: DebugProtocol.ReadMemoryArguments): Promise<void> {
		// 1) Parse memoryReference + offset from DAP request and compute start address.
		// 2) Pick a suitable context ID (core) to issue the read memory command to.
		// 3) Send GetMemory command to TCF agent.
		// 4) Format and return the read bytes.
		// For example, memoryReference="0x20000000", offset=16, count=32
		// -> read 32 bytes starting at address 0x20000010
		try {
			const memoryReference = typeof args?.memoryReference === 'string' ? args.memoryReference : '';
			const base = this.parseMemoryReference(memoryReference);
			if (base === undefined) {
				this.sendErrorResponse(response, 0, 'Invalid memoryReference');
				return;
			}

			const offset = typeof args?.offset === 'number' && Number.isFinite(args.offset) ? args.offset : 0;
			const count = typeof args?.count === 'number' && Number.isFinite(args.count) ? args.count : 0;
			if (count <= 0) {
				response.body = { address: `0x${(base + offset).toString(16)}`, data: '' };
				this.sendResponse(response);
				return;
			}

			const address = base + offset;
			let ctx = (await this.pickContextIdForCore(this.launchCore)) ?? (await this.pickAnySuspendedContextId());
			if (!ctx) {
				this.sendErrorResponse(response, 0, 'No suspended context for memory read');
				return;
			}
			try {
				const result = await this.tcfClient.sendCommand(new GetMemoryCommand(ctx, address, 1, count, 0));
				const unreadableBytes = this.sumErrorBytes(result?.errorAddresses);
				response.body = {
					address: `0x${address.toString(16)}`,
					data: result?.base64 || '',
					unreadableBytes: unreadableBytes > 0 ? unreadableBytes : undefined,
				};
				this.sendResponse(response);
			} catch (e) {
				const fallback = await this.readMemoryBestEffort(ctx, address, count);
				if (fallback) {
					response.body = {
						address: `0x${address.toString(16)}`,
						data: fallback.base64,
						unreadableBytes: fallback.unreadableBytes,
					};
					this.sendResponse(response);
					return;
				}
				this.sendErrorResponse(response, 0, 'readMemory failed {message}', { message: String(e) });
			}
		} catch (e) {
			this.sendErrorResponse(response, 0, 'readMemory failed {message}', { message: String(e) });
		}
	}

	protected override async writeMemoryRequestAsync(response: DebugProtocol.WriteMemoryResponse, args: DebugProtocol.WriteMemoryArguments): Promise<void> {
		// 1) Parse memoryReference + offset from DAP request and compute start address.
		// 2) Pick a suitable context ID (core) to issue the write memory command to.
		// 3) Send SetMemory command to TCF agent.
		// 4) Format and return the number of bytes written.
		try {
			const memoryReference = typeof args?.memoryReference === 'string' ? args.memoryReference : '';
			const base = this.parseMemoryReference(memoryReference);
			if (base === undefined) {
				this.sendErrorResponse(response, 0, 'Invalid memoryReference');
				return;
			}

			const offset = typeof args?.offset === 'number' && Number.isFinite(args.offset) ? args.offset : 0;
			const dataBase64 = typeof args?.data === 'string' ? args.data : '';
			const bytes = Buffer.from(dataBase64, 'base64');
			const requestedLength = bytes.length;
			const address = base + offset;
			const wordSize = this.computeWriteWordSize(address, bytes.length);
			const writeMode = bytes.length >= 4 && bytes.length % 4 === 0 ? 1 : 0;

			const ctx = (await this.pickContextIdForCore(this.launchCore)) ?? (await this.pickAnySuspendedContextId());
			if (!ctx) {
				this.sendErrorResponse(response, 0, 'No suspended context for memory write');
				return;
			}

			const errors = await this.tcfClient.sendCommand(
				new SetMemoryCommand(ctx, address, wordSize, bytes.length, bytes.toString('base64'), writeMode)
			);
			const errorBytes = this.sumErrorBytes(errors);
			if (errorBytes > 0 && args?.allowPartial !== true) {
				const first = errors?.[0];
				const reason = first?.msg ? AurixTCFDebugSession.formatError(first.msg) : 'refused by adapter';
				const at = first && Number.isFinite(first.addr) ? ` at 0x${first.addr.toString(16)}` : '';
				this.sendErrorResponse(response, 0, 'writeMemory failed{at}: {message}', { at, message: reason });
				return;
			}

			response.body = { bytesWritten: Math.max(0, requestedLength - errorBytes) };
			this.sendResponse(response);
		} catch (e) {
			this.sendErrorResponse(response, 0, 'writeMemory failed: {message}', { message: AurixTCFDebugSession.formatError(e) });
		}
	}

	protected override async disassembleRequestAsync(response: any, args: any): Promise<void> {
		// 1) Parse memoryReference + offset from DAP request and compute start address.
		//    (typically around the current PC reported by stackTrace)
		// 2) Pick a suitable context ID (core) to issue the disassemble command to.
		// 3) Query disassembly capabilities (ISAs) if not already cached.
		// 4) Send Disassemble command to TCF agent.
		// 5) Format and return the disassembly lines.
		try {
			const memoryReference = typeof args?.memoryReference === 'string' ? args.memoryReference.trim() : '';
			if (memoryReference === '') {
				response.body = { instructions: [] };
				this.sendResponse(response);
				return;
			}

			const parseAddr = (ref: string): number | undefined => {
				const s = ref.trim();
				if (s === '') {
					return undefined;
				}
				if (/^0x[0-9a-f]+$/i.test(s)) {
					const n = Number.parseInt(s.substring(2), 16);
					return Number.isFinite(n) ? n : undefined;
				}
				if (/^[0-9]+$/.test(s)) {
					const n = Number.parseInt(s, 10);
					return Number.isFinite(n) ? n : undefined;
				}
				const n = Number(s);
				return Number.isFinite(n) ? n : undefined;
			};

			const base = parseAddr(memoryReference);
			if (base === undefined) {
				response.body = { instructions: [] };
				this.sendResponse(response);
				return;
			}

			const offset = typeof args?.offset === 'number' && Number.isFinite(args.offset) ? args.offset : 0;
			const instructionOffset = typeof args?.instructionOffset === 'number' && Number.isFinite(args.instructionOffset)
				? args.instructionOffset
				: 0;
			const instructionCount = typeof args?.instructionCount === 'number' && args.instructionCount > 0 ? args.instructionCount : 32;
			const baseAddress = base + offset;

			const ctx = this.focusedCoreContext ?? (await this.pickContextIdForCore(this.launchCore)) ?? (await this.pickAnySuspendedContextId());
			if (!ctx) {
				response.body = { instructions: [] };
				this.sendResponse(response);
				return;
			}

			let isas = this.disassemblyCapabilities.get(ctx);
			if (isas === undefined) {
				try {
					const caps = await this.tcfClient.sendCommand(new GetCapabilitiesDisassemblyCommand(ctx));
					isas = (caps || [])
						.map(c => (c?.ISA ? String(c.ISA) : ''))
						.filter(x => x.trim() !== '');
				} catch {
					isas = [];
				}
				this.disassemblyCapabilities.set(ctx, isas);
				this.tcfLogger.log(`Disassembly capabilities of ${ctx} (ISAs): ${isas.join(', ') || '(none reported)'}`);
			}
			const isa = isas[0] ?? arch.isaOfMachine(this.contextMachines.get(ctx));
			// TriCore instructions are 2 or 4 bytes, MCS ones 4, XC800 (SCR) ones 1 to 3 at any
			// address. The longest size makes sure the requested window is covered.
			const geometry = arch.isaGeometry(isa);
			const minInstrBytes = geometry.align;
			const maxInstrBytes = geometry.maxBytes;
			const alignedBaseAddress = arch.alignInstructionAddress(baseAddress, geometry);
			let startAddress = alignedBaseAddress + (instructionOffset * maxInstrBytes);

			// Request enough bytes to produce the requested window + a small margin.
			// The agent disassembler falls back to .byte/.half/.word if ISA-specific decoding is unavailable.
			const windowInstrs = instructionCount + Math.abs(instructionOffset) + 16;
			let byteBudget = Math.max(1, windowInstrs * maxInstrBytes);

			// Clip to executable ranges from the ELF (if available). GTM MCS code is in the MCS RAM
			// and SCR code in the SCR's own 64 KB code space, not in the (TriCore) ELF. Code outside
			// the ELF (boot ROM, another core's program) is disassembled from the target memory as it is.
			const execRange = geometry.codeEnd !== undefined ? undefined : this.findExecutableRangeForAddress(alignedBaseAddress, isa === 'TRICORE');
			if (geometry.codeEnd !== undefined) {
				// The program is the code space 0..codeEnd: the MCS module RAM, the SCR's XRAM/ROM.
				const window = arch.clampDisassemblyWindow(startAddress, byteBudget, geometry);
				if (!window) {
					response.body = { instructions: [] };
					this.sendResponse(response);
					return;
				}
				startAddress = window.start;
				byteBudget = window.bytes;
			}
			if (execRange) {
				const maxBytesNeeded = instructionCount * maxInstrBytes;
				let maxStart = execRange.end - maxBytesNeeded;
				if (maxStart < execRange.start) {
					maxStart = execRange.start;
				}
				startAddress = Math.min(Math.max(startAddress, execRange.start), maxStart);
				startAddress = startAddress - (startAddress % minInstrBytes);
				byteBudget = Math.max(1, Math.min(byteBudget, execRange.end - startAddress));
				if (byteBudget <= 0) {
					response.body = { instructions: [] };
					this.sendResponse(response);
					return;
				}
			}
			const disassembleAt = async (addr: number) => {
				// The retry at the base address must not run past the end of the code space either.
				const size = geometry.codeEnd !== undefined ? Math.min(byteBudget, geometry.codeEnd - addr) : byteBudget;
				return await this.tcfClient.sendCommand(
					new DisassembleDisassemblyCommand(ctx, addr, size, {
						ISA: isa,
						Simplified: true,
						PseudoInstructions: true,
						OpcodeValue: true,
					} as any)
				);
			};
			let lines = await disassembleAt(startAddress);

			const toHexBytes = (opcodeValue: any): string | undefined => {
				if (typeof opcodeValue !== 'string' || opcodeValue.trim() === '') {
					return undefined;
				}
				try {
					const buf = Buffer.from(opcodeValue, 'base64');
					if (buf.length === 0) {
						return undefined;
					}
					return Array.from(buf.values()).map(b => b.toString(16).padStart(2, '0')).join(' ');
				} catch {
					return undefined;
				}
			};

			const toInstruction = (l: any, fallbackAddr: number): DebugProtocol.DisassembledInstruction => {
				const addr = typeof l?.Address === 'number' ? l.Address : fallbackAddr;
				// Memory the server could not read, e.g. the unmapped addresses below the reset
				// vector 0xA0000000 that VS Code asks for as the instructions before the PC.
				if (l?.Unreadable === true) {
					return { address: `0x${addr.toString(16)}`, instruction: '??', presentationHint: 'invalid' };
				}
				const parts = Array.isArray(l?.Instruction) ? l.Instruction : [];
				const text = parts.map((p: any) => (p?.Text ? String(p.Text) : '')).join('');
				return {
					address: `0x${addr.toString(16)}`,
					instruction: this.formatDisassemblyText(text, toHexBytes(l?.OpcodeValue)),
				};
			};

			let list = Array.isArray(lines) ? lines : [];
			let instructions = list.map((l: any) => toInstruction(l, startAddress));

			// Align the returned window to match instructionOffset semantics.
			let baseIndex = instructions.findIndex((i) => parseAddr(i.address) === alignedBaseAddress);
			if (baseIndex < 0) {
				// Retry disassembly anchored at the aligned base address.
				lines = await disassembleAt(alignedBaseAddress);
				list = Array.isArray(lines) ? lines : [];
				instructions = list.map((l: any) => toInstruction(l, alignedBaseAddress));
				baseIndex = instructions.findIndex((i) => parseAddr(i.address) === alignedBaseAddress);
			}
			// VS Code takes the element at -instructionOffset as the instruction at the requested
			// address: fewer instructions before it (start of the code) are made up with placeholders.
			instructions = arch.alignDisassemblyWindow(instructions, baseIndex, instructionOffset, instructionCount, () => ({ ...arch.DISASSEMBLY_PLACEHOLDER }));

			response.body = { instructions: await this.withDisassemblySource(ctx, instructions, isa === 'TRICORE') };
			this.sendResponse(response);
		} catch (e) {
			this.sendErrorResponse(response, 0, 'Disassemble error {message}', { message: AurixTCFDebugSession.formatError(e) });
		}
	}

	/**
	 * Puts the opcode bytes into the instruction text instead of `instructionBytes`: VS Code pads that
	 * column to 30 characters, while a TriCore instruction has at most 4 bytes ("xx xx xx xx").
	 */
	private formatDisassemblyText(text: string, bytes: string | undefined): string {
		if (!bytes || this.disassemblyOpcodeBytes === 'hidden') {
			return text;
		}
		if (this.disassemblyOpcodeBytes === 'right') {
			// Expand tabs so the padding lines the bytes up in a column.
			let expanded = '';
			for (const ch of text) {
				expanded = ch === '\t' ? expanded.padEnd((Math.floor(expanded.length / 8) + 1) * 8) : expanded + ch;
			}
			return `${expanded.padEnd(DISASSEMBLY_INSTRUCTION_WIDTH)}${DISASSEMBLY_COLUMN_GAP}${bytes}`;
		}
		return `${bytes.padEnd(DISASSEMBLY_BYTES_WIDTH)}${DISASSEMBLY_COLUMN_GAP}${text}`;
	}

	/**
	 * Adds the source location to disassembled instructions, which VS Code shows between the
	 * instructions when "Debug › Disassembly View: Show Source Code" is enabled.
	 */
	private async withDisassemblySource(
		ctx: string,
		instructions: DebugProtocol.DisassembledInstruction[],
		tricore: boolean
	): Promise<DebugProtocol.DisassembledInstruction[]> {
		// The line table has the cached addresses: a non-cached TriCore address is looked up there.
		const addrs = instructions.map(i => {
			const addr = Number.parseInt(i.address.substring(2), 16);
			return tricore ? AurixTCFDebugSession.cachedAlias(addr) : addr;
		});
		// Unreadable lines have no source; a window can reach from unmapped memory into the code.
		const lookup = addrs.filter((_, idx) => instructions[idx].presentationHint !== 'invalid');
		if (lookup.length === 0) {
			return instructions;
		}
		let areas: TCFCodeAreaLineNumbers[] = [];
		try {
			// One query for the window: the agent returns every line entry overlapping it. Per
			// segment, as the aliasing may put the two ends of a window far apart.
			for (const segment of new Set(lookup.map(a => a >>> 28))) {
				const inSegment = lookup.filter(a => a >>> 28 === segment);
				areas.push(...((await this.tcfClient.sendCommand(
					new MapToSourceLineNumbersCommand(ctx, Math.min(...inSegment), Math.max(...inSegment) + 4)
				)) || []));
			}
		} catch (e) {
			this.tcfLogger.error(`Disassembly source lookup failed: ${String(e)}`);
			return instructions;
		}
		const sources = new Map<string, Source | undefined>();
		return instructions.map((ins, idx) => {
			const addr = addrs[idx];
			if (ins.presentationHint === 'invalid') {
				return ins;
			}
			const area = areas.find(a => a.File && a.SLine && a.SAddr !== undefined && a.EAddr !== undefined && addr >= a.SAddr && addr < a.EAddr);
			if (!area) {
				return ins;
			}
			const key = `${area.Dir ?? ''}|${area.File}`;
			if (!sources.has(key)) {
				// The Disassembly view renders a row only after loading its source: a missing file
				// leaves the row with the content of the row rendered before it.
				const sourcePath = this.resolveMappedSourcePath(area);
				const exists = sourcePath !== undefined && fs.existsSync(sourcePath);
				sources.set(key, exists ? new Source(path.basename(sourcePath), sourcePath) : undefined);
			}
			const location = sources.get(key);
			if (!location) {
				return ins;
			}
			return { ...ins, location, line: area.SLine, endLine: area.ELine ?? area.SLine };
		});
	}


	/**
	 * Where the hub session of this debug session serves TCF, set by the extension before VS Code
	 * sends `launch`: its port is the session's own, and the extension cannot change the arguments
	 * VS Code launches with. Wins over `host` and `port` of the launch arguments.
	 */
	private endpoint?: { host: string; port: number; hubFlashed?: boolean };

	public connectTo(endpoint: { host: string; port: number; hubFlashed?: boolean }): void {
		this.endpoint = endpoint;
	}

	protected override async launchRequestAsync(response: DebugProtocol.LaunchResponse, rawArgs: DebugProtocol.LaunchRequestArguments): Promise<void> {
		let args = rawArgs as AurixTCFLaunchRequestArguments;
		if (this.endpoint) {
			const { host, port, hubFlashed } = this.endpoint;
			args = { ...args, host, port, internal: { ...(args.internal ?? {}), ...(hubFlashed ? { hubFlashed } : {}) } };
		}
		if (reverseWanted(args.reverse) && args.trace) {
			// Both want the one miniMCDS: reverse debugging records every action with it.
			this.sendErrorResponse(response, 0, '"reverse" and "trace" cannot be used together in a launch configuration: reverse debugging uses the trace for every action. Remove one of them.');
			return;
		}
		this.launchArgs = args;
		this.launchCore = args.core;
		this.instructionSteppingEnabled = args.instructionStepping === true;
		this.launchResetType = typeof args.resetType === 'string' && args.resetType.trim() !== '' ? args.resetType.trim() : undefined;
		// Default: run after reset so we stop at first breakpoint / stop-at-function.
		this.launchResetSuspend = args.resetSuspend === true;
		const host = args.host || DEFAULT_TCF_HOST;
		const port = args.port || DEFAULT_TCF_PORT;
		this.breakpointPrefix = args.breakpointPrefix ?? DEFAULT_BREAKPOINTS_PREFIX;
		this.symbolFilePaths = AurixTCFDebugSession.getSymbolFiles(args).map(f => f.path);
		this.execRanges = [];
		for (const elf of this.elfPaths()) {
			try {
				this.execRanges.push(...this.loadExecutableRangesFromElf(elf));
			} catch (e) {
				this.tcfLogger.error(`Failed to parse ELF executable ranges of ${elf}: ${String(e)}`);
			}
		}
		// TASKING writes one segment per function: joined, a disassembly window can reach the
		// functions before and after the one it shows.
		this.execRanges = arch.joinCodeRanges(this.execRanges);
		if (this.execRanges.length > 0) {
			this.tcfLogger.log(
				`ELF executable ranges: ${this.execRanges.map(r => `0x${r.start.toString(16)}-0x${r.end.toString(16)}`).join(', ')}`
			);
		}
		this.workspaceBaseDir = undefined;
		this.projectRootDir = undefined;
		if (args.workspace && args.workspace.trim() !== '') {
			// Best-effort: args.workspace may be a folder or a workspace-file path.
			const wsPath = path.resolve(args.workspace);
			try {
				const st = fs.statSync(wsPath);
				this.workspaceBaseDir = st.isDirectory() ? wsPath : path.dirname(wsPath);
			} catch {
				this.workspaceBaseDir = path.dirname(wsPath);
			}
		}
		this.configuredGlobals = Array.isArray(args.globals) ? args.globals.filter(x => typeof x === 'string' && x.trim() !== '') : [];
		await this.initDefaultPathMapper(args);

		// Detect the local project root (where "Libraries" lives). This is used to remap
		// non-local absolute paths reported by the toolchain (e.g. a different workspace root).
		const rootSearchStarts = [this.workspaceBaseDir, this.sourceResolverBaseDir].filter(Boolean) as string[];
		for (const start of rootSearchStarts) {
			let dir = start;
			for (let i = 0; i < 10; i++) {
				try {
					if (fs.existsSync(path.join(dir, 'Libraries'))) {
						this.projectRootDir = dir;
						break;
					}
				} catch {
					// ignore
				}
				const parent = path.dirname(dir);
				if (parent === dir) {
					break;
				}
				dir = parent;
			}
			if (this.projectRootDir) {
				break;
			}
		}

		const sourceSearchPaths = Array.isArray(args.sourceSearchPaths)
			? args.sourceSearchPaths.filter(x => typeof x === 'string' && x.trim() !== '')
			: [this.workspaceBaseDir, this.projectRootDir].filter((x): x is string => !!x);
		const sourceFileMap = args.sourceFileMap && typeof args.sourceFileMap === 'object' ? args.sourceFileMap : undefined;
		this.sourceResolver = new SourceFileResolver(sourceFileMap, sourceSearchPaths, this.sourceMappingStore);
		if (this.sourceResolver.mappings.length > 0) {
			this.tcfLogger.log(`Source mappings: ${this.sourceResolver.mappings.map(m => `${m.from} -> ${m.to}`).join(', ')}`);
		}

		// No local DWARF tooling: rely on agent-provided line info (mapToSource) + MemoryMap.

		if (typeof args.stackTraceDepth === 'number' && args.stackTraceDepth > 0) {
			this.stackTraceDepth = args.stackTraceDepth;
		}

		this.tcfLogger.setDebugTCFMessages(Boolean(args.debugTCFMessages || args.internal?.debugTCFMessages));
		this.uiFocusDiagnosticsEnabled = Boolean(args.debugUIFocus || args.internal?.debugUIFocus);
		if (args.internal?.commandToken) {
			(this.tcfClient as any).setCommandToken(args.internal.commandToken);
		}

		if (args.pathMapper && args.pathMapper.trim() !== '') {
			if (this.enabledPathMapper) {
				try {
					const factory = new Function(args.pathMapper);
					const mapper = factory();
					if (typeof mapper === 'function') {
						this.pathMapper = mapper;
					}
				} catch (e) {
					this.tcfLogger.error(`Failed to load pathMapper: ${String(e)}`);
				}
			} else {
				this.tcfLogger.error('Ignoring pathMapper (not enabled / untrusted workspace).');
			}
		}

		if (typeof args.timeout === 'number') {
			this.tcfClient.setCommandTimeout(args.timeout);
		}
		this.tcfLogger.setPrefix('');

		const stopOnEntry = Boolean(args.stopOnEntry);
		if (typeof args.stopStormPauseDelayMs === 'number' && Number.isFinite(args.stopStormPauseDelayMs) && args.stopStormPauseDelayMs >= 0) {
			this.stopStormPauseDelayMs = args.stopStormPauseDelayMs;
		}
		if (typeof args.refocusOnWrongContext === 'boolean') {
			this.refocusOnWrongContext = args.refocusOnWrongContext;
		}
		this.startupDiagnosticsEnabled =
			stopOnEntry ||
			Boolean(args.debugTCFMessages || args.internal?.debugTCFMessages || (args.internal as any)?.debugStartup) ||
			this.uiFocusDiagnosticsEnabled;
		this.startupLog(
			`launch host=${host}:${port} core=${String(args.core)} stopOnEntry=${String(args.stopOnEntry)}(${typeof args.stopOnEntry}) resumeOtherCoresOnEntry=${String(args.resumeOtherCoresOnEntry)} resetType=${String(this.launchResetType ?? '')} resetSuspend=${String(this.launchResetSuspend)}`
		);
		this.startupLog(`stopStormPauseDelayMs=${this.stopStormPauseDelayMs}`);
		this.startupLog(`refocusOnWrongContext=${String(this.refocusOnWrongContext)}`);
		this.startupLog(`stopStormStackSuppressMs=${this.stopStormStackSuppressMs} (fixed)`);

		try {
			this.startupLog('connecting...');
			await this.tcfClient.connect(host, port);
			this.startupLog('connected');
			void this.sendInitialTargetHealth();
			const flashFiles = AurixTCFDebugSession.getFlashFiles(args);
			if (args.enableFlashing === true && args.internal?.hubFlashed !== true) {
				if (flashFiles.length === 0) {
					this.sendErrorResponse(response, 1, '"enableFlashing" is set, but the launch configuration has no "flashFiles"');
					return;
				}
				try {
					await this.flashWithAurixDbg(flashFiles, args);
				} catch (e) {
					this.sendErrorResponse(response, 1, 'Flashing with aurix-dbg failed: {message}', { message: AurixTCFDebugSession.formatError(e) });
					return;
				}
			}
			await this.initMemoryMap(args);
			this.invalidateLiveWatchContext();
			this.sendResponse(response);
			this.sendEvent(new InitializedEvent());
			// Flashing skipped the UCB records of the images: the extension reviews them and asks
			// the user before anything is written (UCBs panel).
			if (args.enableFlashing === true && args.ucbWrite === true && flashFiles.length > 0) {
				this.sendEvent(new Event('aurix/ucbImages', {}));
			}
			await this.startupLogThreads('after InitializedEvent');

			// If the target is already suspended (e.g. agent stops on entry by itself),
			// proactively inform VS Code so the toolbar shows Resume/Step.
			try {
				const initialContext = await this.pickContextIdForCore(args.core);
				this.startupLog(`initial suspend check: context=${String(initialContext ?? '')}`);
				if (initialContext) {
					await this.emitStoppedIfSuspended(initialContext, StoppedEventReason.pause);
				}
			} catch {
				// best-effort only
			}

			if (stopOnEntry) {
				try {
					await this.startupLogThreads('before stopOnEntry pause');
					const targetContext = await this.pickContextIdForCore(args.core);
					this.startupLog(
						`stopOnEntry: pause request mode=${args.resumeOtherCoresOnEntry === true ? 'single-core' : 'all-cores'} target=${String(targetContext ?? '')}`
					);
					// Default: stop the whole system and then focus the requested core.
					// This matches typical multi-core "stop at function" behavior.
					if (args.resumeOtherCoresOnEntry === true) {
						await this.tcfClient.pause(targetContext);
					} else {
						// Avoid relying on cached contextInfo/top-level selection; explicitly pause each core.
						await this.pauseAllCoresBestEffort('stopOnEntry');
					}
					await this.startupLogThreads('after stopOnEntry pause');
					if (args.resumeOtherCoresOnEntry === true) {
						// Only one core is expected to be stopped.
						if (targetContext) {
							await this.emitStoppedIfSuspended(targetContext, StoppedEventReason.entry);
							await this.resumeOtherCoresIfNeeded(targetContext, args);
						}
					} else {
						// We paused all cores; ensure VS Code marks all threads as stopped.
						await this.emitStoppedForAllSuspendedAtStartup(targetContext);
					}
					await this.startupLogThreads('after emitStopped/resumeOtherCoresIfNeeded');
				} catch (e) {
					this.tcfLogger.error(`stopOnEntry requested but pause failed: ${String(e)}`);
				}
			}
		} catch (e) {
			this.sendErrorResponse(response, 1, `Could not connect to ${host}:${port}. {message}`, { message: String(e) });
		}
	}

	protected override async disconnectRequestAsync(response: DebugProtocol.DisconnectResponse): Promise<void> {
		// Breakpoints of other clients are not VS Code's: they must not stay in the workspace.
		this.breakpointUi?.dispose();
		this.externalBreakpoints.clear();
		this.tcfClient.disconnect();
		this.sendResponse(response);
		this.sendEvent(new TerminatedEvent());
	}

	protected override async configurationDoneRequestAsync(response: DebugProtocol.ConfigurationDoneResponse): Promise<void> {
		this.breakpointsManager.setConfigured();
		await this.syncAllBreakpoints();
		this.sendResponse(response);
		void this.showExistingExternalBreakpoints();
		// After the symbols are in place: the attribute expressions are resolved against them.
		this.ortiLoad = this.loadOrtiFromLaunchConfig(this.launchArgs?.ortiFile);
		void this.armTraceFromLaunchConfig(this.launchArgs?.trace);
		void this.enableReverseFromLaunchConfig(this.launchArgs?.reverse);
	}

	// ---- reverse debugging on the hardware ------------------------------------------------------
	// With the mode on (launch configuration `reverse`, the Enable Reverse Debugging command or
	// another client), Step Back and Reverse Continue restore the real core; the view-only trace
	// replay is not offered then. The server reports the stop (contextSuspended "Step back").

	private reverseStatus: any = undefined;
	private reverseHintShown = false;
	private replayHintShown = false;

	private get reverseOn(): boolean {
		return this.reverseStatus?.Enabled === true;
	}

	private onReverseStatus(status: any): void {
		this.reverseStatus = status ?? undefined;
		this.sendEvent(new Event('aurix/reverse', this.reverseStatus ?? { Enabled: false }));
	}

	private async launchCoreContextId(): Promise<string | undefined> {
		try {
			const infos = await this.tcfClient.getThreads();
			return infos.map(x => x.info.ID).find(id => this.isLaunchCoreContext(id));
		} catch {
			return undefined;
		}
	}

	/** Launch configuration `reverse`: switches the mode on once the symbols are loaded. */
	private async enableReverseFromLaunchConfig(cfg: unknown): Promise<void> {
		if (!reverseWanted(cfg)) {
			try {
				// Another client may have switched it on already.
				this.onReverseStatus(await this.tcfClient.sendCommand(new ReverseCommand('status')));
			} catch {
				// An older server without the service.
			}
			return;
		}
		await this.enableReverse(cfg);
	}

	private async enableReverse(cfg: ReverseLaunchConfig | true): Promise<boolean> {
		try {
			const r = await this.tcfClient.sendCommand(new ReverseCommand('enable', reverseEnableArgs(cfg, await this.launchCoreContextId())));
			this.onReverseStatus(r);
			const kb = Math.round(Number(r?.SnapshotBytes ?? 0) / 1024);
			this.sendEvent(new OutputEvent(`Reverse debugging on for ${r?.Target ?? 'the core'}: ${kb} KB saved before every action (about ${r?.CheckpointMs ?? '?'} ms each). Step Back and Reverse Continue restore the target.\n`, 'console'));
			for (const n of Array.isArray(r?.Notes) ? r.Notes : []) {
				this.sendEvent(new OutputEvent(`Reverse debugging: ${n}\n`, 'console'));
			}
			return true;
		} catch (e) {
			this.sendEvent(new OutputEvent(`Reverse debugging not switched on: ${AurixTCFDebugSession.formatError(e)}\n`, 'stderr'));
			return false;
		}
	}

	private async reverseMove(response: DebugProtocol.Response, op: ReverseOp, arg?: unknown): Promise<void> {
		if (!this.reverseHintShown) {
			this.reverseHintShown = true;
			this.sendEvent(new OutputEvent('Step Back restores registers and RAM of the core. Not rewound: peripherals (their writes are listed), timers, other cores, DMA.\n', 'console'));
		}
		try {
			const r = await this.tcfClient.sendCommand(new ReverseCommand(op, arg));
			this.sendResponse(response);
			this.sendEvent(new OutputEvent(describeRestore(r) + '\n', r?.Diverged ? 'stderr' : 'console'));
		} catch (e) {
			this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
		}
	}

	/** Step Back without reverse debugging: the view-only trace replay (hint once). */
	private replayHint(): void {
		if (this.replayHintShown) {
			return;
		}
		this.replayHintShown = true;
		this.sendEvent(new OutputEvent('Step Back replays the trace (view only, nothing on the target changes). For a real step back enable "reverse" in the launch configuration.\n', 'console'));
	}

	/**
	 * Launch configuration `trace`: arms that trace configuration once the session is set up, or
	 * with `"Auto": true` on every run (the recording is read at each halt).
	 */
	private async armTraceFromLaunchConfig(cfg: unknown): Promise<void> {
		if (!cfg || typeof cfg !== 'object') {
			return;
		}
		const { Auto: auto, Steps: steps, ...config } = cfg as TraceConfig;
		if (config.Context) {
			await this.ortiLoad;
		}
		if (auto) {
			try {
				await this.tcfClient.sendCommand(new TraceCommand('auto', { Config: { Stop: 'halt', ...config }, Steps: steps === true }));
				this.sendEvent(new OutputEvent(`Trace armed on every run${steps === true ? ' and step' : ''} (launch configuration).\n`, 'console'));
				// The Trace panel read the trace state when the session started, before this.
				this.sendEvent(new Event('aurix/traceChanged'));
			} catch (e) {
				this.sendEvent(new OutputEvent(`Trace on run from the launch configuration not set: ${AurixTCFDebugSession.formatError(e)}\n`, 'stderr'));
			}
			return;
		}
		try {
			await this.tcfClient.sendCommand(new TraceCommand('arm', config));
			this.sendEvent(new OutputEvent('Trace armed from the launch configuration.\n', 'console'));
			this.sendEvent(new Event('aurix/traceChanged'));
		} catch (e) {
			this.sendEvent(new OutputEvent(`Trace from the launch configuration not armed: ${AurixTCFDebugSession.formatError(e)}\n`, 'stderr'));
		}
	}

	protected override async threadsRequestAsync(response: DebugProtocol.ThreadsResponse): Promise<void> {
		const infos = await this.tcfClient.getThreads();
		// With OS awareness the interesting name is the task, not the core: a thread reads
		// "cpu0 - Task_Core0".
		const running = await this.getOrtiRunning();
		const threads = infos.map(x => {
			const id = this.getOrAssignThreadId(x.info.ID);
			const base = x.info.Name || x.info.ID;
			const core = AurixTCFDebugSession.coreOfContext(x.info.ID);
			const task = core === undefined ? undefined : running.get(core);
			const name = task ? `${base} · ${task}` : base;
			return new Thread(id, this.inTraceReplay(id) ? `${name} (trace replay, view only)` : name);
		});
		if (this.startupDiagnosticsEnabled) {
			const list = threads.map(t => `${t.id}:${t.name}`).join(', ');
			this.tcfLogger.log(`[dap] ThreadsResponse threads=${threads.length}${threads.length ? ` ${list}` : ''}`);
		}
		response.body = { threads };
		this.sendResponse(response);
	}

	protected override async stackTraceRequestAsync(response: DebugProtocol.StackTraceResponse, args: DebugProtocol.StackTraceArguments): Promise<void> {
		const contextId = this.threadIdToContext.get(args.threadId);
		if (this.startupDiagnosticsEnabled) {
			this.tcfLogger.log(`[dap] StackTraceRequest threadId=${args.threadId} ctx=${String(contextId ?? '')}`);
		}
		const p = this.primaryBreakpointStop;
		if (p && args.threadId !== p.threadId) {
			// Multi-core UX: previously we returned an empty stack for non-primary threads for a short
			// window after a breakpoint stop (to reduce focus thrash during "stop storms").
			// That can leave other cores' call stacks blank until the user manually refreshes.
			// Instead, just delay responding until the suppression window passes.
			const remainingMs = p.stackSuppressUntilMs - Date.now();
			if (remainingMs > 0) {
				if (this.startupDiagnosticsEnabled) {
					this.tcfLogger.log(
						`[dap] StackTraceDelayed threadId=${args.threadId} ctx=${String(contextId ?? '')} primaryThreadId=${p.threadId} primaryCtx=${p.ctx} delayMs=${remainingMs}`
					);
				}
				await new Promise(resolve => setTimeout(resolve, remainingMs));
			}
		}
		if (!contextId) {
			response.body = { stackFrames: [], totalFrames: 0 };
			this.sendResponse(response);
			return;
		}

		const stack = this.trimPostResetStack(await this.tcfClient.getStackTrace(contextId, NEVER_CANCELLED, this.stackTraceDepth));
		const ipGeometry = arch.isaGeometry(arch.isaOfMachine(this.contextMachines.get(contextId)));
		const frames: StackFrame[] = [];
		for (const frame of stack) {
			const frameId = this.createNextStackFrameId(args.threadId, frame.context);
			const mapped = frame.mapToSource;
			const sourcePath = mapped?.File && mapped?.SLine ? this.resolveMappedSourcePath(mapped) : undefined;
			this.rememberFrameMeta(frameId, args.threadId, contextId, frame.context?.ID, sourcePath ? { path: sourcePath, line: mapped!.SLine! } : undefined);
			const ipNum = typeof frame.context?.IP === 'number' ? frame.context.IP : undefined;
			// Align to instruction boundary (TriCore has 2/4-byte instructions, the SCR's XC800 1-3
			// byte ones at any address).
			const ipAligned = ipNum !== undefined ? arch.alignInstructionAddress(ipNum, ipGeometry) : undefined;
			const ipRef = ipAligned !== undefined ? `0x${ipAligned.toString(16)}` : undefined;
			if (mapped?.File && mapped?.SLine) {
				const src = sourcePath ? new Source(path.basename(sourcePath), sourcePath) : undefined;
				const sf = new StackFrame(frameId, frame.context.Name || ipRef || frame.context.ID, src, mapped.SLine, 1);
				(sf as any).instructionPointerReference = ipRef;
				frames.push(sf);
				continue;
			}

			const sf = new StackFrame(frameId, frame.context.Name || ipRef || frame.context.ID);
			(sf as any).instructionPointerReference = ipRef;
			frames.push(sf);
		}

		const jump = this.disassemblyJumpTarget;
		const jumpHere = jump !== undefined && (jump.ctx === undefined || jump.ctx === contextId
			|| (this.stopsAllCores(jump.ctx) && this.stopsAllCores(contextId)));
		if (jump && jumpHere && stack.length > 0) {
			// Shares the top frame's context so Locals and watches keep working while it is focused.
			const frameId = this.createNextStackFrameId(args.threadId, stack[0].context);
			this.rememberFrameMeta(frameId, args.threadId, contextId, stack[0].context?.ID);
			const sf = new StackFrame(frameId, `[Disassembly] ${jump.label}`);
			(sf as any).instructionPointerReference = `0x${jump.address.toString(16)}`;
			frames.push(sf);
		}

		response.body = { stackFrames: frames, totalFrames: frames.length };
		if (this.startupDiagnosticsEnabled) {
			this.tcfLogger.log(`[dap] StackTraceResponse threadId=${args.threadId} ctx=${contextId} frames=${frames.length}`);
		}
		this.sendResponse(response);
	}

	protected override async scopesRequestAsync(response: DebugProtocol.ScopesResponse, args: DebugProtocol.ScopesArguments): Promise<void> {
		// VS Code asks for the scopes of the frame it focuses: its core decides the disassembly ISA.
		const focusedCore = /^(.*?\.C\d+)/.exec(this.tryResolveFrame(args.frameId).ctx ?? '')?.[1];
		if (focusedCore) {
			this.focusedCoreContext = focusedCore;
		}
		if (this.startupDiagnosticsEnabled) {
			const resolved = this.tryResolveFrame(args.frameId);
			this.tcfLogger.log(
				`[dap] ScopesRequest frameId=${args.frameId} threadId=${String(resolved.threadId ?? '')} ctx=${String(resolved.ctx ?? '')}`
			);
			this.maybeRefocusToBreakpointThread('ScopesRequest', resolved);
		}
		try {
			// The view-only trace replay marks its scopes: the values are rebuilt, not the core's.
			const frameThread = this.tryResolveFrame(args.frameId).threadId;
			const mark = frameThread !== undefined && this.inTraceReplay(frameThread) ? ' (trace replay)' : '';
			response.body = {
				scopes: [
					new Scope(`Locals${mark}`, this.getLocalScopeVariableReference(args.frameId), false),
					// new Scope('Globals', this.getGlobalScopeVariableReference(args.frameId), false),
					new Scope(`CORE Registers${mark}`, this.getRegisterScopeVariableReference(args.frameId), false),
				]
			};
			this.sendResponse(response);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			const isStaleRef = msg.startsWith('Unknown stack frame') || msg.startsWith('Unknown object reference');
			if (isStaleRef) {
				if (this.startupDiagnosticsEnabled) {
					this.tcfLogger.log(`[dap] ScopesRequest suppressed: ${msg}`);
				}
				response.body = { scopes: [] };
				this.sendResponse(response);
				return;
			}
			throw e;
		}
	}

	protected override async variablesRequestAsync(response: DebugProtocol.VariablesResponse, args: DebugProtocol.VariablesArguments): Promise<void> {
		if (this.startupDiagnosticsEnabled) {
			let ctx = '';
			try {
				const details = this.getStackFrameDetails(args.variablesReference);
				ctx = details?.[0] ?? '';
			} catch {
				// ignore
			}
			const kind = this.isSubVariableReference(args.variablesReference)
				? 'sub'
				: this.isRegisterScopeVariableReference(args.variablesReference)
					? 'registers'
					: this.isGlobalScopeVariableReference(args.variablesReference)
						? 'globals'
						: this.isLocalScopeVariableReference(args.variablesReference)
							? 'locals'
							: 'unknown';
			const threadId = ctx ? (this.contextToThreadId.get(ctx) ?? this.getOrAssignThreadId(ctx)) : undefined;
			this.tcfLogger.log(
				`[dap] VariablesRequest ref=${args.variablesReference} kind=${kind} threadId=${String(threadId ?? '')} ctx=${String(ctx)}`
			);
			this.maybeRefocusToBreakpointThread('VariablesRequest', { threadId, ctx });
		}
		try {
			if (this.isSubVariableReference(args.variablesReference)) {
				const vars = this.getSubVariable(args.variablesReference);
				const dapVars = await Promise.all(vars.map(v => this.toDAPVariable(v, args.variablesReference)));
				response.body = { variables: dapVars };
				this.sendResponse(response);
				return;
			}

			const [ctx, stack] = this.getStackFrameDetails(args.variablesReference);
			const wantRegisters = this.isRegisterScopeVariableReference(args.variablesReference);
			if (wantRegisters) {
				const rootIds = await this.getRegisterContextChildren(ctx);
				const filteredRootIds = await this.filterRegisterRootIdsToCoreName(ctx, rootIds);
				const regVars = [];
				for (const id of filteredRootIds) {
					regVars.push(await this.registersContextToVariable(id, args.variablesReference));
				}
				const dapVars = await Promise.all(regVars.map(v => this.toDAPVariable(v, args.variablesReference)));
				response.body = { variables: dapVars };
				this.sendResponse(response);
				return;
			}

			const wantGlobals = this.isGlobalScopeVariableReference(args.variablesReference);
			if (wantGlobals) {
				if (this.configuredGlobals.length === 0) {
					response.body = { variables: [] };
					this.sendResponse(response);
					return;
				}

				const globals = [];
				for (const expr of this.configuredGlobals) {
					try {
						// AURIX agent: createInScope can hang; prefer standard Expressions.create.
						const exprId = await this.tcfClient.sendCommand(new CreateExpressionsCommand(ctx, null, expr));
						const v = await this.tcfClient.getExpressionIDVariable(ctx, stack, exprId);
						AurixTCFDebugSession.annotateVariable(v, expr, ctx);
						if (v) {
							globals.push(v);
						}
					} catch (e) {
						this.tcfLogger.error(`Failed to evaluate global '${expr}': ${String(e)}`);
					}
				}
				const dapVars = await Promise.all(globals.map(v => this.toDAPVariable(v, args.variablesReference)));
				response.body = { variables: dapVars };
				this.sendResponse(response);
				return;
			}

			const vars = await this.tcfClient.getStackVariables(ctx, stack);
			for (const v of vars) {
				AurixTCFDebugSession.annotateVariable(v, v.name(), stack);
			}
			const filtered = vars.filter(v => v.isRegister() === false);
			const dapVars = await Promise.all(filtered.map(v => this.toDAPVariable(v, args.variablesReference)));
			response.body = { variables: dapVars };
			this.sendResponse(response);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			const isStaleRef =
				msg.startsWith('Unknown object reference') ||
				msg.startsWith('Unknown stack frame') ||
				msg.startsWith('Unknown sub variable reference');
			const isExecutionRunning = (() => {
				const maybe = e as any;
				if (Array.isArray(maybe)) {
					return maybe.some((x) => (x as any)?.Code === 14 || String((x as any)?.Format ?? '').includes('Execution context is running'));
				}
				return maybe?.Code === 14 || String(maybe?.Format ?? '').includes('Execution context is running');
			})();

			// VS Code can issue Variables requests while stepping/resetting, and it can also
			// re-request old references after we invalidated them. These are benign.
			if (isStaleRef || isExecutionRunning) {
				if (this.startupDiagnosticsEnabled) {
					this.tcfLogger.log(`[dap] VariablesRequest suppressed: ${msg}`);
				}
				response.body = { variables: [] };
				this.sendResponse(response);
				return;
			}

			this.sendErrorResponse(response, 0, 'Variables error {message}', { message: msg });
		}
	}

	/**
	 * The variables of a reference with their expressions (see `annotateVariable`): a structure's
	 * children, or a frame's locals. None for the register and global scopes.
	 */
	private async variablesOf(ref: number): Promise<any[]> {
		if (this.isSubVariableReference(ref)) {
			return this.getSubVariable(ref);
		}
		if (this.isRegisterScopeVariableReference(ref) || this.isGlobalScopeVariableReference(ref)) {
			return [];
		}
		const [ctx, stack] = this.getStackFrameDetails(ref);
		const vars = await this.tcfClient.getStackVariables(ctx, stack);
		for (const v of vars) {
			AurixTCFDebugSession.annotateVariable(v, v.name?.(), stack);
		}
		return vars;
	}

	protected override async setVariableRequestAsync(response: DebugProtocol.SetVariableResponse, args: DebugProtocol.SetVariableArguments): Promise<void> {
		if (this.traceReplay) {
			this.sendErrorResponse(response, 0, 'The debugger shows a trace replay: leave it (continue to the halt) to change values');
			return;
		}
		try {
			const vars = await this.variablesOf(args.variablesReference);
			const variable = vars.find(v => (v?.name?.() ?? '') === args.name);
			if (variable && typeof variable.setValue === 'function') {
				const value = await variable.setValue(args.value);
				response.body = { value: String(value ?? (await variable.displayValue?.()) ?? '') };
				this.sendResponse(response);
				return;
			}
			if (variable?.__aurixExpr && variable?.__aurixScope) {
				response.body = { value: await this.assignExpression(variable.__aurixScope, variable.__aurixExpr, args.value) };
				this.sendResponse(response);
				return;
			}
			this.sendErrorResponse(response, 0, `'${args.name}' cannot be modified`);
		} catch (e) {
			this.sendErrorResponse(response, 0, 'Could not set {name}: {message}', { name: args.name, message: AurixTCFDebugSession.formatError(e) });
		}
	}

	protected override async setExpressionRequestAsync(response: DebugProtocol.SetExpressionResponse, args: DebugProtocol.SetExpressionArguments): Promise<void> {
		try {
			let scope: string | undefined;
			// A watch expression with a format suffix (`counter,x`) is set without it and answers in its format.
			const suffix = splitFormatSuffix(args.expression);
			// `expr@N` (Live Watch): evaluated on core N; `expr@hsm` on the HSM, `expr@scr` on the SCR.
			const { expression, core } = splitLiveWatchCore(suffix.expression);
			if (core !== undefined) {
				scope = await this.contextIdOfCoreRef(core);
				if (!scope) {
					this.sendErrorResponse(response, 0, 'No {core} for {expression}', { core: typeof core === 'number' ? `core ${core}` : core.toUpperCase(), expression: args.expression });
					return;
				}
				response.body = { value: await this.assignExpression(scope, expression, args.value, suffix.format) };
				this.sendResponse(response);
				return;
			}
			if (typeof args.frameId === 'number') {
				scope = this.getStackFrameDetails(this.getLocalScopeVariableReference(args.frameId))[1];
			} else {
				scope = (await this.pickAnySuspendedContextId()) ?? (await this.pickContextIdForRunningWatch());
			}
			if (!scope) {
				this.sendErrorResponse(response, 0, 'No context to evaluate {expression} in', { expression: args.expression });
				return;
			}
			response.body = { value: await this.assignExpression(scope, suffix.expression.trim(), args.value, suffix.format) };
			this.sendResponse(response);
		} catch (e) {
			this.sendErrorResponse(response, 0, 'Could not set {expression}: {message}', { expression: args.expression, message: AurixTCFDebugSession.formatError(e) });
		}
	}

	/**
	 * Assigns a value typed in the UI to a C expression (Expressions.assign) and returns the new
	 * display value. `scope` is a stack frame or core context.
	 */
	private async assignExpression(scope: string, expression: string, valueText: string, format?: NumberFormat): Promise<string> {
		const exprId = await this.tcfClient.sendCommand(new CreateExpressionsCommand(scope, null, expression));
		const exprCtx = await this.tcfClient.sendCommand(new GetContextExpressionsCommand(exprId));
		if (!exprCtx?.CanAssign || !exprCtx.Type || exprCtx.Size === undefined) {
			throw new Error(`'${expression}' is not assignable`);
		}
		const type = await this.tcfClient.sendCommand(new GetContextSymbolsCommand(exprCtx.Type));
		const enumerators = async () => {
			const ids = (await this.tcfClient.sendCommand(new GetChildrenSymbolsCommand(type.ID))) || [];
			const out: Array<{ name: string; value: Buffer }> = [];
			for (const id of ids) {
				const c = await this.tcfClient.sendCommand(new GetContextSymbolsCommand(id));
				if (c.Name && c.Value) {
					out.push({ name: c.Name, value: Buffer.from(c.Value, 'base64') });
				}
			}
			return out;
		};
		const data = await encodeVariableValue(valueText, type, exprCtx.Size, enumerators);
		await this.tcfClient.sendCommand(new AssignExpressionsCommand(exprId, data));
		const core = scope.replace(/\.F\d+$/, '');
		const v = await this.tcfClient.getExpressionIDVariable(core, scope, exprId, expression);
		if (v) {
			v.format = format;
		}
		return (await v?.displayValue?.()) ?? valueText;
	}

	protected override async evaluateRequestAsync(response: DebugProtocol.EvaluateResponse, args: DebugProtocol.EvaluateArguments): Promise<void> {
		if (this.startupDiagnosticsEnabled) {
			if (typeof args.frameId === 'number') {
				const resolved = this.tryResolveFrame(args.frameId);
				this.tcfLogger.log(
					`[dap] EvaluateRequest frameId=${args.frameId} threadId=${String(resolved.threadId ?? '')} ctx=${String(resolved.ctx ?? '')} expr=${String(args.expression ?? '')}`
				);
				this.maybeRefocusToBreakpointThread('EvaluateRequest', resolved);
			} else {
				this.tcfLogger.log(`[dap] EvaluateRequest frameId=(none) expr=${String(args.expression ?? '')}`);
			}
		}
		try {
			if (typeof args.expression !== 'string' || args.expression.trim() === '') {
				response.body = { result: '', variablesReference: 0 };
				this.sendResponse(response);
				return;
			}

			const expressionText = args.expression.trim();

			// "monitor <cmd>" in the debug console: run a Tcl command on the debug server.
			const monitor = /^(?:monitor|mon)\s+([\s\S]+)$/i.exec(expressionText);
			if (args.context === 'repl' && monitor) {
				if (!this.tcfClient.supportedServices?.includes(TCL_SERVICE)) {
					this.sendErrorResponse(response, 0, 'The debug server has no Tcl console (monitor commands)');
					return;
				}
				try {
					const out = await this.tcfClient.sendCommand(new TclEvalCommand(monitor[1]));
					response.body = { result: out, variablesReference: 0 };
					this.sendResponse(response);
				} catch (e) {
					this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
				}
				return;
			}

			const isWatchRequest = args.context === 'watch';
			// `counter,x`: the value in hex (`,d` decimal, `,b` binary). Hovers show decimal and hex.
			const suffix = splitFormatSuffix(expressionText);
			const valueFormat: NumberFormat | undefined = suffix.format ?? (args.context === 'hover' ? 'both' : undefined);

			// Watch expressions are evaluated on a stopped core only; while the target runs they keep the
			// value from the last stop. Values of a running target are the Live Watch view's job.
			let ctx: string | undefined;
			let stack: string | undefined;
			let parentRef: number | undefined;
			let createParentContext: string | undefined;
			if (typeof args.frameId === 'number') {
				parentRef = this.getLocalScopeVariableReference(args.frameId);
				[ctx, stack] = this.getStackFrameDetails(parentRef);
				createParentContext = stack;
			} else {
				// Watch / REPL sometimes evaluate without a frameId.
				parentRef = 0;
				ctx = await this.pickAnySuspendedContextId();
				if (ctx) {
					const stacks = (await this.tcfClient.sendCommand(new GetChildrenStackTraceCommand(ctx))) || [];
					stack = stacks.length > 0 ? stacks[stacks.length - 1] : undefined;
					createParentContext = stack;
				}
			}

			if (!ctx || !createParentContext) {
				if (this.tryRespondWithCachedWatchValue(response, expressionText, isWatchRequest)) {
					return;
				}
				response.body = { result: '', variablesReference: 0 };
				this.sendResponse(response);
				return;
			}

			// AURIX agent: createInScope can hang; prefer standard Expressions.create.
			const exprId = await this.tcfClient.sendCommand(new CreateExpressionsCommand(createParentContext, null, suffix.expression));
			const v = await this.tcfClient.getExpressionIDVariable(ctx, stack ?? createParentContext, exprId, suffix.expression);

			if (!v) {
				if (this.tryRespondWithCachedWatchValue(response, expressionText, isWatchRequest)) {
					return;
				}
				response.body = { result: '', variablesReference: 0 };
				this.sendResponse(response);
				return;
			}
			v.format = valueFormat;
			AurixTCFDebugSession.annotateVariable(v, suffix.expression, createParentContext);

			let variablesReference = 0;
			try {
				const children = await v.getChildren?.();
				if (children && children.length > 0) {
					AurixTCFDebugSession.annotateChildren(v, children);
					variablesReference = parentRef ? this.createSubVariableReference(parentRef, children) : 0;
				}
			} catch {
				// ignore child errors
			}

			response.body = {
				result: (await v.displayValue?.()) ?? '',
				variablesReference,
			};
			if (isWatchRequest) {
				this.watchExpressionStates.set(expressionText, { result: response.body.result, variable: v });
				this.invalidateLiveWatchContext();
			}
			this.sendResponse(response);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			const isStaleRef = msg.startsWith('Unknown stack frame') || msg.startsWith('Unknown object reference');
			const isExecutionRunning = (() => {
				const maybe = e as any;
				if (Array.isArray(maybe)) {
					return maybe.some((x) => (x as any)?.Code === 14 || String((x as any)?.Format ?? '').includes('Execution context is running'));
				}
				return maybe?.Code === 14 || String(maybe?.Format ?? '').includes('Execution context is running');
			})();

			// VS Code may ask for evaluation during stepping/reset/continue and may reuse old frameIds.
			// Treat these as benign UI refresh artifacts.
			if (isStaleRef || isExecutionRunning) {
				if (this.startupDiagnosticsEnabled) {
					this.tcfLogger.log(`[dap] EvaluateRequest suppressed: ${msg}`);
				}
				if (typeof args.expression === 'string' && this.tryRespondWithCachedWatchValue(response, args.expression.trim(), args.context === 'watch')) {
					return;
				}
				response.body = { result: '', variablesReference: 0 };
				this.sendResponse(response);
				return;
			}

			this.sendErrorResponse(response, 0, 'Evaluate error {message}', { message: msg });
		}
	}

	private async pickAnySuspendedContextId(): Promise<string | undefined> {
		const known = Array.from(this.suspendedContextIds.values());
		if (known.length > 0) {
			return known[0];
		}
		try {
			const infos = await this.tcfClient.getThreads();
			const suspended = infos.find(t => Boolean(t.state?.suspended));
			return suspended?.info.ID;
		} catch {
			return undefined;
		}
	}

	private tryRespondWithCachedWatchValue(response: DebugProtocol.EvaluateResponse, expressionText: string, isWatchRequest: boolean): boolean {
		if (!isWatchRequest) {
			return false;
		}
		const cached = this.watchExpressionStates.get(expressionText);
		if (!cached) {
			return false;
		}
		response.body = { result: cached.result, variablesReference: 0 };
		this.sendResponse(response);
		return true;
	}

	private async pickContextIdForRunningWatch(): Promise<string | undefined> {
		const infos = await this.tcfClient.getThreads();
		const running = infos.filter(t => !t.state?.suspended);
		if (running.length === 0) {
			return undefined;
		}
		if (this.launchCore !== undefined) {
			const idRe = new RegExp(`(?:^|\\.)C${this.launchCore}(?:$|\\b)`, 'i');
			const nameRe = new RegExp(`\\bcore\\s*${this.launchCore}\\b|\\bC${this.launchCore}\\b`, 'i');
			const preferred = running.find(t => idRe.test(t.info.ID) || (t.info.Name ? nameRe.test(t.info.Name) : false));
			if (preferred) {
				return preferred.info.ID;
			}
		}
		return running[0].info.ID;
	}

	private invalidateLiveWatchContext(): void {
		this.liveWatchContextId = undefined;
	}

	/** The context of TriCore core `core` (`S0.D0.C<core>`), for an expression `expr@N`. */
	private async contextIdOfCore(core: number): Promise<string | undefined> {
		const cached = this.coreContextIds.get(core);
		if (cached) {
			return cached;
		}
		const id = (await this.tcfClient.getThreads()).map(t => t.info.ID).find(id => new RegExp(`\\.C${core}$`).test(id));
		if (id) {
			this.coreContextIds.set(core, id);
		}
		return id;
	}

	/** The context of a breakpoint's core: `@N` as for an expression, `@hsm` the HSM's, `@scr` the SCR's. */
	private async contextIdOfCoreRef(core: CoreRef): Promise<string | undefined> {
		if (typeof core === 'number') {
			return this.contextIdOfCore(core);
		}
		// The HSM is the Arm core among the cores, the SCR the XC800 one; their numbers differ
		// between devices.
		const machine = AurixTCFDebugSession.machineOfNamedCore(core);
		const found = (await this.tcfClient.getThreads()).find(
			t => /^S\d+\.D\d+\.C\d+$/.test(t.info.ID) && AurixTCFDebugSession.contextMachine(t.info) === machine,
		);
		return found?.info.ID;
	}

	/** The architecture of a core written by name: the HSM is the Arm core, the SCR the XC800 one. */
	private static machineOfNamedCore(core: 'hsm' | 'scr'): number {
		return core === 'hsm' ? arch.MACHINE_ARM : AurixTCFDebugSession.MACHINE_XC800;
	}

	/** The name a core is written with (`hsm`, `scr`), if it is written by name rather than number. */
	private static namedCoreOfMachine(machine: number | undefined): 'hsm' | 'scr' | undefined {
		return machine === arch.MACHINE_ARM ? 'hsm' : machine === AurixTCFDebugSession.MACHINE_XC800 ? 'scr' : undefined;
	}

	/**
	 * Context for Live Watch evaluation: a running core (preferably the launch core), else a suspended
	 * one. Cached until a core suspends or resumes, so a refresh does not walk the context tree.
	 */
	private async pickLiveWatchContextId(): Promise<string | undefined> {
		// The core focused in the Call Stack, as for the Watch view: it decides which copy of a
		// variable in core-local memory is shown.
		// Only a TriCore core: the HSM, the MCS channels and the SCR have other symbols.
		if (this.focusedCoreContext && this.contextMachines.get(this.focusedCoreContext) === arch.MACHINE_TRICORE) {
			return this.focusedCoreContext;
		}
		if (this.liveWatchContextId) {
			return this.liveWatchContextId;
		}
		const ctx = (await this.pickContextIdForRunningWatch())
			?? (Date.now() < this.liveWatchSuspendFallbackBlockedUntilMs ? undefined : await this.pickAnySuspendedContextId());
		this.liveWatchContextId = ctx;
		return ctx;
	}

	protected override async continueRequestAsync(response: DebugProtocol.ContinueResponse, args: DebugProtocol.ContinueArguments): Promise<void> {
		if (this.inTraceReplay(args.threadId)) {
			return this.traceReplayMove(response, args.threadId, 'continue');
		}
		await this.leaveTraceReplay();
		const contextId = this.threadIdToContext.get(args.threadId);
		await this.tcfClient.continue(contextId);
		this.sendResponse(response);
	}

	// ---- trace replay -------------------------------------------------------------------------
	// A program trace that ended at the halt can be replayed: Step Back / Reverse Continue move a
	// trace cursor instead of the PC, and while it is away from the halt the server answers the
	// core's stack, registers and locals with the values rebuilt for that point. Step, Step Into,
	// Step Out and Continue then move forward; past the last instruction the core is shown live.

	private traceReplay: { threadId: number; ctx?: string } | undefined;

	private inTraceReplay(threadId: number): boolean {
		return this.traceReplay !== undefined && (this.traceReplay.threadId === threadId || this.threadIdToContext.get(threadId) === this.traceReplay.ctx);
	}

	private threadOfContext(ctx: string | undefined): number | undefined {
		if (!ctx) {
			return undefined;
		}
		for (const [id, c] of this.threadIdToContext) {
			if (c === ctx) {
				return id;
			}
		}
		return undefined;
	}

	/** Shows the replay position (or the live core) the server answered with. */
	private traceReplayShow(r: any, threadHint?: number): void {
		const ctx = typeof r?.Ctx === 'string' && r.Ctx ? r.Ctx : this.traceReplay?.ctx;
		const threadId = this.threadOfContext(ctx) ?? threadHint ?? this.traceReplay?.threadId;
		this.traceReplay = r?.Replay && threadId !== undefined ? { threadId, ctx } : undefined;
		this.sendEvent(new Event('aurix/traceReplay', { active: Boolean(r?.Replay), at: r?.At, total: r?.Total, t: r?.T, endNs: r?.EndNs, haltFile: r?.HaltFile, haltLine: r?.HaltLine }));
		if (threadId !== undefined) {
			const ev = new StoppedEvent('step', threadId);
			const body = ev.body as DebugProtocol.StoppedEvent['body'];
			body.description = r?.Replay ? `Trace replay ${Number(r.At) + 1}/${r.Total}` : 'At the halt';
			body.preserveFocusHint = false;
			this.vscodeStops.stopped(threadId, false);
			this.sendEvent(ev);
		}
	}

	private async traceReplayMove(response: DebugProtocol.Response, threadId: number, kind: string): Promise<void> {
		try {
			const r = await this.tcfClient.sendCommand(new TraceCommand('replayMove', { Kind: kind }));
			this.sendResponse(response);
			this.traceReplayShow(r, threadId);
		} catch (e) {
			this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
		}
	}

	/** Ends a replay before the target really runs. */
	private async leaveTraceReplay(): Promise<void> {
		if (!this.traceReplay) {
			return;
		}
		this.traceReplay = undefined;
		this.sendEvent(new Event('aurix/traceReplay', { active: false }));
		try {
			await this.tcfClient.sendCommand(new TraceCommand('replay', { Off: true }));
		} catch {
			// The server ends it anyway when the core runs.
		}
	}

	protected override async stepBackRequestAsync(response: DebugProtocol.StepBackResponse, args: DebugProtocol.StepBackArguments): Promise<void> {
		const insn = this.instructionSteppingEnabled || args.granularity === 'instruction';
		if (this.reverseOn) {
			return this.reverseMove(response, 'back', { Granularity: insn ? 'instruction' : 'line' });
		}
		this.replayHint();
		return this.traceReplayMove(response, args.threadId, insn ? 'stepInsnBack' : 'stepBack');
	}

	protected override async reverseContinueRequestAsync(response: DebugProtocol.ReverseContinueResponse, args: DebugProtocol.ReverseContinueArguments): Promise<void> {
		if (this.reverseOn) {
			return this.reverseMove(response, 'continue');
		}
		this.replayHint();
		return this.traceReplayMove(response, args.threadId, 'reverseContinue');
	}

	protected override async nextRequestAsync(response: DebugProtocol.NextResponse, args: DebugProtocol.NextArguments): Promise<void> {
		if (this.inTraceReplay(args.threadId)) {
			return this.traceReplayMove(response, args.threadId, this.instructionSteppingEnabled || args.granularity === 'instruction' ? 'stepInsn' : 'step');
		}
		await this.leaveTraceReplay();
		const contextId = this.threadIdToContext.get(args.threadId);
		this.pendingStepThreads.add(args.threadId);
		if (this.instructionSteppingEnabled) {
			await this.tcfClient.nextInstruction(contextId);
		} else {
			await this.tcfClient.next(contextId);
		}
		this.sendResponse(response);
	}

	/** Resolves "0x80001234", "2147487796", "symbol" or "symbol+0x10" to an address in the program code. */
	private async resolveDisassemblyTarget(ctx: string, text: string): Promise<{ address: number; label: string }> {
		const parseNumber = (s: string): number | undefined => {
			const t = s.trim().replace(/[uU]?[lL]*$/, '');
			if (/^0x[0-9a-f]+$/i.test(t)) {
				return Number.parseInt(t.substring(2), 16);
			}
			return /^[0-9]+$/.test(t) ? Number.parseInt(t, 10) : undefined;
		};
		const input = text.trim();
		if (input === '') {
			throw new Error('no address or symbol given');
		}

		let address = parseNumber(input);
		let label: string | undefined;
		// An MCS channel or the SCR has a code space of its own, which the (TriCore) ELF does not describe.
		const machine = this.contextMachines.get(ctx);
		const geometry = arch.isaGeometry(arch.isaOfMachine(machine));
		const ownCodeSpace = geometry.codeEnd !== undefined;
		if (address === undefined) {
			const m = /^&?\s*([A-Za-z_$.][\w$.]*)\s*(?:([+-])\s*(\S+))?$/.exec(input);
			const offset = m?.[3] !== undefined ? parseNumber(m[3]) : 0;
			if (!m || offset === undefined) {
				throw new Error(`"${input}" is neither an address nor a symbol`);
			}
			let base = ownCodeSpace ? undefined : this.getElfFunctionSymbols().find(s => s.name === m[1])?.address;
			const ids = base === undefined
				? await this.tcfClient.sendCommand(new FindByNameSymbolsCommand(ctx, 0, m[1])).catch(() => [] as string[])
				: [];
			for (const id of ids) {
				const sym = await this.tcfClient.sendCommand(new GetContextSymbolsCommand(id)).catch(() => undefined);
				if (typeof sym?.Address === 'number') {
					base = sym.Address;
					break;
				}
			}
			if (base === undefined) {
				throw new Error(`symbol "${m[1]}" not found`);
			}
			address = m[2] === '-' ? base - offset : base + offset;
			label = offset ? `${m[1]}${m[2]}0x${offset.toString(16)}` : m[1];
		}

		// TriCore instructions start on even addresses, XC800 (SCR) ones on any.
		address = arch.alignInstructionAddress(address, geometry);
		if (ownCodeSpace) {
			if (!arch.inCodeSpace(address, geometry)) {
				throw new Error(`0x${address.toString(16)} is not in the code space of the core (0x0..0x${(geometry.codeEnd! - 1).toString(16)})`);
			}
		} else if (this.execRanges.length > 0 && !this.findExecutableRangeForAddress(address, machine === arch.MACHINE_TRICORE)) {
			throw new Error(`0x${address.toString(16)} is not in an executable section of the program`);
		}
		label ??= await this.symbolLabelForAddress(ctx, address);
		return { address, label: `0x${address.toString(16)}${label ? ` <${label}>` : ''}` };
	}

	private async symbolLabelForAddress(ctx: string, address: number): Promise<string | undefined> {
		try {
			const id = await this.tcfClient.sendCommand(new FindByAddrSymbolsCommand(ctx, address));
			const sym = await this.tcfClient.sendCommand(new GetContextSymbolsCommand(id));
			if (!sym?.Name) {
				return undefined;
			}
			const offset = typeof sym.Address === 'number' ? address - sym.Address : 0;
			return offset > 0 ? `${sym.Name}+0x${offset.toString(16)}` : sym.Name;
		} catch {
			return undefined;
		}
	}

	/** TriCore: the cached address of a non-cached one (segment 0xA is 0x8, 0xB is 0x9), else the address. */
	private static cachedAlias(addr: number): number {
		const segment = addr >>> 28;
		return segment === 0xa || segment === 0xb ? addr - 0x20000000 : addr;
	}

	/**
	 * The executable ELF range containing `addr`. With `tricore`, an address in the non-cached
	 * segments (e.g. the reset vector 0xA0000000) is found in the cached range of the ELF, which
	 * is returned moved to the address's segment.
	 */
	private findExecutableRangeForAddress(addr: number, tricore = false): { start: number; end: number } | undefined {
		const find = (a: number) => this.execRanges.find(r => a >= r.start && a < r.end);
		const range = find(addr);
		const cached = tricore ? AurixTCFDebugSession.cachedAlias(addr) : addr;
		if (range || cached === addr) {
			return range;
		}
		const alias = find(cached);
		return alias && { start: alias.start + (addr - cached), end: alias.end + (addr - cached) };
	}

	private getElfSymbols(): { functions: ElfSymbol[]; variables: ElfSymbol[] } {
		if (!this.elfSymbols) {
			const all: { functions: ElfSymbol[]; variables: ElfSymbol[] } = { functions: [], variables: [] };
			for (const elf of this.elfPaths()) {
				try {
					const s = this.loadSymbolsFromElf(elf);
					all.functions.push(...s.functions);
					all.variables.push(...s.variables);
				} catch (e) {
					this.tcfLogger.error(`Failed to read ELF symbols of ${elf}: ${String(e)}`);
				}
			}
			this.elfSymbols = all;
		}
		return this.elfSymbols;
	}

	/** The symbol files. */
	private elfPaths(): string[] {
		const paths = this.symbolFilePaths.filter((p): p is string => typeof p === 'string' && p.trim() !== '');
		return [...new Set(paths)];
	}

	private getElfFunctionSymbols(): ElfSymbol[] {
		return this.getElfSymbols().functions;
	}

	/**
	 * Reads the function (STT_FUNC) and variable (STT_OBJECT) symbols from the ELF .symtab, sorted by
	 * name. C++ variables get their qualified name (`ns::Class::member`).
	 */
	private loadSymbolsFromElf(elfPath: string): { functions: ElfSymbol[]; variables: ElfSymbol[] } {
		const buf = fs.readFileSync(elfPath);
		if (buf.length < 0x40 || !(buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46)) {
			throw new Error('Not an ELF file');
		}
		const is32 = buf[4] === 1;
		const little = buf[5] === 1;
		const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
		const readU16 = (off: number) => view.getUint16(off, little);
		const readU32 = (off: number) => view.getUint32(off, little);
		const readAddr = (off: number) => (is32 ? readU32(off) : Number(view.getBigUint64(off, little)));

		const shoff = readAddr(is32 ? 32 : 40);
		const shentsize = readU16(is32 ? 46 : 58);
		const shnum = readU16(is32 ? 48 : 60);
		const section = (i: number) => {
			const off = shoff + i * shentsize;
			return {
				type: readU32(off + 4),
				offset: readAddr(is32 ? off + 16 : off + 24),
				size: readAddr(is32 ? off + 20 : off + 32),
				link: readU32(is32 ? off + 24 : off + 40),
				entsize: readAddr(is32 ? off + 36 : off + 56),
			};
		};

		const functions = new Map<string, ElfSymbol>();
		const variables = new Map<string, ElfSymbol>();
		for (let i = 0; i < shnum && shoff + (i + 1) * shentsize <= buf.length; i++) {
			const symtab = section(i);
			if (symtab.type !== 2 /* SHT_SYMTAB */ || symtab.entsize <= 0 || symtab.link >= shnum) {
				continue;
			}
			const strtab = section(symtab.link);
			const count = Math.floor(Math.min(symtab.size, buf.length - symtab.offset) / symtab.entsize);
			for (let n = 0; n < count; n++) {
				const off = symtab.offset + n * symtab.entsize;
				const nameOff = readU32(off);
				const info = is32 ? buf[off + 12] : buf[off + 4];
				const value = is32 ? readU32(off + 4) : Number(view.getBigUint64(off + 8, little));
				const size = is32 ? readU32(off + 8) : Number(view.getBigUint64(off + 16, little));
				const type = info & 0xf;
				const target = type === 2 /* STT_FUNC */ ? functions : type === 1 /* STT_OBJECT */ ? variables : undefined;
				if (!target || nameOff === 0 || value === 0) {
					continue;
				}
				const start = strtab.offset + nameOff;
				const end = buf.indexOf(0, start);
				const rawName = buf.toString('utf8', start, end < 0 ? buf.length : end);
				if (rawName && !target.has(rawName)) {
					const sym = splitElfSymbolName(rawName);
					if (target === variables) {
						// C++: the qualified name an expression takes, not the mangled one.
						const name = cppVariableName(sym.name);
						if (name === undefined) {
							continue;
						}
						sym.name = name;
					}
					target.set(rawName, { ...sym, address: value, size });
				}
			}
		}
		const sorted = (m: Map<string, ElfSymbol>) => Array.from(m.values()).sort((a, b) => a.name.localeCompare(b.name));
		return { functions: sorted(functions), variables: sorted(variables) };
	}

	private loadExecutableRangesFromElf(elfPath: string): Array<{ start: number; end: number }> {
		const buf = fs.readFileSync(elfPath);
		if (buf.length < 0x40) {
			throw new Error('ELF file too small');
		}
		if (!(buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46)) {
			throw new Error('Not an ELF file');
		}
		const eiClass = buf[4]; // 1=32-bit, 2=64-bit
		const eiData = buf[5]; // 1=little, 2=big
		const little = eiData === 1;
		const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

		const readU16 = (off: number) => view.getUint16(off, little);
		const readU32 = (off: number) => view.getUint32(off, little);
		const readU64 = (off: number) => Number(view.getBigUint64(off, little));

		let phoff = 0;
		let phentsize = 0;
		let phnum = 0;
		if (eiClass === 1) {
			// ELF32
			phoff = readU32(28);
			phentsize = readU16(42);
			phnum = readU16(44);
		} else if (eiClass === 2) {
			// ELF64
			phoff = readU64(32);
			phentsize = readU16(54);
			phnum = readU16(56);
		} else {
			throw new Error(`Unknown ELF class: ${eiClass}`);
		}

		if (phoff <= 0 || phentsize <= 0 || phnum <= 0) {
			return [];
		}

		const ranges: Array<{ start: number; end: number }> = [];
		for (let i = 0; i < phnum; i++) {
			const off = phoff + i * phentsize;
			if (off + phentsize > buf.length) {
				break;
			}
			let pType = 0;
			let pFlags = 0;
			let pVaddr = 0;
			let pMemsz = 0;
			if (eiClass === 1) {
				pType = readU32(off + 0);
				pFlags = readU32(off + 24);
				pVaddr = readU32(off + 8);
				pMemsz = readU32(off + 20);
			} else {
				pType = readU32(off + 0);
				pFlags = readU32(off + 4);
				pVaddr = readU64(off + 16);
				pMemsz = readU64(off + 40);
			}
			// PT_LOAD = 1, PF_X = 0x1
			if (pType === 1 && (pFlags & 0x1) !== 0 && pMemsz > 0) {
				const start = pVaddr;
				const end = pVaddr + pMemsz;
				if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
					ranges.push({ start, end });
				}
			}
		}

		// Merge overlapping/adjacent ranges.
		ranges.sort((a, b) => a.start - b.start);
		const merged: Array<{ start: number; end: number }> = [];
		for (const r of ranges) {
			const last = merged[merged.length - 1];
			if (!last) {
				merged.push({ ...r });
				continue;
			}
			if (r.start <= last.end) {
				last.end = Math.max(last.end, r.end);
			} else {
				merged.push({ ...r });
			}
		}
		return merged;
	}

	protected override async stepInRequestAsync(response: DebugProtocol.StepInResponse, args: DebugProtocol.StepInArguments): Promise<void> {
		if (this.inTraceReplay(args.threadId)) {
			return this.traceReplayMove(response, args.threadId, this.instructionSteppingEnabled || args.granularity === 'instruction' ? 'stepInsn' : 'stepIn');
		}
		await this.leaveTraceReplay();
		const contextId = this.threadIdToContext.get(args.threadId);
		this.pendingStepThreads.add(args.threadId);
		if (this.instructionSteppingEnabled) {
			await this.tcfClient.nextInstruction(contextId);
		} else {
			await this.tcfClient.stepIn(contextId);
		}
		this.sendResponse(response);
	}

	protected override async stepOutRequestAsync(response: DebugProtocol.StepOutResponse, args: DebugProtocol.StepOutArguments): Promise<void> {
		if (this.inTraceReplay(args.threadId)) {
			return this.traceReplayMove(response, args.threadId, 'stepOut');
		}
		await this.leaveTraceReplay();
		const contextId = this.threadIdToContext.get(args.threadId);
		this.pendingStepThreads.add(args.threadId);
		// No instruction-level "step out" in TCF; keep semantic step-out.
		await this.tcfClient.stepOut(contextId);
		this.sendResponse(response);
	}

	protected override async pauseRequestAsync(response: DebugProtocol.PauseResponse, args: DebugProtocol.PauseArguments): Promise<void> {
		// Pause always stops the whole multi-core system, but only one core gets the focus (and its
		// source opened):
		//  - pause button of a core in the Call Stack view: that core;
		//  - toolbar pause button (VS Code sends the focused thread): the launch core (core 0).
		const requested = this.threadIdToContext.get(args.threadId);

		// A GTM MCS channel or the SCR is not part of the TL1 group: pausing it stops that core
		// alone, and pausing anything else must leave it running.
		if (requested && !this.stopsAllCores(requested)) {
			// No stopped event from here: a channel inside a WURM/ARU wait only halts once the wait
			// ends, so its location is not final yet. The suspend event that follows reports the
			// stop, and takes the focus because this pause asked for it.
			this.focusLog(`pauseRequest threadId=${args.threadId} ctx=${requested}: channel-local pause`);
			this.cancelPendingPauseStoppedTimers('pauseRequest');
			this.pendingFocusContext = requested;
			try {
				await this.tcfClient.pause(requested);
			} catch (e) {
				this.pendingFocusContext = undefined;
				this.tcfLogger.error(`pause ${requested} failed: ${String(e)}`);
			}
			this.sendResponse(response);
			return;
		}

		const fromToolbar = this.activeThreadId === undefined || args.threadId === this.activeThreadId;
		const focusCtx = fromToolbar ? (await this.pickContextIdForCore(this.launchCore ?? 0)) ?? requested : requested;
		this.focusLog(`pauseRequest threadId=${args.threadId} active=${String(this.activeThreadId)} toolbar=${fromToolbar} focus=${String(focusCtx)}`);
		this.cancelPendingPauseStoppedTimers('pauseRequest');
		this.userPauseUntilMs = Number.POSITIVE_INFINITY;
		try {
			await this.pauseAllCoresBestEffort('pauseRequestAsync');
			// The focus core may be reported suspended a moment later than the pause returns; without
			// it no stopped event would take the focus (the other cores' events preserve it).
			if (focusCtx) {
				for (let i = 0; i < 10; i++) {
					const infos = await this.tcfClient.getThreads();
					if (infos.some(t => t.info.ID === focusCtx && Boolean(t.state?.suspended))) {
						break;
					}
					await new Promise(resolve => setTimeout(resolve, 50));
				}
			}
			await this.emitStoppedForAllSuspendedAtStartup(focusCtx, { targetReason: StoppedEventReason.pause, otherReason: StoppedEventReason.pause });
			// VS Code cannot always open the frame's source itself (mapped paths); open it like a
			// breakpoint stop does, for the focus core only.
			if (focusCtx) {
				void this.emitSourceLocation(focusCtx);
			}
		} finally {
			// Late suspend events of the other cores must not take the focus either.
			this.userPauseUntilMs = Date.now() + 500;
		}
		this.sendResponse(response);
	}

	private isLaunchCoreContext(contextId: string): boolean {
		const m = /(?:^|\.)C(\d+)/.exec(contextId);
		return m !== null && Number(m[1]) === (this.launchCore ?? 0);
	}

	protected override async setBreakPointsRequestAsync(response: DebugProtocol.SetBreakpointsResponse, args: DebugProtocol.SetBreakpointsArguments): Promise<void> {
		// Breakpoint flow (VS Code -> DAP - > TCF):
		// 1) VS Code sends SetBreakpointsRequest with file + lines.
		// 2) Update local state (add/remove as needed) and assign IDs.
		// 3) If already configured, sync all breakpoints to TCF agent.
		// 4) Respond to VS Code with the actual breakpoint states so UI updates.
		// Lines of breakpoints of other clients shown in VS Code stay theirs (no second breakpoint).
		const file = args.source.path || '';
		const requested = (args.breakpoints || []).map(b => b.line);
		const external = this.externalSourceLines(file);
		const lines = requested.filter(l => !external.has(l));
		const tuples = this.breakpointsManager.updateFile(file, lines);

		const byLine = new Map(tuples.map(t => [t.line, t]));
		// The condition holds a task filter (`task == NAME`, applied when the breakpoint hits) and
		// cores (`@N`, which decide where it is planted), so it is read before the sync.
		this.noteConditions(
			(args.breakpoints || []).map(b => byLine.get(b.line)?.id),
			(args.breakpoints || []).map(b => b.condition),
		);
		if (this.breakpointsManager.configured) {
			await this.syncAllBreakpoints();
		}

		const bps = requested.map(line => {
			const ext = external.get(line);
			const t = byLine.get(line);
			const bp = new Breakpoint(ext !== undefined || (t?.verified ?? false), line);
			const id = ext?.id ?? t?.id;
			if (id !== undefined) {
				(bp as any).id = id;
			}
			if (ext === undefined && t) {
				(bp as any).message = this.breakpointMessage(t.id);
			}
			return bp;
		});
		response.body = { breakpoints: bps };
		this.sendResponse(response);
	}

	protected override async setInstructionBreakpointsRequestAsync(
		response: DebugProtocol.SetInstructionBreakpointsResponse,
		args: DebugProtocol.SetInstructionBreakpointsArguments
	): Promise<void> {
		const requestAddrs: Array<number | undefined> = [];
		const addrs: number[] = [];

		for (const bp of args.breakpoints || []) {
			const base = this.parseMemoryReference(bp.instructionReference);
			if (base === undefined) {
				requestAddrs.push(undefined);
				continue;
			}
			const offset = typeof bp.offset === 'number' ? bp.offset : 0;
			const addr = base + offset;
			requestAddrs.push(addr);
			addrs.push(addr);
		}

		if (this.startupDiagnosticsEnabled) {
			const refs = requestAddrs.map(addr => (addr === undefined ? 'invalid' : `0x${addr.toString(16)}`));
			this.tcfLogger.log(`[dap] SetInstructionBreakpointsRequest count=${requestAddrs.length} addrs=${refs.join(', ')}`);
		}

		// The disassembly view belongs to one core, and its addresses only make sense there
		// (MCS and SCR program addresses start at 0). Remember which core the breakpoint came from.
		const owner = this.focusedCoreContext
			?? (this.activeThreadId !== undefined ? this.threadIdToContext.get(this.activeThreadId) : undefined);
		const tuples = this.instructionBreakpointsManager.updateAddresses(addrs, () => this.breakpointsManager.allocateId(), owner);

		const byAddr = new Map<number, InstructionBreakpointTuple>();
		for (const t of tuples) {
			byAddr.set(t.address, t);
		}
		// `@N` in the condition overrides the core of the disassembly.
		this.noteConditions(
			requestAddrs.map(a => (a === undefined ? undefined : byAddr.get(a)?.id)),
			(args.breakpoints || []).map(b => b.condition),
		);
		if (this.breakpointsManager.configured) {
			await this.syncAllBreakpoints();
		}

		const bps = requestAddrs.map((addr) => {
			if (addr === undefined) {
				const bp = new Breakpoint(false, 0);
				(bp as any).message = 'Invalid instructionReference';
				return bp;
			}
			const t = byAddr.get(addr);
			const bp = new Breakpoint(t?.verified ?? false, 0);
			if (t) {
				(bp as any).id = t.id;
				(bp as any).message = this.breakpointMessage(t.id);
			}
			(bp as any).instructionReference = `0x${addr.toString(16)}`;
			return bp;
		});

		response.body = { breakpoints: bps };
		this.sendResponse(response);
	}

	protected override async setFunctionBreakPointsRequestAsync(response: DebugProtocol.SetFunctionBreakpointsResponse, args: DebugProtocol.SetFunctionBreakpointsArguments): Promise<void> {
		const names = (args.breakpoints || []).map(b => b.name.trim());
		const external = new Map<string, number>();
		for (const e of this.externalBreakpoints.values()) {
			if (e.shown.kind === 'function') {
				external.set(e.shown.name, e.id);
			}
		}
		const own = new Set(names.filter(n => n !== '' && !external.has(n)));
		for (const n of Array.from(this.functionBreakpoints.keys())) {
			if (!own.has(n)) {
				this.functionBreakpoints.delete(n);
			}
		}
		for (const n of own) {
			if (!this.functionBreakpoints.has(n)) {
				this.functionBreakpoints.set(n, this.breakpointsManager.allocateId());
			}
		}
		// The cores come from the name (`main@1`, as in the Live Watch) or else the condition.
		this.noteConditions(
			names.map(n => (own.has(n) ? this.functionBreakpoints.get(n) : undefined)),
			(args.breakpoints || []).map(b => b.condition),
			names.map(n => splitCoreSuffix(n).cores),
		);
		if (this.breakpointsManager.configured) {
			await this.syncAllBreakpoints();
		}
		response.body = {
			breakpoints: names.map(n => {
				const ext = external.get(n);
				const bp = new Breakpoint(ext !== undefined);
				const id = ext ?? this.functionBreakpoints.get(n);
				if (id !== undefined) {
					(bp as any).id = id;
				}
				if (ext === undefined && id !== undefined) {
					(bp as any).message = this.breakpointMessage(id);
				}
				return bp;
			}),
		};
		this.sendResponse(response);
	}

	/** TCF properties of a function breakpoint: a symbol, an address or `file:line`, plus `@cores`. */
	/* eslint-disable @typescript-eslint/naming-convention */
	private functionBreakpointData(id: number, fullName: string): BreakpointData {
		const name = splitCoreSuffix(fullName).text;
		const fileLine = /^(.+):(\d+)$/.exec(name);
		const where = fileLine
			? { File: this.convertClientPathToDebugger(fileLine[1]), Line: Number(fileLine[2]) }
			: { Location: name };
		return { ID: this.breakpointIdToTcfId(id), Enabled: true, BreakpointType: BreakpointType.Hardware, ...where };
	}
	/* eslint-enable */

	// --- Data breakpoints (watchpoints) -------------------------------------------------------

	/** Data breakpoints as VS Code set them, by access type and `dataId`. */
	private dataBreakpoints = new Map<string, { id: number; target: DataBreakpointTarget; access: DebugProtocol.DataBreakpointAccessType }>();
	/** Whether the server planted a data breakpoint, by breakpoint id. */
	private dataVerified = new Map<number, boolean>();

	protected override async dataBreakpointInfoRequestAsync(response: DebugProtocol.DataBreakpointInfoResponse, args: DebugProtocol.DataBreakpointInfoArguments): Promise<void> {
		const reply = (dataId: string | null, description: string, canPersist = false) => {
			response.body = { dataId, description, accessTypes: ['write', 'read', 'readWrite'], canPersist };
			this.sendResponse(response);
		};
		try {
			// "Add Data Breakpoint at Address": the name is the address.
			const a = args as DebugProtocol.DataBreakpointInfoArguments & { asAddress?: boolean; bytes?: number };
			if (a.asAddress) {
				const addr = this.parseMemoryReference(a.name);
				if (addr === undefined) {
					return reply(null, `'${a.name}' is not an address`);
				}
				const size = a.bytes && a.bytes > 0 ? a.bytes : 4;
				return reply(JSON.stringify({ address: addr, size }), `${size} bytes at 0x${addr.toString(16)}`, true);
			}
			const found = await this.dataBreakpointSource(args);
			if (!found) {
				return reply(null, `'${args.name}' cannot be watched`);
			}
			const target = await this.dataBreakpointTarget(found.scope, found.expression);
			if (!target) {
				return reply(null, `'${found.expression}' is not stored in memory`);
			}
			const where = target.address !== undefined ? ` at 0x${target.address.toString(16)} (a fixed address)` : '';
			return reply(JSON.stringify(target), `${target.expression ?? found.expression} (${target.size} bytes)${where}`, target.expression !== undefined);
		} catch (e) {
			return reply(null, `'${args.name}' cannot be watched: ${AurixTCFDebugSession.formatError(e)}`);
		}
	}

	/** The expression a data breakpoint request means, and the context to evaluate it in. */
	private async dataBreakpointSource(args: DebugProtocol.DataBreakpointInfoArguments): Promise<{ expression: string; scope: string } | undefined> {
		const ref = args.variablesReference;
		if (ref) {
			if (this.isRegisterScopeVariableReference(ref)) {
				return undefined;
			}
			const v = (await this.variablesOf(ref)).find(x => (x?.name?.() ?? '') === args.name);
			if (v?.__aurixExpr && v?.__aurixScope) {
				return { expression: v.__aurixExpr, scope: v.__aurixScope };
			}
			// The Globals scope lists configured expressions, which are global by definition.
			if (this.isGlobalScopeVariableReference(ref)) {
				const [ctx] = this.getStackFrameDetails(ref);
				return { expression: args.name, scope: ctx };
			}
			return undefined;
		}
		// A watch expression: `expr@N` means core N, as in the Live Watch.
		const { expression, core } = splitLiveWatchCore(args.name);
		if (core !== undefined) {
			const scope = await this.contextIdOfCoreRef(core);
			return scope ? { expression: args.name, scope } : undefined;
		}
		const frame = args.frameId !== undefined ? this.tryResolveFrame(args.frameId) : {};
		const scope = frame.stack ?? frame.ctx ?? this.focusedCoreContext ?? (await this.pickContextIdForCore(this.launchCore));
		return scope ? { expression, scope } : undefined;
	}

	/**
	 * What to watch for `expression` evaluated in `scope`: the expression itself when it names
	 * no local variable, so the server resolves it on every core; core-local RAM as the copy of
	 * the scope's core (`expr@N`). Anything a local leads to is watched at its fixed address, on
	 * the scope's core only. `undefined` when the value is not in memory.
	 */
	private async dataBreakpointTarget(scope: string, expression: string): Promise<DataBreakpointTarget | undefined> {
		const here = await this.evaluateLocation(scope, expression);
		if (here.address === undefined || !here.size) {
			return undefined;
		}
		const core = scope.replace(/\.F\d+$/, '');
		if (await this.usesLocals(scope, expression)) {
			return { address: here.address, size: here.size, context: core };
		}
		// The HSM's and the SCR's variables are their own (other symbols, other address spaces):
		// watched by that core only.
		if (AurixTCFDebugSession.namedCoreOfMachine(this.contextMachines.get(core)) !== undefined) {
			return { expression, size: here.size, context: core };
		}
		const { core: writtenCore } = splitLiveWatchCore(expression);
		const coreNum = AurixTCFDebugSession.coreOfContext(core);
		if (writtenCore === undefined && coreNum !== undefined && isCoreLocalAddress(here.address)) {
			return { expression: `${expression}@${coreNum}`, size: here.size };
		}
		return { expression, size: here.size };
	}

	/** Address (when stored in memory) and size of `expression` in `scope`. */
	private async evaluateLocation(scope: string, expression: string): Promise<{ address?: number; size?: number; symbol?: string }> {
		const id = await this.tcfClient.sendCommand(new CreateExpressionsCommand(scope, null, splitLiveWatchCore(expression).expression));
		try {
			const ctx = await this.tcfClient.sendCommand(new GetContextExpressionsCommand(id));
			const ev = await this.tcfClient.sendCommand(new EvaluateExpressionsCommand(id)).catch(e => (e as { result?: { properties?: unknown } })?.result);
			// eslint-disable-next-line @typescript-eslint/naming-convention
			const props = (ev?.properties ?? undefined) as { Address?: number; Symbol?: string } | undefined;
			return { address: props?.Address, size: ctx?.Size, symbol: props?.Symbol };
		} finally {
			await this.tcfClient.sendCommand(new DisposeExpressionsCommand(id)).catch(() => undefined);
		}
	}

	/** Whether any variable `expression` names is a local of the frame `scope`. */
	private async usesLocals(scope: string, expression: string): Promise<boolean> {
		if (/\bLV:/.test(expression)) {
			return true;
		}
		const names = new Set<string>();
		// Identifiers, except member names after `.` or `->`.
		for (const m of splitLiveWatchCore(expression).expression.matchAll(/(\.|->)?\s*([A-Za-z_]\w*)/g)) {
			if (!m[1]) {
				names.add(m[2]);
			}
		}
		for (const name of names) {
			const r = await this.evaluateLocation(scope, name).catch(() => undefined);
			if (r?.symbol && /\bLV:/.test(r.symbol)) {
				return true;
			}
		}
		return false;
	}

	protected override async setDataBreakpointsRequestAsync(response: DebugProtocol.SetDataBreakpointsResponse, args: DebugProtocol.SetDataBreakpointsArguments): Promise<void> {
		const wanted = args.breakpoints ?? [];
		const keys = wanted.map(b => `${b.accessType ?? 'write'}|${b.dataId}`);
		for (const [k, d] of Array.from(this.dataBreakpoints)) {
			if (!keys.includes(k)) {
				this.dataBreakpoints.delete(k);
				this.dataVerified.delete(d.id);
				this.statusMessages.delete(d.id);
			}
		}
		wanted.forEach((b, i) => {
			if (this.dataBreakpoints.has(keys[i])) {
				return;
			}
			const target = AurixTCFDebugSession.parseDataId(b.dataId);
			if (target) {
				this.dataBreakpoints.set(keys[i], { id: this.breakpointsManager.allocateId(), target, access: b.accessType ?? 'write' });
			}
		});
		this.noteConditions(keys.map(k => this.dataBreakpoints.get(k)?.id), wanted.map(b => b.condition));
		if (this.breakpointsManager.configured) {
			await this.syncAllBreakpoints();
		}
		const bps: DebugProtocol.Breakpoint[] = [];
		for (const k of keys) {
			const d = this.dataBreakpoints.get(k);
			if (!d) {
				bps.push({ verified: false, message: 'Not a data breakpoint of this debugger' });
				continue;
			}
			if (this.breakpointsManager.configured) {
				await this.refreshDataBreakpointStatus(d.id);
			}
			bps.push({ id: d.id, verified: this.dataVerified.get(d.id) ?? false, message: this.breakpointMessage(d.id) });
		}
		response.body = { breakpoints: bps };
		this.sendResponse(response);
	}

	private static parseDataId(dataId: string): DataBreakpointTarget | undefined {
		try {
			const t = JSON.parse(dataId) as DataBreakpointTarget;
			const ok = typeof t.size === 'number' && t.size > 0 && (typeof t.expression === 'string' || typeof t.address === 'number');
			return ok ? t : undefined;
		} catch {
			return undefined;
		}
	}

	/** TCF properties of a data breakpoint. */
	/* eslint-disable @typescript-eslint/naming-convention */
	private dataBreakpointData(d: { id: number; target: DataBreakpointTarget; access: DebugProtocol.DataBreakpointAccessType }): BreakpointData {
		const t = d.target;
		const access = d.access === 'read' ? ACCESS_READ : d.access === 'readWrite' ? ACCESS_READ | ACCESS_WRITE : ACCESS_WRITE;
		return {
			ID: this.breakpointIdToTcfId(d.id),
			Enabled: true,
			BreakpointType: BreakpointType.Hardware,
			AccessMode: access,
			Size: t.size,
			...(t.expression !== undefined ? { Location: t.expression } : { Address: `0x${(t.address ?? 0).toString(16)}` }),
			ContextIds: t.context ? [t.context] : undefined,
		};
	}
	/* eslint-enable */

	private isDataBreakpointId(id: number): boolean {
		return Array.from(this.dataBreakpoints.values()).some(d => d.id === id);
	}

	/** Reads whether the server planted data breakpoint `id`, and why not. */
	private async refreshDataBreakpointStatus(id: number): Promise<void> {
		const st = await this.tcfClient.sendCommand(new GetStatusBreakpointsCommand(this.breakpointIdToTcfId(id))).catch(() => undefined);
		const inst = st?.Instances ?? [];
		const planted = inst.some(i => !i.Error);
		this.dataVerified.set(id, planted && !this.unplantable.has(id));
		const why = planted ? undefined : st?.Error ?? inst.find(i => i.Error)?.Error;
		if (why) {
			this.statusMessages.set(id, why);
		} else {
			this.statusMessages.delete(id);
		}
	}

	/** DAP ids of the breakpoints a suspend event names (`BPs`): ours and other clients'. */
	private hitBreakpointIds(data: unknown): number[] {
		// eslint-disable-next-line @typescript-eslint/naming-convention
		const bps = Array.isArray((data as { BPs?: unknown })?.BPs) ? ((data as { BPs: unknown[] }).BPs as unknown[]) : [];
		return bps
			.map(x => String(x))
			.map(tcfId => (this.isOwnBreakpoint(tcfId) ? this.breakpointTcfIdToId(tcfId) : this.externalBreakpoints.get(tcfId)?.id ?? BREAKPOINT_INVALID))
			.filter(id => id !== BREAKPOINT_INVALID);
	}

	private isOwnBreakpoint(tcfId: string): boolean {
		return tcfId.startsWith(this.breakpointPrefix);
	}

	/** A source file path as compared between VS Code and the line tables. */
	private static sourceKey(file: string): string {
		return sourceKey(file);
	}

	/** External source breakpoints in `file` by line. */
	private externalSourceLines(file: string): Map<number, { id: number }> {
		const key = AurixTCFDebugSession.sourceKey;
		const k = key(file);
		const out = new Map<number, { id: number }>();
		for (const e of this.externalBreakpoints.values()) {
			if (e.shown.kind === 'source' && key(e.shown.file) === k) {
				out.set(e.shown.line, { id: e.id });
			}
		}
		return out;
	}

	/** Shows the breakpoints other clients set before this session started. */
	private async showExistingExternalBreakpoints(): Promise<void> {
		if (!this.breakpointUi) {
			return;
		}
		try {
			const ids = (await this.tcfClient.sendCommand(new GetIDsBreakpointsCommand())) ?? [];
			for (const id of ids.filter(i => !this.isOwnBreakpoint(i))) {
				const props = await this.tcfClient.sendCommand(new GetPropertiesBreakpointsCommand(id));
				if (props) {
					await this.showExternalBreakpoint(props);
				}
			}
		} catch (e) {
			this.tcfLogger.log(`[breakpoints] cannot list external breakpoints: ${String(e)}`);
		}
	}

	private onExternalBreakpoints(list: BreakpointData[]) {
		for (const props of list) {
			if (!this.isOwnBreakpoint(props.ID)) {
				this.showExternalBreakpoint(props).catch(e => this.tcfLogger.log(`[breakpoints] cannot show ${props.ID}: ${String(e)}`));
			}
		}
	}

	/** Shows (or updates) a breakpoint of another client in VS Code. */
	private async showExternalBreakpoint(props: BreakpointData): Promise<void> {
		const ui = this.breakpointUi;
		// Before configurationDone, showExistingExternalBreakpoints picks them up.
		if (!ui || !this.breakpointsManager.configured) {
			return;
		}
		const known = this.externalBreakpoints.get(props.ID);
		if (known) {
			known.props = props;
			if (known.shown.enabled !== props.Enabled) {
				known.shown = { ...known.shown, enabled: props.Enabled };
				ui.show(known.shown);
			}
			return;
		}
		if (this.externalPending.has(props.ID)) {
			return;
		}
		this.externalPending.add(props.ID);
		const where = await this.externalBreakpointLocation(props);
		if (!this.externalPending.delete(props.ID)) {
			return; // removed meanwhile
		}
		if (where.kind === 'source') {
			const k = AurixTCFDebugSession.sourceKey(where.file);
			if (this.breakpointsManager.getAll().some(b => b.line === where.line && AurixTCFDebugSession.sourceKey(b.file) === k)) {
				return; // the line already has a VS Code breakpoint
			}
		}
		// Cores it is limited to are shown as our own would be: `name@N`, or the condition `@N`.
		const cores = this.coresOfContextIds(props.ContextIds);
		if (cores) {
			if (where.kind === 'function') {
				where.name = withCoreSuffix(where.name, cores);
			} else {
				(where as { condition?: string }).condition = withCoreSuffix('', cores);
			}
		}
		const shown = { id: props.ID, enabled: props.Enabled, ...where } as ExternalBreakpoint;
		this.externalBreakpoints.set(props.ID, { shown, props, id: this.breakpointsManager.allocateId() });
		ui.show(shown);
	}

	/**
	 * Where VS Code shows an external breakpoint: at its source line when it is planted at the
	 * start of one, else as a function breakpoint named by symbol, address or file:line.
	 */
	private async externalBreakpointLocation(props: BreakpointData): Promise<{ kind: 'source'; file: string; line: number } | { kind: 'function'; name: string }> {
		// A watchpoint (the extension API cannot add data breakpoints to the view): named by what
		// it watches and how, e.g. `g_count [write]`.
		const mode = props.AccessMode ?? 0;
		if ((mode & 0x04) === 0 && (mode & (ACCESS_READ | ACCESS_WRITE | 0x08)) !== 0) {
			const access = (mode & ACCESS_READ) === 0 ? 'write' : (mode & (ACCESS_WRITE | 0x08)) === 0 ? 'read' : 'read/write';
			const location = typeof props.Location === 'string' ? props.Location.trim() : '';
			const addr = props.Address !== undefined ? this.parseMemoryReference(String(props.Address)) : this.parseMemoryReference(location);
			const what = addr !== undefined ? `0x${addr.toString(16)}` : location || props.ID;
			return { kind: 'function', name: `${what} [${access}]` };
		}
		const status = await this.tcfClient.sendCommand(new GetStatusBreakpointsCommand(props.ID)).catch(() => undefined);
		const inst = (status?.Instances ?? []).find(i => !i.Error && i.Address !== undefined && i.LocationContext);
		const planted = inst ? Number(inst.Address) : undefined;
		if (inst && planted !== undefined && Number.isFinite(planted)) {
			const areas = (await this.tcfClient.sendCommand(new MapToSourceLineNumbersCommand(inst.LocationContext!, planted, planted + 1)).catch(() => null)) ?? [];
			const area = areas.find(a => a.SAddr === planted) ?? (props.File !== undefined ? areas[0] : undefined);
			const file = area ? this.resolveMappedSourcePath(area) : undefined;
			if (area?.SLine && file) {
				return { kind: 'source', file, line: area.SLine };
			}
		}
		const location = typeof props.Location === 'string' ? props.Location.trim() : '';
		if (location !== '' && this.parseMemoryReference(location) === undefined) {
			return { kind: 'function', name: location };
		}
		const addr = props.Address !== undefined ? this.parseMemoryReference(String(props.Address)) : (location !== '' ? this.parseMemoryReference(location) : planted);
		if (addr !== undefined) {
			return { kind: 'function', name: `0x${addr.toString(16)}` };
		}
		if (props.File && props.Line) {
			return { kind: 'function', name: `${path.basename(props.File)}:${props.Line}` };
		}
		return { kind: 'function', name: props.ID };
	}

	/** The user removed, enabled or disabled an external breakpoint in VS Code. */
	private async onExternalBreakpointUserChange(c: ExternalBreakpointChange): Promise<void> {
		const ext = this.externalBreakpoints.get(c.id);
		if (!ext) {
			return;
		}
		try {
			if (c.removed) {
				this.externalBreakpoints.delete(c.id);
				this.liveWatchBreakpoints.delete(c.id);
				await this.serializeBreakpoints(() => this.tcfClient.sendCommand(new RemoveBreakpointsCommand([c.id])));
			} else {
				// The server keeps the breakpoint with the client that set it.
				ext.shown = { ...ext.shown, enabled: c.enabled };
				// eslint-disable-next-line @typescript-eslint/naming-convention
				ext.props = { ...ext.props, Enabled: c.enabled };
				const props = ext.props;
				await this.serializeBreakpoints(() => this.tcfClient.sendCommand(new AddBreakpointsCommand(props)));
			}
		} catch (e) {
			this.tcfLogger.log(`[breakpoints] cannot change ${c.id}: ${String(e)}`);
		}
	}

	private breakpointIdToTcfId(id: number): string {
		return `${this.breakpointPrefix}${id}`;
	}

	private breakpointTcfIdToId(tcfId: string): number {
		if (!tcfId.startsWith(this.breakpointPrefix)) {
			return BREAKPOINT_INVALID;
		}
		const num = Number(tcfId.substring(this.breakpointPrefix.length));
		return Number.isFinite(num) ? num : BREAKPOINT_INVALID;
	}

	/** The breakpoint commands to the server, one after the other (see `serializeBreakpoints`). */
	private readonly breakpointQueue = new SerialQueue();

	/**
	 * Runs `job` after the breakpoint commands before it. VS Code sends its breakpoint requests
	 * without waiting for the answers, and `Breakpoints.set` replaces all of this client's
	 * breakpoints: two syncs that overlap could let the older list arrive last and plant a
	 * breakpoint again that was just removed.
	 */
	private serializeBreakpoints<T>(job: () => Promise<T>): Promise<T> {
		return this.breakpointQueue.run(job);
	}

	/** Sends all of this client's breakpoints, as they are when it is this sync's turn. */
	private syncAllBreakpoints(): Promise<void> {
		return this.serializeBreakpoints(() => this.sendAllBreakpoints());
	}

	private async sendAllBreakpoints(): Promise<void> {
		const all = this.breakpointsManager.getAll();
		const data: BreakpointData[] = all.map(b => ({
			ID: this.breakpointIdToTcfId(b.id),
			Enabled: true,
			File: this.convertClientPathToDebugger(b.file),
			Line: b.line,
		}));
		const instr = this.instructionBreakpointsManager.getAll();
		let instrContextIds: string[] | undefined;
		if (instr.length > 0) {
			try {
				const target = (await this.pickContextIdForCore(this.launchCore)) ?? (await this.pickAnySuspendedContextId());
				if (target) {
					instrContextIds = [target];
				} else {
					const infos = await this.tcfClient.getThreads();
					instrContextIds = infos
						.filter(t => Boolean(t.info?.CanSuspend))
						.map(t => t.info.ID);
				}
				if (this.startupDiagnosticsEnabled) {
					this.tcfLogger.log(
						`[breakpoints] instr ContextIds=${instrContextIds.length ? instrContextIds.join(', ') : '(none)'}`
					);
				}
			} catch (e) {
				if (this.startupDiagnosticsEnabled) {
					this.tcfLogger.log(`[breakpoints] instr ContextIds query failed: ${String(e)}`);
				}
			}
		}
		if (this.startupDiagnosticsEnabled) {
			const addrStrings = instr.map(b => `0x${b.address.toString(16)}`);
			const maxShow = 16;
			const shown = addrStrings.slice(0, maxShow);
			const suffix = addrStrings.length > maxShow ? ` ...+${addrStrings.length - maxShow}` : '';
			this.tcfLogger.log(
				`[breakpoints] syncAllBreakpoints files=${all.length} instr=${instr.length} instrAddrs=${shown.join(', ')}${suffix}`
			);
		}
		for (const b of instr) {
			const location = `0x${b.address.toString(16)}`;
			// A breakpoint set in a core's disassembly belongs to that core; only fall back to the
			// launch core for breakpoints whose origin we do not know.
			const contextIds = b.contextId ? [b.contextId] : instrContextIds;
			data.push({
				ID: this.breakpointIdToTcfId(b.id),
				Enabled: true,
				Address: location,
				Location: location,
				BreakpointType: BreakpointType.Hardware,
				ContextIds: contextIds && contextIds.length > 0 ? contextIds : undefined,
			});
		}
		for (const [name, id] of this.functionBreakpoints) {
			data.push(this.functionBreakpointData(id, name));
		}
		for (const d of this.dataBreakpoints.values()) {
			data.push(this.dataBreakpointData(d));
		}
		// `Breakpoints.set` replaces all of this client's breakpoints: the Live Watch's are in the
		// list too, as last changed in the view.
		for (const [id, props] of this.liveWatchBreakpoints) {
			data.push(this.externalBreakpoints.get(id)?.props ?? props);
		}
		for (const d of data) {
			const condition = this.exprConditions.get(this.breakpointTcfIdToId(d.ID));
			if (condition) {
				d.Condition = condition;
			}
		}
		const unplantable: number[] = [];
		for (const d of data) {
			const id = this.breakpointTcfIdToId(d.ID);
			if (!(await this.applyCoreFilter(id, d))) {
				unplantable.push(id);
			}
		}
		await this.tcfClient.setBreakpointsList(data);
		for (const id of unplantable) {
			this.breakpointsManager.setVerified(id, false);
			this.instructionBreakpointsManager.setVerified(id, false);
			this.sendEvent(new BreakpointEvent(BreakpointEventReason.changed, { id, verified: false, message: this.breakpointMessage(id) } as DebugProtocol.Breakpoint));
		}
	}

	/**
	 * Plants a breakpoint with a core filter (`@N`) on those cores only: the other cores never
	 * halt there. Returns false when none of its cores exists; the breakpoint is then sent
	 * disabled rather than left out, since a breakpoint missing from the list is removed and
	 * that would delete it from VS Code.
	 */
	private async applyCoreFilter(id: number, data: BreakpointData): Promise<boolean> {
		const cores = this.coreFilters.get(id);
		if (!cores) {
			this.coreMessages.delete(id);
			this.unplantable.delete(id);
			return true;
		}
		const contextIds: string[] = [];
		const missing: CoreRef[] = [];
		for (const core of cores) {
			const ctx = await this.contextIdOfCoreRef(core).catch(() => undefined);
			if (ctx) {
				if (!contextIds.includes(ctx)) {
					contextIds.push(ctx);
				}
			} else {
				missing.push(core);
			}
		}
		const found = cores.filter(c => !missing.includes(c));
		this.coreMessages.set(id, [
			found.length > 0 ? `Halts only on ${describeCores(found)}.` : '',
			missing.length > 0 ? `${capitalize(describeCores(missing))} ${missing.length === 1 ? 'does' : 'do'} not exist on this target.` : '',
		].filter(Boolean).join(' '));
		if (contextIds.length === 0) {
			data.Enabled = false;
			delete data.ContextIds;
			this.unplantable.add(id);
			return false;
		}
		data.ContextIds = contextIds;
		this.unplantable.delete(id);
		return true;
	}

	/** C expression of a child variable shown under a parent expression. */
	private static childExpression(parentExpr: string, childName: string): string {
		const simple = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[\d+\])*$/.test(parentExpr);
		const p = simple ? parentExpr : `(${parentExpr})`;
		if (childName === '*') {
			return `*${p}`;
		}
		if (/^\[\d+\]$/.test(childName)) {
			return `${p}${childName}`;
		}
		return `${p}.${childName}`;
	}

	/** Remembers a variable's expression and evaluation scope, so it can be assigned later. */
	private static annotateVariable(v: any, expression: string | undefined, scope: string | undefined): void {
		if (v && expression && scope && v.__aurixExpr === undefined) {
			v.__aurixExpr = expression;
			v.__aurixScope = scope;
		}
	}

	private static annotateChildren(parent: any, children: any[]): void {
		if (!parent?.__aurixExpr || !parent?.__aurixScope) {
			return;
		}
		for (const c of children) {
			const name = c?.name?.();
			if (typeof name === 'string' && name !== '') {
				AurixTCFDebugSession.annotateVariable(c, AurixTCFDebugSession.childExpression(parent.__aurixExpr, name), parent.__aurixScope);
			}
		}
	}

	private async toDAPVariable(v: any, parentRef: number): Promise<DebugProtocol.Variable> {
		const name = v.name?.() ?? '<unnamed>';
		const value = (await v.displayValue?.()) ?? '';
		let variablesReference = 0;
		try {
			const children = await v.getChildren?.();
			if (children && children.length > 0) {
				AurixTCFDebugSession.annotateChildren(v, children);
				variablesReference = this.createSubVariableReference(parentRef, children);
			}
		} catch {
			// ignore child errors
		}
		return new Variable(name, value, variablesReference);
	}

	private onBreakpointHit(tcfId: string, status: InstanceStatusData[]) {
		const id = this.breakpointTcfIdToId(tcfId);
		if (id === BREAKPOINT_INVALID) {
			return;
		}
		const contexts = status.map(s => s.LocationContext).filter((c): c is string => Boolean(c));
		if (contexts.length === 0) {
			return;
		}

		const contextId = contexts[0];
		if (this.pendingBreakpointStoppedTimers.has(contextId)) {
			return;
		}
		this.cancelPendingPauseStoppedTimers('breakpointHit');
		this.suppressPauseStoppedUntilMs = Date.now() + Math.max(150, this.stopStormPauseDelayMs * 4);

		const timer = setTimeout(() => {
			this.pendingBreakpointStoppedTimers.delete(contextId);
			const threadId = this.getOrAssignThreadId(contextId);
			this.onThreadSuspended(threadId);
			this.notePrimaryBreakpointStop(threadId, contextId);
			const data = this.isDataBreakpointId(id);
			this.sendBreakpointStoppedEvent(data ? StoppedEventReason.dataBreakpoint : StoppedEventReason.breakpoint, threadId, contextId, data ? [id] : undefined);
			void this.emitSourceLocation(contextId);
		}, this.breakpointStopDelayMs);
		this.pendingBreakpointStoppedTimers.set(contextId, timer);
	}

	private onBreakpointRemoved(tcfIds: string[]) {
		for (const tcfId of tcfIds) {
			if (!this.isOwnBreakpoint(tcfId)) {
				this.liveWatchBreakpoints.delete(tcfId);
				this.externalPending.delete(tcfId);
				if (this.externalBreakpoints.delete(tcfId)) {
					this.breakpointUi?.hide([tcfId]);
				}
				continue;
			}
			const id = this.breakpointTcfIdToId(tcfId);
			if (id === BREAKPOINT_INVALID) {
				continue;
			}
			let known = this.breakpointsManager.deleteById(id);
			known = this.instructionBreakpointsManager.deleteById(id) || known;
			for (const [name, fid] of this.functionBreakpoints) {
				if (fid === id) {
					this.functionBreakpoints.delete(name);
					known = true;
				}
			}
			for (const [key, d] of Array.from(this.dataBreakpoints)) {
				if (d.id === id) {
					this.dataBreakpoints.delete(key);
					known = true;
				}
			}
			// Breakpoints VS Code removed or disabled itself are already gone here; telling it
			// they were removed would delete disabled ones from its Breakpoints view.
			if (known) {
				this.sendEvent(new BreakpointEvent(BreakpointEventReason.removed, { id, verified: false }));
			}
		}
	}

	private onBreakpointAddedOrChanged(tcfIds: string[]) {
		for (const tcfId of tcfIds) {
			const id = this.breakpointTcfIdToId(tcfId);
			if (id === BREAKPOINT_INVALID) {
				continue;
			}
			// A data breakpoint can fail on the server (no free hardware event, a name that is
			// not there): its state comes from its status.
			if (this.isDataBreakpointId(id)) {
				void this.refreshDataBreakpointStatus(id).then(() => {
					const bp = { id, verified: this.dataVerified.get(id) ?? false, message: this.breakpointMessage(id) };
					this.sendEvent(new BreakpointEvent(BreakpointEventReason.changed, bp as DebugProtocol.Breakpoint));
				});
				continue;
			}
			// A breakpoint sent disabled because none of its cores exists is not planted.
			const verified = !this.unplantable.has(id);
			this.breakpointsManager.setVerified(id, verified);
			this.instructionBreakpointsManager.setVerified(id, verified);
			// VS Code replaces the breakpoint's state with the event's, so the message goes along.
			this.sendEvent(new BreakpointEvent(BreakpointEventReason.changed, { id, verified, message: this.breakpointMessage(id) } as DebugProtocol.Breakpoint));
		}
	}

	private onContextSuspended(info: ContextSuspendedData) {
		void this.onContextSuspendedAsync(info);
	}

	// Async because a task-filtered breakpoint has to read the running task before it can decide
	// whether this stop is one the user asked for.
	private async onContextSuspendedAsync(info: ContextSuspendedData): Promise<void> {
		// Ignore duplicate suspend events for the same context - except a reset's: a core halted at
		// a breakpoint is halted at the reset vector afterwards without ever showing as running, and
		// the server reports that with this one suspend ("Reset").
		const contextId = info.id;
		if (this.suspendedContextIds.has(contextId)) {
			if ((info.reason || '').toLowerCase() === 'reset') {
				this.onResetWhileHalted(contextId);
			}
			return;
		}
		this.suspendedContextIds.add(contextId);
		const threadId = this.getOrAssignThreadId(contextId);
		this.onThreadSuspended(threadId);

		const reasonText = (info.reason || '').toLowerCase();
		this.focusLog(`contextSuspended ctx=${contextId} threadId=${threadId} reason=${String(info.reason ?? '')} pc=0x${Number(info.pc ?? 0).toString(16)}`);
		const pendingStep = this.pendingStepThreads.delete(threadId);
		// A watchpoint halts after the access, with the PC at the next instruction.
		let reason = reasonText.includes('watchpoint')
			? StoppedEventReason.dataBreakpoint
			: reasonText.includes('breakpoint') ? StoppedEventReason.breakpoint : StoppedEventReason.pause;
		if (reason === StoppedEventReason.pause) {
			if (pendingStep || reasonText.includes('step')) {
				reason = StoppedEventReason.step;
			}
		}
		const breakpointStop = reason === StoppedEventReason.breakpoint || reason === StoppedEventReason.dataBreakpoint;
		if (this.startupDiagnosticsEnabled) {
			this.tcfLogger.log(`[runcontrol] suspended id=${contextId} reason=${String(info.reason ?? '')}`);
		}
		if (breakpointStop) {
			// The Breakpoints status fallback guesses the core from the first instance, but a
			// breakpoint is planted on every core, so its guess may be another core than the one
			// that hit it. This suspend names the right core: drop every pending fallback.
			for (const pending of Array.from(this.pendingBreakpointStoppedTimers.keys())) {
				this.cancelPendingBreakpointStoppedTimer(pending, 'runcontrolBreakpoint');
			}
		}
		if (this.startupDiagnosticsEnabled && reason === StoppedEventReason.breakpoint) {
			const instr = this.instructionBreakpointsManager.getAll();
			if (instr.length > 0) {
				const pc = info.pc;
				const bpIds = Array.isArray(info.data?.BPs) ? info.data?.BPs : [];
				if (bpIds.length > 0) {
					const details = bpIds.map((tcfId) => {
						const id = this.breakpointTcfIdToId(tcfId);
						if (id === BREAKPOINT_INVALID) {
							return `${tcfId}(unknown)`;
						}
						const instrBp = this.instructionBreakpointsManager.getById(id);
						if (instrBp) {
							return `${tcfId}=instr@0x${instrBp.address.toString(16)}`;
						}
						const srcBp = this.breakpointsManager.getById(id);
						if (srcBp) {
							const file = srcBp.file ? srcBp.file.split(/[\\/]/).pop() : '';
							return `${tcfId}=src ${file}:${srcBp.line}`;
						}
						return `${tcfId}=untracked`;
					});
					this.tcfLogger.log(`[breakpoints] stop bps=${details.join(', ')}`);
				} else {
					this.tcfLogger.log(`[breakpoints] stop bps=(none) data=${JSON.stringify(info.data ?? {})}`);
				}
				let match: InstructionBreakpointTuple | undefined;
				let nearest: InstructionBreakpointTuple | undefined;
				let nearestDelta = Number.POSITIVE_INFINITY;
				for (const b of instr) {
					if (b.address === pc) {
						match = b;
						break;
					}
					const delta = Math.abs(b.address - pc);
					if (delta < nearestDelta) {
						nearestDelta = delta;
						nearest = b;
					}
				}
				const matchText = match ? `id=${match.id}` : 'none';
				const nearestText = nearest ? `0x${nearest.address.toString(16)} (id=${nearest.id}, delta=${nearestDelta})` : 'none';
				this.tcfLogger.log(`[breakpoints] stop pc=0x${pc.toString(16)} instrMatch=${matchText} nearest=${nearestText}`);
			}
		}
		if (breakpointStop) {
			// A task-filtered breakpoint that the wrong task hit is resumed without ever being
			// reported, so VS Code never flickers a stop the user did not ask for.
			if (!(await this.breakpointStopWanted(contextId, info.data))) {
				this.suspendedContextIds.delete(contextId);
				try {
					await this.tcfClient.continue(contextId);
				} catch (e) {
					this.tcfLogger.log(`[orti] cannot resume ${contextId} after a filtered breakpoint: ${AurixTCFDebugSession.formatError(e)}`);
				}
				return;
			}
			this.invalidateLiveWatchContext();
			this.cancelPendingPauseStoppedTimers('runcontrolBreakpoint');
			this.suppressPauseStoppedUntilMs = Date.now() + Math.max(150, this.stopStormPauseDelayMs * 4);
			this.notePrimaryBreakpointStop(threadId, contextId);
			// VS Code highlights the data breakpoint that hit; it cannot tell from the PC.
			const hit = reason === StoppedEventReason.dataBreakpoint ? this.hitBreakpointIds(info.data) : undefined;
			this.sendBreakpointStoppedEvent(reason, threadId, contextId, hit);
			void this.emitSourceLocation(contextId);
			return;
		}

		// Step is an explicit user action; don't delay or suppress it.
		if (reason === StoppedEventReason.step) {
			this.invalidateLiveWatchContext();
			// Reverse debugging: "Stepped back", "Start of history" in the Call Stack.
			const back = reasonText.startsWith('step back');
			const description = !back ? undefined
				: reasonText.includes('start of history') ? 'Start of history'
				: reasonText.includes('failed') ? 'Step back failed'
				: reasonText.includes('data breakpoint') ? 'Reversed to data breakpoint'
				: 'Stepped back';
			this.sendStoppedEvent(reason, threadId, description ? { description } : undefined);
			void this.emitSourceLocation(contextId);
			return;
		}

		// TL1 stops all cores together, so a pause-type stop takes the focus (and opens a source) for
		// one core only, otherwise VS Code jumps between the sources of all cores. During an explicit
		// pause, pauseRequestAsync focuses the chosen core itself; otherwise the launch core does.
		if (Date.now() < this.userPauseUntilMs) {
			this.focusLog(`pause StoppedEvent without focus for ${contextId} (threadId=${threadId}, user pause)`);
			this.sendStoppedEvent(StoppedEventReason.pause, threadId, { preserveFocus: true });
			this.invalidateLiveWatchContext();
			return;
		}
		// The launch core takes the focus for a TL1 stop; a core the user paused on its own (an MCS
		// channel) takes it when its stop finally arrives.
		const takesFocus = this.isLaunchCoreContext(contextId) || this.pendingFocusContext === contextId;
		if (this.pendingFocusContext === contextId) {
			this.pendingFocusContext = undefined;
		}

		// Delay pause-type stops slightly. This helps ensure a breakpoint stop becomes the primary
		// UI context when multiple cores suspend nearly simultaneously.
		if (Date.now() < this.suppressPauseStoppedUntilMs) {
			if (!this.breakpointStopCoversAll && this.stopsAllCores(contextId)) {
				// The breakpoint stop did not claim all threads (an MCS channel runs on): report
				// this TL1 core's stop without taking the focus from the breakpoint.
				this.sendStoppedEvent(StoppedEventReason.pause, threadId, { preserveFocus: true });
				this.invalidateLiveWatchContext();
				return;
			}
			this.focusLog(`suppress pause StoppedEvent for ${contextId} (threadId=${threadId})`);
			return;
		}
		if (this.stopStormPauseDelayMs > 0) {
			if (this.pendingPauseStoppedTimers.has(contextId)) {
				return;
			}
			const timer = setTimeout(() => {
				this.pendingPauseStoppedTimers.delete(contextId);
				if (!this.suspendedContextIds.has(contextId)) {
					return;
				}
				if (Date.now() < this.suppressPauseStoppedUntilMs && !this.breakpointStopCoversAll && this.stopsAllCores(contextId)) {
					this.sendStoppedEvent(StoppedEventReason.pause, threadId, { preserveFocus: true });
					return;
				}
				if (Date.now() < this.suppressPauseStoppedUntilMs || Date.now() < this.userPauseUntilMs) {
					return;
				}
				this.sendStoppedEvent(StoppedEventReason.pause, threadId, { preserveFocus: !takesFocus });
				if (takesFocus) {
					void this.emitSourceLocation(contextId);
				}
			}, this.stopStormPauseDelayMs);
			this.pendingPauseStoppedTimers.set(contextId, timer);
			return;
		}

		this.sendStoppedEvent(reason, threadId, { preserveFocus: !takesFocus });
		this.invalidateLiveWatchContext();
		if (takesFocus) {
			void this.emitSourceLocation(contextId);
		}
	}

	/**
	 * A reset of a core that was halted and is halted again (reset button, Tcl or the API with the
	 * cores at a breakpoint): its call stack, variables and source location are those of the old stop
	 * until VS Code is told it stopped anew. The launch core takes the focus, as for a TL1 stop.
	 */
	private onResetWhileHalted(contextId: string): void {
		const threadId = this.getOrAssignThreadId(contextId);
		this.focusLog(`reset while halted: ${contextId} (threadId=${threadId}) stopped anew`);
		this.onThreadSuspended(threadId);
		const takesFocus = this.isLaunchCoreContext(contextId);
		this.sendStoppedEvent(StoppedEventReason.pause, threadId, { preserveFocus: !takesFocus, description: 'Reset' });
		if (takesFocus) {
			void this.emitSourceLocation(contextId);
		}
	}

	/** Threads that appeared while debugging (e.g. GTM MCS channels once the application started them). */
	private async onContextsAdded(contextIds: string[]) {
		if (this.launchArgs) {
			await this.initMemoryMap(this.launchArgs, contextIds);
		}
		for (const id of contextIds) {
			this.sendEvent(new ThreadEvent('started', this.getOrAssignThreadId(id)));
		}
	}

	private onContextsRemoved(contextIds: string[]) {
		for (const id of contextIds) {
			const threadId = this.contextToThreadId.get(id);
			if (threadId !== undefined) {
				this.suspendedContextIds.delete(id);
				this.sendEvent(new ThreadEvent('exited', threadId));
			}
		}
	}

	private targetDataChangedTimer: ReturnType<typeof setTimeout> | undefined;

	/**
	 * Memory or registers were written by another client of the debug server (its REST/MCP API):
	 * the variable, watch and register views and the call stacks re-read. Bursts of writes are
	 * coalesced into one refresh.
	 */
	private onTargetDataChanged() {
		if (this.targetDataChangedTimer) {
			return;
		}
		this.targetDataChangedTimer = setTimeout(() => {
			this.targetDataChangedTimer = undefined;
			this.invalidateStacks(['variables', 'stacks']);
		}, 100);
	}

	private onContextResumed(contextId: string) {
		this.suspendedContextIds.delete(contextId);
		const threadId = this.getOrAssignThreadId(contextId);
		this.onThreadResumed(threadId);
		this.disassemblyJumpTarget = undefined;
		// Important for multi-core: do NOT let VS Code assume all threads continued.
		this.vscodeStops.continued(threadId);
		this.sendEvent(new ContinuedEvent(threadId, false));
		if (this.startupDiagnosticsEnabled) {
			this.tcfLogger.log(`[dap] ContinuedEvent threadId=${threadId} ctx=${contextId} allThreadsContinued=false`);
		}
		if (this.startupDiagnosticsEnabled) {
			this.tcfLogger.log(`[runcontrol] resumed id=${contextId} threadId=${threadId}`);
		}
		this.invalidateLiveWatchContext();
		if (this.focusedCoreContext === contextId) {
			clearTimeout(this.refocusTimer);
			this.refocusTimer = setTimeout(() => {
				this.refocusTimer = undefined;
				void this.refocusOnHaltedCore();
			}, REFOCUS_DELAY_MS);
		}
	}

	/**
	 * VS Code shows Pause while the focused thread runs, even with other cores halted - e.g. after
	 * a halting reset, when the HSM stops at its reset breakpoint, takes the focus and is released
	 * again. So when the focused core has resumed and others stay halted, a halted core (the launch
	 * core if it is one) takes the focus and the toolbar shows Continue. Cores the application has
	 * not started yet (boot halt) do not count: they would keep the focus while everything runs.
	 */
	private async refocusOnHaltedCore(): Promise<void> {
		// A step reports its own stop; the focus may have moved on meanwhile.
		if (this.pendingStepThreads.size > 0 || !this.focusedCoreContext || this.suspendedContextIds.has(this.focusedCoreContext)) {
			return;
		}
		try {
			this.tcfClient.invalidateThreadsCache();
			const infos = await this.tcfClient.getThreads();
			const halted = infos
				.filter(t => Boolean(t.state?.suspended) && (t.state?.data as Record<string, unknown> | null)?.['StateName'] !== 'boot-halt')
				.map(t => t.info.ID as string);
			if (halted.length === 0 || halted.includes(this.focusedCoreContext ?? '')) {
				return;
			}
			const ctx = halted.find(c => this.isLaunchCoreContext(c)) ?? halted[0];
			this.focusLog(`refocus on halted ${ctx}: the focused core ${String(this.focusedCoreContext)} runs`);
			this.suspendedContextIds.add(ctx);
			this.sendStoppedEvent(StoppedEventReason.pause, this.getOrAssignThreadId(ctx), { preserveFocus: false });
			void this.emitSourceLocation(ctx);
		} catch (e) {
			this.tcfLogger.log(`refocus on a halted core failed: ${AurixTCFDebugSession.formatError(e)}`);
		}
	}

	// --- Task- and core-filtered breakpoints -------------------------------------------------

	/** Task filters by breakpoint id, from the breakpoint's condition. */
	private taskFilters = new Map<number, TaskFilter>();
	/** Breakpoint hits skipped because the wrong task ran, for the log and a status line. */
	private taskFilterSkips = 0;
	/** Cores (`@N`) by breakpoint id, from the condition or a function breakpoint's name. */
	private coreFilters = new Map<number, CoreRef[]>();
	/** Where a core-filtered breakpoint halts, by breakpoint id; set when it is planted. */
	private coreMessages = new Map<number, string>();
	/** Breakpoints none of whose cores exists, so they are not planted. */
	private unplantable = new Set<number>();
	/** Condition expressions by breakpoint id: sent as the TCF `Condition`, evaluated by the server. */
	private exprConditions = new Map<number, string>();
	/** Why a data breakpoint is not planted (the server's status), by breakpoint id. */
	private statusMessages = new Map<number, string>();

	/**
	 * Records the task and core filters and the condition expressions of a set of breakpoints,
	 * replacing what was there. `nameCores`: cores from a function breakpoint's name, which win
	 * over the condition's.
	 */
	private noteConditions(ids: Array<number | undefined>, conditions: Array<string | undefined>, nameCores?: Array<CoreRef[] | undefined>): void {
		ids.forEach((id, i) => {
			if (id === undefined) {
				return;
			}
			const c = parseBreakpointCondition(conditions[i]);
			if (c.task) {
				this.taskFilters.set(id, c.task);
			} else {
				this.taskFilters.delete(id);
			}
			const cores = nameCores?.[i] ?? c.cores;
			if (cores) {
				this.coreFilters.set(id, cores);
			} else {
				this.coreFilters.delete(id);
			}
			if (c.expression) {
				this.exprConditions.set(id, c.expression);
			} else {
				this.exprConditions.delete(id);
			}
		});
	}

	/** What VS Code shows when hovering a breakpoint, if anything. */
	private breakpointMessage(id: number): string | undefined {
		const parts = [this.statusMessages.get(id), this.coreFilters.has(id) ? this.coreMessages.get(id) : undefined].filter(Boolean);
		return parts.length > 0 ? parts.join(' ') : undefined;
	}

	/**
	 * Whether a breakpoint stop should be reported, given which task is running.
	 *
	 * A breakpoint with a task filter is still a plain hardware breakpoint: the target really does
	 * halt every time, and the adapter resumes it again when the wrong task hit it. That costs
	 * real time on every hit - the same trade-off TRACE32 makes for a conditional breakpoint - so
	 * it is only applied when the user asked for it.
	 */
	private async breakpointStopWanted(contextId: string, data: unknown): Promise<boolean> {
		if (this.taskFilters.size === 0 || !this.ortiLoaded) {
			return true;
		}
		const bpIds = Array.isArray((data as { BPs?: unknown })?.BPs) ? ((data as { BPs: unknown[] }).BPs as unknown[]) : [];
		const filters = bpIds
			.map(x => this.taskFilters.get(this.breakpointTcfIdToId(String(x))))
			.filter((f): f is TaskFilter => f !== undefined);
		// Only breakpoints without a filter were hit (or none was reported): report the stop.
		if (filters.length === 0 || filters.length !== bpIds.length) {
			return true;
		}
		const core = AurixTCFDebugSession.coreOfContext(contextId);
		// Never from the cache: the decision is about this stop, not about the last one.
		const running = await this.getOrtiRunning(true);
		const task = core === undefined ? undefined : running.get(core);
		if (task === undefined) {
			// No answer means no basis to skip: a stop the user cannot explain is worse than one
			// they did not want.
			return true;
		}
		const wanted = filters.some(f => (f.negate ? f.task !== task : f.task === task));
		if (!wanted) {
			this.taskFilterSkips += 1;
			this.tcfLogger.log(`[orti] breakpoint hit in ${task}, which no filter matches: resuming (${this.taskFilterSkips} skipped)`);
		}
		return wanted;
	}

	// --- AUTOSAR OS awareness (ORTI) ---------------------------------------------------------

	/** Set once an ORTI file is loaded, so the views and thread naming stop asking. */
	private ortiLoaded = false;
	/**
	 * The load in progress, or the last one. The server answers other commands while it loads, so
	 * whatever needs the OS objects waits for this first. Never rejects.
	 */
	private ortiLoad: Promise<void> = Promise.resolve();
	/** The running task per AUTOSAR core id, refreshed on each stop. */
	private ortiRunning = new Map<number, string>();
	private ortiRunningAt = 0;

	/**
	 * Loads the ORTI file named in the launch configuration, if any.
	 *
	 * Best effort: a missing or broken file must not stop a debug session, it only means no OS
	 * awareness. The reason is logged and surfaced by the AUTOSAR OS view.
	 */
	private async loadOrtiFromLaunchConfig(file: string | undefined): Promise<void> {
		if (!file) {
			return;
		}
		const resolved = path.isAbsolute(file)
			? file
			: path.resolve(this.projectRootDir ?? this.launchArgs?.workspace ?? process.cwd(), file);
		try {
			const info = await this.tcfClient.sendCommand(new LoadOsCommand(resolved));
			this.ortiLoaded = info.Loaded === true;
			const n = info.Types?.reduce((s, t) => s + t.Count, 0) ?? 0;
			this.tcfLogger.log(`[orti] ${resolved}: ${info.Implementation ?? '?'} ${info.Version ?? '?'}, ${info.Cores ?? 0} core(s), ${n} objects`);
			for (const e of info.Errors ?? []) {
				this.tcfLogger.log(`[orti] ${e}`);
			}
		} catch (e) {
			this.tcfLogger.log(`[orti] cannot load ${resolved}: ${AurixTCFDebugSession.formatError(e)}`);
		}
	}

	/**
	 * The task running on each core, by AUTOSAR core id.
	 *
	 * Cached for a moment: `threads` can be asked for several times per stop, and every call is a
	 * handful of bus reads.
	 */
	private async getOrtiRunning(force = false): Promise<Map<number, string>> {
		if (!this.ortiLoaded) {
			return new Map();
		}
		if (!force && Date.now() - this.ortiRunningAt < 200) {
			return this.ortiRunning;
		}
		try {
			const r = await this.tcfClient.sendCommand(new GetRunningOsCommand());
			const m = new Map<number, string>();
			for (const c of r.Cores) {
				// `CoreId` is the AUTOSAR core id; `Core` is only the position in the ORTI file.
				const id = typeof c.CoreId === 'number' ? c.CoreId : c.Core;
				if (c.Task) {
					m.set(id, c.Task);
				}
			}
			this.ortiRunning = m;
			this.ortiRunningAt = Date.now();
		} catch {
			// The target may be mid-reset, or the OS not started. Keep the last answer.
		}
		return this.ortiRunning;
	}

	/** The TriCore cores a breakpoint's `ContextIds` name, if it names only such cores. */
	private coresOfContextIds(ids: string[] | undefined): CoreRef[] | undefined {
		if (!ids || ids.length === 0) {
			return undefined;
		}
		const cores = ids.map((id): CoreRef | undefined => {
			if (!/^S\d+\.D\d+\.C\d+$/.test(id)) {
				return undefined;
			}
			return AurixTCFDebugSession.namedCoreOfMachine(this.contextMachines.get(id)) ?? AurixTCFDebugSession.coreOfContext(id);
		});
		return cores.every((c): c is CoreRef => c !== undefined) ? cores : undefined;
	}

	/** The core number a TCF context id names, e.g. `S0.D0.C1` -> 1. */
	private static coreOfContext(id: string): number | undefined {
		const m = /\.C(\d+)(?:$|\b)/i.exec(id);
		return m ? Number(m[1]) : undefined;
	}

	protected override async customRequestAsync(command: string, response: DebugProtocol.Response, args: any, request?: DebugProtocol.Request): Promise<void> {
		// The cores (`S0.D0.C<N>`, the HSM and the SCR included), for picking the cores of a breakpoint (`@N`).
		if (command === 'aurix/cores') {
			try {
				const infos = await this.tcfClient.getThreads();
				const cores = infos
					.filter(x => /^S\d+\.D\d+\.C\d+$/.test(x.info.ID))
					.map(x => ({
						core: AurixTCFDebugSession.coreOfContext(x.info.ID)!,
						id: x.info.ID,
						name: x.info.Name || x.info.ID,
						suspended: this.suspendedContextIds.has(x.info.ID),
						// Picked as `@hsm`, which means the HSM on every device.
						hsm: AurixTCFDebugSession.contextMachine(x.info) === arch.MACHINE_ARM,
						// Picked as `@scr`, the standby controller (an XC800 core).
						scr: AurixTCFDebugSession.contextMachine(x.info) === AurixTCFDebugSession.MACHINE_XC800,
					}))
					.sort((a, b) => a.core - b.core);
				response.body = { cores };
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		if (command.startsWith('aurix/os') && command !== 'aurix/osLoad') {
			await this.ortiLoad;
		}

		if (command === 'aurix/osInfo') {
			try {
				response.body = await this.tcfClient.sendCommand(new GetInfoOsCommand());
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		if (command === 'aurix/osLoad') {
			try {
				const load = this.tcfClient.sendCommand(new LoadOsCommand(String(args?.file ?? ''), args?.target));
				this.ortiLoad = load.then(() => undefined, () => undefined);
				const info = await load;
				this.ortiLoaded = info.Loaded === true;
				response.body = info;
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		if (command === 'aurix/osObjects') {
			try {
				const kind = String(args?.kind ?? '');
				const name = typeof args?.name === 'string' ? args.name : undefined;
				response.body = await this.tcfClient.sendCommand(new GetObjectsOsCommand(kind, name, Boolean(args?.liveOnly)));
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		if (command === 'aurix/trace') {
			// miniMCDS trace (AurixTrace): `op` arm | check | status | stop | read, with `config` or `max`;
			// the instruction trace: insns {from, count}, regs {at}, find {query, from, back}; the
			// timeline: calls.
			const ops: TraceOp[] = ['arm', 'check', 'status', 'stop', 'read', 'auto', 'insns', 'regs', 'find', 'calls'];
			const op = ops.find((o) => o === args?.op);
			try {
				if (!op) {
					throw new Error(`unknown trace operation '${args?.op}'`);
				}
				const arg = op === 'arm' || op === 'check' ? args?.config ?? {}
					: op === 'read' ? { Max: args?.max }
					: op === 'auto' ? (args && 'config' in args ? { Config: args.config ?? null, Steps: args.steps === true } : {})
					: op === 'insns' ? { From: args?.from ?? 0, Count: args?.count ?? 500, Scope: args?.scope }
					: op === 'regs' ? { At: args?.at, Scope: args?.scope }
					: op === 'find' ? { Query: String(args?.query ?? ''), From: args?.from, Back: Boolean(args?.back), Scope: args?.scope }
					: undefined;
				if (args?.config?.Context) {
					await this.ortiLoad;
				}
				response.body = await this.tcfClient.sendCommand(new TraceCommand(op, arg));
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}
		if (command === 'aurix/reverse') {
			// Enable/disable from the command palette, the History tab of the Trace panel ({op, ...}).
			try {
				const op = String(args?.op ?? 'status') as ReverseOp;
				if (op === 'enable') {
					const cfg = this.launchArgs?.reverse;
					const ok = await this.enableReverse(reverseWanted(cfg) ? cfg : true);
					response.body = this.reverseStatus;
					if (!ok) {
						throw new Error('see the Debug Console');
					}
				} else if (op === 'goto' || op === 'back' || op === 'continue') {
					const arg = op === 'goto' ? { Index: args?.index, Row: args?.row } : op === 'back' ? { Granularity: args?.granularity ?? 'line' } : undefined;
					const r = await this.tcfClient.sendCommand(new ReverseCommand(op, arg));
					this.sendEvent(new OutputEvent(describeRestore(r) + '\n', r?.Diverged ? 'stderr' : 'console'));
					response.body = r;
				} else {
					const r = await this.tcfClient.sendCommand(new ReverseCommand(op));
					if (op === 'disable') {
						this.onReverseStatus(r);
					} else if (op === 'status') {
						// Told only when it changed: the status event makes the panel ask again.
						const changed = (r?.Enabled === true) !== this.reverseOn || r?.Checkpoints !== this.reverseStatus?.Checkpoints || r?.AtCheckpoint !== this.reverseStatus?.AtCheckpoint;
						if (changed) {
							this.onReverseStatus(r);
						} else {
							this.reverseStatus = r;
						}
					}
					response.body = r;
				}
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}
		if (command === 'aurix/traceReplay') {
			// The Trace panel: show a trace row in the debugger ({at}) or the live core again ({off}).
			try {
				const r = await this.tcfClient.sendCommand(new TraceCommand('replay', args?.off ? { Off: true } : { At: args?.at }));
				response.body = r;
				this.sendResponse(response);
				this.traceReplayShow(r);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}
		if (command === 'aurix/osProfileStart') {
			try {
				const lanes = Array.isArray(args?.lanes) ? args.lanes : undefined;
				response.body = await this.tcfClient.sendCommand(new StartProfileOsCommand(Number(args?.periodUs ?? 1000), lanes));
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		if (command === 'aurix/osProfileStop') {
			try {
				response.body = await this.tcfClient.sendCommand(new StopProfileOsCommand());
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		if (command === 'aurix/osProfile') {
			try {
				response.body = await this.tcfClient.sendCommand(new GetProfileOsCommand(Number(args?.sinceUs ?? 0)));
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		if (command === 'aurix/osStacks') {
			try {
				const names = Array.isArray(args?.names) ? args.names.map(String) : undefined;
				response.body = await this.tcfClient.sendCommand(new GetStacksOsCommand(names));
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		if (command === 'aurix/osRunning') {
			try {
				response.body = await this.tcfClient.sendCommand(new GetRunningOsCommand());
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		if (command === 'aurix/activeThread') {
			this.activeThreadId = typeof args?.threadId === 'number' ? args.threadId : undefined;
			this.sendResponse(response);
			return;
		}

		if (command === 'aurix/addSourceMapping') {
			// "Locate File" for a source that did not resolve: map the debug-information path onto the
			// picked file, which also resolves the other files of that checkout.
			const mapping = typeof args?.debugPath === 'string' && typeof args?.localPath === 'string'
				? deriveMapping(args.debugPath, args.localPath)
				: undefined;
			if (!mapping || !this.sourceResolver) {
				this.sendErrorResponse(response, 0, 'The picked file does not have the name of the missing source.');
				return;
			}
			this.sourceResolver.learn(mapping);
			this.tcfLogger.log(`Source mapping added: ${mapping.from} -> ${mapping.to}`);
			response.body = mapping;
			this.sendResponse(response);
			this.invalidateStacks(['stacks']);
			return;
		}

		if (command === 'aurix/setNumberFormat') {
			// The `aurix-debugger.numberFormat` setting changed: show the variables again in it.
			if (isNumberFormat(args?.format)) {
				setDefaultNumberFormat(args.format);
				for (const state of this.watchExpressionStates.values()) {
					try {
						state.result = (await state.variable?.displayValue()) ?? state.result;
					} catch {
						// keeps the text it had
					}
				}
				this.sendEvent(new InvalidatedEvent(['variables']));
			}
			this.sendResponse(response);
			return;
		}

		if (command === 'aurix/setDisassemblyOptions') {
			if (isDisassemblyOpcodeBytes(args?.opcodeBytes)) {
				this.disassemblyOpcodeBytes = args.opcodeBytes;
			}
			this.sendResponse(response);
			return;
		}

		if (command === 'aurix/searchVariables') {
			// The variable picker asks as the user types: the server searches the globals and the
			// members of the struct globals and answers with the best matches only.
			try {
				const text = typeof args?.text === 'string' ? args.text : '';
				const limit = typeof args?.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 300;
				response.body = await this.tcfClient.sendCommand(new SearchSymbolsAurixTargetCommand('', text, limit));
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		if (command === 'aurix/frameSource') {
			response.body = this.frameIdToMeta.get(Number(args?.frameId))?.source ?? {};
			this.sendResponse(response);
			return;
		}

		if (command === 'aurix/disassemblySymbols') {
			response.body = { symbols: this.getElfFunctionSymbols().map(s => ({ name: s.name, address: `0x${s.address.toString(16)}`, file: s.file })) };
			this.sendResponse(response);
			return;
		}

		if (command === 'aurix/disassemblyGoTo') {
			try {
				// The core of the Disassembly view (the focused one) decides what the address means.
				const focused = this.focusedCoreContext && this.suspendedContextIds.has(this.focusedCoreContext) ? this.focusedCoreContext : undefined;
				const ctx = focused ?? (await this.pickAnySuspendedContextId());
				if (!ctx) {
					throw new Error('the target is running; halt it first');
				}
				const target = await this.resolveDisassemblyTarget(ctx, String(args?.target ?? ''));
				this.disassemblyJumpTarget = { ...target, ctx };
				this.invalidateStacks(['stacks']);
				response.body = { address: `0x${target.address.toString(16)}`, label: target.label };
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		if (command === 'aurix/setInstructionStepping') {
			this.instructionSteppingEnabled = Boolean(args?.enabled);
			this.sendResponse(response);
			return;
		}
		if (command === 'aurix/halt') {
			try {
				// Best-effort: suspend the selected core context first (faster than trying many contexts).
				const ctx = await this.pickContextIdForCore(this.launchCore);
				if (ctx) {
					await this.tcfClient.pause(ctx);
				} else {
					await this.pauseAllCoresBestEffort('halt');
				}
				// Give the agent a moment to publish suspended state, then push a stopped event.
				await new Promise(resolve => setTimeout(resolve, 200));
				const ctx2 = await this.pickContextIdForCore(this.launchCore);
				if (ctx2) {
					await this.emitStoppedIfSuspended(ctx2, StoppedEventReason.pause);
				}
			} catch (e) {
				this.tcfLogger.error(`Halt failed: ${String(e)}`);
			}
			this.sendResponse(response);
			return;
		}

		if (command === 'aurix/flash') {
			try {
				const files = AurixTCFDebugSession.getFlashFiles(this.launchArgs);
				if (files.length === 0) {
					throw new Error('no "flashFiles" in the launch configuration');
				}
				await this.flashInSession(files);
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 1, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		// The UCB records of the launch's flash files, reviewed (UCBs panel; nothing is written).
		if (command === 'aurix/ucbReviewImages') {
			try {
				const files = AurixTCFDebugSession.getFlashFiles(this.launchArgs);
				if (files.length === 0 || !this.tcfClient.supportedServices?.includes(TCL_SERVICE)) {
					response.body = { changes: [] };
					this.sendResponse(response);
					return;
				}
				const out = await this.tcfClient.sendCommand(new TclEvalCommand(`ucb review -json ${AurixTCFDebugSession.imageWords(files)}`));
				response.body = JSON.parse((out ?? '').trim().split(/\r?\n/).pop() ?? '{}');
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 1, '{message}', { message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		// Tcl command from a launch configuration "actions" entry (Debugger Actions toolbar button).
		if (command === 'aurix/tcl') {
			const script = typeof args?.script === 'string' ? args.script.trim() : '';
			if (!script) {
				this.sendErrorResponse(response, 0, 'No Tcl command given');
				return;
			}
			if (!this.tcfClient.supportedServices?.includes(TCL_SERVICE)) {
				this.sendErrorResponse(response, 0, 'The debug server has no Tcl console (debugger actions)');
				return;
			}
			const timeoutMs = typeof args?.timeoutMs === 'number' && args.timeoutMs > 0 ? args.timeoutMs : undefined;
			const oldTimeout = (this.tcfClient as any).commandTimeout;
			try {
				if (timeoutMs) {
					this.tcfClient.setCommandTimeout(timeoutMs);
				}
				// "quiet": the UCBs panel's JSON calls stay out of the Debug Console.
				const quiet = args?.quiet === true;
				if (!quiet) {
					this.sendEvent(new OutputEvent(`> ${script}\n`, 'console'));
				}
				const out = await this.tcfClient.sendCommand(new TclEvalCommand(script));
				if (out && !quiet) {
					this.sendEvent(new OutputEvent(`${out}\n`, 'console'));
				}
				response.body = { result: out ?? '' };
				this.sendResponse(response);
			} catch (e) {
				const message = AurixTCFDebugSession.formatError(e);
				this.sendEvent(new OutputEvent(`${message}\n`, 'stderr'));
				this.sendErrorResponse(response, 0, '{message}', { message });
			} finally {
				if (timeoutMs && typeof oldTimeout === 'number') {
					this.tcfClient.setCommandTimeout(oldTimeout);
				}
			}
			return;
		}

		if (command === 'aurix/reset') {
			try {
				await this.resetTarget({
					type: typeof args?.type === 'string' ? args.type : undefined,
					suspend: typeof args?.suspend === 'boolean' ? args.suspend : undefined,
					core: typeof args?.core === 'number' ? args.core : undefined,
					pauseAll: typeof args?.pauseAll === 'boolean' ? args.pauseAll : undefined,
				});
				this.sendResponse(response);
			} catch (e) {
				const message = AurixTCFDebugSession.formatError(e);
				this.tcfLogger.error(`Reset failed: ${message}`);
				this.sendErrorResponse(response, 1, 'Reset failed: {message}', { message });
			}
			return;
		}

		if (command === 'aurix/resetCapabilities') {
			// NOTE: ContextReset.getCapabilities is unreliable on some AURIX agents and can
			// hang until the command timeout (see the reset handler above, which avoids it
			// entirely). Use a short dedicated timeout here so this diagnostic fails fast
			// instead of silently sitting there for 30+ seconds.
			const oldTimeout = (this.tcfClient as any).commandTimeout;
			try {
				this.tcfClient.setCommandTimeout(5_000);
				const caps = await this.tcfClient.getResetCapabilities();
				this.tcfLogger.log(
					caps.length > 0
						? `ContextReset.getCapabilities: ${caps.map(c => `${c.Type}${c.Description ? ` (${c.Description})` : ''}`).join(', ')}`
						: 'ContextReset.getCapabilities returned no reset types.'
				);
				response.body = { capabilities: caps };
			} catch (e) {
				this.tcfLogger.error(`ContextReset.getCapabilities failed: ${String(e)}`);
				response.body = { capabilities: [], error: String(e) };
			} finally {
				if (typeof oldTimeout === 'number') {
					this.tcfClient.setCommandTimeout(oldTimeout);
				}
			}
			this.sendResponse(response);
			return;
		}

		if (command === 'aurix/addGlobal') {
			const expression = typeof args?.expression === 'string' ? args.expression.trim() : '';
			if (expression !== '' && !this.configuredGlobals.includes(expression)) {
				this.configuredGlobals.push(expression);
			}
			this.sendResponse(response);
			return;
		}

		if (command === 'aurix/liveWatchEvaluate') {
			// One result per item, in order: the view matches them by position.
			const optionalNumber = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined);
			const items: LiveWatchRequestItem[] = (Array.isArray(args?.items) ? args.items : []).map((item: any) => ({
				expression: String(item?.expression ?? '').trim(),
				expanded: Array.isArray(item?.expanded) ? item.expanded.filter((e: unknown) => typeof e === 'string') : [],
				bitOffset: optionalNumber(item?.bitOffset),
				bitWidth: optionalNumber(item?.bitWidth) || undefined,
				hex: item?.hex === true,
				format: isNumberFormat(item?.format) ? item.format : undefined,
				// A peripheral register: read as a raw region.
				address: optionalNumber(item?.address),
				size: optionalNumber(item?.size) || undefined,
			}));
			// `viewId`: the Live Watch instance; its periodic refresh (`live` not false) reads through
			// the instance's live set on the server, sampled every `intervalMs`.
			const viewId = typeof args?.viewId === 'string' && args.viewId !== '' ? args.viewId : undefined;
			const intervalMs = typeof args?.intervalMs === 'number' && Number.isFinite(args.intervalMs) && args.intervalMs > 0 ? args.intervalMs : 1000;
			const live = viewId !== undefined && args?.live !== false ? { viewId, intervalMs, trace: args?.trace === true } : undefined;
			let ctx: string | undefined;
			try {
				ctx = await this.pickLiveWatchContextId();
			} catch {
				ctx = undefined;
			}
			response.body = {
				values: ctx
					? await this.liveWatchEvaluator.evaluate(ctx, items, live)
					: items.map((item) => ({
						name: item.expression,
						expression: item.expression,
						value: '',
						hasChildren: false,
						available: false,
						error: 'No debug context available',
					})),
			};
			this.sendResponse(response);
			return;
		}

		// The Live Watch instance `viewId` stopped refreshing periodically: drop its live set.
		if (command === 'aurix/liveWatchStop') {
			const viewId = typeof args?.viewId === 'string' ? args.viewId : '';
			if (viewId !== '') {
				await this.liveWatchEvaluator.stopLive(viewId);
			}
			this.sendResponse(response);
			return;
		}

		if (command === 'aurix/liveWatchWrite') {
			const expression = typeof args?.expression === 'string' ? args.expression.trim() : '';
			const value = typeof args?.value === 'string' ? args.value : String(args?.value ?? '');
			if (!expression) {
				this.sendErrorResponse(response, 0, 'No expression given');
				return;
			}
			try {
				const scope = (await this.pickContextIdForRunningWatch()) ?? (await this.pickAnySuspendedContextId());
				if (!scope) {
					this.sendErrorResponse(response, 0, 'No debug context to evaluate {expression} in', { expression });
					return;
				}
				response.body = { result: await this.assignExpression(scope, expression, value) };
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, 'Could not set {expression}: {message}', { expression, message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		// A data breakpoint from a Live Watch row or the editor: `{ expression, access, inFrame?, frameId? }`,
		// access `write`, `read` or `readWrite`.
		if (command === 'aurix/addDataBreakpoint') {
			const expression = typeof args?.expression === 'string' ? args.expression.trim() : '';
			if (!expression) {
				this.sendErrorResponse(response, 0, 'No expression given');
				return;
			}
			try {
				const frameId = typeof args?.frameId === 'number' ? args.frameId : undefined;
				response.body = await this.addViewDataBreakpoint(expression, args?.access ?? 'write', args?.inFrame === true, frameId);
				this.sendResponse(response);
			} catch (e) {
				this.sendErrorResponse(response, 0, 'Cannot watch {expression}: {message}', { expression, message: AurixTCFDebugSession.formatError(e) });
			}
			return;
		}

		// Fall back to default behavior for unknown custom requests.
		await super.customRequestAsync(command, response, args, request);
	}

	/**
	 * Data breakpoints set from the Live Watch or the editor, by TCF ID. An extension cannot add
	 * data breakpoints to VS Code's view, so their IDs are not ours: they are shown like other
	 * clients' breakpoints, as function breakpoints named `expression [access]` (a local by its
	 * address), which can be disabled and removed there. They belong to this session, and go with it.
	 */
	private liveWatchBreakpoints = new Map<string, BreakpointData>();
	private liveWatchBreakpointCount = 0;

	/**
	 * Sets a data breakpoint on `expression`. Without `inFrame` it is meant as the Live Watch
	 * evaluates it (globals, `x@1`), resolved by the server. With `inFrame` (the editor) it is
	 * evaluated in frame `frameId`, else in the focused core's top frame when that core is halted,
	 * so a local is watched at its address there (see `dataBreakpointTarget`).
	 */
	private async addViewDataBreakpoint(
		expression: string, access: DebugProtocol.DataBreakpointAccessType, inFrame: boolean, frameId: number | undefined,
	): Promise<{ id: string; name: string }> {
		const mode = access === 'read' ? ACCESS_READ : access === 'readWrite' ? ACCESS_READ | ACCESS_WRITE : ACCESS_WRITE;
		const accessName = access === 'read' ? 'read' : access === 'readWrite' ? 'read/write' : 'write';
		/* eslint-disable @typescript-eslint/naming-convention */
		let where: Pick<BreakpointData, 'Location' | 'Address' | 'Size' | 'ContextIds'>;
		const frame = frameId !== undefined ? this.tryResolveFrame(frameId) : {};
		const halted = this.focusedCoreContext && this.suspendedContextIds.has(this.focusedCoreContext) ? this.focusedCoreContext : undefined;
		const scope = inFrame ? frame.stack ?? frame.ctx ?? halted : undefined;
		if (scope) {
			const t = await this.dataBreakpointTarget(scope, expression);
			if (!t) {
				throw new Error('not stored in memory');
			}
			where = t.expression !== undefined
				? { Location: t.expression, ContextIds: t.context ? [t.context] : undefined }
				: { Address: `0x${(t.address ?? 0).toString(16)}`, Size: t.size, ContextIds: t.context ? [t.context] : undefined };
		} else {
			// `x@hsm` is the HSM's variable, watched by the HSM, `x@scr` the SCR's, watched by the SCR;
			// any other expression on the TriCore cores.
			const written = splitLiveWatchCore(expression).core;
			const owner = written === 'hsm' || written === 'scr' ? await this.contextIdOfCoreRef(written) : undefined;
			where = { Location: expression, ContextIds: owner ? [owner] : undefined };
		}
		const name = `${where.Location ?? where.Address} [${accessName}]`;
		const known = Array.from(this.liveWatchBreakpoints.values()).find(p =>
			p.Location === where.Location && p.Address === where.Address && p.AccessMode === mode);
		if (known) {
			return { id: known.ID, name };
		}
		this.liveWatchBreakpointCount += 1;
		const props: BreakpointData = {
			ID: `viewwatch-${process.pid}-${Date.now().toString(36)}-${this.liveWatchBreakpointCount}`,
			Enabled: true,
			BreakpointType: BreakpointType.Hardware,
			AccessMode: mode,
			...where,
		};
		/* eslint-enable */
		// In the breakpoint queue: a sync running meanwhile would send its list without it.
		return await this.serializeBreakpoints(async () => {
			this.liveWatchBreakpoints.set(props.ID, props);
			await this.tcfClient.sendCommand(new AddBreakpointsCommand(props));
			const st = await this.tcfClient.sendCommand(new GetStatusBreakpointsCommand(props.ID)).catch(() => undefined);
			const inst = st?.Instances ?? [];
			if (!inst.some(i => !i.Error)) {
				this.liveWatchBreakpoints.delete(props.ID);
				await this.tcfClient.sendCommand(new RemoveBreakpointsCommand([props.ID])).catch(() => undefined);
				throw new Error(st?.Error ?? inst.find(i => i.Error)?.Error ?? 'not planted');
			}
			return { id: props.ID, name };
		});
	}
}
