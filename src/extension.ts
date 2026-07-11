import * as childProcess from 'child_process';
import * as vscode from 'vscode';

const launcherViewId = 'opencodeSidebar.launcher';
const configurationSection = 'opencodeSidebar';

let activeSession: OpencodeSession | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const provider = new OpencodeViewProvider(context.extensionUri);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(launcherViewId, provider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.commands.registerCommand('opencodeSidebar.focus', async () => {
      await vscode.commands.executeCommand(`${launcherViewId}.focus`);
    }),
    vscode.commands.registerCommand('opencodeSidebar.openOpencode', async () => {
      await vscode.commands.executeCommand(`${launcherViewId}.focus`);
      activeSession?.restart();
    })
  );
}

export function deactivate(): void {
  activeSession?.dispose();
}

type InboundMessage =
  | { type: 'ready'; cols: number; rows: number }
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'restart' };

type InvocationSettings = {
  command: string;
  args: string[];
};

class OpencodeViewProvider implements vscode.WebviewViewProvider {
  public constructor(private readonly extensionUri: vscode.Uri) {}

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri]
    };

    webviewView.webview.html = this.renderHtml(webviewView.webview);

    const session = new OpencodeSession(webviewView.webview, this.extensionUri);
    activeSession = session;

    webviewView.webview.onDidReceiveMessage((message: InboundMessage) => {
      switch (message.type) {
        case 'ready':
          session.start(message.cols, message.rows);
          break;
        case 'input':
          session.write(message.data);
          break;
        case 'resize':
          session.resize(message.cols, message.rows);
          break;
        case 'restart':
          session.restart();
          break;
      }
    });

    webviewView.onDidDispose(() => {
      if (activeSession === session) {
        activeSession = undefined;
      }
      session.dispose();
    });
  }

  private renderHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const asset = (...parts: string[]) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, ...parts));

    const xtermCss = asset('media', 'vendor', 'xterm.css');
    const xtermJs = asset('media', 'vendor', 'xterm.js');
    const fitJs = asset('media', 'vendor', 'addon-fit.js');
    const clientJs = asset('media', 'terminal.js');

    return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https: data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource} 'nonce-${nonce}'; font-src ${webview.cspSource};">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${xtermCss}" rel="stylesheet">
  <title>opencode</title>
  <style>
    html, body {
      height: 100%;
      margin: 0;
      padding: 0;
      background: var(--vscode-panel-background, #1e1e1e);
      color: var(--vscode-foreground);
    }
    #terminal {
      position: absolute;
      inset: 0;
      padding: 6px 4px 6px 8px;
      box-sizing: border-box;
    }
    /* Hide the viewport scrollbar entirely so its appearance can never change
       the width FitAddon measures (scrollbar in/out -> cols flip -> opencode
       full redraw -> scrollbar out/in was the resize/scroll runaway). Wheel and
       keyboard scrolling still work; opencode's TUI has its own paging anyway. */
    .xterm .xterm-viewport {
      overflow-y: scroll;
      scrollbar-width: none;
    }
    .xterm .xterm-viewport::-webkit-scrollbar {
      width: 0;
      height: 0;
    }
    /* xterm's IME pre-edit overlay is nowrap by default, so long Japanese
       composition text runs off the right edge of the panel in one line.
       Its parent (.xterm-helpers) is an absolutely positioned zero-width box,
       so first stretch it over the whole screen (pointer-events off so mouse
       selection still reaches the terminal below), then pin the overlay's
       right edge so pre-edit text wraps at the panel edge. xterm inlines a
       one-cell height on the overlay, hence the height override. */
    .xterm .xterm-helpers {
      width: 100%;
      height: 100%;
      pointer-events: none;
    }
    .xterm .xterm-helpers > * {
      pointer-events: auto;
    }
    .xterm .composition-view {
      white-space: pre-wrap !important;
      word-break: break-all;
      right: 0;
      height: auto !important;
      /* xterm.css defaults to solid black on white; use a translucent grey
         that lets the terminal show through and follows the editor theme. */
      background: rgba(128, 128, 128, 0.35);
      color: var(--vscode-foreground, #ffffff);
      backdrop-filter: blur(2px);
      border-radius: 3px;
      text-decoration: underline dotted;
      text-underline-offset: 3px;
    }
    #overlay {
      position: absolute;
      inset: 0;
      display: grid;
      place-items: center;
      padding: 24px;
      text-align: center;
      background: color-mix(in srgb, var(--vscode-panel-background, #1e1e1e) 82%, transparent);
      backdrop-filter: blur(2px);
      cursor: pointer;
      font-family: var(--vscode-font-family);
      font-size: 13px;
      color: var(--vscode-descriptionForeground);
      z-index: 10;
    }
    #overlay[hidden] { display: none; }
    #overlay-text {
      max-width: 22rem;
      line-height: 1.7;
      white-space: pre-line;
    }
  </style>
</head>
<body>
  <div id="terminal"></div>
  <div id="overlay"><div id="overlay-text">opencode を起動しています…</div></div>
  <script nonce="${nonce}" src="${xtermJs}"></script>
  <script nonce="${nonce}" src="${fitJs}"></script>
  <script nonce="${nonce}" src="${clientJs}"></script>
</body>
</html>`;
  }
}

class OpencodeSession {
  private bridge: childProcess.ChildProcessWithoutNullStreams | undefined;
  private stdoutBuffer = '';
  private cols = 80;
  private rows = 24;
  private disposed = false;

  public constructor(
    private readonly webview: vscode.Webview,
    private readonly extensionUri: vscode.Uri
  ) {}

  public start(cols: number, rows: number): void {
    this.cols = cols || this.cols;
    this.rows = rows || this.rows;
    this.spawnBridge();
  }

  public restart(): void {
    this.killBridge();
    this.spawnBridge();
  }

  public write(base64Data: string): void {
    this.send({ t: 'i', d: base64Data });
  }

  public resize(cols: number, rows: number): void {
    this.cols = cols || this.cols;
    this.rows = rows || this.rows;
    this.send({ t: 'r', c: this.cols, r: this.rows });
  }

  public dispose(): void {
    this.disposed = true;
    this.killBridge();
  }

  private spawnBridge(): void {
    if (this.disposed || this.bridge) {
      return;
    }

    const settings = getInvocationSettings();
    const scriptPath = vscode.Uri.joinPath(this.extensionUri, 'resources', 'opencode-pty.py').fsPath;
    const commandLine = buildCommandLine(settings);
    const python = process.env.OPENCODE_PYTHON || 'python3';

    const bridge = childProcess.spawn(
      python,
      [scriptPath, '/bin/bash', '-l', '-c', commandLine],
      {
        cwd: getWorkspaceCwd(),
        env: {
          ...process.env,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          LINES: String(this.rows),
          COLUMNS: String(this.cols)
        }
      }
    );

    this.bridge = bridge;
    this.stdoutBuffer = '';

    bridge.stdout.setEncoding('utf-8');
    bridge.stdout.on('data', (chunk: string) => this.consumeStdout(chunk));
    bridge.stderr.setEncoding('utf-8');
    bridge.stderr.on('data', (chunk: string) => {
      this.post({ type: 'error', message: chunk.trimEnd() });
    });

    bridge.on('error', (error) => {
      const message =
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? `${python} が見つかりません。この拡張は python3 を使って opencode を PTY 上で起動します。PATH を確認するか OPENCODE_PYTHON を設定してください。`
          : `PTY ブリッジの起動に失敗しました: ${error.message}`;
      this.post({ type: 'error', message });
      this.post({ type: 'exit', code: -1 });
      if (this.bridge === bridge) {
        this.bridge = undefined;
      }
    });

    bridge.on('close', () => {
      if (this.bridge === bridge) {
        this.bridge = undefined;
      }
    });

    // Push the size the child was told about, then unblock the webview.
    this.send({ t: 'r', c: this.cols, r: this.rows });
    this.post({ type: 'started' });
  }

  private consumeStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line) {
        this.handleBridgeMessage(line);
      }
      newlineIndex = this.stdoutBuffer.indexOf('\n');
    }
  }

  private handleBridgeMessage(line: string): void {
    let msg: { t?: string; d?: string; c?: number; m?: string };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    switch (msg.t) {
      case 'o':
        if (typeof msg.d === 'string') {
          this.post({ type: 'output', data: msg.d });
        }
        break;
      case 'err':
        if (typeof msg.m === 'string') {
          this.post({ type: 'error', message: msg.m });
        }
        break;
      case 'e':
        this.post({ type: 'exit', code: typeof msg.c === 'number' ? msg.c : -1 });
        break;
    }
  }

  private send(message: { t: string; d?: string; c?: number; r?: number }): void {
    if (!this.bridge || this.bridge.stdin.destroyed) {
      return;
    }
    this.bridge.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private post(message: unknown): void {
    if (!this.disposed) {
      void this.webview.postMessage(message);
    }
  }

  private killBridge(): void {
    const bridge = this.bridge;
    if (!bridge) {
      return;
    }
    this.bridge = undefined;
    try {
      bridge.stdin.write(`${JSON.stringify({ t: 'x' })}\n`);
    } catch {
      // ignore: stream may already be gone
    }
    bridge.kill('SIGTERM');
  }
}

function getInvocationSettings(): InvocationSettings {
  const configuration = vscode.workspace.getConfiguration(configurationSection);
  const command = configuration.get<string>('command', 'opencode').trim() || 'opencode';
  const configuredArgs = configuration.get<string[]>('args', []);
  const continueLatest = configuration.get<boolean>('continueLatest', false);
  const args = continueLatest ? ['--continue', ...configuredArgs] : configuredArgs;

  return { command, args };
}

function getWorkspaceCwd(): string | undefined {
  const activeUri = vscode.window.activeTextEditor?.document.uri;
  if (activeUri) {
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(activeUri);
    if (workspaceFolder) {
      return workspaceFolder.uri.fsPath;
    }
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function buildCommandLine(settings: InvocationSettings): string {
  const command = shellQuote(settings.command);
  const args = settings.args.map(shellQuote).join(' ');
  const invocation = ['exec', command, args].filter(Boolean).join(' ');
  const notFoundMessage = shellQuote(`opencode command not found: ${settings.command}`);
  const setupMessage = shellQuote(
    `Set opencodeSidebar.command to the full opencode path, or make sure ${settings.command} is on PATH.`
  );

  // Join with newlines: each clause must be its own statement, otherwise
  // `bash -c` parses `then exec opencode else …` as one line and dies with a
  // syntax error (exit 2) before opencode is ever launched.
  return [
    `if command -v ${command} >/dev/null 2>&1; then`,
    `  ${invocation}`,
    'else',
    `  echo ${notFoundMessage}`,
    `  echo ${setupMessage}`,
    'fi'
  ].join('\n');
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function getNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let nonce = '';
  for (let index = 0; index < 32; index += 1) {
    nonce += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return nonce;
}
