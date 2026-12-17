# Tcl command reference

<!-- Generated from crates/core/src/help.rs by `UPDATE_DOCS=1 cargo test -p aurix-core reference`. Do not edit. -->

The commands aurix-dbg understands in cfg scripts, on the Tcl console (`aurix-hub tcl`, or telnet to the port `list_sessions` reports), as `monitor` commands in the VS Code Debug Console or GDB, in `configCommands` and in debugger actions. They follow OpenOCD where OpenOCD has the same command.

The same text is available at runtime: `help` lists the commands, `help <command>` describes one and its subcommands, and `help <word>` searches the descriptions (`monitor help srst`). `usage <command>` shows only the arguments. Procs of cfg scripts appear there too when the script documents them with `add_help_text` and `add_usage_text`.

Notation: `<value>` is a value to fill in, `[...]` is optional, `a|b` is one of the choices.

## Contents

- [Session setup](#session-setup)
- [Probe (adapter)](#probe-adapter)
- [Taps and targets](#taps-and-targets)
- [Target objects (`<target> ...`)](#target-objects-target-)
- [Reset](#reset)
- [Run control](#run-control)
- [Memory and registers](#memory-and-registers)
- [Breakpoints and watchpoints](#breakpoints-and-watchpoints)
- [Core-specific (`tricore`, `cortex_m`, `gtm_mcs`, `xc800`)](#core-specific-tricore-cortex_m-gtm_mcs-xc800)
- [Flash](#flash)
- [User configuration blocks (`ucb`, TC3xx)](#user-configuration-blocks-ucb-tc3xx)
- [Trace (`mcds`, TC37x miniMCDS)](#trace-mcds-tc37x-minimcds)
- [Reverse debugging (`reverse`)](#reverse-debugging-reverse)
- [Server, ports and logging](#server-ports-and-logging)
- [Scripting](#scripting)
- [TAS adapter (`adapter driver tas_client`)](#tas-adapter-adapter-driver-tas_client)
- [winIDEA adapter (`adapter driver winidea`)](#winidea-adapter-adapter-driver-winidea)
- [BlueBox adapter (`adapter driver bluebox`)](#bluebox-adapter-adapter-driver-bluebox)
- [Accepted for OpenOCD compatibility](#accepted-for-openocd-compatibility)

## Session setup

### `init`

```
init
```

Connect to the probe and the target, examine the cores and start the servers.

Runs the `init_targets` and `init_board` procs of the cfg first. A cfg that ends without `init` (and without `noinit`) gets one from the server once all scripts ran.

### `noinit`

```
noinit
```

Do not run `init` after the cfg scripts.

### `shutdown`

```
shutdown
```

Stop the server.

### `transport select`

```
transport select [ifxdap|dap|jtag]
```

Select the transport; without an argument, show it.

Every adapter talks DAP to the device, so the name is only checked. Default `ifxdap`.

### `transport list`

```
transport list
```

List the transports (`ifxdap`).

### `reset_config`

```
reset_config [<option> ...]
```

Set the reset options; without arguments, show them.

Two options have an effect:

- `connect_assert_srst`: `init` connects with a reset and halts the cores at the reset vector. Needed for a device locked with a debug password (`adapter debug_password`) and for an application that keeps the debugger out.
- `connect_deassert_srst`: connect to the running target without a reset (hot attach, default).

The others (`srst_only`, `trst_and_srst`, `srst_nogate`, ...) are stored and shown, without effect. Ignored by the winIDEA adapter: the winIDEA workspace decides how it connects.

## Probe (adapter)

### `adapter driver`

```
adapter driver <name>
```

Select the probe driver: `tas_client`, `sim`, `winidea`, `bluebox`.

`tas_client` talks to a TasServer (miniWiggler, DAS), `winidea` drives a winIDEA instance through its SDK, `bluebox` talks to an iSYSTEM BlueBox over USB without winIDEA, `sim` is the built-in simulated TC37x. Default `tas_client`. The server's `--adapter` option overrides the cfg's choice. Must come before the driver's own commands.

### `adapter name`

```
adapter name
```

The driver in use (after any `--adapter` override).

Cfg scripts branch on it to skip what a backend cannot do: `if {[adapter name] eq "tas_client"} { ... }`.

### `adapter list`

```
adapter list
```

List the drivers this build supports.

### `adapter speed`

```
adapter speed [<kHz>]
```

Set the DAP clock; without an argument, show it.

Default 5000. Applies at once when given after `init`. The BlueBox rounds down to 100 MHz divided by an integer (1 to 25 MHz).

### `adapter serial`

```
adapter serial <serial>
```

Pick the probe by serial number when several are plugged in.

### `adapter debug_password`

```
adapter debug_password [none | -env <variable> | <PW0> .. <PW7>]
```

Set the debug password of a locked device (`UCB_DBG`); without an argument, say whether one is set.

The eight words are hex (`0x` optional), PW0 first; one token of 64 hex digits is taken as well. `-env` reads them from an environment variable, so a cfg under version control need not hold the password. The words are never logged. A locked device takes the password only in the window right after a reset, so the session also needs `reset_config connect_assert_srst`.

### `adapter srst|assert|deassert|usb|gpio`

```
adapter srst|assert|deassert|usb|gpio ...
```

Ignored with a warning: the probes drive reset themselves.

### `probe_lost_timeout`

```
probe_lost_timeout [<ms>]
```

How long the probe may be gone before the debug sessions end; without an argument, show it.

Covers an unplugged or powered-off BlueBox or miniWiggler and a TasServer that went away. `0` keeps reconnecting for ever. Default 1000 ms.

## Taps and targets

### `ifxdap newtap`

```
ifxdap newtap <chip> <tap> -irlen <n> [-expected-id <id>] ...
```

Declare a DAP tap `<chip>.<tap>`.

`init` checks the device's JTAG ID against the `-expected-id` values (none: no check). `-ircapture`, `-irmask`, `-enable`, `-disable`, `-ignore-version` and `-ignore-bypass` are accepted and ignored.

### `ifxdap names`

```
ifxdap names
```

List the declared taps.

### `jtag newtap`

```
jtag newtap <chip> <tap> -irlen <n> [-expected-id <id>] ...
```

Same as `ifxdap newtap`.

### `jtag names`

```
jtag names
```

List the declared taps.

### `jtag tapisenabled`

```
jtag tapisenabled <tap>
```

Always `1`.

### `ocmts create`

```
ocmts create <name> -chain-position <tap>
```

Declare the on-chip debug system (OCMTS) behind a tap.

Every TriCore target needs one (`target create ... -ocmts <name>`).

### `ocmts names`

```
ocmts names
```

List the declared OCMTS.

### `target create`

```
target create <name> <type> [<option> ...]
```

Create a target (a core) and a command of the same name.

Types: `tricore`, `cortex_m` (the HSM), `gtm_mcs` (a GTM MCS channel), `xc800` (the SCR). The options are those of `<target> configure`; a TriCore target needs `-ocmts`. The new target becomes the current one.

### `target names`

```
target names
```

List the targets.

### `target current`

```
target current
```

The current target, which commands without a target prefix act on.

### `target types`

```
target types
```

List the target types (`tricore cortex_m gtm_mcs xc800`).

### `target count`

```
target count
```

The number of targets.

### `target number`

```
target number <n>
```

The name of target number `<n>`.

### `target smp`

```
target smp ...
```

Ignored with a warning; `ocds sync tl1` runs the cores together.

### `targets`

```
targets [<name>]
```

Make `<name>` the current target; without an argument, list the targets and their state.

## Target objects (`<target> ...`)

### `<target> configure`

```
<target> configure <option> <value> ...
```

Change a target's options.

- `-event <event> <body>`: Tcl run on an event (see `<target> invoke-event`).
- `-coreid <n>`: the core number.
- `-dbgbase <address>`: the base of the core's debug registers.
- `-ocmts <name>`: the OCMTS the TriCore sits behind (cannot be changed later).
- `-chain-position <tap>`: the tap.
- `-module <0..9>`, `-channel <0..7>`, `-rambase <address>`, `-ramsize <bytes>`: GTM MCS only. `-ramsize` is the MCS RAM per module (default 12 KB, as on the TC37x) and applies to every channel of the module.
- `-defer-examine`: do not examine the core at `init` (cores that start later).
- `-work-area-*`, `-endian`, `-rtos`, `-gdb-port`, `-gdb-max-connections`: stored for `cget`, no effect.

### `<target> cget`

```
<target> cget <option> [<event>]
```

Read a target option back (`cget -event <event>` gives the handler).

### `<target> curstate`

```
<target> curstate
```

The run state: `halted`, `running`, `reset`, `unknown`.

### `<target> debug_reason`

```
<target> debug_reason
```

Why the target last halted.

### `<target> was_examined`

```
<target> was_examined
```

`1` once the core was examined.

### `<target> examine_deferred`

```
<target> examine_deferred
```

`1` when the target was created with `-defer-examine`.

### `<target> invoke-event`

```
<target> invoke-event <event>
```

Run the target's handler for an event now.

Events fired by the server: `examine-start`, `examine-end`, `examine-fail`, `halted`, `debug-halted`, `resume-start`, `resumed`, `resume-end`, `step-start`, `step-end`, `reset-start`, `reset-assert-pre`, `reset-assert` (replaces the probe's reset when set), `reset-assert-post`, `reset-deassert-pre`, `reset-deassert-post`, `reset-init`, `reset-end`.

### `<target> eventlist`

```
<target> eventlist
```

List the target's event handlers.

### `<target> arp_examine`

```
<target> arp_examine
```

Examine the core.

### `<target> arp_poll`

```
<target> arp_poll
```

Poll every target's run state.

### `<target> arp_halt`

```
<target> arp_halt
```

Request a halt without waiting for it.

### `<target> arp_resume`

```
<target> arp_resume
```

Resume the core.

### `<target> arp_step`

```
<target> arp_step
```

Step one instruction.

### `<target> arp_reset`

```
<target> arp_reset assert|deassert <halt>
```

One half of the reset sequence, for `reset-assert` handlers.

### `<target> arp_waitstate`

```
<target> arp_waitstate halted|running|reset|unknown <ms>
```

Wait until the core is in the given state.

### `<target> <command>`

```
<target> <command> ...
```

Run any other command on this target instead of the current one.

E.g. `cpu1 mdw 0x70000000 4`, `cpu1 halt`, `cpu2 tricore irq_mask off`.

## Reset

### `reset`

```
reset [run|halt|init]
```

Reset the chip (default `run`).

`halt` halts the cores at the reset vector; `init` also runs the targets' `reset-init` handlers. The sequence fires `reset-start`, `reset-assert-pre`/`-post`, `reset-deassert-pre`/`-post` and `reset-end` on every target. With `reset_hook` set, the hook proc gets the request instead. A probe that can only reset with a halt (BlueBox) resets as `reset halt` and resumes the cores after `reset-end` for `reset run`.

### `reset_hook`

```
reset_hook [<proc>]
```

Send every reset request to `<proc> <mode>`; without an argument, show the hook.

Requests from Tcl, the debugger frontends, the API and `program` all go to the proc. A `reset` inside the proc runs the built-in sequence. An empty name removes the hook. `fs26_sbc.cfg` uses this to reset through the FS26.

### `ocds_found_off`

```
ocds_found_off
```

1 if OCDS was found off since the last call, else 0; each call clears it.

Set when a power-on class reset (debugger reset, SBC reset, power cycle) cleared OCDS and it had to be switched on again, or when a probe that owns OCDS (BlueBox) had to bring the target back into debug mode. Not set when the device watch (`reset_watch`) restored OCDS within its threshold. A 1 means the application may have started without seeing the debugger (e.g. `fs26_sbc.cfg` then disarms the FS26 watchdog again with the next reset). To count resets, use `reset_info`.

### `reset_info`

```
reset_info
```

What the device watch saw of resets, as a dict.

Keys: `count` (resets since the connection, not counting the server's own), `last_ms` (when the last one was seen, as `clock milliseconds`), `latency_ms` (upper bound of the time the device ran without OCDS; empty while unknown), `restored` (OCDS is on again), `late` (restored later than the threshold, or not at all), `watching` (the watch is active in this session). To detect resets, compare `count`: OCDS may already be on again when a script looks.

### `reset_watch`

```
reset_watch [on|off] | threshold [<ms>] | slice [<ms>]
```

Show or set the device watch, which switches OCDS on again at the access that reports a reset.

- `on|off`: switch the watch (default on).
- `threshold <ms>`: a restore later than this after the device answers again counts as late and sets `ocds_found_off` (default 15).
- `slice <ms>`: during Tcl waits (`sleep`, `after`) the device is accessed this often, so that a reset is also answered while a script waits (default 5).

Applies to resets the server did not do itself. While the boot ROM keeps the device locked, every following access tries again, for up to 3 s. Only for TriCore cores whose OCDS the server drives (not with the BlueBox or winIDEA). The re-examination after the reset (triggers, `examine-end` handlers) follows in the background poll.

### `ocd_process_reset`

```
ocd_process_reset <mode>
```

Same as `reset <mode>` (OpenOCD's name for it).

### `attach_mode`

```
attach_mode [passive|hot|halt|reset_halt|reset_run]
```

How `init` attaches to the board (default `hot`); set before `init`.

Runs after the cfg's `init_board`.

- `passive`: writes no register. The targets are not examined (OCDS and triggers stay as they are); TL1 sync, peripheral suspend and the device watch stay off. Memory reads work; resets and halts are refused.
- `hot`: attach to what runs, without reset or halt. The TL1 routing and the peripheral suspend are written; modules still pending or locked are reported (`attach_status`).
- `halt`: `hot`, then halt all cores where the application is (`halt_all`). If a halt is not safe (modules the application locked before their suspend was written, or a reason from `halt_check_hook`), first a running reset through `reset_hook` and `attach_run_ms` of running.
- `reset_halt`, `reset_run`: `reset halt` or `reset run`, through `reset_hook`.

### `attach_run_ms`

```
attach_run_ms [<ms>]
```

How long `attach_mode halt` lets the application run after its reset before the halt (default 100).

### `attach_status`

```
attach_status
```

The attach mode, the modules without suspend and why a halt is not safe now, as a dict.

Keys: `mode`, `pending` and `locked` (module names), `halt_unsafe` (empty when a halt is safe).

### `halt_check_hook`

```
halt_check_hook [<proc>]
```

A proc that returns why a halt is not safe now ("" when it is); without an argument, show it.

Used by `attach_mode halt` (a reason makes it reset first) and reported by `attach_status`. An empty name removes it. Example: `fs26_sbc.cfg` returns the FS26 watchdog state while it is not known to be disarmed.

### `reset_settle`

```
reset_settle <max_ms> <quiet_ms>
```

Let the device run until no reset came for `quiet_ms`, for up to `max_ms`; returns a dict.

Keys: `settled` (1 if quiet in time), `resets` (seen during the wait), `elapsed` (ms), `down` (ms the device has not answered at the end). Each reset on the way is answered at once (OCDS, TL1 routing, peripheral suspend). Use it e.g. to wait until the application has disarmed an external watchdog. Counted as a reset: one the device watch saw, STM0 restarting from a lower value, or the device not answering for a while and coming back with OCDS off.

### `hsm autostart`

```
hsm autostart [on|off]
```

Release the HSM from its boot ROM breakpoint after a reset (default on).

After a halting reset the boot ROM holds the HSM at its first instruction, and a bootloader that waits for the HSM (HSM2HTS) hangs. With `on`, when the HSM boots (PROCONHSMCFG.HSMBOOTEN) or an HSM target exists, the server checks the HSM after every reset, releases it if held and waits for it to report ready (`hsm ready_ms`) before TL1 is latched or the cores resume. No HSM target is needed. An HSM whose firmware closed the debug window cannot be released: the server warns after a halting reset. An HSM that stays halted is taken off TL1. `off`: leave the HSM at the breakpoint, to debug its boot.

### `hsm ready_ms`

```
hsm ready_ms [<ms>]
```

How long to wait for HSM2HTS READY|ACTIVE after the release (default 2000).

### `hsm release`

```
hsm release
```

Release the HSM from its boot ROM breakpoint now, if it is held there; 1 if released.

### `hsm wait_ready`

```
hsm wait_ready [<ms>]
```

Wait for HSM2HTS READY|ACTIVE; 1 when ready, 0 after the time.

### `hsm status`

```
hsm status
```

What the server knows of the HSM, as a dict.

Keys: `boots`, `ssw_waits` (from PROCONHSMCFG), `target` (an HSM target exists), `last` (result of the last release: `off`, `not_held`, `blocked`, `released`, `failed`).

### `suspend add`

```
suspend add <module>|cores [soft|hard|off] | <name> -ocs <addr> -clc <addr> -accen <addr> [soft|hard|off]
```

Suspend a peripheral module while the cores are halted (OCS.SUS).

- `soft` (default): the module finishes what it is doing. `hard`: its clock stops (the only mode of GPT12). `off`: writes SUS=0, e.g. to clear a suspend an earlier session left.
- `cores`: the STM of every TriCore core.
- Module names are looked up in the chip's bundled SVD (`<MODULE>.OCS`, `.CLC`, `.ACCEN0`); the second form gives the addresses.

The OCS is written only when the write can land (module enabled, CLC.DISS=0, and ACCEN0 lets the debugger write): right after every reset, by the background poll while the cores run, before a pause, and when a halt is seen. States (`suspend status`): `pending`, `done`; `locked`: the application locked the module first, until the next reset; `refused`: the write did not take after two tries; `idle`: not enabled after 5 s of run time since a reset or resume, then checked every 2 s. Nothing is suspended unless listed. Equivalent of winIDEA's SuspendPeripheralsWhileStopped. Not with a probe that owns OCDS (winIDEA).

### `suspend remove`

```
suspend remove <name>
```

Take a module off the suspend list (its OCS stays as it is).

### `suspend clear`

```
suspend clear
```

Empty the suspend list.

### `suspend list`

```
suspend list
```

The suspend list: name, mode and the OCS, CLC and ACCEN0 addresses of each module.

### `suspend status`

```
suspend status
```

Each listed module's suspend state, as a dict.

Per module: `name`, `mode`, `state` (`pending`, `idle`, `done`, `locked`, `refused`; see `suspend add`), `after_ms` and `from` (when the suspend was written while the cores ran, counted from the reset or the last resume as `from` says; empty when written while halted), `ocs`.

### `suspend now`

```
suspend now
```

Try every pending module now; returns the names still pending.

### `suspend pending`

```
suspend pending [locked]
```

The modules still without their suspend (or only those locked by the application).

## Run control

### `halt_all`

```
halt_all [<timeout_ms>]
```

Halt all cores together as the debugger's pause does; 1 when halted.

Writes the suspend of pending peripheral modules first, then halts through TL1 (without TL1 sync: every core). Acts on the debug registers directly, so it also works in a handler right after a reset. Waits up to `timeout_ms` (default 1000).

### `halt`

```
halt [<ms>]
```

Halt the current target and wait for it (default 5000 ms).

### `wait_halt`

```
wait_halt [<ms>]
```

Wait until the current target halts (default 5000 ms).

### `resume`

```
resume [<address>]
```

Resume the current target, at `<address>` if given.

### `step`

```
step [<address>]
```

Step one instruction on the current target, from `<address>` if given.

With TL1 sync (`ocds sync tl1`), all cores run for the instruction unless `ocds step single`.

### `poll`

```
poll [on|off]
```

Show the current target's state; `on`/`off` switches the background poll.

The background poll notices halts and resets; it runs every `polling_period`.

### `polling_period`

```
polling_period [<ms>]
```

Set how often the background poll runs; without an argument, show it.

Default 10 ms (15 ms on the BlueBox unless the cfg sets it).

## Memory and registers

### `mdw`

```
mdw ['phys'] <address> [<count>]
```

Display 32-bit words.

### `mdh`

```
mdh ['phys'] <address> [<count>]
```

Display 16-bit halfwords.

### `mdb`

```
mdb ['phys'] <address> [<count>]
```

Display bytes.

### `mww`

```
mww ['phys'] <address> <value> [<count>]
```

Write a 32-bit word (`<count>` times).

### `mwh`

```
mwh ['phys'] <address> <value> [<count>]
```

Write a 16-bit halfword (`<count>` times).

### `mwb`

```
mwb ['phys'] <address> <value> [<count>]
```

Write a byte (`<count>` times).

### `mww_seq`

```
mww_seq <address> <value> [<address> <value> ...]
```

Write 32-bit words to several addresses in one transaction, in order.

For run-control sequences on debug registers. On the BlueBox they go in one message, and writes after a failed one may have run too; the error names the first failed write. On TAS nothing runs after a failed write.

### `read_memory`

```
read_memory <address> 8|16|32|64 <count> ['phys']
```

Read `<count>` values and return them as a Tcl list (at most 65536).

### `write_memory`

```
write_memory <address> 8|16|32|64 <list> ['phys']
```

Write the values of a Tcl list.

### `reg`

```
reg [<register> [<value>]]
```

Show all registers of the current target, or read or write one by name or number.

### `daq`

```
daq [status | gap [<bytes>] | merge [0|1]]
```

Show the live sampling (DAQ) sessions and what the probe can take.

Sessions are opened on the DAQ WebSocket; this command only shows them.

- `gap [<bytes>]`: how far the sampler may over-read to merge two points into one bus access (never in peripheral space).
- `merge [0|1]`: 1 (default) reads due points with the run-state poll's access, 0 reads them separately.

## Breakpoints and watchpoints

### `bp`

```
bp [<address> <length> ['hw']]
```

Set a hardware breakpoint on the current target; without arguments, list them.

### `rbp`

```
rbp all|<address>
```

Remove a breakpoint, or all of them.

### `wp`

```
wp [<address> <length> [r|w|a]]
```

Set a watchpoint (default `a`: any access); without arguments, list them.

Value and mask conditions are not supported. On the TriCore a watchpoint matches accesses that start inside the range; the end is exclusive.

### `rwp`

```
rwp all|<address>
```

Remove a watchpoint, or all of them.

## Core-specific (`tricore`, `cortex_m`, `gtm_mcs`, `xc800`)

### `ocds sync`

```
ocds sync [tl1|none]
```

Halt, resume and step all cores together through trigger line TL1 (`tl1`), or each core alone (`none`, default).

With `tl1`, a halt of one core stops all TL1 members (`ocds tl1_members`) and every suspended peripheral (`suspend add`) in the same cycle, and a resume starts them in the same cycle. Steps follow `ocds step`. Sets `tricore tl1_halt` and `tricore tl1_step` on every core. The TL1 routing is written at the attach and again after every power-on class reset; an attach that finds cpu0 halted halts all cores. Can be set before or after `init`. Not with a probe that owns OCDS (winIDEA).

### `ocds tl1_members`

```
ocds tl1_members [<list>]
```

What TL1 suspends: any of `cpus hsm dma hssl` (default all four).

`cpus` is CPU0-5, `hssl` is HSSL0. `hsm` only takes effect with an HSM target.

### `ocds step`

```
ocds step [all|single]
```

With TL1 sync: a step runs all cores for the instruction (default), or only the stepping one.

`single` keeps the other cores halted (sets `tricore tl1_step off` on every core).

### `ocds step_timers`

```
ocds step_timers [run|frozen]
```

With TL1 sync: the STMs run during a step (default) or stay stopped.

`frozen` keeps the cores' suspend-out (DBGSR.SUSP) set from the halt until the next resume, so a step does not advance the timers.

### `ocds tl1_force`

```
ocds tl1_force
```

Pulse TL1 once: all TL1 members halt in the same cycle (latched by capture-and-hold).

### `tricore tl1_halt`

```
tricore tl1_halt [on|off]
```

Let a halt request also pulse trigger line TL1, so every core stops with this one.

Set on every core by `ocds sync tl1`.

### `tricore tl1_step`

```
tricore tl1_step [on|off]
```

Run all cores for an instruction step, not only the stepping one.

Set on every core by `ocds sync tl1` with `ocds step all` (default); `ocds step single` clears it.

### `tricore irq_mask`

```
tricore irq_mask [off | on | step step_over step_out]
```

Mask interrupts during steps of the given kinds.

Like winIDEA's `DisableIRQ_Step`, `DisableIRQ_StepOver` and `DisableIRQ_RunUntilReturn`. `on` selects all three. The application keeps seeing its own ICR.IE in the Registers view. `tc3xx_ocds.cfg` enables all three.

### `tricore triggers`

```
tricore triggers
```

List the core's hardware triggers (TriCore TRx, Cortex-M FPB/DWT, MCS breakpoints).

### `tricore mdw`

```
tricore mdw <address> [<count>]
```

Display words as the core sees them (HSM RAM, boot ROM, local scratchpads).

### `cortex_m ...`

```
cortex_m ... triggers | mdw <address> [<count>]
```

Same as `tricore`, for the HSM; `triggers` lists FPB and DWT comparators.

### `gtm_mcs ...`

```
gtm_mcs ... triggers | mdw <address> [<count>]
```

Same as `tricore`, for an MCS channel.

### `xc800 ...`

```
xc800 ... triggers | mdw <address> [<count>]
```

Same as `tricore`, for the SCR.

`triggers` lists its hardware breakpoints. `mdw` takes the SCR's virtual addresses: code 0x0000-0xFFFF, XDATA 0x10000, IRAM 0x20000-0x200FF, SFRs 0x40000-0x7FFFF (page in bits 17:15, page register in bits 14:8; TC3xx UM Table 558). Only while the SCR is halted. The SFR window can also be read from the other cores' TCF contexts (the Peripheral View does).

## Flash

### `flash bank`

```
flash bank <name> <driver> <base> <size> <chip_width> <bus_width> <target> [<option> ...]
```

Declare a flash bank (drivers `tc3x_eflash`, `aurix_eflash`), or replace the one of that name.

The device setting declares all banks of the chip; a board cfg needs this only for other sizes.

### `flash banks`

```
flash banks
```

List the flash banks (also `flash list`).

### `flash info`

```
flash info <bank>
```

Probe a bank and show its geometry (also `flash probe`).

### `flash erase_check`

```
flash erase_check <bank>
```

Show which sectors of a bank are erased.

### `flash loader`

```
flash loader [on|off]
```

Program PFLASH and DFLASH through the RAM flash loader on cpu0 (default on).

Used by `flash write_image` and `flash write_images`. The loader runs from the start of cpu0's PSPR, with its buffers at the start of cpu0's DSPR; that RAM is overwritten. It disables the CPU0 and safety watchdogs until the next reset; cpu0's registers are restored afterwards. If the loader cannot start, the debugger programs the flash itself; `off` always does.

### `flash erase_sector`

```
flash erase_sector <bank> <first> <last>|last
```

Erase sectors of a bank.

### `flash write_image`

```
flash write_image [erase] [incremental] [unlock] <file> [<offset> [<type>]]
```

Program an image (ELF, HEX, S-record, binary).

`incremental` only programs the sectors that differ. Non-cached PFLASH data, UCB data and data outside the flash banks are handled as for `flash write_images`. On the winIDEA adapter the file goes to winIDEA's own download.

### `flash write_images`

```
flash write_images [erase] [incremental] [unlock] [verify] [-offset <offset>] [-type <type>] <file> ...
```

Program several images in one go.

The files are merged first (later files win), so a file cannot erase what an earlier one programmed into a shared sector. `-offset` and `-type` apply to the file that follows them. Data linked to the non-cached PFLASH addresses (segment 0xA, e.g. the iLLD startup code at 0xA0000000) is programmed and verified at the cached address of its bank (0x8...); the same bytes at both addresses are fine, different ones in one file are an error. UCB data and data outside the flash banks (e.g. initialized RAM sections in a post-build HEX) are skipped with a warning; an image with no data in any flash bank is an error. DFLASH data is programmed where a `flash bank` covers it; the rest of a 4 KB DFLASH sector that has to be erased is lost.

### `flash verify_image`

```
flash verify_image <file> [<offset> [<type>]]
```

Same as `verify_image`.

### `verify_image`

```
verify_image <file> [<offset> [<type>]]
```

Compare an image with the target's memory.

### `program`

```
program <file> [preverify] [verify] [reset] [exit] [<offset>]
```

Reset, program and optionally verify, reset and exit (OpenOCD's `program`).

Runs `init` first if needed, resets with `reset init`, and skips programming when `preverify` finds the image already there.

### `aurix_eflash fallback`

```
aurix_eflash fallback <bank> [on|off]
```

Accepted: the command sequences (OpenOCD's fallback mode) are always used.

## User configuration blocks (`ucb`, TC3xx)

### `ucb read`

```
ucb read [-json] [-reveal] [<UCB>]
```

Read all UCBs from the device and show them (one UCB in detail).

Words the DMU protects (passwords of a CONFIRMED UCB, a CONFIRMED read-protected UCB) are not read but shown as unreadable. The first readout of a chip is saved as its baseline (Infineon data is compared with it). Passwords and HSM keys are masked unless `-reveal`. `-json` is the structure the REST/MCP operations and the VS Code UCB panel use.

### `ucb show`

```
ucb show [-json] [-reveal] [<UCB>]
```

Like `ucb read`, from the last readout.

### `ucb set`

```
ucb set <UCB>.<word>[.<field>] <value> | <UCB>.PW <PW0> .. <PW7>
```

Stage a change (not written yet).

Values are numbers, `yes`/`no`, an option label (e.g. `{Internal flash}`) or a sector list (`S0-S3, S10`, `none`). Boot mode header IDs and checksums are computed. Read-only UCBs (SSW, USER, TEST, REDSEC, RETEST, spare) are refused.

### `ucb confirm`

```
ucb confirm <UCB>
```

Stage UNLOCKED -> CONFIRMED (an over-program, no erase).

Refused by the review until a reset after the UNLOCKED write showed that the setting works.

### `ucb unset`

```
ucb unset <UCB>
```

Discard the staged changes of one UCB.

### `ucb discard`

```
ucb discard
```

Discard all staged changes.

### `ucb staged`

```
ucb staged [-json]
```

List the UCBs with staged changes.

### `ucb compare`

```
ucb compare [-json] [-close] [[-offset <o>] [-type <t>] <file> ...]
```

Compare the device's UCBs with the UCB records of image files, field by field.

Shows per UCB whether the files hold ORIG, COPY or both, and per field the device and the file value. Without files it compares again with the files loaded last (e.g. after `ucb apply`); `-close` forgets them. Passwords are compared but not shown.

### `ucb apply`

```
ucb apply all | <UCB> | <UCB>.<word>[.<field>] | <UCB>.PW
```

Stage values from the files of `ucb compare`: everything, one UCB, one word or field, or the password.

Nothing is written: the staged values go through `ucb review` and `ucb write` like any edit. Boot mode header IDs and checksums are computed; read-only UCBs are not applied (`all` lists them).

### `ucb revert`

```
ucb revert all | <UCB> | <UCB>.<word>[.<field>] | <UCB>.PW
```

Put staged values back to the device's (the counterpart of `ucb apply`, while comparing).

### `ucb review`

```
ucb review [-json] [[-offset <o>] [-type <t>] <file> ...]
```

Check the staged changes (or the UCB records of image files) and get the token for `ucb write`.

Runs the general checks (confirmation codes, reserved bits, what the DMU allows in the current state, passwords) and the per-UCB ones (a valid boot header remains and its start address holds code, no debugger lock-out, HSM code before HSM boot, SWAP entries appended, OTP not on erased sectors, ...). Checks that need the PFLASH run only while the cores are halted, otherwise again when writing. Reports the risk: can be undone, undo needs the password, permanent.

### `ucb write`

```
ucb write -token <token> [-confirm <device>] [-noreset] [-json]
```

Write what the last review showed.

Needs the session flag (`--ucb-write`; VS Code: `"ucbWrite": true`), a person (refused through the REST/MCP API) and, for permanent changes, the device name (e.g. `-confirm TC37x`). Halts the cores, reads again, saves a backup, writes COPY before ORIG with read-back, stops at the first DMU error, logs, resets and reads again.

### `ucb restore`

```
ucb restore [-json] <backup.hex>
```

Review a backup (`ucb write` then writes it).

### `ucb password`

```
ucb password <UCB> [<PW0> .. <PW7> | -env <variable> | none]
```

Set the password that disables the protection of a CONFIRMED UCB (BMHD1..3 use BMHD0's).

Never logged. UCB_DBG also uses `adapter debug_password`.

### `ucb unlock`

```
ucb unlock <UCB>
```

Disable Protection with the session password, until `ucb lock` or a reset.

A wrong password makes the DMU refuse further attempts until the next reset.

### `ucb lock`

```
ucb lock
```

Resume Protection.

### `ucb export`

```
ucb export <file>|- [-ucbs {<UCB> ...}] [-state unlocked|confirmed|errored] [-unconfirmed] [-confirmed] [-class <class>] [-changed] [-which orig|copy|both] [-staged] [-json]
```

Write a selection of UCBs (whole 512-byte UCBs) to an Intel HEX file.

Classes: boot, protection, hsm, otp, infineon. `-changed`: differing from the delivery state (Infineon data: from the baseline). `-staged`: the staged content instead of the device's. File `-`: the HEX text is returned (`-json`: in `hex`) instead of written.

### `ucb dir`

```
ucb dir [<directory>]
```

Where baselines, backups and the write log go; default `~/.aurix-dbg/ucb`.

### `ucb status`

```
ucb status [-json]
```

Whether writing is enabled, what is staged.

## Trace (`mcds`, TC37x miniMCDS)

### `mcds arm`

```
mcds arm [-json] [-core 0|1|2] -data <addr> <len> | -program [-filter <addr> <len>] [-data <addr> <len>] [-stop full|halt|manual | -stopat <addr> <len>] [-ticks|-tsu]
```

Arm a miniMCDS trace of one core: data writes into a range, or the program flow.

Switches the MCDS on, clears the 8 KB trace RAM and starts.

- `-data <addr> <len>`: every write into the range.
- `-program [-filter <addr> <len>]`: the program flow, optionally only inside the range. With `-data <addr> <len>` as well: the writes into that range besides, in the same buffer (e.g. the OS variables that say which task or ISR runs).
- `-stop full`: keep the first 8 KB. `halt`: the last 8 KB before the core halts. `manual`: the last 8 KB before `mcds stop`. `-stopat <addr> <len>`: stop when the PC enters the range.
- `-tsu` (default): time stamps only with messages. `-ticks`: a tick message per step, exact but fills the buffer within milliseconds.

`-core` picks the observed CPU (default 0): its program flow, its writes and its halts. The trace is shared with traced DAQ points.

### `mcds plan`

```
mcds plan [-json] <options of mcds arm>
```

Show the register writes `mcds arm` would make, without touching the target.

### `mcds auto`

```
mcds auto [off | <mcds arm options> [-steps]] [-json]
```

Arm the trace on every run of the traced core and read it at the halt.

Each `resume` (not a step) arms it, each halt reads it, so every halt comes with the trace up to it, e.g. `mcds auto -program -stop halt`. Set while the core runs, it arms at once. A run that starts where the last recording halted continues it: the program trace is decoded with the earlier recordings in front, one 8 KB trace RAM's worth in all. `-steps`: steps are recorded too, a source step (step over, into, out) as one recording and an instruction step on its own, each continuing the earlier ones. `off` ends it; without arguments, show the setting. A trace another owner uses or that is still recording is left alone.

### `mcds status`

```
mcds status [-json]
```

Whether a trace is armed, its owner, the write pointer, how full the 8 KB are (a ring stays full after its first lap) and whether it finished.

### `mcds stop`

```
mcds stop [-json]
```

Stop the trace (if it still runs) and read the trace RAM.

### `mcds decode`

```
mcds decode [-json] [<max>]
```

List the events of the last recording: data trace writes with address, value and time; program trace messages raw.

Program flow with source lines needs the code and the symbols: the trace panel and the REST/MCP trace operations decode it.

### `mcds dump`

```
mcds dump <file>
```

Save the last recording (8 KB trace RAM with a winIDEA-style 60-byte header).

### `mcds init`

```
mcds init
```

Switch the MCDS on (clock, enable bits); `mcds arm` does this itself.

## Reverse debugging (`reverse`)

### `reverse on`

```
reverse on [-json] [-target <name>] [-history <n>] [-notrace] [-strict] [-verify] [-maxhits <n>] -region <start> <len> [-private] ...
```

Switch reverse debugging on: save the core's registers and the given RAM regions before every run, step and write.

Saved before every run, step, source step and register or memory write. `reverse back` writes an earlier state back into the halted core, which then really runs again from there.

- `-region <start> <len>`: RAM to save; repeat for more. `-private` after a region: only this core writes it (its stacks, its context save area).
- `-history <n>`: checkpoints kept (default 50, 0: all).
- `-notrace`: do not record each action with the miniMCDS (CPU0).
- `-verify`: read the private regions in full at every checkpoint, also when the decoded writes of the last action say where they changed, and log any difference (a check; slower).

While on, it owns the miniMCDS: `mcds arm` and `mcds auto` are refused. Switched on while the core runs, the current run is recorded up to its halt, without a checkpoint. Not rewound: peripherals, timers, other cores. The TCF/REST operations take the regions from the ELF.

### `reverse off`

```
reverse off [-json]
```

Switch reverse debugging off: the history is dropped, the trace released.

### `reverse status`

```
reverse status [-json]
```

Whether reverse debugging is on, for which core, the checkpoints and the regions.

### `reverse history`

```
reverse history [-json]
```

The checkpoints, oldest first: the action that followed each, where it started and ended.

### `reverse back`

```
reverse back [-json]
```

Restore the checkpoint before the last action into the halted core (by difference against the saved RAM).

Goes back by whole actions. Step Back by line or instruction, re-execution inside an action and Reverse Continue need the code and the symbols: the TCF (VS Code) and REST/MCP operations do them.

### `reverse goto`

```
reverse goto <index> [-json]
```

Restore checkpoint `index` of the history (see `reverse history`).

### `reverse peek`

```
reverse peek <index> <addr> <len>
```

Show bytes of checkpoint `index`'s RAM snapshot (hex), for checking what a restore will write.

## Server, ports and logging

### `tcf_port`

```
tcf_port [<port>|disabled]
```

TCP port of the TCF server (the VS Code extension); default 0: a free port, which the log and the hub report.

### `telnet_port`

```
telnet_port [<port>|disabled]
```

TCP port of the Tcl console; default 0: a free port, which the log and the hub report.

### `gdb_port`

```
gdb_port [<port>|disabled]
```

TCP port of the GDB server; disabled by default.

### `tcl_port`

```
tcl_port [<port>|disabled]
```

TCP port of OpenOCD's Tcl RPC server; disabled by default.

### `api_port`

```
api_port [<port>|disabled]
```

TCP port of the worker's REST and WebSocket API (the hub forwards to it); default 0: a free port.

### `bindto`

```
bindto [<address>]
```

The address the servers listen on; default 127.0.0.1.

### `debug_level`

```
debug_level [0..4]
```

Set the log level: 0 errors, 1 warnings, 2 info (default), 3 debug.

### `log_output`

```
log_output <file>
```

Also write the log to a file.

### `version`

```
version
```

The server version.

## Scripting

### `help`

```
help [<command> | <word>]
```

List the commands, or describe one.

`help <command>` shows a command and its subcommands (`help adapter`, `help cpu0`). Anything else searches the names and descriptions: `help srst` finds `reset_config`. Cfg procs documented with `add_help_text` are included.

### `usage`

```
usage [<command>]
```

Show the arguments of a command (all commands without an argument).

### `add_help_text`

```
add_help_text <command> <text>
```

Document a command, e.g. a proc of a cfg script, for `help`.

### `add_usage_text`

```
add_usage_text <command> <text>
```

Give a command's arguments for `help` and `usage`.

### `script`

```
script <file>
```

Run a Tcl file, looked up in the search directories.

`fs26_sbc.cfg` is part of the server. `tc3xx_ocds.cfg` is too, but already loaded for the device: loading a copy is an error.

### `find`

```
find <file>
```

The path of a file in the search directories.

### `add_script_search_dir`

```
add_script_search_dir <directory>
```

Add a directory to search for `script` and `find`.

### `echo`

```
echo [-n] <text>
```

Print a message to the log.

### `sleep`

```
sleep <ms> [busy]
```

Wait.

## TAS adapter (`adapter driver tas_client`)

### `tas-client host`

```
tas-client host [<host> [<port>]]
```

The TasServer to connect to; without arguments, show it.

### `tas-client device_type`

```
tas-client device_type [<id>]
```

Operate the device as this JTAG ID; without an argument, show it.

For a device the access hardware does not report by itself, e.g. the SCR once the application started its OCDS SoC DAP mode. Must be set before `init`.

### `tas-client targets`

```
tas-client targets
```

List every device the TasServer enumerates.

### `tas-client jtag_scan`

```
tas-client jtag_scan {<ir_width> <ir> <dr_bits> <hex>} ...
```

Raw JTAG scans; returns the shifted-out data.

`<ir_width>` 0 keeps the IR; `<hex>` is shifted LSB first.

## winIDEA adapter (`adapter driver winidea`)

### `winidea workspace`

```
winidea workspace <path>
```

The winIDEA workspace (`.xjrf`) to open.

### `winidea start`

```
winidea start if-required|existing|always
```

Attach to a running winIDEA, start one, or both (default `if-required`).

### `winidea status`

```
winidea status
```

The connection, and the cfg settings this backend ignores.

## BlueBox adapter (`adapter driver bluebox`)

### `bluebox winidea`

```
bluebox winidea <folder>
```

A winIDEA 9.21.417 install to take the probe's kernel and FPGA image from.

### `bluebox kernel`

```
bluebox kernel <file>
```

The probe kernel file (`iC6kKrnl.s`) itself, unchecked.

### `bluebox attach_replay`

```
bluebox attach_replay <trace.jsonl> [<step>]
```

Replay a captured attach after the driver's own bring-up (another target or setup).

### `bluebox status`

```
bluebox status
```

The probe and target the driver connected to.

### `bluebox health`

```
bluebox health
```

Ask the probe about the target connection now: supply, reset latch, debug access.

### `bluebox health_period`

```
bluebox health_period [<ms>]
```

How often the background poll asks the probe about the target connection; 0 never. Default 100 ms.

### `bluebox debug_mode`

```
bluebox debug_mode [standard|wide]
```

The debug channel mode the attach sets up; set before `init`.

`wide`: DAP Wide (default). `standard`: DAP Standard, needed for the SCR (`xc800` target); the DAP clock then stays at 10 MHz or below. `tc3xx_scr_target 1` selects `standard`.

### `bluebox daq`

```
bluebox daq
```

The probe's sampler and the items it samples.

### `bluebox daq_offload`

```
bluebox daq_offload [on|off]
```

Let the probe sample live values itself (default `on`), or read every point from the host.

### `bluebox drop_target`

```
bluebox drop_target
```

Test aid: reset the target and leave the connection broken, as after a reset the target did itself.

### `bluebox raw`

```
bluebox raw <path> [<hex body>]
```

Protocol aid: send one service message as it is and return the reply as hex.

### `bluebox scr_mem`

```
bluebox scr_mem <space> <address> <length> [<hex data>]
```

Protocol aid: read (with data: write) SCR memory in the probe's own terms.

Memory spaces: 0 code/XDATA, 1 directly addressed data (IRAM 0x00-0x7F, the SFRs of the pages the program selected), 2 IDATA, 4 XDATA, 12 the monitor's virtual address map (upper IRAM and all SFRs). Prints the bytes and how many failed. While the SCR runs, the probe answers with zeros.

## Accepted for OpenOCD compatibility

### `init_targets`

```
init_targets
```

Called by `init`; a cfg may redefine it.

### `init_board`

```
init_board
```

Called by `init`; a cfg may redefine it.

### `using_jtag`

```
using_jtag
```

Always `0`.

### `using_swd`

```
using_swd
```

Always `0`.

### `using_hla`

```
using_hla
```

Always `0`.

### `gdb_memory_map`

```
gdb_memory_map ...
```

No effect.

### `gdb_flash_program`

```
gdb_flash_program ...
```

No effect.

### `gdb_breakpoint_override`

```
gdb_breakpoint_override ...
```

No effect.
