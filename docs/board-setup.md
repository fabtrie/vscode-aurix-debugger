# Board setup

`device` in the launch configuration sets the chip up: its cores, program flash and data flash, with all cores halting, resuming and stepping together.

```json
"device": "TC38x"
```

Supported: TC33x, TC33xEXT, TC35x, TC36x, TC37x, TC37xEXT, TC38x, TC39x. The debugger refuses a chip whose JTAG ID does not match.

A board without special settings needs nothing else. The probe is a miniWiggler (or the one on the kit) at 5 MHz unless you choose another.

## Your board script

What is special about your board goes into a Tcl script of your own, named in `configFiles`:

```json
"device": "TC38x",
"configFiles": ["debug/my_board.cfg"]
```

Start from an example:

- [`tc375_lite_example.cfg`](../aurix-debugger/tc375_lite_example.cfg): board without a safety SBC (TC375 Lite Kit)
- [`tc37x_fs26_example.cfg`](../aurix-debugger/tc37x_fs26_example.cfg): TC37x board with an NXP FS26 safety SBC

Settings, in any order, also in `configCommands`:

| Setting | Command | Notes |
|---|---|---|
| DAP clock | `adapter speed 30000` (kHz) | Default 5000. Lower it if the connection is unreliable, e.g. with a long cable |
| Safety SBC | `set tc3xx_sbc fs26` | Handles the FS26 watchdog and reset line on every reset and halt. Default: none. |
| HSM as a debug core | `set tc3xx_hsm_target 1` | Halted and resumed with the TriCore cores. |
| Peripheral suspend | `suspend add cores`, `suspend add EVADC`, `suspend add GPT120 hard`, `suspend add GTM off` | SVD names. For peripherals whose timeouts or safety checks reset the board after a halt. None unless listed. |
| Multi-core | `ocds sync none`, `ocds step single` | Default: all cores halt, resume and step together. `ocds sync none`: each core runs alone. `ocds step single`: only the stepping core steps. |
| Data flash | `set tc3xx_dflash 0` | DFLASH data in `flashFiles` is programmed by default, and `dfls0` and `dfls1` can be erased (`flash erase_sector dfls0 0 last`). 0: the data flash is left alone and its data in an image is skipped. |
| MCS breakpoints | `set tc3xx_mcs_halt_cores 1` | A breakpoint in a GTM MCS channel halts all cores. Default: only the channel. |

- **Other SBC or external watchdog:** write a policy file `<name>_sbc.cfg` with a `<name>_setup` proc next to your board script and select it with `set tc3xx_sbc <name>`. It plugs in through `reset_hook`, `halt_check_hook` and target events. Use [`fs26_sbc.cfg`](../aurix-debugger/cfg/fs26_sbc.cfg) as the template.
- **The HSM, MCS and SCR cores** exist from `init` on: a board script can't refer to them yet.
- **HSM:** nothing to set for an application whose startup waits for the HSM. After a halting reset the debugger releases the HSM if it boots. If the HSM firmware has closed its debug access, it cannot be released and the debugger says so: use a running reset.
- **Suspended peripherals** are written after every reset, as soon as the module allows it (some only once the application has enabled them).

## Attach mode

In the launch configuration, before `init`:

```json
"configCommands": ["attach_mode halt", "init"]
```

Modes: `passive`, `hot` (default), `halt`, `reset_halt`, `reset_run`. Details: `monitor help attach_mode`.

## Probes

| Probe | Launch configuration | Notes |
|---|---|---|
| Infineon miniWiggler / DAP | nothing (default) | Needs Infineon's `tas_server` (Infineon DAS); started when not running |
| iSYSTEM BlueBox (iC5700, iC5000) | `"adapter": "bluebox"` | Needs a winIDEA 9.21.417 installation for the probe's firmware (found in the usual install folders, or set `bluebox winidea <folder>`). winIDEA itself is not used. |

- Several probes connected: `probe` selects one by serial number.
- The hub refuses a second session on the same probe.

## Password-protected devices

For a TC3xx whose debug interface is locked with a password (`UCB_DBG`), add to the board script:

```tcl
adapter debug_password -env AURIX_DEBUG_PW
reset_config connect_assert_srst
```

- The environment variable holds the eight password words, hex, PW0 first. Keeps the password out of version control; never logged.
- `connect_assert_srst` is required: unlocking needs a reset during the connect.

## More

- Tcl commands for board scripts and the Debug Console: [Tcl command reference](../aurix-debugger/server/docs/commands.md)
- `monitor help <word>` in the Debug Console searches the commands, e.g. `monitor help reset`.
