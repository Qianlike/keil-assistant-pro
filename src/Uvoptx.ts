import * as child_process from "child_process";
import * as fs from "fs";
import * as node_path from "path";

/**
 * Debugger selection used for a generated `.uvoptx`.
 *
 * uVision keeps the debug adapter (and therefore the flash download driver)
 * in the per-project `.uvoptx` file, not in the shared `.uvprojx`. That file
 * is commonly git-ignored, so a fresh checkout has none; `UV4 -f` then falls
 * back to the stale driver recorded in `.uvprojx` and the flash download fails
 * with `Target DLL has been cancelled`, while `UV4 -b` still builds fine.
 */
export type DebuggerKind =
  | "auto"
  | "cmsis-dap"
  | "jlink"
  | "stlink"
  | "ulink2"
  | "ulink-pro"
  | "nulink"
  | "project"
  | "none";

export interface UvoptxTargetInfo {
  /** target name as written in `.uvprojx` */
  name: string;
  /** `<TargetCommonOption><Cpu>` of the target */
  cpu?: string;
  /** `<ArmAdsMisc><AdsCpuType>`, e.g. `"Cortex-M33"` */
  adsCpu?: string;
  /** `<TargetCommonOption><FlashDriverDll>`, e.g. `UL2V8M(-S0 ... )` */
  flashDriverDll?: string;
  /** `<Utilities><Flash2>`, e.g. `BIN\UL2V8M.DLL` */
  flash2?: string;
  /** `<Utilities><Flash1><UseExternalTool>` */
  useExternalTool?: boolean;
}

export interface GenerateOptions {
  /** project file path; the `.uvoptx` is written next to it */
  projectFile: string;
  /** all targets declared by the project */
  targets: UvoptxTargetInfo[];
  /** MDK root (the folder that contains `TOOLS.INI` and `ARM`) */
  mdkRoot: string;
  /** value of `KeilAssistant.MDK.Debugger` */
  setting: string;
  log?: (message: string) => void;
}

export interface GenerateResult {
  created: boolean;
  reason: string;
}

interface ToolDriver {
  /** TDRV number from TOOLS.INI, stored as `<nTsel>` in the uvoptx */
  index: number;
  /** path as written in TOOLS.INI, e.g. `BIN\CMSIS_AGDI_V8M.DLL` */
  dllPath: string;
  /** file name without extension, e.g. `CMSIS_AGDI_V8M` */
  key: string;
}

const FAMILY_PRIORITY: DebuggerKind[] = [
  "cmsis-dap",
  "jlink",
  "stlink",
  "ulink-pro",
  "ulink2",
  "nulink",
];

/**
 * Connected debug probes as reported by Windows PnP. Only the family is
 * needed; uVision picks the architecture-specific DLL itself.
 *
 * Deliberately not cached: the first download may happen before the probe is
 * plugged in, and a stale empty answer would suppress every later attempt.
 */
export function detectConnectedDebuggers(): DebuggerKind[] {
  const names = queryPnpDeviceNames();
  const found: DebuggerKind[] = [];
  const add = (kind: DebuggerKind) => {
    if (!found.includes(kind)) {
      found.push(kind);
    }
  };

  for (const name of names) {
    if (/CMSIS[-\s]?DAP|DAP[-\s]?Link/i.test(name)) {
      add("cmsis-dap");
    }
    if (/J[-\s]?Link/i.test(name)) {
      add("jlink");
    }
    if (/ST[-\s]?Link/i.test(name)) {
      add("stlink");
    }
    if (/ULINK\s*Pro|ULINKplus/i.test(name)) {
      add("ulink-pro");
    } else if (/ULINK/i.test(name)) {
      add("ulink2");
    }
    if (/Nu[-\s]?Link/i.test(name)) {
      add("nulink");
    }
  }

  return found;
}

function queryPnpDeviceNames(): string[] {
  // windowsHide keeps the helper console from flashing up; the whole probe is
  // best-effort, so a missing PowerShell or a policy block is not fatal.
  try {
    const script =
      "Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | " +
      "ForEach-Object { $_.FriendlyName }";
    const output = child_process.execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 5000, windowsHide: true, encoding: "utf8" }
    );
    return output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
  } catch (error) {
    return [];
  }
}

export function isArmV8M(cpu?: string, adsCpu?: string): boolean {
  const text = `${cpu || ""} ${adsCpu || ""}`;
  return /Cortex-M(23|33|35P|52|55|85)\b/i.test(text);
}

/** Parses the `[ARMADS]` section of `TOOLS.INI`, where the TDRV list lives. */
export function parseArmAdsDrivers(ini: string): ToolDriver[] {
  const result: ToolDriver[] = [];
  const section = /^\s*\[ARMADS\]\s*$/im.exec(ini);
  if (!section) {
    return result;
  }

  const start = section.index + section[0].length;
  const rest = ini.substring(start);
  const nextSection = /^\s*\[[^\]]+\]\s*$/im.exec(rest);
  const body = nextSection ? rest.substring(0, nextSection.index) : rest;

  const matcher = /^\s*TDRV(\d+)\s*=\s*([^(\r\n#]+)/gim;
  let match: RegExpExecArray | undefined;
  while ((match = matcher.exec(body))) {
    const index = parseInt(match[1], 10);
    const dllPath = match[2].trim().replace(/^"|"$/g, "");
    if (!dllPath || !/\.dll$/i.test(dllPath)) {
      continue;
    }
    const base = node_path.basename(dllPath);
    const key = base.substring(0, base.length - node_path.extname(base).length);
    result.push({ index, dllPath, key });
  }

  return result;
}

export function readToolsIni(mdkRoot: string): ToolDriver[] {
  const candidates = [
    node_path.join(mdkRoot, "TOOLS.INI"),
    node_path.join(mdkRoot, "UV4", "TOOLS.INI"),
  ];
  for (const file of candidates) {
    try {
      if (fs.statSync(file).isFile()) {
        return parseArmAdsDrivers(fs.readFileSync(file, "utf8"));
      }
    } catch (error) {
      // try the next candidate
    }
  }
  return [];
}

function familyFromDll(dllPath: string): DebuggerKind | undefined {
  const name = node_path.basename(dllPath).toLowerCase();
  if (name === "cmsis_agdi.dll" || name === "cmsis_agdi_v8m.dll") {
    return "cmsis-dap";
  }
  if (name === "jl2cm3.dll") {
    return "jlink";
  }
  if (name === "st-linkiii-keil_swo.dll") {
    return "stlink";
  }
  if (name === "ul2cm3.dll" || name === "ul2v8m.dll") {
    return "ulink2";
  }
  if (name === "ulp2cm3.dll" || name === "ulp2v8m.dll") {
    return "ulink-pro";
  }
  if (name === "nu_link.dll") {
    return "nulink";
  }
  return undefined;
}

function dllMatcher(kind: DebuggerKind, v8m: boolean): RegExp | undefined {
  switch (kind) {
    case "cmsis-dap":
      return v8m ? /^CMSIS_AGDI_V8M\.dll$/i : /^CMSIS_AGDI\.dll$/i;
    case "jlink":
      return /^JL2CM3\.dll$/i;
    case "stlink":
      return /^ST-LINKIII-KEIL_SWO\.dll$/i;
    case "ulink2":
      return v8m ? /^UL2V8M\.dll$/i : /^UL2CM3\.dll$/i;
    case "ulink-pro":
      return v8m ? /^ULP2V8M\.dll$/i : /^ULP2CM3\.dll$/i;
    case "nulink":
      return /^Nu_Link\.dll$/i;
    default:
      return undefined;
  }
}

function findDriver(
  drivers: ToolDriver[],
  kind: DebuggerKind
): ToolDriver | undefined {
  return drivers.find((driver) => familyFromDll(driver.dllPath) === kind);
}

/** exact match on the DLL recorded in `<Utilities><Flash2>` */
function findDriverByDll(
  drivers: ToolDriver[],
  dllPath: string
): ToolDriver | undefined {
  const name = node_path.basename(dllPath).toLowerCase();
  return drivers.find(
    (driver) => node_path.basename(driver.dllPath).toLowerCase() === name
  );
}

function pickDriver(
  drivers: ToolDriver[],
  family: DebuggerKind,
  v8m: boolean
): ToolDriver | undefined {
  const matcher = dllMatcher(family, v8m);
  if (!matcher) {
    return undefined;
  }
  const byArch = drivers.find((driver) =>
    matcher.test(node_path.basename(driver.dllPath))
  );
  // A v8-M-only CoreSight probe also debugs v7-M parts, so if the matching
  // architecture DLL is missing try the other one before giving up.
  if (byArch) {
    return byArch;
  }
  const familyDriver = findDriver(drivers, family);
  return familyDriver;
}

/**
 * Connection defaults written into the generated driver registry entry.
 *
 * The flash algorithm arguments themselves are copied from the project's
 * `<FlashDriverDll>`; this prefix only sets the adapter up to talk to "any"
 * probe of that family. When the project already selects the same driver its
 * saved parameters are reused verbatim instead.
 */
function driverPrefix(key: string): string {
  switch (key.toUpperCase()) {
    case "CMSIS_AGDI":
    case "CMSIS_AGDI_V8M":
      return '-X"Any" -UAny -O206 -S1 -C0 -P00000000 -FO15';
    case "UL2CM3":
    case "UL2V8M":
    case "ULP2CM3":
    case "ULP2V8M":
      return "-S0 -C0 -P0";
    default:
      return "-FO15";
  }
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

interface DriverEntry {
  driver: ToolDriver;
  registryName: string;
}

function buildDriverEntry(
  target: UvoptxTargetInfo,
  driver: ToolDriver
): DriverEntry | undefined {
  const flashDriverDll = (target.flashDriverDll || "").trim();
  if (!flashDriverDll) {
    // without a flash algorithm uVision has nothing to program; a generated
    // uvoptx entry would only replace one error with another
    return undefined;
  }

  const open = flashDriverDll.indexOf("(");
  const close = flashDriverDll.lastIndexOf(")");
  if (open <= 0 || close <= open) {
    return undefined;
  }

  const projectDriver = flashDriverDll.substring(0, open).trim();
  let algorithmArgs = flashDriverDll.substring(open + 1, close).trim();

  if (projectDriver.toLowerCase() === driver.key.toLowerCase()) {
    // the project already stores the parameters of this very adapter
    return { driver, registryName: flashDriverDll };
  }

  // Switching adapters: keep only the flash-algorithm arguments (`-FD` is the
  // first of that group). Connection settings such as J-Link's `-U<serial>`
  // or ULINK's `-S0 -C0 -P0` belong to the old adapter and would confuse the
  // new one; the prefix below supplies the new adapter's defaults instead.
  const fdIndex = algorithmArgs.search(/(?:^|\s)-FD[0-9A-Fa-f]/);
  if (fdIndex >= 0) {
    algorithmArgs = algorithmArgs.substring(fdIndex).trim();
  }

  return {
    driver,
    registryName: `${driver.key}(${driverPrefix(driver.key)} ${algorithmArgs})`,
  };
}

function debugOptXml(entry: DriverEntry): string {
  // uSim=0/uTrg=1 select "Use Target Driver" in the Debug tab; nTsel is the
  // TDRV index from TOOLS.INI and pMon the DLL path used for that driver.
  return [
    "      <DebugOpt>",
    "        <uSim>0</uSim>",
    "        <uTrg>1</uTrg>",
    "        <sLdApp>1</sLdApp>",
    "        <sGomain>1</sGomain>",
    "        <sRbreak>1</sRbreak>",
    "        <sRwatch>1</sRwatch>",
    "        <sRmem>1</sRmem>",
    "        <sRfunc>1</sRfunc>",
    "        <sRbox>1</sRbox>",
    "        <tLdApp>1</tLdApp>",
    "        <tGomain>1</tGomain>",
    "        <tRbreak>1</tRbreak>",
    "        <tRwatch>1</tRwatch>",
    "        <tRmem>1</tRmem>",
    "        <tRfunc>0</tRfunc>",
    "        <tRbox>1</tRbox>",
    "        <tRtrace>1</tRtrace>",
    "        <sRSysVw>1</sRSysVw>",
    "        <tRSysVw>1</tRSysVw>",
    "        <sRunDeb>0</sRunDeb>",
    "        <sLrtime>0</sLrtime>",
    "        <bEvRecOn>1</bEvRecOn>",
    "        <bSchkAxf>0</bSchkAxf>",
    "        <bTchkAxf>0</bTchkAxf>",
    `        <nTsel>${entry.driver.index}</nTsel>`,
    "        <sDll></sDll>",
    "        <sDllPa></sDllPa>",
    "        <sDlgDll></sDlgDll>",
    "        <sDlgPa></sDlgPa>",
    "        <sIfile></sIfile>",
    "        <tDll></tDll>",
    "        <tDllPa></tDllPa>",
    "        <tDlgDll></tDlgDll>",
    "        <tDlgPa></tDlgPa>",
    "        <tIfile></tIfile>",
    `        <pMon>${escapeXml(entry.driver.dllPath)}</pMon>`,
    "      </DebugOpt>",
  ].join("\n");
}

function targetXml(entry: DriverEntry, target: UvoptxTargetInfo): string {
  return [
    "  <Target>",
    `    <TargetName>${escapeXml(target.name)}</TargetName>`,
    "    <ToolsetNumber>0x4</ToolsetNumber>",
    "    <ToolsetName>ARM-ADS</ToolsetName>",
    "    <TargetOption>",
    "      <CpuCode>255</CpuCode>",
    debugOptXml(entry),
    "      <TargetDriverDllRegistry>",
    "        <SetRegEntry>",
    "          <Number>0</Number>",
    `          <Key>${escapeXml(entry.driver.key)}</Key>`,
    `          <Name>${escapeXml(entry.registryName)}</Name>`,
    "        </SetRegEntry>",
    "      </TargetDriverDllRegistry>",
    "    </TargetOption>",
    "  </Target>",
  ].join("\n");
}

export function buildUvoptx(
  targets: UvoptxTargetInfo[],
  drivers: ToolDriver[],
  family: DebuggerKind | undefined
): string | undefined {
  const sections: string[] = [];

  for (const target of targets) {
    if (target.useExternalTool) {
      continue;
    }

    const v8m = isArmV8M(target.cpu, target.adsCpu);
    let driver: ToolDriver | undefined;

    if (family && family !== "project") {
      driver = pickDriver(drivers, family, v8m);
    } else if (target.flash2) {
      // `project` mode: use the adapter recorded in the project file. Match
      // the exact DLL first (UL2V8M is not interchangeable with UL2CM3), then
      // fall back to the same family with the right architecture.
      driver = findDriverByDll(drivers, target.flash2);
      if (!driver) {
        const projectFamily = familyFromDll(target.flash2);
        if (projectFamily) {
          driver = pickDriver(drivers, projectFamily, v8m);
        }
      }
    }
    if (!driver) {
      continue;
    }

    const entry = buildDriverEntry(target, driver);
    if (!entry) {
      continue;
    }
    sections.push(targetXml(entry, target));
  }

  if (sections.length === 0) {
    return undefined;
  }

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="no" ?>',
    '<ProjectOpt xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="project_optx.xsd">',
    "",
    "  <SchemaVersion>1.0</SchemaVersion>",
    "",
    "  <Header>### uVision Project, (C) Keil Software</Header>",
    "",
    "  <Extensions>",
    "    <cExt>*.c</cExt>",
    "    <aExt>*.s*; *.src; *.a*</aExt>",
    "    <oExt>*.obj; *.o</oExt>",
    "    <lExt>*.lib</lExt>",
    "    <tExt>*.txt; *.h; *.inc; *.md</tExt>",
    "    <pExt>*.plm</pExt>",
    "    <CppX>*.cpp; *.cc; *.cxx</CppX>",
    "    <nMigrate>0</nMigrate>",
    "  </Extensions>",
    "",
    sections.join("\n\n"),
    "",
    "</ProjectOpt>",
    "",
  ].join("\n");
}

/**
 * Creates `<project>.uvoptx` when the project does not have one.
 *
 * The active adapter is picked from:
 *   1. the explicit `KeilAssistant.MDK.Debugger` setting;
 *   2. in `auto` mode, probes that are currently connected to the machine;
 *   3. the adapter already selected in `.uvprojx` (as a last resort).
 *
 * Returns without touching the file when one already exists, when generation
 * is disabled, or when there is not enough information to build a valid file.
 */
export function ensureUvoptx(options: GenerateOptions): GenerateResult {
  const projectFile = options.projectFile;
  if (!/\.uvprojx$/i.test(projectFile)) {
    // C51 projects use .uvproj/.uvopt and a different driver layout
    return { created: false, reason: "not an ARM project (.uvprojx)" };
  }

  const uvoptxPath = projectFile.replace(/\.uvprojx$/i, ".uvoptx");
  if (fs.existsSync(uvoptxPath)) {
    return { created: false, reason: "already exists" };
  }

  const setting = (options.setting || "auto").trim().toLowerCase();
  if (setting === "none") {
    return { created: false, reason: "disabled by KeilAssistant.MDK.Debugger" };
  }

  const drivers = readToolsIni(options.mdkRoot);
  if (drivers.length === 0) {
    return { created: false, reason: "no TDRV entries found in TOOLS.INI" };
  }

  let family: DebuggerKind | undefined;
  if (setting === "auto") {
    const connected = detectConnectedDebuggers();
    options.log?.(
      `[info] connected debug probes: ${
        connected.length > 0 ? connected.join(", ") : "(none)"
      }`
    );
    family = FAMILY_PRIORITY.find((kind) => connected.includes(kind));
    if (!family) {
      // Writing the stale adapter from `.uvprojx` would succeed at creating a
      // file but not at flashing, and it would prevent a retry once a probe is
      // connected. Leave the project untouched instead.
      return {
        created: false,
        reason: "no debug probe detected; kept the project file fallback",
      };
    }
  } else if (setting === "project") {
    family = "project";
  } else {
    family = setting as DebuggerKind;
    if (!dllMatcher(family, false)) {
      family = "project";
    }
  }

  const xml = buildUvoptx(options.targets, drivers, family);
  if (!xml) {
    return {
      created: false,
      reason: "no target with a usable flash algorithm / debugger",
    };
  }

  try {
    fs.writeFileSync(uvoptxPath, xml, "utf8");
  } catch (error) {
    return {
      created: false,
      reason: `write failed: ${(<Error>error).message}`,
    };
  }

  return {
    created: true,
    reason: `generated with debugger '${family}'`,
  };
}
