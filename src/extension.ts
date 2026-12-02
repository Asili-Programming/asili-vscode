import * as path from "path";
import * as fs from "fs";
import {
  commands,
  debug,
  window,
  workspace,
  DebugAdapterDescriptor,
  DebugAdapterDescriptorFactory,
  DebugAdapterExecutable,
  DebugConfiguration,
  DebugConfigurationProvider,
  DebugSession,
  ExtensionContext,
  ProviderResult,
  Terminal,
  Uri,
  TextDocument,
  WorkspaceFolder,
} from "vscode";
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  Executable,
} from "vscode-languageclient/node";

let client: LanguageClient | undefined;
let testTerminal: Terminal | undefined;
let lintTerminal: Terminal | undefined;

const DAP_BINARY = process.platform === "win32" ? "pata-dap.exe" : "pata-dap";

/**
 * Find `name` in the directories listed in `PATH`, the way a shell would. Only checks that the
 * file exists; it is not run.
 *
 * @param name - The file name to look for, e.g. `pata-dap`.
 * @returns The first full path found, or `undefined` if `PATH` has no such file.
 */
function findOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Pick the `pata-dap` command to run: `asili.dapPath` if set, then `bin/pata-dap` bundled with
 * the extension if present, then `pata-dap` on `PATH`.
 *
 * @param context - Used to resolve the bundled binary path.
 * @returns The command to start the debug adapter with, or `undefined` if none was found.
 */
function resolveDapCommand(context: ExtensionContext): string | undefined {
  const configured = workspace.getConfiguration("asili").get<string>("dapPath")?.trim();
  if (configured) {
    return configured;
  }
  const bundled = context.asAbsolutePath(path.join("bin", DAP_BINARY));
  if (fs.existsSync(bundled)) {
    return bundled;
  }
  return findOnPath(DAP_BINARY);
}

/**
 * Starts `pata-dap` for `asili` debug sessions, over stdio. Shows an error and starts no
 * session when no binary is found or `asili.dapPath` names a file that does not exist.
 */
class AsiliDebugAdapterFactory implements DebugAdapterDescriptorFactory {
  constructor(private readonly context: ExtensionContext) {}

  createDebugAdapterDescriptor(_session: DebugSession): ProviderResult<DebugAdapterDescriptor> {
    const configured = workspace.getConfiguration("asili").get<string>("dapPath")?.trim();
    if (configured && path.basename(configured) !== configured && !fs.existsSync(configured)) {
      window.showErrorMessage(
        `Asili debugger: asili.dapPath points to a file that does not exist: ${configured}`
      );
      return undefined;
    }

    const command = resolveDapCommand(this.context);
    if (!command) {
      window.showErrorMessage(
        "Asili debugger: pata-dap was not found on PATH and no bundled copy exists. " +
          'Install pata-dap, or set "asili.dapPath" to its full path in settings.'
      );
      return undefined;
    }
    return new DebugAdapterExecutable(command, []);
  }
}

/**
 * Fills in what a launch configuration leaves out and rejects what `pata-dap` cannot do yet.
 * `program` defaults to the active editor's `.as` file; `attach` is refused because `pata-dap`
 * does not implement it.
 */
class AsiliDebugConfigurationProvider implements DebugConfigurationProvider {
  resolveDebugConfiguration(
    folder: WorkspaceFolder | undefined,
    config: DebugConfiguration
  ): ProviderResult<DebugConfiguration> {
    if (config.request && config.request !== "launch") {
      window.showErrorMessage(
        "Asili debugger: only the launch request is supported; pata-dap does not implement attach."
      );
      return undefined;
    }

    let program = typeof config.program === "string" ? config.program.trim() : "";
    if (!program) {
      const document = window.activeTextEditor?.document;
      if (document && document.uri.scheme === "file" && document.uri.fsPath.endsWith(".as")) {
        program = document.uri.fsPath;
      } else {
        window.showErrorMessage(
          'Asili debugger: no "program" in the launch configuration. Set it to a .as file, ' +
            "or open a .as file and start debugging from it."
        );
        return undefined;
      }
    }

    const base = folder?.uri.fsPath ?? workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!path.isAbsolute(program) && base) {
      program = path.join(base, program);
    }
    if (!fs.existsSync(program)) {
      window.showErrorMessage(`Asili debugger: program not found: ${program}`);
      return undefined;
    }

    config.program = program;
    return config;
  }
}

/**
 * Walk up from `fileDir` looking for the nearest `pata.toml` — that directory is the
 * project root `pata jaribu` needs to run from.
 *
 * Falls back to `fileDir` itself if none is found (e.g. a loose `.as` file with no
 * project), matching how `pata-lsp`'s own workspace resolution degrades gracefully in
 * the same situation.
 *
 * @param fileDir - Directory to start the upward search from.
 * @returns The nearest ancestor directory containing a `pata.toml`, or `fileDir` if none exists.
 */
function findProjectRoot(fileDir: string): string {
  let dir = fileDir;
  for (;;) {
    if (fs.existsSync(path.join(dir, "pata.toml"))) {
      return dir;
    }

    const parent = path.dirname(dir);
    if (parent === dir) {
      return fileDir;
    }
    dir = parent;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function lintCommand(document: TextDocument | undefined, workspaceRoot: string | undefined): void {
  const config = workspace.getConfiguration("asili");
  const pataPath = config.get<string>("cliPath") ?? "pata";
  const target = document ? document.uri.fsPath : workspaceRoot ?? ".";
  const root = findProjectRoot(path.dirname(target));
  if (!lintTerminal || lintTerminal.exitStatus !== undefined) {
    lintTerminal = window.createTerminal("Asili Lint");
  }
  lintTerminal.show(true);
  lintTerminal.sendText(
    `cd ${shellQuote(root)} && ${shellQuote(pataPath)} kagua ${shellQuote(target)}`
  );
}

/**
 * Extension entry point, called once by VS Code when the extension activates
 * (on opening a `.as`/`.asi`/`pata.toml`/`pata.lock` file, per `package.json`'s
 * `activationEvents`/language contributions).
 *
 * Starts the Mwalimu language client (preferring the bundled `pata-lsp` binary under
 * `bin/`, falling back to `asili.serverPath`/a global `pata` on `PATH`) and registers
 * the `asili.runTest` command backing the "▶ Run Test" code lens `pata-lsp` publishes
 * above every `#[jaribio]` function.
 *
 * @param context - The extension context VS Code provides; used to resolve the bundled
 * binary path and to register disposables.
 */
export function activate(context: ExtensionContext): void {
  const config = workspace.getConfiguration("asili");

  // Prefer the bundled binary, fall back to user-configured path or global pata.
  const bundled = context.asAbsolutePath(path.join("bin", "pata-lsp"));
  const hasBundled = fs.existsSync(bundled);

  const serverPath = config.get<string>("serverPath") ?? (hasBundled ? bundled : "pata");
  const serverArgs = config.get<string[]>("serverArgs") ?? (hasBundled ? [] : ["mwalimu"]);

  const executable: Executable = {
    command: serverPath,
    args: serverArgs,
  };

  const serverOptions: ServerOptions = executable;
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: "file", language: "asili" }],
  };

  client = new LanguageClient(
    "asiliLsp",
    "Asili (Mwalimu)",
    serverOptions,
    clientOptions
  );

  client.start();

  // The `asili` debug type: pata-dap is started per session by the factory, and the provider
  // fills in `program` before the session starts.
  context.subscriptions.push(
    debug.registerDebugAdapterDescriptorFactory("asili", new AsiliDebugAdapterFactory(context)),
    debug.registerDebugConfigurationProvider("asili", new AsiliDebugConfigurationProvider())
  );

  // Backing command for the "▶ Run Test" code lens pata-lsp publishes above every
  // #[jaribio] function (see pata/lsp/src/symbols.rs::test_code_lenses). Reuses one
  // terminal across runs rather than spawning a new one per test click.
  context.subscriptions.push(
    commands.registerCommand("asili.runTest", (uriStr: string, testName: string) => {
      const fileDir = path.dirname(Uri.parse(uriStr).fsPath);
      const root = findProjectRoot(fileDir);
      // Deliberately separate from asili.serverPath (which points at the LSP server, e.g.
      // a bundled pata-lsp with no sibling pata CLI binary) rather than derived from it.
      const pataPath = config.get<string>("cliPath") ?? "pata";

      if (!testTerminal || testTerminal.exitStatus !== undefined) {
        testTerminal = window.createTerminal("Asili Tests");
      }
      testTerminal.show(true);
      testTerminal.sendText(`cd "${root}" && ${pataPath} jaribu --chuja "${testName}"`);
    })
  );

  context.subscriptions.push(
    commands.registerCommand("asili.lintFile", (uri?: Uri) => {
      const target = uri ?? window.activeTextEditor?.document.uri;
      const document = target
        ? workspace.textDocuments.find((item) => item.uri.toString() === target.toString())
        : undefined;
      lintCommand(document, workspace.workspaceFolders?.[0]?.uri.fsPath);
    }),
    commands.registerCommand("asili.lintWorkspace", () => {
      lintCommand(undefined, workspace.workspaceFolders?.[0]?.uri.fsPath);
    })
  );
}

/**
 * Extension shutdown hook, called by VS Code on deactivation. Stops the running
 * language client (if one was started) so the `pata mwalimu`/`pata-lsp` process
 * doesn't linger after the extension unloads.
 *
 * @returns The client's own stop promise, or `undefined` if no client was ever started.
 */
export function deactivate(): Thenable<void> | undefined {
  return client?.stop();
}
