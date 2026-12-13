import * as vscode from "vscode";
import * as crypto from "crypto";
import * as xml2js from "xml2js";
import * as event from "events";
import * as fs from "fs";
import * as node_path from "path";
import * as child_process from "child_process";

import { File } from "../lib/node_utility/File";
import { ResourceManager } from "./ResourceManager";
import { FileWatcher } from "../lib/node_utility/FileWatcher";
import { Time } from "../lib/node_utility/Time";
import { isArray } from "util";
import { c51Snippets } from "./snippets";
import { rteIncludePaths } from "./RteIncludes";
import { ensureUvoptx, UvoptxTargetInfo } from "./Uvoptx";

let globalSubscriberPush: ((item: any) => void) | null = null;

export function activate(context: vscode.ExtensionContext) {
  console.log("---- keil-assistant actived ----");

  // init resource
  ResourceManager.getInstance(context);

  const prjExplorer = new ProjectExplorer(context);
  const subscriber = context.subscriptions;
  globalSubscriberPush = (item) => subscriber.push(item);

  subscriber.push(
    vscode.commands.registerCommand("explorer.open", async () => {
      // 检查是否存在工作区文件夹
      const workspaceFolders = vscode.workspace.workspaceFolders;
      if (!workspaceFolders || workspaceFolders.length === 0) {
        // 没有打开工作区，不执行初始化
        vscode.window.showErrorMessage(
          "No workspace folder opened, please open a workspace folder first."
        );
        return;
      }
      const uri = await vscode.window.showOpenDialog({
        openLabel: "Open a keil project",
        canSelectFolders: false,
        canSelectMany: false,
        filters: {
          "keil project xml": ["uvproj", "uvprojx"],
        },
      });

      try {
        if (uri && uri.length > 0) {
          // load project
          const uvPrjPath = uri[0].fsPath;
          await prjExplorer.openProject(uvPrjPath);

          // // switch workspace
          // const result = await vscode.window.showInformationMessage(
          //   "keil project load done !, switch workspace ?",
          //   "Ok",
          //   "Later",
          // );
          // if (result === "Ok") {
          //   openWorkspace(new File(node_path.dirname(uvPrjPath)));
          // }
        }
      } catch (error) {
        vscode.window.showErrorMessage(
          `open project failed !, msg: ${(<Error>error).message}`
        );
      }
    })
  );

  subscriber.push(
    vscode.commands.registerCommand("explorer.autoDetect", async () => {
      // 检查是否存在工作区文件夹
      const workspaceFolders = vscode.workspace.workspaceFolders;
      if (!workspaceFolders || workspaceFolders.length === 0) {
        vscode.window.showErrorMessage(
          "No workspace folder opened, please open a workspace folder first."
        );
        return;
      }

      try {
        // 扫描工作区中的 Keil 项目文件
        // 限制条件：
        //   1. 排除常见大目录（node_modules、.git、dist、AppData 等）
        //   2. 限制路径深度 ≤ 3 层
        //   3. maxResults=1 找到第一个即停止，避免无谓扫描
        const uris = await vscode.workspace.findFiles(
          "**/*.{uvproj,uvprojx}",
          "{**/node_modules/**,**/.git/**,**/.vscode/**,**/dist/**,**/build/**,**/bin/**,**/obj/**,**/out/**,**/coverage/**,**/.cache/**,**/.npm/**,**/AppData/**,**/Library/**,**/.gradle/**,**/*/*/*/*/**}",
          1
        );

        if (uris && uris.length > 0) {
          // 将扫描到的第一个项目添加到列表，root 使用工作区根目录
          const uvPrjPath = uris[0].fsPath;
          const confirm = await vscode.window.showWarningMessage(
            `Auto detected Keil project: ${node_path.basename(uvPrjPath)}, Add it ?`,
            { modal: true },
            "OK"
          );
          if (confirm !== "OK") {
            return;
          }
          const wsRoot = workspaceFolders[0].uri.fsPath;
          await prjExplorer.openProject(uvPrjPath, wsRoot);
        } else {
          vscode.window.showWarningMessage(
            "No Keil uVision project (.uvproj or .uvprojx) found in workspace."
          );
        }
      } catch (error) {
        vscode.window.showErrorMessage(
          `Auto detect failed! msg: ${(<Error>error).message}`
        );
      }
    })
  );

  subscriber.push(
    vscode.commands.registerCommand("project.close", (item: IView) =>
      prjExplorer.closeProject(item.prjID)
    )
  );

  subscriber.push(
    vscode.commands.registerCommand("project.build", (item: IView) =>
      prjExplorer.getTarget(item)?.build()
    )
  );

  subscriber.push(
    vscode.commands.registerCommand("project.rebuild", (item: IView) =>
      prjExplorer.getTarget(item)?.rebuild()
    )
  );

  subscriber.push(
    vscode.commands.registerCommand("project.download", (item: IView) =>
      prjExplorer.getTarget(item)?.download()
    )
  );

  subscriber.push(
    vscode.commands.registerCommand("item.copyValue", (item: IView) =>
      vscode.env.clipboard.writeText(item.tooltip || "")
    )
  );

  subscriber.push(
    vscode.commands.registerCommand("project.switch", (item: IView) =>
      prjExplorer.switchTargetByProject(item)
    )
  );

  subscriber.push(
    vscode.commands.registerCommand("project.active", (item: IView) =>
      prjExplorer.activeProject(item)
    )
  );

  subscriber.push(
    vscode.commands.registerCommand("project.openWithKeil", (item: IView) => {
      prjExplorer.openWithKeil(item);
    })
  );

  prjExplorer.loadWorkspace();
}

export function deactivate() {
  console.log("---- keil-assistant closed ----");
  globalSubscriberPush = null;
}

//==================== Global Func===========================

function getMD5(data: string): string {
  const md5 = crypto.createHash("md5");
  md5.update(data);
  return md5.digest("hex");
}

function openWorkspace(wsFile: File) {
  vscode.commands.executeCommand(
    "vscode.openFolder",
    vscode.Uri.parse(wsFile.ToUri())
  );
}

//===============================

interface IView {
  label: string;

  prjID: string;

  icons?: { light: string; dark: string };

  tooltip?: string;

  contextVal?: string;

  getChildViews(): IView[] | undefined;
}

//===============================================

class Source implements IView {
  label: string;
  prjID: string;
  icons?: { light: string; dark: string } | undefined;
  tooltip?: string | undefined;
  contextVal?: string | undefined = "Source";

  //---
  readonly file: File;
  readonly enable: boolean;

  children: Source[] | undefined;

  constructor(pID: string, f: File, _enable: boolean = true) {
    this.prjID = pID;
    this.enable = _enable;
    this.file = f;
    this.label = this.file.name;
    this.tooltip = f.path;

    let iconName = "";
    if (f.IsFile() === false) {
      iconName = "FileWarning_16x";
    } else if (_enable === false) {
      iconName = "FileExclude_16x";
    } else {
      iconName = this.getIconBySuffix(f.suffix.toLowerCase());
    }

    this.icons = {
      dark: iconName,
      light: iconName,
    };
  }

  private getIconBySuffix(suffix: string): string {
    switch (suffix) {
      case ".c":
        return "CFile_16x";
      case ".h":
      case ".hpp":
      case ".hxx":
      case ".inc":
        return "CPPHeaderFile_16x";
      case ".cpp":
      case ".c++":
      case ".cxx":
      case ".cc":
        return "CPP_16x";
      case ".s":
      case ".a51":
      case ".asm":
        return "AssemblerSourceFile_16x";
      case ".lib":
      case ".a":
        return "Library_16x";
      default:
        return "Text_16x";
    }
  }

  getChildViews(): IView[] | undefined {
    return this.children;
  }
}

class FileGroup implements IView {
  label: string;
  prjID: string;
  tooltip?: string | undefined;
  contextVal?: string | undefined = "FileGroup";
  icons?: { light: string; dark: string };

  //----
  sources: Source[];

  constructor(pID: string, gName: string, disabled: boolean) {
    this.label = gName;
    this.prjID = pID;
    this.sources = [];
    this.tooltip = gName;
    const iconName = disabled ? "FolderExclude_32x" : "Folder_32x";
    this.icons = { light: iconName, dark: iconName };
  }

  getChildViews(): IView[] | undefined {
    return this.sources;
  }
}

interface KeilProjectInfo {
  prjID: string;

  vscodeDir: File;

  uvprjFile: File;

  logger: Console;

  toAbsolutePath(rePath: string): string;

  /** path of the `c_cpp_properties.json` this project's targets are written to */
  getCppPropertiesPath(): string;

  /** target names declared by this project, in uVision order */
  getTargetNames(): string[];

  /**
   * Creates a `.uvoptx` when the project has none, so that `UV4 -f` uses the
   * adapter that is actually connected instead of the stale `.uvprojx` one.
   */
  ensureUvoptx(): void;
}

interface uVisonInfo {
  schemaVersion: string | undefined;
}

class KeilProject implements IView, KeilProjectInfo {
  prjID: string;
  label: string;
  tooltip?: string | undefined;
  contextVal?: string | undefined = "Project";
  icons?: { light: string; dark: string } = {
    light: "DeactiveApplication_16x",
    dark: "DeactiveApplication_16x",
  };

  //-------------

  vscodeDir: File;
  uvprjFile: File;
  logger: Console;

  // uVison info
  uVsionFileInfo: uVisonInfo;

  private activeTargetName: string | undefined;
  private prevUpdateTime: number | undefined;

  protected _event: event.EventEmitter;
  protected watcher: FileWatcher;
  protected targetList: Target[];

  constructor(_uvprjFile: File, root: string) {
    this._event = new event.EventEmitter();
    this.uVsionFileInfo = <uVisonInfo>{};
    this.targetList = [];
    this.vscodeDir = new File(root + File.sep + ".vscode");
    this.vscodeDir.CreateDir();

    const logPath = this.vscodeDir.path + File.sep + "keil-assistant.log";
    this.logger = new console.Console(
      fs.createWriteStream(logPath, { flags: "a+" })
    );
    this.uvprjFile = _uvprjFile;
    this.watcher = new FileWatcher(this.uvprjFile);
    this.prjID = getMD5(_uvprjFile.path);
    this.label = _uvprjFile.noSuffixName;
    this.tooltip = _uvprjFile.path;
    this.logger.log(
      "[info] Log at : " + Time.GetInstance().GetTimeStamp() + "\r\n"
    );
    this.watcher.OnChanged = () => {
      if (
        this.prevUpdateTime === undefined ||
        this.prevUpdateTime + 2000 < Date.now()
      ) {
        this.prevUpdateTime = Date.now(); // reset update time
        setTimeout(() => this.onReload(), 300);
      }
    };
    this.watcher.Watch();
  }

  on(event: "dataChanged", listener: () => void): void;
  on(event: any, listener: () => void): void {
    this._event.on(event, listener);
  }

  private async onReload() {
    try {
      this.targetList.forEach((target) => target.close());
      this.targetList = [];
      await this.load();
      this.notifyUpdateView();
    } catch (err) {
      if (err.code && err.code === "EBUSY") {
        this.logger.log(
          `[Warn] uVision project file '${this.uvprjFile.name}' is locked !, delay 500 ms and retry !`
        );
        setTimeout(() => this.onReload(), 500);
      } else {
        vscode.window.showErrorMessage(
          `reload project failed !, msg: ${err.message}`
        );
      }
    }
  }

  async load() {
    const parser = new xml2js.Parser({ explicitArray: false });
    const doc = await parser.parseStringPromise({
      toString: () => {
        return this.uvprjFile.Read();
      },
    });
    const targets = doc["Project"]["Targets"]["Target"];

    // init uVsion info
    this.uVsionFileInfo.schemaVersion = doc["Project"]["SchemaVersion"];

    if (isArray(targets)) {
      for (const target of targets) {
        this.targetList.push(
          Target.getInstance(this, this.uVsionFileInfo, target)
        );
      }
    } else {
      this.targetList.push(
        Target.getInstance(this, this.uVsionFileInfo, targets)
      );
    }

    for (const target of this.targetList) {
      await target.load();
      target.on("dataChanged", () => this.notifyUpdateView());
    }
  }

  notifyUpdateView() {
    this._event.emit("dataChanged");
  }

  close() {
    this.watcher.Close();
    this.targetList.forEach((target) => target.close());
    this.logger.log("[info] project closed: " + this.label);
  }

  toAbsolutePath(rePath: string): string {
    const path = rePath.replace(/\//g, File.sep);
    if (/^[a-z]:/i.test(path)) {
      return node_path.normalize(path);
    }
    return node_path.normalize(this.uvprjFile.dir + File.sep + path);
  }

  active() {
    this.icons = {
      light: "ActiveApplication_16x",
      dark: "ActiveApplication_16x",
    };
  }

  deactive() {
    this.icons = {
      light: "DeactiveApplication_16x",
      dark: "DeactiveApplication_16x",
    };
  }

  getTargetByName(name: string): Target | undefined {
    const index = this.targetList.findIndex((t) => {
      return t.targetName === name;
    });
    if (index !== -1) {
      return this.targetList[index];
    }
  }

  setActiveTarget(tName: string) {
    if (tName !== this.activeTargetName) {
      this.activeTargetName = tName;
      this.notifyUpdateView(); // notify data changed
      this.syncCppConfiguration();
    }
  }

  /**
   * Points the C/C++ extension at the active target's configuration.
   *
   * `c_cpp_properties.json` holds one entry per target, and cpptools keeps the
   * selected one per workspace; switching targets in the Keil view used to
   * leave the old entry selected, so IntelliSense and F12 kept resolving
   * against the previous target. `C_Cpp.ConfigurationSelect` takes the
   * configuration name as its argument, so it switches silently.
   */
  syncCppConfiguration() {
    const target = this.getActiveTarget();
    if (!target) {
      return;
    }
    const propertiesFile = this.getCppPropertiesPath();
    // both projects may write into the same workspace-level file when their
    // root is the workspace folder, so renames below have to stay in sync
    if (
      node_path.normalize(propertiesFile) !==
      node_path.normalize(target.getCppPropertiesPath())
    ) {
      this.logger.log(
        `[warn] target '${target.targetName}' writes '${target.getCppPropertiesPath()}', ` +
          `the active workspace file is '${propertiesFile}'`
      );
      return;
    }
    vscode.commands
      .executeCommand("C_Cpp.ConfigurationSelect", target.cppConfigName)
      .then(undefined, (error) => {
        // the C/C++ extension is optional; its absence must not break switching
        this.logger.log(
          `[warn] C_Cpp.ConfigurationSelect('${target.cppConfigName}'): ${error}`
        );
      });
  }

  getCppPropertiesPath(): string {
    return this.vscodeDir.path + File.sep + "c_cpp_properties.json";
  }

  /** target names declared by this project, in uVision order */
  getTargetNames(): string[] {
    return this.targetList.map((target) => target.targetName);
  }

  /**
   * uVision keeps the debug adapter — and with it the flash download driver —
   * in the per-project `.uvoptx`, not in `.uvprojx`. That file is usually
   * git-ignored, so a fresh checkout has none and `UV4 -f` falls back to the
   * stale driver from `.uvprojx` (`Target DLL has been cancelled`). Building
   * does not need the file, which is why only the download button breaks.
   *
   * Recreate it from the driver choices uVision already knows about
   * (`TOOLS.INI`) before flashing. Failures are logged and never block the
   * download, which then behaves exactly as before.
   */
  ensureUvoptx() {
    if (!/\.uvprojx$/i.test(this.uvprjFile.path)) {
      return;
    }
    try {
      const resManager = ResourceManager.getInstance();
      const uv4Path = resManager.getArmUV4Path();
      if (!/UV4\.exe$/i.test(uv4Path)) {
        this.logger.log(
          `[warn] .uvoptx: KeilAssistant.MDK.Uv4Path is not a UV4.exe path`
        );
        return;
      }

      const result = ensureUvoptx({
        projectFile: this.uvprjFile.path,
        targets: this.targetList.map((target) => target.getUvoptxInfo()),
        // <MDK>\UV4\UV4.exe -> <MDK>, where TOOLS.INI lives
        mdkRoot: node_path.dirname(node_path.dirname(uv4Path)),
        setting: resManager.getMdkDebugger(),
        log: (message) => this.logger.log(message),
      });
      this.logger.log(`[info] .uvoptx: ${result.reason}`);
    } catch (error) {
      this.logger.log(`[warn] .uvoptx generation failed: ${error}`);
    }
  }

  getActiveTarget(): Target | undefined {
    if (this.activeTargetName) {
      return this.getTargetByName(this.activeTargetName);
    } else if (this.targetList.length > 0) {
      return this.targetList[0];
    }
  }

  getChildViews(): IView[] | undefined {
    if (this.activeTargetName) {
      const target = this.getTargetByName(this.activeTargetName);
      if (target) {
        return [target];
      }
    }

    if (this.targetList.length > 0) {
      return [this.targetList[0]];
    }

    return undefined;
  }

  getTargets(): Target[] {
    return this.targetList;
  }

  openWithKeil() {
    const targetName = this.activeTargetName;
    const path = this.uvprjFile.path;
    let uv4Path = "";
    if (this.uvprjFile.suffix.toLowerCase() === ".uvproj") {
      uv4Path = ResourceManager.getInstance().getC51UV4Path();
    } else {
      uv4Path = ResourceManager.getInstance().getArmUV4Path();
    }

    // 使用 child_process.spawn 后台执行，不显示终端窗口
    const { spawn } = require("child_process");
    const args: string[] = [path];

    // Keil UV4.exe 支持 -t 参数指定 Target
    if (targetName) {
      args.push("-t", targetName);
    }

    const keilProcess = spawn(`"${uv4Path}"`, args, {
      detached: true,
      stdio: "ignore", // 忽略所有输出，不显示任何窗口
      shell: true, // 使用 shell 执行，支持带空格的路径
      windowsHide: true, // Windows 专用：隐藏控制台窗口
    });

    keilProcess.unref(); // 让子进程独立运行，父进程退出后子进程继续

    console.log(
      `[Keil Assistant] Opening project: ${path} with target: ${targetName || "default"}`
    );
  }
}

abstract class Target implements IView {
  prjID: string;
  label: string;
  tooltip?: string | undefined;
  contextVal?: string | undefined = "Target";
  icons?: { light: string; dark: string } = {
    light: "Class_16x",
    dark: "Class_16x",
  };

  //-------------

  readonly targetName: string;

  protected _event: event.EventEmitter;
  protected project: KeilProjectInfo;
  /** name of this target's entry in `c_cpp_properties.json` */
  readonly cppConfigName: string;
  protected targetDOM: any;
  protected uvInfo: uVisonInfo;
  protected fGroups: FileGroup[];
  protected includes: Set<string>;
  protected defines: Set<string>;
  /**
   * Folders the target actually builds from, written to `browse.path`.
   *
   * Go to Definition / Find All References do not read `includePath`; they
   * query the tag parser database, and when `browse.path` is absent cpptools
   * indexes the whole workspace recursively. Both MCU libraries live in the
   * same workspace, so without this each target would still resolve symbols
   * from the other target's library.
   */
  protected browsePaths: Set<string>;

  private uv4LogFile: File;
  private uv4LogLockFileWatcher: FileWatcher;

  constructor(prjInfo: KeilProjectInfo, uvInfo: uVisonInfo, targetDOM: any) {
    this._event = new event.EventEmitter();
    this.project = prjInfo;
    this.targetDOM = targetDOM;
    this.uvInfo = uvInfo;
    this.prjID = prjInfo.prjID;
    this.targetName = targetDOM["TargetName"];
    this.label = this.targetName;
    this.tooltip = this.targetName;
    // Several projects can share one workspace-level c_cpp_properties.json (all
    // of them whose root is the workspace folder), and their targets often use
    // the same names. Those entries would collide, so the configuration is
    // qualified with the project name.
    this.cppConfigName = `${prjInfo.uvprjFile.noSuffixName}:${this.targetName}`;
    this.includes = new Set();
    this.defines = new Set();
    this.browsePaths = new Set();
    this.fGroups = [];
    this.uv4LogFile = new File(
      this.project.vscodeDir.path + File.sep + "uv4.log"
    );
    this.uv4LogLockFileWatcher = new FileWatcher(
      new File(this.uv4LogFile.path + ".lock")
    );

    if (!this.uv4LogLockFileWatcher.file.IsFile()) {
      // create file if not existed
      this.uv4LogLockFileWatcher.file.Write("");
    }

    this.uv4LogLockFileWatcher.Watch();
    this.uv4LogLockFileWatcher.OnChanged = () => this.updateSourceRefs();
    this.uv4LogLockFileWatcher.on("error", () => {
      this.uv4LogLockFileWatcher.Close();

      if (!this.uv4LogLockFileWatcher.file.IsFile()) {
        // create file if not existed
        this.uv4LogLockFileWatcher.file.Write("");
      }

      this.uv4LogLockFileWatcher.Watch();
    });
  }

  on(event: "dataChanged", listener: () => void): void;
  on(event: any, listener: () => void): void {
    this._event.on(event, listener);
  }

  static getInstance(
    prjInfo: KeilProjectInfo,
    uvInfo: uVisonInfo,
    targetDOM: any
  ): Target {
    if (prjInfo.uvprjFile.suffix.toLowerCase() === ".uvproj") {
      return new C51Target(prjInfo, uvInfo, targetDOM);
    } else {
      return new ArmTarget(prjInfo, uvInfo, targetDOM);
    }
  }

  private getDefCppProperties(): any {
    return {
      configurations: [
        {
          name: this.cppConfigName,
          includePath: undefined,
          defines: undefined,
          intelliSenseMode: "${default}",
          browse: {
            path: undefined,
            limitSymbolsToIncludedHeaders: true,
          },
        },
      ],
      version: 4,
    };
  }

  /** `browse.path` entries: folders of sources taking part in the build */
  private getBrowsePaths(): string[] {
    return Array.from(this.browsePaths);
  }

  getCppPropertiesPath(): string {
    return this.project.getCppPropertiesPath();
  }

  private updateCppProperties() {
    const proFile = new File(this.getCppPropertiesPath());
    let obj: any;

    if (proFile.IsFile()) {
      try {
        obj = JSON.parse(proFile.Read());
      } catch (error) {
        this.project.logger.log(error);
        obj = this.getDefCppProperties();
      }
    } else {
      obj = this.getDefCppProperties();
    }

    // Earlier versions stored one entry per target under the bare target name.
    // Those are stale now that the name is qualified with the project, and they
    // would linger in the configuration picker, so drop them. Only names of
    // this project's own targets are touched.
    const legacyNames = new Set(this.project.getTargetNames());
    obj["configurations"] = obj["configurations"].filter((conf: any) => {
      return !legacyNames.has(conf.name);
    });

    const configList: any[] = obj["configurations"];
    const index = configList.findIndex((conf) => {
      return conf.name === this.cppConfigName;
    });

    const browse = {
      path: this.getBrowsePaths(),
      // index every file under those folders, not only included headers,
      // otherwise symbols of .c files are missing from the tag database
      limitSymbolsToIncludedHeaders: false,
    };

    if (index === -1) {
      configList.push({
        name: this.cppConfigName,
        includePath: Array.from(this.includes).concat(["${default}"]),
        defines: Array.from(this.defines),
        intelliSenseMode: "${default}",
        browse: browse,
      });
    } else {
      configList[index]["includePath"] = Array.from(this.includes).concat([
        "${default}",
      ]);
      configList[index]["defines"] = Array.from(this.defines);
      configList[index]["browse"] = browse;
    }

    proFile.Write(JSON.stringify(obj, undefined, 4));
  }

  async load(): Promise<void> {
    // check target is valid
    const err = this.checkProject(this.targetDOM);
    if (err) {
      throw err;
    }

    const incListStr: string = this.getIncString(this.targetDOM);
    const defineListStr: string = this.getDefineString(this.targetDOM);
    const _groups: any = this.getGroups(this.targetDOM);
    const sysIncludes = this.getSystemIncludes(this.targetDOM);

    // set includes
    this.includes.clear();

    let incList = incListStr.split(";");
    if (sysIncludes) {
      incList = incList.concat(sysIncludes);
    }
    // components from the <RTE> block contribute include folders that uVision
    // adds implicitly; without them headers such as cmsis_armclang.h are not
    // found even though the project builds fine inside uVision
    incList = incList.concat(this.getRteIncludes());

    incList.forEach((path) => {
      const realPath = path.trim();
      if (realPath !== "") {
        this.includes.add(this.project.toAbsolutePath(realPath));
      }
    });

    // set defines
    this.defines.clear();

    // add user macros
    defineListStr.split(/,|\s+/).forEach((define) => {
      if (define.trim() !== "") {
        this.defines.add(define);
      }
    });

    // add system macros
    this.getSysDefines(this.targetDOM).forEach((define) => {
      this.defines.add(define);
    });

    // set file groups
    this.fGroups = [];
    this.browsePaths.clear();

    let groups: any[];
    if (Array.isArray(_groups)) {
      groups = _groups;
    } else {
      groups = [_groups];
    }

    for (const group of groups) {
      if (group["Files"] !== undefined) {
        let isGroupExcluded = false;
        let fileList: any[];

        if (group["GroupOption"]) {
          // check group is excluded
          const gOption = group["GroupOption"]["CommonProperty"];
          if (gOption && gOption["IncludeInBuild"] === "0") {
            isGroupExcluded = true;
          }
        }

        const nGrp = new FileGroup(
          this.prjID,
          group["GroupName"],
          isGroupExcluded
        );

        if (Array.isArray(group["Files"])) {
          fileList = [];
          for (const files of group["Files"]) {
            if (Array.isArray(files["File"])) {
              fileList = fileList.concat(files["File"]);
            } else if (files["File"] !== undefined) {
              fileList.push(files["File"]);
            }
          }
        } else {
          if (Array.isArray(group["Files"]["File"])) {
            fileList = group["Files"]["File"];
          } else if (group["Files"]["File"] !== undefined) {
            fileList = [group["Files"]["File"]];
          } else {
            fileList = [];
          }
        }

        for (const file of fileList) {
          const f = new File(this.project.toAbsolutePath(file["FilePath"]));

          let isFileExcluded = isGroupExcluded;
          if (isFileExcluded === false && file["FileOption"]) {
            // check file is enable
            const fOption = file["FileOption"]["CommonProperty"];
            if (fOption && fOption["IncludeInBuild"] === "0") {
              isFileExcluded = true;
            }
          }

          const nFile = new Source(this.prjID, f, !isFileExcluded);
          // Only sources that take part in the build belong in the include
          // path. Excluded files (e.g. the library group of another target,
          // which is disabled with `IncludeInBuild=0`) would otherwise leak
          // their folder into the IntelliSense configuration.
          if (!isFileExcluded) {
            this.includes.add(f.dir);
            this.browsePaths.add(f.dir);
          }
          nGrp.sources.push(nFile);
        }

        this.fGroups.push(nGrp);
      }
    }

    this.updateCppProperties();
    if (this instanceof C51Target) {
      globalSubscriberPush(c51Snippets());
    }

    this.updateSourceRefs();
  }

  private quoteString(str: string, quote: string = '"'): string {
    return str.includes(" ") ? quote + str + quote : str;
  }

  private runTask(name: string, commands: string[]) {
    const resManager = ResourceManager.getInstance();
    let args: string[] = [];

    args.push("-o", this.uv4LogFile.path);
    args = args.concat(commands);

    const isCmd = /cmd.exe$/i.test(vscode.env.shell);
    const quote = isCmd ? '"' : "'";
    const invokePrefix = isCmd ? "" : "& ";

    let commandLine =
      invokePrefix + this.quoteString(resManager.getBuilderExe(), quote) + " ";
    commandLine += args
      .map((arg) => {
        return this.quoteString(arg, quote);
      })
      .join(" ");

    // use task
    if (
      vscode.workspace.workspaceFolders &&
      vscode.workspace.workspaceFolders.length > 0
    ) {
      const task = new vscode.Task(
        { type: "keil-task" },
        vscode.TaskScope.Global,
        name,
        "shell"
      );
      // Do not wrap the whole line in quotes: cmd treats `"prog args"` as a
      // single file name and fails with "The filename, directory name, or
      // volume label syntax is incorrect". Individual arguments that contain
      // spaces are already quoted by quoteString().
      task.execution = new vscode.ShellExecution(commandLine);
      task.isBackground = false;
      task.problemMatchers = this.getProblemMatcher();
      task.presentationOptions = {
        echo: false,
        focus: false,
        clear: true,
      };
      vscode.tasks.executeTask(task);
    } else {
      const index = vscode.window.terminals.findIndex((ter) => {
        return ter.name === name;
      });

      if (index !== -1) {
        vscode.window.terminals[index].hide();
        vscode.window.terminals[index].dispose();
      }

      const terminal = vscode.window.createTerminal(name);
      terminal.show();
      terminal.sendText(commandLine);
    }
  }

  build() {
    this.runTask("build", this.getBuildCommand());
  }

  rebuild() {
    this.runTask("rebuild", this.getRebuildCommand());
  }

  download() {
    this.project.ensureUvoptx();
    this.runTask("download", this.getDownloadCommand());
  }

  /** fields from `.uvprojx` needed to synthesize a missing `.uvoptx` */
  getUvoptxInfo(): UvoptxTargetInfo {
    const targetOption = this.targetDOM?.["TargetOption"] || {};
    const common = targetOption["TargetCommonOption"] || {};
    const utilities = targetOption["Utilities"] || {};
    const flash1 = utilities["Flash1"] || {};
    const armAdsMisc =
      targetOption["TargetArmAds"]?.["ArmAdsMisc"] || {};

    return {
      name: this.targetName,
      cpu: common["Cpu"],
      adsCpu: armAdsMisc["AdsCpuType"],
      flashDriverDll: common["FlashDriverDll"],
      flash2: utilities["Flash2"],
      useExternalTool: String(flash1["UseExternalTool"]) === "1",
    };
  }

  updateSourceRefs() {
    const rePath = this.getOutputFolder(this.targetDOM);
    if (rePath) {
      const outPath = this.project.toAbsolutePath(rePath);
      this.fGroups.forEach((group) => {
        group.sources.forEach((source) => {
          if (source.enable) {
            // if source not disabled
            const refFile = File.fromArray([
              outPath,
              source.file.noSuffixName + ".d",
            ]);
            if (refFile.IsFile()) {
              const refFileList = this.parseRefLines(
                this.targetDOM,
                refFile.Read().split(/\r\n|\n/)
              ).map((rePath) => {
                return this.project.toAbsolutePath(rePath);
              });
              source.children = refFileList.map((refFilePath) => {
                return new Source(source.prjID, new File(refFilePath));
              });
            }
          }
        });
      });
      this._event.emit("dataChanged");
    }
  }

  close() {
    this.uv4LogLockFileWatcher.Close();
  }

  getChildViews(): IView[] | undefined {
    return this.fGroups;
  }

  protected abstract checkProject(target: any): Error | undefined;

  protected abstract getIncString(target: any): string;
  protected abstract getDefineString(target: any): string;
  protected abstract getSysDefines(target: any): string[];
  protected abstract getGroups(target: any): any[];
  protected abstract getSystemIncludes(target: any): string[] | undefined;

  /** Include folders contributed by the project's &lt;RTE&gt; components */
  protected getRteIncludes(): string[] {
    try {
      const mdkRoot = node_path.dirname(
        node_path.dirname(ResourceManager.getInstance().getArmUV4Path())
      );
      return rteIncludePaths(this.project.uvprjFile.Read(), mdkRoot);
    } catch (error) {
      this.project.logger.log?.(`[warn] RTE includes: ${error}`);
      return [];
    }
  }

  protected abstract getOutputFolder(target: any): string | undefined;
  protected abstract parseRefLines(target: any, lines: string[]): string[];

  protected abstract getProblemMatcher(): string[];
  protected abstract getBuildCommand(): string[];
  protected abstract getRebuildCommand(): string[];
  protected abstract getDownloadCommand(): string[];
}

//===============================================

class C51Target extends Target {
  protected checkProject(target: any): Error | undefined {
    if (
      target["TargetOption"]["Target51"] === undefined ||
      target["TargetOption"]["Target51"]["C51"] === undefined
    ) {
      return new Error(
        `This uVision project is not a C51 project, but have a 'uvproj' suffix !`
      );
    }
  }

  protected parseRefLines(target: any, lines: string[]): string[] {
    return [];
  }

  protected getOutputFolder(target: any): string | undefined {
    return undefined;
  }

  protected getSysDefines(target: any): string[] {
    return [
      "__C51__",
      "__VSCODE_C51__",
      "reentrant=",
      "compact=",
      "small=",
      "large=",
      "data=",
      "idata=",
      "pdata=",
      "bdata=",
      "xdata=",
      "code=",
      "bit=char",
      "sbit=char",
      "sfr=char",
      "sfr16=int",
      "sfr32=int",
      "interrupt=",
      "using=",
      "_at_=",
      "_priority_=",
      "_task_=",
    ];
  }

  protected getSystemIncludes(target: any): string[] | undefined {
    const exeFile = new File(ResourceManager.getInstance().getC51UV4Path());
    if (exeFile.IsFile()) {
      const incDir = new File(
        node_path.join(node_path.dirname(exeFile.dir), "C51", "INC")
      );
      if (incDir.IsDir()) {
        return [incDir.path].concat(
          incDir.GetList(File.EMPTY_FILTER).map((dir) => {
            return dir.path;
          })
        );
      }
    }
    return undefined;
  }

  protected getIncString(target: any): string {
    const target51 = target["TargetOption"]["Target51"]["C51"];
    return target51["VariousControls"]["IncludePath"];
  }

  protected getDefineString(target: any): string {
    const target51 = target["TargetOption"]["Target51"]["C51"];
    return target51["VariousControls"]["Define"];
  }

  protected getGroups(target: any): any[] {
    return target["Groups"]["Group"] || [];
  }

  protected getProblemMatcher(): string[] {
    return ["$c51"];
  }

  protected getBuildCommand(): string[] {
    return [
      "--uv4Path",
      ResourceManager.getInstance().getC51UV4Path(),
      "--prjPath",
      this.project.uvprjFile.path,
      "--targetName",
      this.targetName,
      "-c",
      "${uv4Path} -b ${prjPath} -j0 -t ${targetName}",
    ];
  }

  protected getRebuildCommand(): string[] {
    return [
      "--uv4Path",
      ResourceManager.getInstance().getC51UV4Path(),
      "--prjPath",
      this.project.uvprjFile.path,
      "--targetName",
      this.targetName,
      "-c",
      "${uv4Path} -r ${prjPath} -j0 -t ${targetName}",
    ];
  }

  protected getDownloadCommand(): string[] {
    return [
      "--uv4Path",
      ResourceManager.getInstance().getC51UV4Path(),
      "--prjPath",
      this.project.uvprjFile.path,
      "--targetName",
      this.targetName,
      "-c",
      "${uv4Path} -f ${prjPath} -j0 -t ${targetName}",
    ];
  }
}

class MacroHandler {
  private regMatchers = {
    normal_macro: /^#define (\w+) (.*)$/,
    func_macro: /^#define (\w+\([^\)]*\)) (.*)$/,
  };

  toExpression(macro: string): string | undefined {
    let mList = this.regMatchers["normal_macro"].exec(macro);
    if (mList && mList.length > 2) {
      return `${mList[1]}=${mList[2]}`;
    }

    mList = this.regMatchers["func_macro"].exec(macro);
    if (mList && mList.length > 2) {
      return `${mList[1]}=`;
    }
  }
}

class ArmTarget extends Target {
  private static readonly armccMacros: string[] = [
    "__CC_ARM",
    "__arm__",
    "__align(x)=",
    "__ALIGNOF__(x)=",
    "__alignof__(x)=",
    "__asm(x)=",
    "__forceinline=",
    "__restrict=",
    "__global_reg(n)=",
    "__inline=",
    "__int64=long long",
    "__INTADDR__(expr)=0",
    "__irq=",
    "__packed=",
    "__pure=",
    "__smc(n)=",
    "__svc(n)=",
    "__svc_indirect(n)=",
    "__svc_indirect_r7(n)=",
    "__value_in_regs=",
    "__weak=",
    "__writeonly=",
    "__declspec(x)=",
    // `__attribute__` must NOT be stubbed out: cpptools parses with clang, where
    // it is a real keyword, and CMSIS builds __PACKED out of it
    // (`__attribute__((packed, aligned(1)))`). Blanking it silently drops the
    // packed qualifier, so IntelliSense computes the unpacked enum/struct size.
    "__nonnull__(x)=",
    "__register=",

    "__breakpoint(x)=",
    "__cdp(x,y,z)=",
    "__clrex()=",
    "__clz(x)=0U",
    "__current_pc()=0U",
    "__current_sp()=0U",
    "__disable_fiq()=",
    "__disable_irq()=",
    "__dmb(x)=",
    "__dsb(x)=",
    "__enable_fiq()=",
    "__enable_irq()=",
    "__fabs(x)=0.0",
    "__fabsf(x)=0.0f",
    "__force_loads()=",
    "__force_stores()=",
    "__isb(x)=",
    "__ldrex(x)=0U",
    "__ldrexd(x)=0U",
    "__ldrt(x)=0U",
    "__memory_changed()=",
    "__nop()=",
    "__pld(...)=",
    "__pli(...)=",
    "__qadd(x,y)=0",
    "__qdbl(x)=0",
    "__qsub(x,y)=0",
    "__rbit(x)=0U",
    "__rev(x)=0U",
    "__return_address()=0U",
    "__ror(x,y)=0U",
    "__schedule_barrier()=",
    "__semihost(x,y)=0",
    "__sev()=",
    "__sqrt(x)=0.0",
    "__sqrtf(x)=0.0f",
    "__ssat(x,y)=0",
    "__strex(x,y)=0U",
    "__strexd(x,y)=0",
    "__strt(x,y)=",
    "__swp(x,y)=0U",
    "__usat(x,y)=0U",
    "__wfe()=",
    "__wfi()=",
    "__yield()=",
    "__vfp_status(x,y)=0",
  ];

  private static readonly armclangMacros: string[] = [
    "__alignof__(x)=",
    "__asm(x)=",
    "__asm__(x)=",
    "__forceinline=",
    "__restrict=",
    "__volatile__=",
    "__inline=",
    "__inline__=",
    "__declspec(x)=",
    "__nonnull__(x)=",
    "__unaligned=",
    "__promise(x)=",
    "__irq=",
    "__swi=",
    "__weak=",
    "__register=",
    "__pure=",
    "__value_in_regs=",

    "__breakpoint(x)=",
    "__current_pc()=0U",
    "__current_sp()=0U",
    "__disable_fiq()=",
    "__disable_irq()=",
    "__enable_fiq()=",
    "__enable_irq()=",
    "__force_stores()=",
    "__memory_changed()=",
    "__schedule_barrier()=",
    "__semihost(x,y)=0",
    "__vfp_status(x,y)=0",

    "__builtin_arm_nop()=",
    "__builtin_arm_wfi()=",
    "__builtin_arm_wfe()=",
    "__builtin_arm_sev()=",
    "__builtin_arm_sevl()=",
    "__builtin_arm_yield()=",
    "__builtin_arm_isb(x)=",
    "__builtin_arm_dsb(x)=",
    "__builtin_arm_dmb(x)=",

    "__builtin_bswap32(x)=0U",
    "__builtin_bswap16(x)=0U",
    "__builtin_arm_rbit(x)=0U",

    "__builtin_clz(x)=0U",
    "__builtin_arm_ldrex(x)=0U",
    "__builtin_arm_strex(x,y)=0U",
    "__builtin_arm_clrex()=",
    "__builtin_arm_ssat(x,y)=0U",
    "__builtin_arm_usat(x,y)=0U",
    "__builtin_arm_ldaex(x)=0U",
    "__builtin_arm_stlex(x,y)=0U",
  ];

  private static armclangBuildinMacros: string[] | undefined;
  private static armclangExePath: string | undefined;
  /** CPU the cached predefined macros were expanded for */
  private static armclangCpu: string | undefined;

  constructor(prjInfo: KeilProjectInfo, uvInfo: uVisonInfo, targetDOM: any) {
    super(prjInfo, uvInfo, targetDOM);
    if (targetDOM["uAC6"] === "1") {
      const ccDir = this.getCompilerDir(targetDOM);
      if (ccDir) {
        ArmTarget.initArmclangMacros(
          node_path.join(ccDir.path, "bin", "armclang.exe"),
          ArmTarget.getCpuName(targetDOM)
        );
      }
    }
  }

  /**
   * CPU name for `-mcpu`, taken from the target's <Cpu> string, e.g.
   *   IRAM(...) IROM(...) CPUTYPE("Cortex-M33") FPU3(SFPU) DSP ...
   * armclang needs it to expand the predefined macros: without it the target
   * triple alone makes it fail with "ARMv4 is not supported by this
   * toolchain", which used to leave the GNU fallback macros behind.
   */
  private static getCpuName(target: any): string | undefined {
    const cpu: any = target["TargetOption"]?.TargetCommonOption?.Cpu;
    if (typeof cpu !== "string") {
      return undefined;
    }
    const m = /CPUTYPE\("([^"]+)"\)/i.exec(cpu);
    return m ? m[1].toLowerCase() : undefined;
  }

  /**
   * <pArmCC>5060750::V5.06 update 6 (build 750)::.\ARM_Compiler_5.06u6</pArmCC>
   * <pCCUsed>6160000::V6.16::ARMCLANG</pCCUsed>
   * <uAC6>0</uAC6>
   * 优先级排序 uAC6 > pArmCC > pCCUsed
   * 当use default compiler时，pArmCC可能不存在
   * @returns
   */
  private getCompilerDir(target: any): File | undefined {
    const exeFile = new File(ResourceManager.getInstance().getArmUV4Path());
    if (!exeFile.IsFile()) {
      return undefined;
    }
    const mdkRoot = node_path.dirname(exeFile.dir);

    const wantAc6 = target["uAC6"] === "1";
    const defaultName = wantAc6 ? "ARMCLANG" : "ARMCC";

    // pCCUsed / pArmCC format: "<build>::<version>::<relative-path>"
    const parseEntry = (
      raw: any
    ): { build: string; path: string; isAc6: boolean } | undefined => {
      if (typeof raw !== "string") {
        return undefined;
      }
      const parts = raw.split("::");
      if (parts.length < 2) {
        return undefined;
      }
      const build = parts[0].trim();
      const path = parts.length >= 3 ? parts[2].trim() : "";
      // AC5 build numbers start with '5', AC6 with '6'
      const isAc6 = build.startsWith("6");
      return { build, path, isAc6 };
    };

    const resolveCompilerPath = (compilerPath: string): File | undefined => {
      if (compilerPath === "") {
        return undefined;
      }
      if (node_path.isAbsolute(compilerPath)) {
        const dir = new File(compilerPath);
        if (dir.IsDir()) {
          return dir;
        }
        return undefined;
      }
      // the recorded path may or may not already include the "ARM" folder
      const candidates = [compilerPath, node_path.join("ARM", compilerPath)];
      for (const rel of candidates) {
        const dir = new File(node_path.join(mdkRoot, rel));
        if (dir.IsDir()) {
          return dir;
        }
      }
      return undefined;
    };

    for (const tag of ["pArmCC", "pCCUsed"]) {
      let raw: any = target[tag];
      if (raw === undefined) {
        try {
          raw = target["TargetOption"]["TargetCommonOption"][tag];
        } catch (error) {
          raw = undefined;
        }
      }
      const entry = parseEntry(raw);
      if (!entry) {
        continue;
      }
      // "use default version": no install location provided
      if (entry.path === "") {
        continue;
      }
      // the tag must match the desired compiler kind, otherwise ignore it
      if (entry.isAc6 !== wantAc6) {
        continue;
      }
      const dir = resolveCompilerPath(entry.path);
      if (dir) {
        return dir;
      }
    }

    // fallback to the legacy default location
    const fallback = new File(node_path.join(mdkRoot, "ARM", defaultName));
    if (fallback.IsDir()) {
      return fallback;
    }
    return undefined;
  }

  protected checkProject(): Error | undefined {
    return undefined;
  }

  protected getOutputFolder(target: any): string | undefined {
    try {
      return <string>(
        target["TargetOption"]["TargetCommonOption"]["OutputDirectory"]
      );
    } catch (error) {
      return undefined;
    }
  }

  private gnu_parseRefLines(lines: string[]): string[] {
    const resultList: Set<string> = new Set();

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      let _line = lines[lineIndex];

      let line =
        _line[_line.length - 1] === "\\"
          ? _line.substring(0, _line.length - 1)
          : _line; // remove char '\'
      let subLines = line.trim().split(/(?<![\\:]) /);

      if (lineIndex === 0) {
        // first line
        for (
          let i = 1;
          i < subLines.length;
          i++ // skip first sub line
        ) {
          resultList.add(subLines[i].trim().replace(/\\ /g, " "));
        }
      } // other lines, first char is whitespace
      else {
        subLines.forEach((item) => {
          resultList.add(item.trim().replace(/\\ /g, " "));
        });
      }
    }

    return Array.from(resultList);
  }

  private ac5_parseRefLines(lines: string[], startIndex: number = 1): string[] {
    const resultList: Set<string> = new Set<string>();

    for (let i = startIndex; i < lines.length; i++) {
      let sepIndex = lines[i].indexOf(": ");
      if (sepIndex > 0) {
        const line: string = lines[i].substring(sepIndex + 1).trim();
        resultList.add(line);
      }
    }

    return Array.from(resultList);
  }

  protected parseRefLines(target: any, lines: string[]): string[] {
    if (target["uAC6"] === "1") {
      // ARMClang
      return this.gnu_parseRefLines(lines);
    } else {
      // ARMCC
      return this.ac5_parseRefLines(lines);
    }
  }

  private static initArmclangMacros(armClangPath: string, cpu?: string) {
    // the predefined macros depend on the CPU, so a different CPU means the
    // cached list has to be rebuilt
    if (
      ArmTarget.armclangBuildinMacros === undefined ||
      ArmTarget.armclangExePath !== armClangPath ||
      ArmTarget.armclangCpu !== cpu
    ) {
      ArmTarget.armclangExePath = armClangPath;
      ArmTarget.armclangCpu = cpu;
      ArmTarget.armclangBuildinMacros =
        ArmTarget.getArmClangMacroList(armClangPath, cpu);
    }
  }

  protected getSysDefines(target: any): string[] {
    if (target["uAC6"] === "1") {
      // ARMClang
      return ArmTarget.armclangMacros.concat(
        ArmTarget.armclangBuildinMacros || []
      );
    } else {
      // ARMCC
      return ArmTarget.armccMacros;
    }
  }

  private static getArmClangMacroList(
    armClangPath: string,
    cpu?: string
  ): string[] {
    try {
      const args = ["--target=arm-arm-none-eabi"];
      if (cpu) {
        args.push(`-mcpu=${cpu}`);
      }
      // "-" reads from stdin; feed it an empty input instead of relying on a
      // shell redirect, which failed under some shells (cmd reported a syntax
      // error for "<nul>") and silently left the GNU fallback macros behind.
      args.push("-E", "-dM", "-");

      const lines = child_process
        .execFileSync(armClangPath, args, { input: "" })
        .toString()
        .split(/\r\n|\n/);
      const resList: string[] = [];
      const mHandler = new MacroHandler();

      lines
        .filter((line) => {
          return line.trim() !== "";
        })
        .forEach((line) => {
          const value = mHandler.toExpression(line);
          if (value) {
            resList.push(value);
          }
        });

      return resList;
    } catch (error) {
      // Falling back to GNU macros is wrong here: this is armclang, and
      // defining __GNUC__ makes CMSIS take the GCC branch of
      // cmsis_compiler.h, i.e. include cmsis_gcc.h, which the device CMSIS
      // folders generally do not ship. Emit the AC6 identity instead so the
      // armclang branch is taken.
      return ["__ARMCC_VERSION=6190000", "__ARM_ARCH=8", "__arm__=1"];
    }
  }

  protected getSystemIncludes(target: any): string[] | undefined {
    const ccDir = this.getCompilerDir(target);
    if (!ccDir) {
      return undefined;
    }
    const incDir = new File(node_path.join(ccDir.path, "include"));
    if (!incDir.IsDir()) {
      // omit a non-existent path instead of writing it into the config
      return undefined;
    }
    return [incDir.path].concat(
      incDir.GetList(File.EMPTY_FILTER).map((dir) => {
        return dir.path;
      })
    );
  }

  protected getIncString(target: any): string {
    const dat = target["TargetOption"]["TargetArmAds"]["Cads"];
    return dat["VariousControls"]["IncludePath"];
  }

  protected getDefineString(target: any): string {
    const dat = target["TargetOption"]["TargetArmAds"]["Cads"];
    return dat["VariousControls"]["Define"];
  }

  protected getGroups(target: any): any[] {
    return target["Groups"]["Group"] || [];
  }

  protected getProblemMatcher(): string[] {
    return ["$armcc", "$gcc"];
  }

  protected getBuildCommand(): string[] {
    return [
      "--uv4Path",
      ResourceManager.getInstance().getArmUV4Path(),
      "--prjPath",
      this.project.uvprjFile.path,
      "--targetName",
      this.targetName,
      "-c",
      "${uv4Path} -b ${prjPath} -j0 -t ${targetName}",
    ];
  }

  protected getRebuildCommand(): string[] {
    return [
      "--uv4Path",
      ResourceManager.getInstance().getArmUV4Path(),
      "--prjPath",
      this.project.uvprjFile.path,
      "--targetName",
      this.targetName,
      "-c",
      "${uv4Path} -r ${prjPath} -j0 -t ${targetName}",
    ];
  }

  protected getDownloadCommand(): string[] {
    return [
      "--uv4Path",
      ResourceManager.getInstance().getArmUV4Path(),
      "--prjPath",
      this.project.uvprjFile.path,
      "--targetName",
      this.targetName,
      "-c",
      "${uv4Path} -f ${prjPath} -j0 -t ${targetName}",
    ];
  }
}

//================================================

class ProjectExplorer implements vscode.TreeDataProvider<IView> {
  private ItemClickCommand: string = "Item.Click";

  onDidChangeTreeData: vscode.Event<IView>;
  private viewEvent: vscode.EventEmitter<IView>;

  private prjList: Map<string, KeilProject>;
  private currentActiveProject: KeilProject | undefined;

  constructor(context: vscode.ExtensionContext) {
    this.prjList = new Map();
    this.viewEvent = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.viewEvent.event;
    context.subscriptions.push(
      vscode.window.registerTreeDataProvider("project", this)
    );
    context.subscriptions.push(
      vscode.commands.registerCommand(this.ItemClickCommand, (item) =>
        this.onItemClick(item)
      )
    );

    // 初始化上下文变量
    this.updateContext();
  }

  async loadWorkspace() {
    if (
      vscode.workspace.workspaceFolders &&
      vscode.workspace.workspaceFolders.length > 0
    ) {
      const wsFilePath: string =
        vscode.workspace.workspaceFile &&
        /^file:/.test(vscode.workspace.workspaceFile.toString())
          ? node_path.dirname(vscode.workspace.workspaceFile.fsPath)
          : vscode.workspace.workspaceFolders[0].uri.fsPath;
      const workspace = new File(wsFilePath);
      if (workspace.IsDir()) {
        const fileLocationList =
          ResourceManager.getInstance().getProjectFileLocationList();
        for (const uvFile of fileLocationList) {
          try {
            await this.openProject(uvFile.path);
          } catch (error) {
            vscode.window.showErrorMessage(
              `open project: '${uvFile.path}' failed !, msg: ${
                (<Error>error).message
              }, please check the project file path.`
            );
          }
        }
      }
    }
  }

  async openProject(
    path: string,
    rootOverride?: string
  ): Promise<KeilProject | undefined> {
    const projxFile = new File(path);
    const fileLocationList =
      ResourceManager.getInstance().getProjectFileLocationList();
    const tarFile = fileLocationList.find((file) => {
      return file.path === projxFile.path;
    });
    let root = rootOverride || tarFile?.root || projxFile.dir;
    if (!rootOverride && (!tarFile || !tarFile.root)) {
      const projxFileBaseName = projxFile.noSuffixName;
      root =
        (
          await vscode.window.showOpenDialog({
            openLabel: `Select '${projxFileBaseName}' root`,
            canSelectFolders: true,
            canSelectFiles: false,
            canSelectMany: false,
            defaultUri: vscode.Uri.file(projxFile.dir),
            filters: {
              "keil project xml": ["uvproj", "uvprojx"],
            },
          })
        )?.[0].fsPath || projxFile.dir;
    }
    const nPrj = new KeilProject(projxFile, root);
    if (!this.prjList.has(nPrj.prjID)) {
      await nPrj.load();
      nPrj.on("dataChanged", () => this.updateView());
      this.prjList.set(nPrj.prjID, nPrj);
      updateProjectFileLocationList(this.prjList);

      if (this.currentActiveProject == undefined) {
        this.currentActiveProject = nPrj;
        this.currentActiveProject.active();
        // the workspace may have been left on another project's configuration,
        // so align cpptools with the project that just became active
        this.currentActiveProject.syncCppConfiguration();
      }

      this.updateView();

      return nPrj;
    } else {
      if (!tarFile) {
        updateProjectFileLocationList(this.prjList);
      }
    }
  }

  async closeProject(pID: string) {
    const prj = this.prjList.get(pID);
    if (prj) {
      prj.deactive();
      prj.close();
      this.prjList.delete(pID);
      this.updateView();
      updateProjectFileLocationList(this.prjList);
    }
  }

  async activeProject(view: IView) {
    const project = this.prjList.get(view.prjID);
    if (project) {
      this.currentActiveProject?.deactive();
      this.currentActiveProject = project;
      this.currentActiveProject?.active();
      this.updateView();
    }
  }

  async switchTargetByProject(view: IView) {
    const prj = this.prjList.get(view.prjID);
    if (prj) {
      const tList = prj.getTargets();
      const targetName = await vscode.window.showQuickPick(
        tList.map((ele) => {
          return ele.targetName;
        }),
        {
          canPickMany: false,
          placeHolder: "please select a target name for keil project",
        }
      );
      if (targetName) {
        prj.setActiveTarget(targetName);
      }
    }
  }
  async openWithKeil(view: IView) {
    const prj = this.prjList.get(view.prjID);
    if (prj) {
      prj.openWithKeil();
    }
  }

  getTarget(view?: IView): Target | undefined {
    if (view) {
      const prj = this.prjList.get(view.prjID);
      if (prj) {
        const targets = prj.getTargets();
        const index = targets.findIndex((target) => {
          return target.targetName === view.label;
        });
        if (index !== -1) {
          return targets[index];
        }
      }
    } else {
      // get active target
      if (this.currentActiveProject) {
        return this.currentActiveProject.getActiveTarget();
      } else {
        vscode.window.showWarningMessage("Not found any active project !");
      }
    }
  }

  updateView() {
    this.viewEvent.fire(undefined);
    this.updateContext();
  }

  /**
   * 更新上下文变量，控制 "Auto Detect" 按钮的显示
   * 当项目列表为空时显示该按钮
   */
  private updateContext() {
    vscode.commands.executeCommand(
      "setContext",
      "keilAssistant:hasNoProjects",
      this.prjList.size === 0
    );
  }

  //----------------------------------

  itemClickInfo: any = undefined;

  private async onItemClick(item: IView) {
    switch (item.contextVal) {
      case "Source":
        {
          const source = <Source>item;
          const file = new File(node_path.normalize(source.file.path));

          if (file.IsFile()) {
            // file exist, open it

            let isPreview: boolean = true;

            if (
              this.itemClickInfo &&
              this.itemClickInfo.name === file.path &&
              this.itemClickInfo.time + 260 > Date.now()
            ) {
              isPreview = false;
            }

            // reset prev click info
            this.itemClickInfo = {
              name: file.path,
              time: Date.now(),
            };

            vscode.window.showTextDocument(vscode.Uri.parse(file.ToUri()), {
              preview: isPreview,
            });
          } else {
            vscode.window.showWarningMessage(
              `Not found file: ${source.file.path}`
            );
          }
        }
        break;
      default:
        break;
    }
  }

  getTreeItem(element: IView): vscode.TreeItem | Thenable<vscode.TreeItem> {
    const res = new vscode.TreeItem(element.label);

    res.contextValue = element.contextVal;
    res.tooltip = element.tooltip;
    res.collapsibleState =
      element.getChildViews() === undefined
        ? vscode.TreeItemCollapsibleState.None
        : vscode.TreeItemCollapsibleState.Collapsed;

    if (element instanceof Source) {
      res.command = {
        title: element.label,
        command: this.ItemClickCommand,
        arguments: [element],
      };
    }

    if (element.icons) {
      res.iconPath = {
        light: vscode.Uri.file(
          ResourceManager.getInstance().getIconByName(element.icons.light) || ""
        ),
        dark: vscode.Uri.file(
          ResourceManager.getInstance().getIconByName(element.icons.dark) || ""
        ),
      };
    }
    return res;
  }

  getChildren(element?: IView | undefined): vscode.ProviderResult<IView[]> {
    if (element === undefined) {
      return Array.from(this.prjList.values());
    } else {
      return element.getChildViews();
    }
  }
}

function updateProjectFileLocationList(prj: Map<string, KeilProject>) {
  console.log(prj);
  const fileLocationList = Array.from(prj.values()).map((ele) => {
    return {
      path: ele.uvprjFile.path,
      root: ele.vscodeDir.dir,
    };
  });
  ResourceManager.getInstance().setProjectFileLocationList(fileLocationList);
}
