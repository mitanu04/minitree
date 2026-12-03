# MiniTree for VS Code

Your MiniTree Git client, running inside VS Code: the same commit graph, history search,
Changes (stage/unstage), stash, branches, tags and Pull/Push/Fetch options as the desktop app.
It uses VS Code's own window, so there is nothing extra to download.

## Install

1. In VS Code: **Extensions** (Ctrl+Shift+X) → **…** menu → **Install from VSIX…** → pick `minitree-0.5.0.vsix`.
   Or from a terminal: `code --install-extension minitree-0.5.0.vsix`
2. You need **Git** installed (Git for Windows). Nothing else.

## Open it

- **Ctrl+Alt+G**, or
- the **MiniTree** button in the status bar (bottom left), or
- Command Palette (Ctrl+Shift+P) → **MiniTree: Open MiniTree**, or
- the MiniTree icon at the top of the **Source Control** panel.

MiniTree opens as an editor tab. When the open folder is a Git repository (and the workspace is trusted),
that repository opens automatically. Other repositories: the **+** next to the repo tabs.
If you used the MiniTree desktop app on this computer, its repository list is imported the first time.

## Shortcuts (while the MiniTree tab is focused)

| Key | Action |
|---|---|
| F5 / Ctrl+R | Refresh |
| Ctrl+1 | Changes |
| Ctrl+2 | History |
| Ctrl+F | Search commits |
| Ctrl+Enter | Commit (in the message box) |

## Differences from the desktop app

- Clicking **Open** on a file opens it in a VS Code editor tab (never runs it).
- **Terminal** opens VS Code's integrated terminal in the repository.
- Settings (repo list, splitter sizes, filters) are stored by VS Code.

## Security

- The page can only run Git in repositories in your list, or in a folder you just chose in the folder picker (open / init / clone).
- Only a fixed set of Git operations is allowed; branch and tag names are validated so they can't be passed as options.
- Git runs with `core.fsmonitor` off and the `ext::` / `fd::` transports blocked.
- Files are only opened or revealed if they are inside one of your repositories.
- The page has a strict Content-Security-Policy: no remote content, no network access, scripts only from the extension.
- In an untrusted workspace the workspace's repository is not opened automatically.

## Build from source

```
npm install
npm run package      # → minitree-0.5.0.vsix
npm test             # host tests (needs git)
```
