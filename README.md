# opencode in Sidebar

Run the [opencode](https://opencode.ai) CLI inside the VS Code **secondary side bar**,
as a live terminal that follows your editor theme — so your coding agent lives
next to your code instead of in a bottom panel.

## What it does

The extension registers a webview view in the secondary side bar and renders a
real terminal (xterm.js) into it. A small Python PTY bridge (`resources/pty.py`)
launches `opencode` inside a pseudo-terminal and shuttles bytes between it and
the webview, so the opencode TUI runs with full color, resizing, and keyboard
support — just like a native terminal.

## Usage

1. Open the secondary side bar (`View → Appearance → Secondary Side Bar`, or the
   layout toggle in the top-right).
2. Pick the **OPENCODE** view container. opencode starts automatically.
3. The title-bar refresh button (or the command **opencode Sidebar: Restart
   opencode CLI**) restarts the session. When a session ends, click the overlay
   to relaunch.

### Keyboard & clipboard

- `Ctrl/Cmd+V` — paste text, or hand a clipboard image to opencode's native attach.
- `Ctrl/Cmd+Shift+A` — select the whole terminal buffer.
- `Ctrl/Cmd+Shift+C` — copy the current selection (`Ctrl+C` stays SIGINT).

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `opencodeSidebar.command` | `opencode` | Command or full path used to start opencode. |
| `opencodeSidebar.args` | `[]` | Extra arguments passed when starting a session. |
| `opencodeSidebar.continueLatest` | `false` | Start with `--continue` to resume the last session. |

## Requirements

- `python3` on your `PATH` (used for the PTY bridge). Override with the
  `OPENCODE_PYTHON` environment variable if it lives elsewhere.
- The `opencode` CLI installed and on your `PATH` (or set `opencodeSidebar.command`
  to its full path).

## Build

```bash
npm install
npm run compile     # tsc -> dist/
npm run icon        # regenerate media/icon.png from the gallery SVG
npm run package     # produce a .vsix (requires @vscode/vsce)
```

Press `F5` in VS Code to launch an Extension Development Host.

## Credits

Structurally based on the "AGY in Sidebar" extension, adapted to drive the
opencode CLI instead of Antigravity.
