# Writing cfg scripts and profiles

How to set up aurix-dbg for a board: what the device setting does, what goes in a board cfg, and how a
hub profile names them. The hub serves this text through MCP and REST (`reference`, topic `cfg`); the
Tcl commands are in [commands.md](commands.md) (`reference`, topic `commands` or a command name).

## How a session starts

A session (one worker process, one board) does this in order:

1. `device` (`--device`), e.g. `TC38x`: creates the cores and flash banks and makes all cores halt,
   resume and step together. The probe driver defaults to `tas_client`, the DAP clock to 5 MHz.
2. `config_files` (`-f <file>`), the scripts of the board, then `commands` (`-c <command>`).
3. `init`: creates the targets the settings ask for (HSM, MCS, SCR), loads the safety-SBC policy,
   connects to the probe and the device, examines the cores and starts the servers. A cfg that ends
   without `init` (and without `noinit`) gets one after the last script and command.

A board without special settings needs only the device. Settings (`set tc3xx_...`) and commands that
must come before `init` (`attach_mode`, `adapter serial`) go in a cfg or in `commands`, in any order.

A relative script name is looked up in the search directories (`search_dirs`, `-s <dir>`, and the folder
of each `-f` file given with its full path), the last one added first, then in the worker's working
directory (the profiles directory for a profile). Absolute paths with forward slashes are the safest.

## The layers

| Layer | File | What it does |
|---|---|---|
| Device | part of the server, `tc38x.cfg` ... | The facts of the chip: JTAG IDs, number of cores, flash banks. Selected by `device`. |
| `tc3xx_ocds.cfg` | part of the server, loaded for every device | Creates the targets and flash banks, turns on TL1 sync and step interrupt masking; at `init` the optional HSM, GTM MCS and SCR targets, the DFLASH banks and the safety-SBC policy. |
| Board cfg | yours, e.g. `my_board.cfg`; optional | What is special about the board: probe speed, safety SBC, extra targets, the peripherals to suspend. |
| `fs26_sbc.cfg` | part of the server, loaded by `set tc3xx_sbc fs26` | Reset and halt policy for the FS26 watchdog (`reset_hook`, `halt_check_hook`, cpu0 event handlers). |

`reference` returns the text of `tc3xx_ocds.cfg` and `fs26_sbc.cfg` to read. Do not load
`tc3xx_ocds.cfg` in a board cfg: `script` refuses it. OpenOCD's own scripts (`board/`, `target/`,
`interface/`) are not part of the server and not needed.

### Devices

| `device` | Targets | JTAG ID | PFLASH | DFLASH0 |
|---|---|---|---|---|
| `TC33x` | `tc33x.cpu0` | 0x1020B083 | 2 MB | 128 KB |
| `TC33xEXT` | `tc33xext.cpu0`, `cpu1` | 0x1020C083 | 2 MB | 128 KB |
| `TC35x` | `tc35x.cpu0` .. `cpu2` | 0x1020A083 | 2 x 2 MB | 128 KB |
| `TC36x` | `tc36x.cpu0`, `cpu1` | 0x10209083 | 2 x 2 MB | 128 KB |
| `TC37x` | `tc37x.cpu0` .. `cpu2` | 0x10207083 | 2 x 3 MB | 256 KB |
| `TC37xEXT` | `tc37xext.cpu0` .. `cpu2` | 0x10208083 | 2 x 3 MB | 256 KB |
| `TC38x` | `tc38x.cpu0` .. `cpu3` | 0x10206083 | 3 x 3 MB + 1 MB | 512 KB |
| `TC39x` | `tc39x.cpu0` .. `cpu5` | 0x10205083, 0x20205083 | 5 x 3 MB + 1 MB | 1 MB |

DFLASH1 has 128 KB on all of them. `init` refuses a chip with another JTAG ID over TAS ("wrong target
configuration?"); a BlueBox and winIDEA do not report the ID.

## A board cfg

Without a safety SBC (e.g. the TC375 Lite Kit):

```tcl
suspend add cores
```

With an NXP FS26 and the optional targets:

```tcl
adapter speed 30000              ;# kHz; 30 MHz is the miniWiggler V3 maximum
set tc3xx_sbc fs26               ;# FS26 reset and halt policy
# set tc3xx_hsm_target 1         ;# debug the HSM
# set tc3xx_mcs_modules {0 1}    ;# GTM MCS channels as targets

suspend add cores                ;# the STMs of the cores, so the OS timers stop with them
# suspend add EVADC
# suspend add GPT120 hard
```

### Settings of `tc3xx_ocds.cfg`

Tcl variables, set in the board cfg or in `commands`, before `init`.

| Variable | Meaning | Default |
|---|---|---|
| `tc3xx_sbc` | Safety-SBC policy: `fs26`, or a policy of your own: `<name>` loads `<name>_sbc.cfg` from the search directories and runs its proc `<name>_setup`; `""` none. | `""` |
| `tc3xx_hsm_target` | 1: create `<chip>.hsm` to debug the HSM, halted and resumed with the cores. Not needed for the HSM release after a reset. | 0 |
| `tc3xx_mcs_modules` | GTM MCS modules to create `<chip>.mcs<m>.ch0..ch7` for, e.g. `{0 1}`. | `{}` |
| `tc3xx_mcs_ramsize` | MCS RAM bytes per module. | 12 KB (TC37x) |
| `tc3xx_mcs_halt_cores` | 1: a breakpoint or step of an MCS channel halts all cores. | 0 |
| `tc3xx_scr_target` | 1: create `<chip>.scr`, the standby controller (adapter `bluebox` or `tas_client`). The SCR must run in OCDS SoC DAP boot mode (started by the application or `tc3xx_scr_enable`). On a BlueBox it selects debug mode DAP Standard. | 0 |
| `tc3xx_dflash` | 1: flash banks `dfls0` (DFLASH0) and `dfls1` (DFLASH1, HSM data), to erase and program. 0: DFLASH data in an image is skipped with a warning. | 1 |
| `tc3xx_dflash0_size` | DFLASH0 size in bytes. | the device's |

The HSM, MCS and SCR targets exist from `init` on: a board cfg cannot refer to them yet. The FS26
settings (`sbc_rstb_wired`, `sbc_disarm_delay_ms`, ...) are listed at the top of `fs26_sbc.cfg`.

### Commands a board cfg typically uses

Details: `reference` with the command name, or `help <command>` on the Tcl console.

- `adapter speed <kHz>`, `adapter serial <serial>` (several probes plugged in).
- `attach_mode passive|hot|halt|reset_halt|reset_run`: how `init` attaches (default `hot`: no reset,
  no halt). Usually set per launch (`commands` or VS Code `configCommands`), not in the board cfg.
- `suspend add <module>|cores [soft|hard|off]`: peripherals stopped while the cores are halted, by
  SVD name. `cores` is the STMs of the cores: an OS whose tick timer runs on through a halt may
  report errors or reset the board after the resume. Nothing is suspended unless listed. Add what
  the application needs (ADC, timers, CAN), one module at a time. The server writes each OCS only
  when the write can land; never write OCS registers with `mww` (a refused write can reset the board).
- `ocds sync tl1|none` (`tc3xx_ocds.cfg` sets `tl1`: all cores halt, resume and step together),
  `ocds step all|single`, `ocds step_timers run|frozen`.
- `hsm autostart on|off`: release the HSM from its boot ROM breakpoint after a halting reset (on).
- `<target> tricore irq_mask off|on|step step_over step_out` (`tc3xx_ocds.cfg` masks interrupts
  during all three kinds of step).
- `reset_config connect_assert_srst`: connect with a reset and halt at the reset vector. Needed for
  a device locked with a debug password (`adapter debug_password -env <variable>`, never the words
  in a cfg under version control) and for an application that keeps the debugger out.
- `polling_period <ms>`, `probe_lost_timeout <ms>`.

### Probes

The default is `tas_client` (miniWiggler or DAS through a TasServer, started when needed). The
other drivers replace it through the session's `adapter` (`--adapter`), so the same cfg serves
every probe:

| `adapter` | Probe | Note |
|---|---|---|
| `tas_client` | miniWiggler, DAS | `tas-client host <host> [<port>]` for a TasServer on another machine. |
| `bluebox` | iSYSTEM BlueBox over USB, no winIDEA | `bluebox winidea <folder>` names the winIDEA 9.21 install the probe firmware is taken from. |
| `winidea` | BlueBox through a running winIDEA | winIDEA owns run control: TL1, suspend, HSM, MCS and SCR are left to it (`tc3xx_ocds.cfg` skips them). `winidea workspace <path.xjrf>`. |
| `sim` | built-in TC37x model | No hardware: to check that a cfg loads and to try commands. |

A cfg can branch on the driver: `if {[adapter name] eq "winidea"} { ... }`.

### Events and policy

- `<target> configure -event <event> <body>` runs Tcl on `examine-end`, `halted`, `resumed`,
  `reset-start`, `reset-init`, `reset-end` and the other events listed under `<target> invoke-event`.
- `reset_hook <proc>` sends every reset request (Tcl, VS Code, API, `program`) to `<proc> <mode>`; a
  `reset` inside it runs the built-in sequence. `halt_check_hook <proc>` returns why a halt is not
  safe now. `fs26_sbc.cfg` shows both.
- Put the logic in procs: event bodies are not guaranteed to run at global level.
- Document the procs a user calls, so that `help` lists them:

  ```tcl
  add_help_text my_board_status "Show the board's supply and SBC state."
  add_usage_text my_board_status ""
  ```

The server itself sets up OCDS, the TL1 routing and the suspend list again after every reset;
a cfg does not need handlers for that.

## Profiles

A profile saves a session's connection and launch steps on the hub machine, so `open_session` needs
only its name. Profiles are `<name>.toml` files in the directory `list_profiles` reports
(`%APPDATA%\aurix-dbg\profiles` on Windows):

```toml
[connect]
device = "TC37x"                  # required, here or in open_session
config_files = ["C:/work/my_board.cfg"]   # -f; optional
commands = ["attach_mode halt"]   # -c, after the scripts
search_dirs = []                  # -s
adapter = "tas_client"            # optional: tas_client, bluebox, winidea, sim
probe = ""                        # optional: probe serial; a second session on it is refused

[launch]                          # optional: run on open_session, like a VS Code launch
symbols = ["C:/work/build/app.elf"]
flash = { files = ["C:/work/build/app.hex"] }
reset = { halt = false }
run_to = "main"
```

The `[launch]` fields are those of the `launch` operation (`symbols`, `orti`, `flash`, `reset`,
`breakpoints`, `run_to`, `stop_on_entry`, `timeout_s`, `wait_s`). `ucb_write = true` in `[connect]`
allows writing UCBs; only a person can set it (a profile or the VS Code launch configuration),
never an MCP client.

The same in a VS Code launch configuration: `"device"`, `"configFiles"` and `"configCommands"`.

## Trying a cfg

1. Without hardware: `open_session` with `connect: {device: "TC37x", config_files: [...], adapter: "sim"}`.
   The model is a TC37x: other devices are refused by their JTAG ID.
2. On the board: `open_session` with the real adapter. Opening a session connects and may reset
   the target: ask the user first.
3. When `init` fails, `session_log` shows the worker's output: the failing script line, the probe
   and the device ID.
4. With the session open, the `tcl` operation runs console commands: `help`, `targets`,
   `attach_status`, `suspend status`, `tc3xx_status`, `sbc_status`.
5. `close_session`, edit the cfg, open again: scripts are read only when a session starts.
