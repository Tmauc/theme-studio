// Theme discovery, draft derivation/validation and generation of the `theme-studio-pack` data plugin.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { isHexColor, isOpaqueHexColor, normalizeHex, shiftRecord } from './colors.ts'
import { assertInside, moveToTrash, readJson, safeJoin, writeFileAtomic, writeJsonAtomic } from './files.ts'
import {
  notice,
  StudioError,
  type Adjust,
  type BackgroundPosition,
  type BackgroundSize,
  type BuiltDraft,
  type Draft,
  type DraftBackground,
  type DraftPatch,
  type MediaChoice,
  type MediaRef,
  type Mode,
  type Notice,
  type SourceKey,
  type ThemeKind,
  type ThemeRef
} from './protocol.ts'

export const PACK_ID = 'theme-studio-pack'
export const PACK_PLUGIN_KEY = `local.${PACK_ID}`
export const MAX_DRAFTS = 100
export const MAX_IMPORT_BYTES = 256 * 1024
const ORCA_ENGINE_RANGE = '>=1.4.291'
const MAX_MEDIA_BYTES = 32 * 1024 * 1024
const MEDIA_SCAN_DEPTH = 3
const MAX_TITLE_LENGTH = 80
const MAX_SLUG_LENGTH = 40
const MAX_SOURCE_KEY_LENGTH = 200
const DRAFT_ID_SUFFIX = '-studio'
const TERMINAL_THEME_SUFFIX = '-term'
const PACK_TITLE_PREFIX = 'Studio · '
/** Drafts made before the prefix existed carried this suffix in their title. */
const LEGACY_TITLE_SUFFIX_RE = / \(Studio\)$/
/** A plugin key or installed-version folder name: no separators, no `.` / `..`. */
const SAFE_DIR_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** UI tokens Orca 1.4.29x accepts in an app theme, in display order. */
export const TOKEN_NAMES = [
  '--background', '--foreground', '--editor-surface', '--card', '--card-foreground', '--popover',
  '--popover-foreground', '--primary', '--primary-foreground', '--secondary', '--secondary-foreground',
  '--muted', '--muted-foreground', '--accent', '--accent-foreground', '--border', '--floating-border',
  '--menu-separator', '--input', '--ring', '--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5',
  '--sidebar', '--sidebar-foreground', '--sidebar-primary', '--sidebar-primary-foreground', '--sidebar-accent',
  '--sidebar-accent-foreground', '--sidebar-border', '--sidebar-ring', '--worktree-sidebar',
  '--worktree-sidebar-foreground', '--worktree-sidebar-accent', '--worktree-sidebar-accent-foreground',
  '--worktree-sidebar-border', '--worktree-sidebar-section-divider', '--worktree-sidebar-ring',
  '--worktree-sidebar-active', '--worktree-sidebar-active-border', '--host-badge', '--host-badge-foreground',
  '--tab-bar', '--tab-active', '--tab-active-foreground', '--tab-active-indicator', '--tab-inactive',
  '--tab-inactive-foreground', '--split-divider', '--split-divider-hover', '--chat-user-message',
  '--chat-bold-foreground', '--chat-muted-foreground', '--chat-inline-code', '--chat-inline-code-foreground',
  '--chat-inline-code-border', '--chat-code-block', '--chat-selection', '--chat-selection-foreground',
  '--text-link', '--theme-accent-foreground', '--editor-selection', '--diff-added', '--diff-added-background',
  '--diff-added-emphasis', '--diff-added-gutter', '--diff-removed', '--diff-removed-background',
  '--diff-removed-emphasis', '--diff-removed-gutter', '--git-decoration-added', '--git-decoration-modified',
  '--git-decoration-deleted', '--git-decoration-renamed', '--git-decoration-untracked',
  '--git-decoration-copied', '--git-decoration-ignored'
]
const REQUIRED_TOKENS = ['--background', '--foreground']

export const TERMINAL_NAMES = [
  'background', 'foreground', 'cursor',
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'
]

const SIZES: BackgroundSize[] = ['cover', 'contain', 'tile']
const POSITIONS: BackgroundPosition[] = ['center', 'top', 'bottom', 'left', 'right']
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm'])
const NO_ADJUST: Adjust = { hue: 0, saturation: 0, lightness: 0 }
const DEFAULT_BACKGROUND: DraftBackground = { media: null, opacity: 1, size: 'cover', position: 'center' }

// ---------- Paths ----------

/** Orca's user data folder: `$ORCA_USER_DATA_PATH`, else the platform default. */
function resolveUserDataPath(): string {
  const fromEnv = process.env.ORCA_USER_DATA_PATH
  if (fromEnv) return fromEnv
  const home = os.homedir()
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'orca')
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'orca')
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orca')
}

export type StudioPaths = { userData: string; pluginsDir: string; dataDir: string; packDir: string; backupDir: string }

export function studioPaths(userData = resolveUserDataPath()): StudioPaths {
  const dataDir = path.join(userData, 'theme-studio')
  return {
    userData,
    pluginsDir: path.join(userData, 'plugins'),
    dataDir,
    packDir: path.join(dataDir, 'pack'),
    backupDir: path.join(dataDir, 'backups')
  }
}

/** Root of a plugin's installed version (`<plugins>/<key>/<contents of current>`), or null. */
function pluginRoot(pluginsDir: string, pluginKey: string): string | null {
  if (!SAFE_DIR_NAME_RE.test(pluginKey)) return null
  try {
    const version = fs.readFileSync(path.join(pluginsDir, pluginKey, 'current'), 'utf8').trim()
    return SAFE_DIR_NAME_RE.test(version) ? path.join(pluginsDir, pluginKey, version) : null
  } catch {
    return null
  }
}

const toPosix = (relativePath: string) => relativePath.split(path.sep).join('/')

// ---------- Discovery ----------

type ThemeEntry = { id: string; title: string; path: string }
type PluginManifest = {
  name?: string
  contributes?: { themes?: unknown[]; terminalThemes?: unknown[] }
}
type AppThemeFile = {
  base?: Mode
  tokens?: Record<string, unknown>
  background?: { path?: string; videoPath?: string; opacity?: number; size?: string; position?: string }
}
type TerminalThemeFile = { mode?: Mode; terminal?: Record<string, unknown> }

export type SourceTheme = { ref: ThemeRef; root: string; file: string }

function isThemeEntry(value: unknown): value is ThemeEntry {
  if (!value || typeof value !== 'object') return false
  const entry = value as ThemeEntry
  return typeof entry.id === 'string' && entry.id.length > 0 && typeof entry.path === 'string'
}

function readThemeEntries(kind: ThemeKind, entries: unknown[] | undefined, pluginKey: string, pluginName: string, root: string): SourceTheme[] {
  const found: SourceTheme[] = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!isThemeEntry(entry)) continue
    let file: string
    try {
      file = safeJoin(root, entry.path)
    } catch {
      continue
    }
    const doc = readJson<AppThemeFile & TerminalThemeFile>(file)
    if (!doc) continue
    found.push({
      root,
      file,
      ref: {
        kind,
        pluginKey,
        pluginName,
        themeId: entry.id,
        title: typeof entry.title === 'string' && entry.title ? entry.title : entry.id,
        settingId: `plugin:${pluginKey}/${entry.id}`,
        mode: (kind === 'app' ? doc.base : doc.mode) === 'light' ? 'light' : 'dark',
        hasMedia: kind === 'app' && Boolean(doc.background?.path)
      }
    })
  }
  return found
}

/** Lists the app and terminal themes of every installed plugin (`<plugins>/<key>/current`). */
export function discoverThemes(pluginsDir: string): SourceTheme[] {
  let pluginKeys: string[]
  try {
    pluginKeys = fs.readdirSync(pluginsDir).sort()
  } catch {
    return []
  }
  const found: SourceTheme[] = []
  for (const pluginKey of pluginKeys) {
    if (pluginKey === PACK_PLUGIN_KEY) continue
    const root = pluginRoot(pluginsDir, pluginKey)
    const manifest = root ? readJson<PluginManifest>(path.join(root, 'orca-plugin.json')) : null
    if (!root || !manifest?.contributes) continue
    const pluginName = typeof manifest.name === 'string' && manifest.name ? manifest.name : pluginKey
    found.push(
      ...readThemeEntries('app', manifest.contributes.themes, pluginKey, pluginName, root),
      ...readThemeEntries('terminal', manifest.contributes.terminalThemes, pluginKey, pluginName, root)
    )
  }
  return found
}

export function findSource(sources: SourceTheme[], kind: ThemeKind, key: SourceKey | null): SourceTheme | null {
  if (!key) return null
  return sources.find((s) => s.ref.kind === kind && s.ref.pluginKey === key.pluginKey && s.ref.themeId === key.themeId) ?? null
}

const hasExtension = (file: string, extensions: Set<string>) => extensions.has(path.extname(file).toLowerCase())

/** Image files of a plugin (a few folders deep), each paired with a same-named video when one exists. */
export function listMedia(root: string): MediaChoice[] {
  const choices: MediaChoice[] = []
  const walk = (dir: string, depth: number) => {
    let names: string[]
    try {
      names = fs.readdirSync(dir).sort()
    } catch {
      return
    }
    for (const name of names) {
      if (name.startsWith('.') || name === 'node_modules') continue
      const file = path.join(dir, name)
      const stat = fs.statSync(file, { throwIfNoEntry: false })
      if (!stat) continue
      if (stat.isDirectory()) {
        if (depth < MEDIA_SCAN_DEPTH) walk(file, depth + 1)
        continue
      }
      if (!hasExtension(name, IMAGE_EXTENSIONS) || stat.size > MAX_MEDIA_BYTES) continue
      const stem = name.slice(0, -path.extname(name).length)
      const video = names.find((n) => n.startsWith(stem + '.') && hasExtension(n, VIDEO_EXTENSIONS))
      const videoStat = video ? fs.statSync(path.join(dir, video), { throwIfNoEntry: false }) : undefined
      const videoBytes = video && videoStat && videoStat.size <= MAX_MEDIA_BYTES ? videoStat.size : null
      choices.push({
        path: toPosix(path.relative(root, file)),
        videoPath: video && videoBytes !== null ? toPosix(path.relative(root, path.join(dir, video))) : null,
        bytes: stat.size + (videoBytes ?? 0)
      })
    }
  }
  walk(root, 0)
  return choices
}

// ---------- Drafts ----------

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
  return slug || 'theme'
}

/** Strips a trailing `-studio` / `-studio-<n>` so duplicates derive from the original name. */
export function draftIdBase(draftId: string): string {
  return draftId.replace(new RegExp(`${DRAFT_ID_SUFFIX}(-\\d+)?$`), '')
}

/** Stable, unique draft id: `<slug>-studio`, then `-2`, `-3`... when taken. */
export function uniqueDraftId(base: string, taken: Iterable<string>): string {
  const used = new Set(taken)
  const root = `${slugify(base)}${DRAFT_ID_SUFFIX}`
  if (!used.has(root)) return root
  for (let i = 2; ; i++) if (!used.has(`${root}-${i}`)) return `${root}-${i}`
}

/** Keeps the allowed names of a source theme's colors; hex values are normalized, others kept verbatim. */
function pickSourceColors(record: Record<string, unknown> | undefined, allowed: string[]): Record<string, string> {
  const colors: Record<string, string> = {}
  for (const name of allowed) {
    const value = record?.[name]
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (!trimmed) continue
    colors[name] = isHexColor(trimmed) ? normalizeHex(trimmed) : trimmed
  }
  return colors
}

/** Keeps only the allowed names whose value passes `isValid`, normalized (untrusted input). */
function pickValidColors(record: unknown, allowed: string[], isValid: (value: unknown) => value is string): Record<string, string> {
  const colors: Record<string, string> = {}
  if (!record || typeof record !== 'object') return colors
  for (const name of allowed) {
    const value = (record as Record<string, unknown>)[name]
    if (isValid(value)) colors[name] = normalizeHex(value)
  }
  return colors
}

function asSize(value: unknown): BackgroundSize {
  return SIZES.includes(value as BackgroundSize) ? (value as BackgroundSize) : DEFAULT_BACKGROUND.size
}
function asPosition(value: unknown): BackgroundPosition {
  return POSITIONS.includes(value as BackgroundPosition) ? (value as BackgroundPosition) : DEFAULT_BACKGROUND.position
}
function asOpacity(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : DEFAULT_BACKGROUND.opacity
}
function asMode(value: unknown, fallback: Mode): Mode {
  return value === 'light' || value === 'dark' ? value : fallback
}

function fileSize(file: string): number {
  return fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0
}

/** The source app theme's wallpaper, or null when it has none or points outside the plugin. */
function sourceBackground(app: SourceTheme, doc: AppThemeFile | null): DraftBackground | null {
  const background = doc?.background
  if (!background?.path) return null
  try {
    const image = safeJoin(app.root, background.path)
    const video = background.videoPath ? safeJoin(app.root, background.videoPath) : null
    return {
      media: {
        pluginKey: app.ref.pluginKey,
        path: background.path,
        videoPath: background.videoPath ?? null,
        bytes: fileSize(image) + (video ? fileSize(video) : 0)
      },
      opacity: asOpacity(background.opacity),
      size: asSize(background.size),
      position: asPosition(background.position)
    }
  } catch {
    return null
  }
}

/** Builds a fresh draft from its sources (either may be null, not both). */
export function draftFromSources(id: string, app: SourceTheme | null, terminal: SourceTheme | null, now = Date.now()): Draft {
  const primary = app ?? terminal
  if (!primary) throw new StudioError('pickSource')
  const appDoc = app ? readJson<AppThemeFile>(app.file) : null
  const terminalDoc = terminal ? readJson<TerminalThemeFile>(terminal.file) : null
  const tokens = appDoc ? pickSourceColors(appDoc.tokens, TOKEN_NAMES) : null
  if (tokens && !REQUIRED_TOKENS.every((name) => tokens[name])) throw new StudioError('sourceLacksBaseTokens')
  return {
    id,
    title: primary.ref.title,
    mode: primary.ref.mode,
    terminalMode: (terminal ?? primary).ref.mode,
    appSource: app ? { pluginKey: app.ref.pluginKey, themeId: app.ref.themeId } : null,
    terminalSource: terminal ? { pluginKey: terminal.ref.pluginKey, themeId: terminal.ref.themeId } : null,
    tokens,
    terminal: terminalDoc ? pickSourceColors(terminalDoc.terminal, TERMINAL_NAMES) : null,
    background: app ? sourceBackground(app, appDoc) : null,
    adjust: { ...NO_ADJUST },
    updatedAt: now
  }
}

/** Applies a color patch: `''` clears an optional color, anything else must pass `isValid`. */
function patchColors(
  patch: Record<string, string>,
  current: Record<string, string>,
  allowed: string[],
  required: string[],
  isValid: (value: unknown) => value is string
): Record<string, string> {
  const next = { ...current }
  for (const [name, value] of Object.entries(patch)) {
    if (!allowed.includes(name)) throw new StudioError('unknownColorKey', { name })
    if (value === '' && !required.includes(name)) {
      delete next[name]
      continue
    }
    if (!isValid(value)) throw new StudioError('invalidColor', { name, value: String(value).slice(0, 32) })
    next[name] = normalizeHex(value)
  }
  return next
}

function parseTitle(value: unknown): string {
  const title = String(value ?? '').trim().slice(0, MAX_TITLE_LENGTH)
  if (!title) throw new StudioError('titleEmpty')
  return title
}

function clampInteger(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new StudioError('invalidNumber', { name })
  return Math.round(Math.min(max, Math.max(min, value)))
}

function parseAdjust(value: Partial<Adjust>, current: Adjust): Adjust {
  const merged = { ...current, ...value }
  return {
    hue: clampInteger(merged.hue, -180, 180, 'hue'),
    saturation: clampInteger(merged.saturation, -100, 100, 'saturation'),
    lightness: clampInteger(merged.lightness, -100, 100, 'lightness')
  }
}

function patchBackground(draft: Draft, patch: NonNullable<DraftPatch['background']>, mediaChoices: MediaChoice[]): DraftBackground {
  const pluginKey = draft.background?.media?.pluginKey ?? draft.appSource?.pluginKey ?? null
  const next: DraftBackground = { ...(draft.background ?? DEFAULT_BACKGROUND) }
  if (patch.mediaPath === null) {
    next.media = null
  } else if (patch.mediaPath !== undefined) {
    const choice = mediaChoices.find((m) => m.path === patch.mediaPath)
    if (!choice || !pluginKey) throw new StudioError('unknownMedia', { path: String(patch.mediaPath).slice(0, 80) })
    next.media = { ...choice, pluginKey }
  }
  if (patch.opacity !== undefined) {
    if (typeof patch.opacity !== 'number' || !(patch.opacity >= 0 && patch.opacity <= 1)) throw new StudioError('invalidOpacity')
    next.opacity = Math.round(patch.opacity * 100) / 100
  }
  if (patch.size !== undefined) {
    if (!SIZES.includes(patch.size)) throw new StudioError('invalidSize', { value: String(patch.size) })
    next.size = patch.size
  }
  if (patch.position !== undefined) {
    if (!POSITIONS.includes(patch.position)) throw new StudioError('invalidPosition', { value: String(patch.position) })
    next.position = patch.position
  }
  return next
}

/**
 * Validates and applies a patch. `mediaChoices` are the source plugin's media; a `mediaPath` must be
 * one of them (no free paths, so no traversal). The whole patch is refused when any field is invalid.
 */
export function applyPatch(draft: Draft, patch: DraftPatch, mediaChoices: MediaChoice[], now = Date.now()): Draft {
  const next: Draft = structuredClone(draft)
  if (patch.title != null) next.title = parseTitle(patch.title)
  if (patch.tokens) {
    if (!next.tokens) throw new StudioError('noApp')
    next.tokens = patchColors(patch.tokens, next.tokens, TOKEN_NAMES, REQUIRED_TOKENS, isHexColor)
  }
  if (patch.terminal) {
    if (!next.terminal) throw new StudioError('noTerm')
    next.terminal = patchColors(patch.terminal, next.terminal, TERMINAL_NAMES, [], isOpaqueHexColor)
  }
  if (patch.adjust) next.adjust = parseAdjust(patch.adjust, next.adjust)
  if (patch.background) {
    if (!next.tokens) throw new StudioError('noApp')
    next.background = patchBackground(next, patch.background, mediaChoices)
  }
  next.updatedAt = now
  return next
}

function parseSourceKey(value: unknown): SourceKey | null {
  const key = value as SourceKey | null
  const valid = (s: unknown) => typeof s === 'string' && s.length > 0 && s.length <= MAX_SOURCE_KEY_LENGTH
  return key && typeof key === 'object' && valid(key.pluginKey) && valid(key.themeId)
    ? { pluginKey: key.pluginKey, themeId: key.themeId }
    : null
}

/** An imported media reference; it is re-resolved against the installed plugin at pack time. */
function parseMediaRef(value: unknown): MediaRef | null {
  const media = value as MediaRef | null
  if (!media || typeof media !== 'object' || typeof media.pluginKey !== 'string' || !SAFE_DIR_NAME_RE.test(media.pluginKey)) return null
  if (typeof media.path !== 'string' || !hasExtension(media.path, IMAGE_EXTENSIONS)) return null
  const videoPath = typeof media.videoPath === 'string' && hasExtension(media.videoPath, VIDEO_EXTENSIONS) ? media.videoPath : null
  return { pluginKey: media.pluginKey, path: media.path, videoPath, bytes: typeof media.bytes === 'number' ? media.bytes : 0 }
}

/** Validates an imported draft (export format) and returns a clean copy with a fresh id. */
export function importDraft(json: string, takenIds: Iterable<string>, now = Date.now()): Draft {
  if (typeof json !== 'string' || json.length > MAX_IMPORT_BYTES) throw new StudioError('importTooBig')
  let raw: Partial<Record<keyof Draft, unknown>>
  try {
    raw = JSON.parse(json)
  } catch {
    throw new StudioError('notAnExport')
  }
  if (!raw || typeof raw !== 'object' || (!raw.tokens && !raw.terminal)) throw new StudioError('notAnExport')
  const tokens = raw.tokens ? pickValidColors(raw.tokens, TOKEN_NAMES, isHexColor) : null
  if (tokens && !REQUIRED_TOKENS.every((name) => tokens[name])) throw new StudioError('sourceLacksBaseTokens')
  const title = parseTitle(String(raw.title ?? '').trim() || 'Imported theme')
  const mode = asMode(raw.mode, 'dark')
  const background = raw.background as Partial<DraftBackground> | null | undefined
  const media = tokens ? parseMediaRef(background?.media) : null
  return {
    id: uniqueDraftId(title, takenIds),
    title,
    mode,
    terminalMode: asMode(raw.terminalMode, mode),
    appSource: parseSourceKey(raw.appSource),
    terminalSource: parseSourceKey(raw.terminalSource),
    tokens,
    terminal: raw.terminal ? pickValidColors(raw.terminal, TERMINAL_NAMES, isOpaqueHexColor) : null,
    background: media
      ? { media, opacity: asOpacity(background?.opacity), size: asSize(background?.size), position: asPosition(background?.position) }
      : null,
    adjust: raw.adjust && typeof raw.adjust === 'object' ? parseAdjust(raw.adjust as Partial<Adjust>, NO_ADJUST) : { ...NO_ADJUST },
    updatedAt: now
  }
}

// ---------- Build & pack ----------

/** What the pack contains for a draft: its theme ids, Orca setting ids and adjusted colors. */
export function buildDraft(draft: Draft): BuiltDraft {
  const appThemeId = draft.tokens ? draft.id : null
  const terminalThemeId = draft.terminal ? `${draft.id}${TERMINAL_THEME_SUFFIX}` : null
  return {
    appThemeId,
    terminalThemeId,
    appSettingId: appThemeId ? `plugin:${PACK_PLUGIN_KEY}/${appThemeId}` : null,
    terminalSettingId: terminalThemeId ? `plugin:${PACK_PLUGIN_KEY}/${terminalThemeId}` : null,
    tokens: draft.tokens ? shiftRecord(draft.tokens, draft.adjust) : null,
    terminal: draft.terminal ? shiftRecord(draft.terminal, draft.adjust) : null
  }
}

/** Pack files of a draft that exist on disk (used to know whether a write would overwrite). */
export function draftPackFilesExist(packDir: string, draftId: string): boolean {
  return (
    fs.existsSync(path.join(packDir, 'themes', `${draftId}.json`)) ||
    fs.existsSync(path.join(packDir, 'terminal', `${draftId}${TERMINAL_THEME_SUFFIX}.json`))
  )
}

/**
 * Copies one source media file into the pack and returns its pack-relative path, or null when it is
 * unavailable. The copy is refreshed when the source file changes (size or mtime) and survives the
 * source plugin moving to a new version folder.
 */
function copyMedia(draft: Draft, mediaPath: string | null, paths: StudioPaths): string | null {
  const media = draft.background?.media
  if (!media || !mediaPath) return null
  const packRelative = `media/${draft.id}/${path.posix.basename(mediaPath)}`
  const target = safeJoin(paths.packDir, packRelative)
  let source: string | null = null
  try {
    const root = pluginRoot(paths.pluginsDir, media.pluginKey)
    source = root ? safeJoin(root, mediaPath) : null
  } catch {
    source = null
  }
  const sourceStat = source ? fs.statSync(source, { throwIfNoEntry: false }) : undefined
  if (source && sourceStat?.isFile() && sourceStat.size <= MAX_MEDIA_BYTES) {
    const targetStat = fs.statSync(target, { throwIfNoEntry: false })
    const stale = !targetStat || targetStat.size !== sourceStat.size || Math.trunc(targetStat.mtimeMs) !== Math.trunc(sourceStat.mtimeMs)
    if (stale) {
      writeFileAtomic(target, fs.readFileSync(source), { root: paths.packDir, backupDir: null })
      fs.utimesSync(target, sourceStat.atime, sourceStat.mtime)
    }
  }
  return fs.existsSync(target) ? packRelative : null
}

/** Pack titles carry the "Studio · " prefix (legacy " (Studio)" suffixes are dropped). */
const packTitle = (title: string) => `${PACK_TITLE_PREFIX}${title.replace(LEGACY_TITLE_SUFFIX_RE, '')}`

/** Moves every pack file not in `keep` to the Trash, then the folders left empty. */
function trashUnusedFiles(packDir: string, keep: Set<string>): void {
  const walk = (dir: string) => {
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const child = assertInside(packDir, path.join(dir, name))
      const stat = fs.lstatSync(child)
      if (stat.isDirectory()) {
        walk(child)
        if (fs.readdirSync(child).length === 0) moveToTrash(child)
      } else if (!keep.has(child)) {
        moveToTrash(child)
      }
    }
  }
  for (const dir of ['themes', 'terminal', 'media']) walk(path.join(packDir, dir))
}

/**
 * Regenerates the pack: one app theme and/or one terminal theme per draft, only the media in use,
 * and the manifest. Identical files are left alone so Orca's dev watcher reloads only on real changes.
 * `backup` keeps a timestamped copy of every overwritten JSON file. Returns warnings to show.
 */
export function writePack(drafts: Draft[], paths: StudioPaths, backup: boolean): Notice[] {
  const { packDir } = paths
  fs.mkdirSync(packDir, { recursive: true })
  const options = { root: packDir, backupDir: backup ? paths.backupDir : null }
  const warnings: Notice[] = []
  const manifestFile = path.join(packDir, 'orca-plugin.json')
  const keep = new Set<string>([manifestFile])
  const themes: ThemeEntry[] = []
  const terminalThemes: ThemeEntry[] = []
  const writeTheme = (relativePath: string, doc: unknown) => {
    const file = path.join(packDir, relativePath)
    writeJsonAtomic(file, doc, options)
    keep.add(file)
  }

  for (const draft of drafts.slice(0, MAX_DRAFTS)) {
    const built = buildDraft(draft)
    if (built.appThemeId && built.tokens) {
      const background = draft.background
      const image = copyMedia(draft, background?.media?.path ?? null, paths)
      const video = image ? copyMedia(draft, background?.media?.videoPath ?? null, paths) : null
      for (const media of [image, video]) if (media) keep.add(path.join(packDir, media))
      if (background?.media && !image) warnings.push(notice('mediaMissing', { title: draft.title, path: background.media.path }))
      const doc: Record<string, unknown> = { schemaVersion: 1, base: draft.mode, tokens: built.tokens }
      if (background && image) {
        doc.background = {
          path: image,
          ...(video ? { videoPath: video } : {}),
          opacity: background.opacity,
          size: background.size,
          position: background.position
        }
      }
      const relativePath = `themes/${built.appThemeId}.json`
      writeTheme(relativePath, doc)
      themes.push({ id: built.appThemeId, title: packTitle(draft.title), path: relativePath })
    }
    if (built.terminalThemeId && built.terminal) {
      const relativePath = `terminal/${built.terminalThemeId}.json`
      writeTheme(relativePath, { schemaVersion: 1, mode: draft.terminalMode, terminal: built.terminal })
      terminalThemes.push({ id: built.terminalThemeId, title: packTitle(draft.title), path: relativePath })
    }
  }

  writeJsonAtomic(
    manifestFile,
    {
      manifestVersion: 2,
      execution: 'data',
      id: PACK_ID,
      name: 'Theme Studio Pack',
      version: '1.0.0',
      description: 'Themes derived with Theme Studio. Generated file: edit the themes in Theme Studio, not here.',
      engines: { orca: ORCA_ENGINE_RANGE },
      contributes: {
        ...(themes.length ? { themes } : {}),
        ...(terminalThemes.length ? { terminalThemes } : {})
      }
    },
    options
  )
  // Files of removed drafts (or replaced media) go to the Trash, never deleted.
  trashUnusedFiles(packDir, keep)
  return warnings
}
