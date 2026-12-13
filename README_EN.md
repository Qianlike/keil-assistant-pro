# Keil Assistant Pro

### Forked from [WTL568594290 / keil-assistant-2026](https://github.com/wtl568594290/keil-assistant-2026)

Upstream chain: [github0null / keil-assistant](https://github.com/github0null/keil-assistant) → [wtl568594290 / keil-assistant-2026](https://github.com/wtl568594290/keil-assistant-2026) → this project

This project continues from upstream `d65fcf2`, focusing on making **IntelliSense and
symbol navigation follow the active target** in multi-target projects, plus a fixed build script.

`npm run package`

## Install 📦

Download the latest `keil-assistant-pro-<version>.vsix` from
[Releases](https://github.com/Qianlike/keil-assistant-pro/releases), then:

1. Open the Extensions view in VS Code
2. Click `...` at the top right → **Install from VSIX...**
3. Pick the downloaded `.vsix`

4. Set the path to your Keil executable:

   | Setting | Purpose |
   | --- | --- |
   | `KeilAssistant.MDK.Uv4Path` | ARM projects, e.g. `D:\keil5\UV4\UV4.exe` |
   | `KeilAssistant.C51.Uv4Path` | C51 projects, e.g. `C:\Keil_v5\UV4\UV4.exe` |
   | `KeilAssistant.MDK.Debugger` | Optional. Adapter used to recreate a missing `.uvoptx`, default `auto` (see below) |

> Both take the absolute path of `UV4.exe`, not the folder containing it.
> The C/C++ extension is required as well — the generated `c_cpp_properties.json`
> is what it uses for parsing.

Building from source:

```bash
npm install
npm run package   # produces the vsix
```

## What this fork adds 🆕

### 1. `includePath` no longer contains folders that are not part of the build

Keil projects commonly keep the libraries of different chips in mutually exclusive file
groups, disabled with `IncludeInBuild=0`. The original implementation added a folder to
`includePath` regardless of whether its files were compiled, so the other target's library
sources stayed on the include path.

Only folders of files that **actually take part in the build** are collected now, so two
targets no longer see each other's library folders.

### 2. `browse.path` is written, so Go to Definition / Find All References follow the target

This is the easily missed half of the problem. `includePath` only drives IntelliSense
parsing; **Go to Definition (F12) and Find All References query the cpptools tag parser
database**, which is fed from `browse.path`.

When `browse.path` is absent, cpptools falls back to indexing the **entire workspace**
recursively — so the same symbol lists the implementations of every target, no matter
which one is active.

`browse.path` is now generated from the folders of the active target's compiled sources,
with `limitSymbolsToIncludedHeaders: false` (otherwise symbols defined in `.c` files never
reach the tag database):

```jsonc
{
  "name": "<target>",
  "includePath": [ /* ... */ ],
  "defines": [ /* ... */ ],
  "browse": {
    "path": [ "…\\<source folders of the active target>", /* ... */ ],
    "limitSymbolsToIncludedHeaders": false
  }
}
```

> cpptools rebuilds its index after a target switch; allow a few seconds to a minute.

### 3. `__attribute__` is no longer stubbed out, so `__PACKED` types have the right size

The generated `defines` used to contain `__attribute__(x)=`, meant to make cpptools
tolerate the AC5-specific syntax. But cpptools parses with clang, where
`__attribute__` is a native keyword, and blanking it breaks CMSIS:

```c
// cmsis_armclang.h
#define __PACKED  __attribute__((packed, aligned(1)))
```

So `typedef enum __PACKED { ... } my_type_t;` reached IntelliSense as
`typedef enum { ... } my_type_t;` — the `packed` qualifier was gone. Hovering
`sizeof(my_type_t)` reported the unpacked size (4) while the compiler really
emits 1; for enums with larger values the numbers differ entirely.

The macro has been removed from both the AC5 and the AC6 predefined lists. Measured on
the same project:

| `__attribute__(x)=` in `defines` | `sizeof(my_type_t)` |
| --- | --- |
| present | `4ULL` ❌ |
| removed | `1ULL` ✅ |

### 4. Switching a Keil target switches the C/C++ configuration too

`c_cpp_properties.json` holds one entry per target, but cpptools remembers which entry is
selected. Switching targets in the Keil view used to change only the extension's internal
state, leaving the C/C++ extension on the previous entry — IntelliSense, Go to Definition
and Find All References all kept resolving against the old target.

The extension now calls `C_Cpp.ConfigurationSelect` with the configuration name after a
switch. That command accepts the name as an argument, so the switch is silent — no picker
appears. It also syncs once after loading, so a workspace left on a stale entry is fixed.

This also fixes a configuration-name collision: when several projects use the workspace
folder as their root they share one `c_cpp_properties.json`, and their targets commonly
have the same names (`TargetA`/`TargetB` in both, say), so the last one loaded overwrote
the other. Configuration names are now prefixed with the project name:

```
project_a:TargetA   project_a:TargetB
project_b:TargetA   project_b:TargetB
```

Entries left under the bare target name by earlier versions are cleaned up on load.

### 5. Packaging fix

`xml2js` was marked as a webpack external, but a vsix does not ship `node_modules`, so the
packaged extension failed to activate. It is bundled now.

### 6. A missing `.uvoptx` is recreated automatically (fixes `Target DLL has been cancelled`)

uVision stores the debug adapter — and therefore the flash download driver — in the
per-project `.uvoptx`, not in `.uvprojx`. The file is usually git-ignored, so a fresh
checkout has none: `UV4 -b` still builds, but `UV4 -f` falls back to the stale driver
recorded in `.uvprojx` and the download fails with

```text
Internal DLL Error
Error: Flash Download failed  -  Target DLL has been cancelled
```

Before a download, when the project has no `.uvoptx`, the extension now:

1. reads the TDRV list from `TOOLS.INI` (`[ARMADS]`) in the Keil installation;
2. in `auto` mode detects the connected probe via Windows PnP (CMSIS-DAP, J-Link,
   ST-Link, ULINK2/Pro, Nu-Link) and picks the v7/v8-M driver for the target CPU;
3. reuses the flash-algorithm arguments from `<FlashDriverDll>`
   (`-FD/-FC/-FN/-FF0/-FS/-FL/-FP0`) and writes a minimal `.uvoptx` for every target,
   then runs `UV4 -f` as before.

Existing `.uvoptx` files are never overwritten. When no probe is found, `TOOLS.INI` is
missing, or the write fails, the extension only logs the reason and behaves exactly as
before. The generated file is equivalent to configuring the debugger once in Keil.

New setting `KeilAssistant.MDK.Debugger`: `auto` (default), `cmsis-dap`, `jlink`,
`stlink`, `ulink2`, `ulink-pro`, `nulink`, `project`, `none`. `auto` detects a connected
probe, the explicit values force a family, `project` reuses the adapter recorded in
`Utilities → Flash2`, and `none` disables generation.

### 7. Command lines are no longer wrapped in quotes under cmd

The cmd branch used to wrap the whole task line as `"prog args"`, which cmd treats as a
single file name and rejects with "The filename, directory name, or volume label syntax is
incorrect", so build and download could not start. Individual arguments are still quoted
when they contain spaces; the PowerShell path is unchanged.

## Features inherited from upstream

From [keil-assistant-2026](https://github.com/wtl568594290/keil-assistant-2026):

- Auto-detect Keil projects in the workspace
- `includePath` matched against the compiler installed on this machine
- C51 `includePath` includes the `C51/INC` subdirectory
- "Open with keil" context menu entry

From the original [keil-assistant](https://github.com/github0null/keil-assistant):

- Optionally generate `c_cpp_properties.json` relative to the `uvprojx`
- Two C51 snippets to avoid `interrupt x` errors
  - `isr` interrupt handler function
  - `INTERRUPT` interrupt vector macro

## Summary 📑

Keil assistive tool on VScode, used with C/C++ plug-in.

It provides syntax highlighting, code snippets for Keil projects, and supports compiling and downloading Keil projects.

**Keil uVison 5 and above is supported only**  

**Windows platform only**

![preview](./res/preview/preview.png)

***

## Features 🎉

- Load the Keil C51/ARM project and display the project view as the Keil project style
- Automatically monitor keil project files for changes and keep project views up to date
- Compile, recompile, and burn Keil projects by calling the Keil command-line interface
- Automatically generate c_cpp_property.json for C/C++ plug-in

***

## Usage 📖

### Preparatory work

1. Install the C/C++ plug-in
>
2. Go to the Keil Assistant Pro plug-in Settings and set the absolute path of the Keil executable uv4.exe
 
 ![setting](./res/preview/setting.png)

***

### Start 🏃‍♀️

1. Create a project on Keil, add files, header path, etc
> 
2. Click **Open the Project** icon or **Auto Detect** to load the keil project by the plug-in
 
 ![load](./res/preview/load.png)

### Common operations

- **Compile and burn**：Three buttons are provided, one for compile, one for download, and one for recompile
 
 ![build](./res/preview/build.png)

>

- **Save and refresh**：Add/delete the source file, change and configure the project on Keil. Click **Save all** when the change is finished. The plug-in will automatically refresh the project when it detects the change of the Keil project
 
 ![keil_save_all](./res/preview/keil_save_all.png)

>

- **Open source file**：Clicking the source file will open it in preview mode, and double-clicking the source file will switch it to non-preview mode
 
 ![open_file](./res/preview/open_file.png)

>

- **Toggle the C/C++ plug-in configuration**：Click the target name to toggle between multiple C/C++ configurations
 
 ![cpp_config](./res/preview/cpp_config.png)

>

- **Switch keil Target**：Click the project toggle button to toggle between multiple Keil targets
 
 ![active_target](./res/preview/active_target.png)

>

- **Show reference**：After compilation is complete, you can expand the reference by clicking on the arrow icon for the source item (ARM project only)
 
 ![show_referance](./res/preview/ref_show.png)

***
### Others
- **C51 Interrupt Function Error**: When defining an interrupt function, you can use `void xxx_isr (void) INTERRUPT (x)` to define the interrupt function, where x is the interrupt vector number. Add two snippets, `INTERRUPT` and `ISR`,

![interrupt](./res/preview/interrupt.png)
![isr](./res/preview/isr.png)
