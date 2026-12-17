# Theme Studio (Orca plugin)

Customize installed Orca themes — UI color tokens, terminal palette, wallpaper opacity/size/position —
without losing animated video/image wallpapers.

## How it works

Two pieces:

1. **`theme-studio`** (this folder, `execution: "trusted-worker"`): lists the app and terminal themes of
   every installed plugin (`<ORCA_USER_DATA_PATH>/plugins/<key>/current`), derives an editable copy
   (a "draft") from any of them and writes the result into the pack.
2. **`theme-studio-pack`** (generated, `execution: "data"`, plugin key `local.theme-studio-pack`) in
   `<ORCA_USER_DATA_PATH>/theme-studio/pack/`: one app theme (`<draft-id>`) and/or one terminal theme
   (`<draft-id>-term`) per draft, plus a **copy of only the media the draft uses** under
   `media/<draft-id>/`. The copy keeps working when the source plugin updates to a new version folder,
   and is refreshed when the source file itself changes.

Ids are stable: select `Studio · <name>` once in **Settings › Appearance** and it sticks. Orca has no
API to select a theme for a plugin, and Theme Studio never writes Orca's profile database.

### Live preview

The pack is loaded once as a development data plugin (`orca plugin dev load --dir <pack>`; content only,
no code, no approval needed). Orca watches development folders, so each edit — debounced 300 ms in the
UI, a few milliseconds to write — is picked up by Orca in well under a second, wallpaper video included.
No `appearance:write` and no runtime theme (runtime themes cannot carry a background).

### Surfaces

- **Sidebar panel**: pick or derive a theme, wallpaper opacity, global hue/saturation/lightness shift,
  key colors (background, sidebar, primary, terminal background), Save / Revert, open the full editor.
- **Full editor** (custom editor, isolated frame; command *Theme Studio: Customize theme*): every UI
  token, the 16 ANSI colors plus background/foreground/cursor with an ANSI preview, wallpaper media (any
  image or image+video pair of the source plugin), size and position, presets (reset from source,
  duplicate, export/import JSON, remove).
- A notice appears when Orca hides wallpapers (Background Opacity at 1 or Reduce Visual Effects on),
  read with `sqlite3 -readonly`; Theme Studio never changes those settings.

The UI is bilingual: French when Orca's language starts with `fr`, English otherwise. Both surfaces share
`src/ui/index.html`; every visible string, worker messages included, comes from its i18n table.

## Install (development load)

Requires Orca `>= 1.4.291`.

```sh
orca plugin validate <this-folder> --json
orca plugin test <this-folder>
orca plugin dev load --dir <this-folder> --json   # prints the approval request; review it, then approve it in Orca
```

`pnpm install` is only needed for editor type-checking (it installs `@types/node`); Orca runs the plugin
without it.

Development uses Node 26 (`.nvmrc`) and pnpm 12.22.0 (`npm install -g pnpm@12.22.0`; Node 26 has no
corepack); npm is refused. `pnpm-workspace.yaml` only accepts versions published at least 7 days ago and
blocks dependency install scripts unless listed in `allowBuilds`. For an urgent security fix, add
`package@version` under `minimumReleaseAgeExclude` in the PR that bumps it, with a removal date.

Then open the **Theme Studio** panel, derive a theme and click **Load pack in Orca** (or run the
`orca plugin dev load --dir <pack> --json` command the panel shows). Finally select the
`Studio · <name>` themes once in **Settings › Appearance**.

## Known Orca limits

- Themes have no translucent surface tokens: only the wallpaper opacity makes surfaces see-through.
- Terminal colors accept 3- or 6-digit hex only (`#rgb`, `#rrggbb`); Theme Studio refuses alpha there.
- Orca offers no API to select a theme: select the `Studio ·` themes yourself, once.
- **Background Opacity** lives in **Settings › Terminal**; wallpapers only show below 1, and the chat
  stays at least 0.8 opaque whatever the value.

## Files

| Path | Role |
| --- | --- |
| `src/protocol.ts` | Typed RPC contract (panel/editor ↔ worker), translatable `Notice` / `StudioError` |
| `src/worker.ts` | Request handlers, storage, pack sync |
| `src/themes.ts` | Discovery, draft derivation/validation, pack generation |
| `src/colors.ts` | Hex parsing and HSL shifts |
| `src/files.ts` | Path guard, atomic writes, timestamped backups, Trash |
| `src/system.ts` | Orca CLI probe/registration, read-only appearance settings |
| `src/ui/index.html` | Panel and full editor (one frame, no build step) |
| `src/worker.test.ts` | Tests run by `orca plugin test` |

## Safety

- Writes only inside the pack folder, `<ORCA_USER_DATA_PATH>/theme-studio/backups/` and the plugin
  storage — plus a small launcher file `.orca/theme-studio/studio.themestudio.json` in the focused
  workspace when the full editor is opened (Orca custom editors open workspace files).
- Every write is atomic (temp file + rename); identical content is skipped. Before overwriting, a
  timestamped `.bak` goes to `backups/` (first write of a session and every Save). Backups are never
  pruned automatically.
- Removed files go to the Trash (`~/.Trash` on macOS, `~/.local/share/Trash/files` elsewhere; set
  `THEME_STUDIO_TRASH_DIR` to override), never deleted. When no Trash is reachable, files stay in place.
- Source theme plugins are only read; Orca's profile database is only read (`sqlite3 -readonly`).
- Inputs are validated: hex colors only, known token/terminal keys, opacity 0–1, size/position enums,
  media restricted to files listed from the source plugin (no free paths, no `..`); imports keep only
  valid values.

## Capabilities

`storage:own`, `notifications:show`, `workspace:read` (find the focused workspace) and
`workspace:write` (`editor.open` for the full editor). The pack itself requests none.

## Not in v1

- Importing a local PNG/MP4 as a new wallpaper (needs a binary upload path from the isolated frame).
- Light/dark pairs in one draft (derive each mode separately).

## License

MIT — see [LICENSE](LICENSE).
