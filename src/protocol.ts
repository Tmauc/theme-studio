// Typed contract between the Theme Studio worker and its panel / custom editor frames.
// Payloads never carry `undefined`: absent values are `null`. User-facing text travels as `Notice`
// keys so the UI can show it in the person's language.

export type Mode = 'dark' | 'light'
export type ThemeKind = 'app' | 'terminal'
export type BackgroundSize = 'cover' | 'contain' | 'tile'
export type BackgroundPosition = 'center' | 'top' | 'bottom' | 'left' | 'right'

export interface Adjust {
  /** Degrees, -180..180. */
  hue: number
  /** Percent points, -100..100. */
  saturation: number
  /** Percent points, -100..100. */
  lightness: number
}

export interface SourceKey {
  pluginKey: string
  themeId: string
}

/** A media pair in a source plugin: still image plus optional looping video. */
export interface MediaChoice {
  /** Image path relative to the source plugin root. */
  path: string
  videoPath: string | null
  bytes: number
}

export interface MediaRef extends MediaChoice {
  pluginKey: string
}

/** An installed theme Theme Studio can derive from. */
export interface ThemeRef {
  kind: ThemeKind
  pluginKey: string
  pluginName: string
  themeId: string
  title: string
  /** The id Orca's Settings stores: `plugin:<pluginKey>/<themeId>`. */
  settingId: string
  mode: Mode
  hasMedia: boolean
}

export interface DraftBackground {
  media: MediaRef | null
  opacity: number
  size: BackgroundSize
  position: BackgroundPosition
}

export interface Draft {
  id: string
  title: string
  /** App theme base. */
  mode: Mode
  terminalMode: Mode
  appSource: SourceKey | null
  terminalSource: SourceKey | null
  /** Base UI tokens (before the global adjust); null when the draft has no app theme. */
  tokens: Record<string, string> | null
  /** Base terminal palette (before the global adjust); null when the draft has no terminal theme. */
  terminal: Record<string, string> | null
  background: DraftBackground | null
  adjust: Adjust
  updatedAt: number
}

export interface DraftPatch {
  title?: string | null
  tokens?: Record<string, string> | null
  terminal?: Record<string, string> | null
  background?: Partial<Omit<DraftBackground, 'media'>> & { mediaPath?: string | null }
  adjust?: Partial<Adjust> | null
}

/** What the pack actually contains for a draft (adjust applied, media rewritten to the pack). */
export interface BuiltDraft {
  appThemeId: string | null
  terminalThemeId: string | null
  appSettingId: string | null
  terminalSettingId: string | null
  tokens: Record<string, string> | null
  terminal: Record<string, string> | null
}

export interface PackStatus {
  dir: string
  pluginKey: string
  /** null when the Orca CLI could not be reached to tell. */
  registered: boolean | null
  status: string | null
  error: string | null
  cliAvailable: boolean
  registerCommand: string
  lastWriteMs: number | null
}

export interface AppearanceStatus {
  readable: boolean
  backgroundOpacity: number | null
  reduceVisualEffects: boolean | null
  /** Wallpapers only show with Background Opacity below 1 and Reduce Visual Effects off. */
  wallpaperHidden: boolean | null
  selectedAppDark: string | null
  selectedAppLight: string | null
  selectedTerminalDark: string | null
  selectedTerminalLight: string | null
}

export interface DraftSummary {
  id: string
  title: string
  mode: Mode
  dirty: boolean
}

export interface StudioState {
  sources: ThemeRef[]
  drafts: DraftSummary[]
  activeDraftId: string | null
  draft: Draft | null
  built: BuiltDraft | null
  mediaChoices: MediaChoice[]
  /** UI token names Orca accepts, in display order. */
  tokenNames: string[]
  terminalNames: string[]
  pack: PackStatus
  appearance: AppearanceStatus
}

/** A user-facing message: `key` names a UI string, `params` fill its `{placeholders}`. */
export interface Notice {
  key: string
  params: Record<string, string>
}

export function notice(key: string, params: Record<string, string | number> = {}): Notice {
  return { key, params: Object.fromEntries(Object.entries(params).map(([name, value]) => [name, String(value)])) }
}

/** An error the UI can translate (see `Notice`). Other errors reach the UI as the `error` notice. */
export class StudioError extends Error {
  readonly notice: Notice

  constructor(key: string, params: Record<string, string | number> = {}) {
    super(Object.keys(params).length ? `${key} ${JSON.stringify(params)}` : key)
    this.notice = notice(key, params)
  }
}

export interface StudioResult {
  ok: boolean
  notices: Notice[]
  state: StudioState
}

declare module 'orca' {
  interface PluginRequests {
    'studio.getState': { input: { refresh: boolean } | null; output: StudioState }
    'studio.derive': { input: { appSource: SourceKey | null; terminalSource: SourceKey | null }; output: StudioResult }
    'studio.select': { input: { draftId: string }; output: StudioResult }
    'studio.update': { input: { draftId: string; patch: DraftPatch }; output: StudioResult }
    'studio.save': { input: { draftId: string }; output: StudioResult }
    'studio.revert': { input: { draftId: string }; output: StudioResult }
    'studio.resetFromSource': { input: { draftId: string }; output: StudioResult }
    'studio.duplicate': { input: { draftId: string }; output: StudioResult }
    'studio.remove': { input: { draftId: string }; output: StudioResult }
    'studio.exportDraft': { input: { draftId: string }; output: { json: string; fileName: string } }
    'studio.importDraft': { input: { json: string }; output: StudioResult }
    'studio.registerPack': { input: null; output: StudioResult }
    'studio.openEditor': { input: null; output: { opened: boolean; notice: Notice | null } }
  }
  interface PluginPanelEvents {
    'studio.updated': StudioState
  }
}
