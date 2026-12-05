# CLIPS Language Server

A language server for [CLIPS](https://www.clipsrules.net/) 6.4.2, built on the [tree-sitter-CLIPS](https://github.com/carologistics/Tree-Sitter-CLIPS) grammar. It speaks plain LSP over stdio, so it works in any editor with an LSP client.

## Features

- **Diagnostics** for syntax errors and semantic problems. The server reports unknown functions, templates, slots, classes and globals, unbound or misused variables, wrong argument counts or value types and duplicate definitions.
- **Hover** with the signature and documentation of built-in functions. For your own constructs it shows the definition, its docstring and how often it is used.
- **Go to definition** across files.
- **Completion** of the functions, constructs, slots, variables and keywords that fit the cursor position. Snippets fill in arguments and construct skeletons.
- **Outline and symbol search** for the constructs of a file and of the whole workspace.
- **Quick fixes** for unknown names and slots.

## Scripts

### Host programs: `dump.clp`

If your `.clp` files run inside a C/C++ program, names defined by that program show up as unknown. Run [dump.clp](scripts/dump-host/dump.clp) in the program after its own definitions and before it loads your `.clp` files:

```c
BatchStar(env, "path/to/dump.clp");
```

This writes `host.clpd`, which tells the server what the program defines. Run it again when the program changes. See the top of `dump.clp` for details.

### New CLIPS version: `extract-builtins`

Built-in functions are described in [data/builtins.json](data/builtins.json), generated for CLIPS 6.4.2. **Regenerate it when you move to another CLIPS version.** You need the CLIPS core source, the Basic Programming Guide PDF and Python 3 with `pdfplumber`.

```
cd scripts/extract-builtins
python3 extract_source_signatures.py <source>/core source_functions.json [clips_core_source.zip]
python3 extract_hover_data.py <basic-programming-guide.pdf> hover_data.json source_functions.json
python3 merge_hover_data.py hover_data.json source_functions.json ../../data/builtins.json
```

Then restart the server.

## Requirements

- Node.js 20 or later with npm
- A C compiler toolchain, because the grammar is a native Node addon compiled on install: Visual Studio Build Tools on Windows, Xcode Command Line Tools on macOS or `gcc` and `make` on Linux

## Building

The grammar is referenced as a sibling checkout (`../Tree-Sitter-CLIPS`, see `package.json`), so clone both repositories into the same parent folder. Build the grammar first, then the server:

```
cd Tree-Sitter-CLIPS
npm install
cd ../CLIPS-language-server
npm install
npm run build
```

This produces `dist/server.js`.

### Putting the server on your PATH

Run `npm link` in this directory to get a `clips-language-server` command. With Ubuntu's npm this needs `sudo`.

```
npm link
```

Without linking, editors can start the server directly:

```
node /full/path/to/CLIPS-language-server/dist/server.js --stdio
```

## Editor setup

The server is started as `clips-language-server --stdio` and handles `.clp`, `.CLP` and `.clpd` files.

### VS Code

Download the extension for your system from the [Releases](https://github.com/carologistics/CLIPS-language-server/releases) page:

| System | File |
|---|---|
| Linux x64 | `clips-language-server-linux-x64-<version>.vsix` |
| Linux ARM | `clips-language-server-linux-arm64-<version>.vsix` |
| macOS Intel | `clips-language-server-darwin-x64-<version>.vsix` |
| macOS Apple silicon | `clips-language-server-darwin-arm64-<version>.vsix` |
| Windows x64 | `clips-language-server-win32-x64-<version>.vsix` |
| Windows ARM | `clips-language-server-win32-arm64-<version>.vsix` |

Install it with **Extensions: Install from VSIX...** from the Command Palette or on the command line:

```
code --install-extension clips-language-server-linux-x64-<version>.vsix
```

The server is included, so you don't need to build anything. It runs on your own Node.js 20 or later, which must be installed. If `node` is not on your PATH, set `clips.server.nodePath` to the full path of the node executable. Settings go in `settings.json` under `clips.*`.

**Linux:** do not use the snap version of VS Code. It loads an old `libstdc++` from `/snap/core20` and the server crashes with `GLIBCXX_3.4.31 not found`. Install the `.deb` from [code.visualstudio.com](https://code.visualstudio.com/) instead.

To build the extension yourself, run `npm install` and `npm run package` inside `client/` after building the server. This produces the `.vsix` for your own system. To work on the extension, open this repository in VS Code and press F5 ("Launch CLIPS Client").

### Neovim (0.11+)

```lua
vim.filetype.add({ extension = { clp = 'clips', CLP = 'clips', clpd = 'clips' } })

vim.lsp.config('clips', {
  cmd = { 'clips-language-server', '--stdio' },
  filetypes = { 'clips' },
  root_markers = { '.git' },
  settings = {
    clips = {
      diagnostics = { scope = 'openFiles' },
    },
  },
})
vim.lsp.enable('clips')
```

If you did not run `npm link`, point `cmd` at the built server instead. It must be a list of quoted strings with the full path, since `~` is not expanded:

```lua
cmd = { 'node', '/full/path/to/CLIPS-language-server/dist/server.js', '--stdio' },
```

Usage notes:

- With autotrigger enabled, completion only opens on trigger characters such as `(`. Press `Ctrl+X Ctrl+O` to request it manually or add letters as trigger characters in your `LspAttach` callback.
- Hover is `K` (Shift+K) in normal mode.

### Helix

In `languages.toml`:

```toml
[language-server.clips]
command = "clips-language-server"
args = ["--stdio"]
config = { clips = { diagnostics = { scope = "openFiles" } } }

[[language]]
name = "clips"
scope = "source.clips"
file-types = ["clp", "CLP", "clpd"]
roots = [".git"]
comment-token = ";"
language-servers = ["clips"]
```

### Other editors

Any LSP client works. Configure it to:

- start `clips-language-server --stdio` for `.clp`, `.CLP` and `.clpd` files
- use the project folder as the workspace root, so that all `.clp` files under it are indexed
- send settings under the `clips` section (see below)

The server reads its settings with `workspace/configuration` and picks up changes through `workspace/didChangeConfiguration`. Without settings from the client, the defaults apply.

When the client supports dynamic registration, the server registers its own watcher for `.clp` and `.clpd` files. Files changed outside the editor, for example by a git checkout or a new `host.clpd`, are then indexed again. Clients without this feature, such as Neovim on Linux by default, report no such changes. The server then watches the folders with `.clpd` files itself, so a fresh run of `dump.clp` is still picked up. A `.clp` file changed outside the editor is only read again when it is opened.

`.clpd` files are also looked up in the open file's folder and every folder above it, so host declarations work without a workspace root.

## Settings

| Setting | Values | Default | Description |
|---|---|---|---|
| `clips.server.nodePath` | path | empty | VS Code only. The Node.js executable that runs the server. Empty means `node` from your PATH. |
| `clips.diagnostics.scope` | `openFiles`, `workspace` | `openFiles` | Report errors and warnings only for open files or for every `.clp` file in the workspace. |
| `clips.completion.snippets` | `true`, `false` | `true` | Insert argument placeholders and construct skeletons when accepting a completion. Turn it off to insert plain names. Only applies if the client supports snippets. |
| `clips.completion.unlinkedFiles` | `include`, `exclude` | `include` | For a file that no `(load ...)` links to other files: whether completion also suggests constructs from the rest of the workspace. Files that belong to a known program always get exactly that program's constructs. |

## Repository layout

```
src/                      the language server, compiled to dist/
data/builtins.json        signatures and docs of the CLIPS built-in functions
scripts/
  dump-host/dump.clp      writes host.clpd from inside a host program
  extract-builtins/       regenerates data/builtins.json from the CLIPS source and manual
client/                   VS Code extension
test/                     one test file per feature, run with node test/<name>.mjs after a build
```

**1. Documents and parsing**

| File | Responsible for |
|---|---|
| `server.ts` | LSP connection, request handlers and re-checking other files after an edit |
| `workspace.ts` | finding and indexing all `.clp` and `.clpd` files |
| `parsing.ts` | the parsed documents, syntax errors and the hint where a paren is missing |
| `language.ts` | loading the tree-sitter grammar and its queries |
| `uri.ts` | one key per file, however the editor spells its path |
| `declarationWatcher.ts` | noticing new `.clpd` files when the editor cannot report them |

**2. Indexing**

| File | Responsible for |
|---|---|
| `symbolTable.ts` | the constructs a file defines: templates, functions, classes, globals, rules and modules |
| `loads.ts` | which files load which, so files are checked as one program |
| `declarations.ts` | names a host program defines, read from `.clpd` files |
| `builtins.ts` | the built-in functions from `data/builtins.json` |
| `usageIndex.ts` | how often each name is used, for hover |
| `signature.ts` | the parts of a file other files depend on, to decide what an edit affects |

**3. Name resolution**

| File | Responsible for |
|---|---|
| `targets.ts` | what the name at a position refers to |
| `locals.ts` | variables: where each one is bound and where it is read |
| `slots.ts` | template slots and the values they allow |
| `classes.ts` | COOL classes, inherited slots and message handlers |
| `sites.ts` | where ordered facts and instances are created |

**4. Checks**

| File | Responsible for |
|---|---|
| `diagnostics.ts` | unknown names, wrong argument counts and types, duplicates and slot errors |
| `variableChecks.ts` | unbound, unused and shadowed variables |
| `declarationDiagnostics.ts` | mistakes in `.clpd` files |

**5. Editor features**

| File | Responsible for |
|---|---|
| `hover.ts` | hover text |
| `definitions.ts` | go to definition |
| `completion.ts`, `snippets.ts` | completion proposals and their snippets |
| `codeActions.ts` | quick fixes |
| `symbolQueries.ts` | outline and workspace symbol search |
| `lsp.ts` | turning tree positions into LSP ranges and diagnostics |
