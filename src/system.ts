// Read-only probes of Orca itself: its CLI (pack registration/status) and appearance settings.
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { StudioError, type AppearanceStatus } from './protocol.ts'
import { PACK_PLUGIN_KEY } from './themes.ts'

const CLI_MAX_OUTPUT_BYTES = 16 * 1024 * 1024
const CLI_LIST_TIMEOUT_MS = 10_000
const CLI_LOAD_TIMEOUT_MS = 20_000
const SQLITE_TIMEOUT_MS = 3_000
const MAX_ERROR_DETAIL_LENGTH = 400
const MACOS_BUNDLED_CLI = '/Applications/Orca.app/Contents/Resources/bin/orca'
const DEFAULT_PROFILE = 'local-default'
const PROFILE_DB_NAME = 'profile-state.db'
const SETTINGS_QUERY = "select payload from profile_state_documents where domain = 'settings'"

type RunResult = { ok: boolean; stdout: string; stderr: string }

function run(cmd: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: CLI_MAX_OUTPUT_BYTES }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? err?.message ?? '') })
    })
  })
}

/** `$ORCA_CLI_COMMAND`, else `orca` on PATH, else the macOS app bundle's launcher. */
export function resolveOrcaCli(): string | null {
  const fromEnv = process.env.ORCA_CLI_COMMAND
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv
  const names = process.platform === 'win32' ? ['orca.cmd', 'orca.exe'] : ['orca']
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (fs.existsSync(candidate)) return candidate
    }
  }
  return process.platform === 'darwin' && fs.existsSync(MACOS_BUNDLED_CLI) ? MACOS_BUNDLED_CLI : null
}

export function registerCommand(packDir: string): string {
  return `orca plugin dev load --dir "${packDir}" --json`
}

export type PackProbe = { registered: boolean | null; status: string | null; error: string | null }

type CliPlugin = { pluginKey: string; status?: string; error?: string }

export async function probePack(cli: string | null): Promise<PackProbe> {
  if (!cli) return { registered: null, status: null, error: null }
  const res = await run(cli, ['plugin', 'list', '--json'], CLI_LIST_TIMEOUT_MS)
  try {
    const plugins = (JSON.parse(res.stdout) as { result?: { plugins?: CliPlugin[] } }).result?.plugins ?? []
    const pack = plugins.find((p) => p.pluginKey === PACK_PLUGIN_KEY)
    return { registered: Boolean(pack), status: pack?.status ?? null, error: pack?.error ?? null }
  } catch {
    return { registered: null, status: null, error: null }
  }
}

type CliLoadResponse = { ok?: boolean; result?: { approval?: string }; error?: { message?: string } }

/**
 * Loads the pack as a development data plugin and returns Orca's approval state. Never passes
 * `--approve`: content-only plugins need none. Throws a `StudioError` when Orca refuses.
 */
export async function loadPack(cli: string, packDir: string): Promise<string> {
  const res = await run(cli, ['plugin', 'dev', 'load', '--dir', packDir, '--json'], CLI_LOAD_TIMEOUT_MS)
  let body: CliLoadResponse | null = null
  try {
    body = JSON.parse(res.stdout) as CliLoadResponse
  } catch {
    body = null
  }
  if (body?.ok) return body.result?.approval ?? 'ok'
  const detail = body?.error?.message ?? (res.stderr || res.stdout).slice(0, MAX_ERROR_DETAIL_LENGTH)
  throw new StudioError('packLoadFailed', { detail: detail || 'orca plugin dev load' })
}

const UNREADABLE: AppearanceStatus = {
  readable: false,
  backgroundOpacity: null,
  reduceVisualEffects: null,
  wallpaperHidden: null,
  selectedAppDark: null,
  selectedAppLight: null,
  selectedTerminalDark: null,
  selectedTerminalLight: null
}

/** Picks the settings DB of the default local profile (any profile as fallback). */
function findProfileDb(userData: string): string | null {
  const root = path.join(userData, 'profiles')
  const preferred = path.join(root, DEFAULT_PROFILE, PROFILE_DB_NAME)
  if (fs.existsSync(preferred)) return preferred
  try {
    for (const name of fs.readdirSync(root)) {
      const db = path.join(root, name, PROFILE_DB_NAME)
      if (fs.existsSync(db)) return db
    }
  } catch {
    // no profiles folder
  }
  return null
}

const nonEmptyString = (value: unknown) => (typeof value === 'string' && value ? value : null)

/** Reads Orca's appearance settings with `sqlite3 -readonly`; never writes the profile DB. */
export async function readAppearance(userData: string): Promise<AppearanceStatus> {
  const db = findProfileDb(userData)
  if (!db) return UNREADABLE
  const res = await run('sqlite3', ['-readonly', db, SETTINGS_QUERY], SQLITE_TIMEOUT_MS)
  if (!res.ok || !res.stdout.trim()) return UNREADABLE
  try {
    const doc = JSON.parse(res.stdout.trim()) as Record<string, unknown>
    const settings = (doc.settings && typeof doc.settings === 'object' ? doc.settings : doc) as Record<string, unknown>
    const opacity = typeof settings.terminalBackgroundOpacity === 'number' ? settings.terminalBackgroundOpacity : null
    const reduceEffects = typeof settings.reduceVisualEffects === 'boolean' ? settings.reduceVisualEffects : null
    return {
      readable: true,
      backgroundOpacity: opacity,
      reduceVisualEffects: reduceEffects,
      // An unset opacity means Orca's default (fully opaque), which hides wallpapers.
      wallpaperHidden: reduceEffects === true || opacity === null || opacity >= 1,
      selectedAppDark: nonEmptyString(settings.pluginAppThemeDark),
      selectedAppLight: nonEmptyString(settings.pluginAppThemeLight),
      selectedTerminalDark: nonEmptyString(settings.terminalThemeDark),
      selectedTerminalLight: nonEmptyString(settings.terminalThemeLight)
    }
  } catch {
    return UNREADABLE
  }
}
