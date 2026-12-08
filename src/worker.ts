// Theme Studio trusted-worker: derives editable copies of installed themes and writes them into the
// generated `theme-studio-pack` data plugin. Orca's dev watcher reloads the pack on each write, so the
// derived theme (wallpaper video included) previews live without `appearance:write`.
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { writeFileAtomic } from './files.ts'
import {
  notice,
  StudioError,
  type Draft,
  type DraftPatch,
  type MediaChoice,
  type Notice,
  type PackStatus,
  type StudioResult,
  type StudioState
} from './protocol.ts'
import { loadPack, probePack, readAppearance, registerCommand, resolveOrcaCli, type PackProbe } from './system.ts'
import {
  applyPatch,
  buildDraft,
  discoverThemes,
  draftFromSources,
  draftIdBase,
  draftPackFilesExist,
  findSource,
  importDraft,
  listMedia,
  MAX_DRAFTS,
  PACK_PLUGIN_KEY,
  studioPaths,
  TERMINAL_NAMES,
  TOKEN_NAMES,
  uniqueDraftId,
  writePack,
  type SourceTheme
} from './themes.ts'

// Storage keys are part of the persisted format: renaming one loses the person's drafts.
const DRAFTS_KEY = 'studio.drafts.v1'
const SAVED_KEY = 'studio.saved.v1'
const ACTIVE_KEY = 'studio.active.v1'
const LAUNCHER_DIR = '.orca/theme-studio'
const LAUNCHER_PATH = `${LAUNCHER_DIR}/studio.themestudio.json`
const LOCAL_HOST_ID = 'local'
const CACHE_TTL_MS = 30_000
const NOTIFICATION_TITLE = 'Theme Studio'

type DraftMap = Record<string, Draft>

let sourcesCache: { at: number; list: SourceTheme[] } | null = null
let packCache: { at: number; probe: PackProbe } | null = null
let lastWriteMs: number | null = null
/** Drafts whose pack files were already backed up in this worker session. */
const backedUp = new Set<string>()
/** Serializes every read-modify-write so debounced edits never interleave. */
let queue: Promise<unknown> = Promise.resolve()

function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn)
  queue = next.catch(() => undefined)
  return next
}

/** Drops `undefined` and anything else JSON cannot carry before a value crosses RPC or storage. */
const toPlainJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

const isExpired = (cache: { at: number } | null) => !cache || Date.now() - cache.at > CACHE_TTL_MS

function sources(refresh = false): SourceTheme[] {
  if (refresh || isExpired(sourcesCache)) {
    sourcesCache = { at: Date.now(), list: discoverThemes(studioPaths().pluginsDir) }
  }
  return sourcesCache!.list
}

async function readDrafts(orca: OrcaWorkerApi, key: string): Promise<DraftMap> {
  const raw = await orca.storage.get(key)
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as unknown as DraftMap) : {}
}

async function writeDrafts(orca: OrcaWorkerApi, key: string, drafts: DraftMap): Promise<void> {
  await orca.storage.set(key, toPlainJson(drafts) as unknown as Record<string, never>)
}

async function readActiveId(orca: OrcaWorkerApi): Promise<string | null> {
  const raw = await orca.storage.get(ACTIVE_KEY)
  return typeof raw === 'string' ? raw : null
}

/** Media the draft's wallpaper can switch to: the images of its source app plugin. */
function mediaChoicesFor(draft: Draft | null): MediaChoice[] {
  const pluginKey = draft?.background?.media?.pluginKey ?? draft?.appSource?.pluginKey
  if (!pluginKey || !draft?.tokens) return []
  const root = sources().find((s) => s.ref.pluginKey === pluginKey)?.root
  return root ? listMedia(root) : []
}

async function packStatus(refresh: boolean): Promise<PackStatus> {
  const cli = resolveOrcaCli()
  if (refresh || isExpired(packCache)) packCache = { at: Date.now(), probe: await probePack(cli) }
  const { probe } = packCache!
  const { packDir } = studioPaths()
  return {
    dir: packDir,
    pluginKey: PACK_PLUGIN_KEY,
    registered: probe.registered,
    status: probe.status,
    error: probe.error,
    cliAvailable: Boolean(cli),
    registerCommand: registerCommand(packDir),
    lastWriteMs
  }
}

const sameContent = (a: Draft | undefined, b: Draft | undefined) =>
  JSON.stringify({ ...a, updatedAt: 0 }) === JSON.stringify({ ...b, updatedAt: 0 })

async function buildState(orca: OrcaWorkerApi, refresh = false): Promise<StudioState> {
  const drafts = await readDrafts(orca, DRAFTS_KEY)
  const saved = await readDrafts(orca, SAVED_KEY)
  const storedActiveId = await readActiveId(orca)
  const activeId = storedActiveId && drafts[storedActiveId] ? storedActiveId : (Object.keys(drafts)[0] ?? null)
  const draft = activeId ? drafts[activeId] : null
  return toPlainJson({
    sources: sources(refresh).map((s) => s.ref),
    drafts: Object.values(drafts).map((d) => ({ id: d.id, title: d.title, mode: d.mode, dirty: !sameContent(d, saved[d.id]) })),
    activeDraftId: activeId,
    draft,
    built: draft ? buildDraft(draft) : null,
    mediaChoices: mediaChoicesFor(draft),
    tokenNames: TOKEN_NAMES,
    terminalNames: TERMINAL_NAMES,
    pack: await packStatus(refresh),
    appearance: await readAppearance(studioPaths().userData)
  })
}

/** Writes every draft into the pack; backs a draft's files up on its first write of the session or on Save. */
function syncPack(drafts: DraftMap, touchedId: string | null, checkpoint: boolean): Notice[] {
  const startedAt = Date.now()
  const paths = studioPaths()
  const backup = checkpoint || (touchedId !== null && !backedUp.has(touchedId))
  // Only count a draft as backed up once its files existed before this write.
  const existed = touchedId !== null && draftPackFilesExist(paths.packDir, touchedId)
  const warnings = writePack(Object.values(drafts), paths, backup)
  if (touchedId && existed) backedUp.add(touchedId)
  lastWriteMs = Date.now() - startedAt
  return warnings
}

function toNotice(err: unknown): Notice {
  if (err instanceof StudioError) return err.notice
  return notice('error', { detail: err instanceof Error ? err.message : String(err) })
}

/** Runs a mutation in the queue, then answers (and broadcasts) the fresh state with its notices. */
function mutate(orca: OrcaWorkerApi, fn: () => Promise<Notice[]>): Promise<StudioResult> {
  return serial(async () => {
    let ok = true
    let notices: Notice[]
    try {
      notices = await fn()
    } catch (err) {
      ok = false
      notices = [toNotice(err)]
    }
    const state = await buildState(orca)
    orca.panels.post('studio.updated', state)
    return { ok, notices, state }
  })
}

async function requireDraft(orca: OrcaWorkerApi, draftId: string): Promise<{ drafts: DraftMap; draft: Draft }> {
  const drafts = await readDrafts(orca, DRAFTS_KEY)
  const draft = drafts[draftId]
  if (!draft) throw new StudioError('unknownDraft', { id: String(draftId).slice(0, 60) })
  return { drafts, draft }
}

async function storeDraft(orca: OrcaWorkerApi, drafts: DraftMap, draft: Draft, options: { saved: boolean; checkpoint?: boolean }): Promise<Notice[]> {
  drafts[draft.id] = draft
  await writeDrafts(orca, DRAFTS_KEY, drafts)
  if (options.saved) {
    const saved = await readDrafts(orca, SAVED_KEY)
    saved[draft.id] = draft
    await writeDrafts(orca, SAVED_KEY, saved)
  }
  await orca.storage.set(ACTIVE_KEY, draft.id)
  return syncPack(drafts, draft.id, options.checkpoint ?? false)
}

async function addDraft(orca: OrcaWorkerApi, drafts: DraftMap, draft: Draft): Promise<Notice[]> {
  if (Object.keys(drafts).length >= MAX_DRAFTS) throw new StudioError('tooManyDrafts', { max: MAX_DRAFTS })
  const warnings = await storeDraft(orca, drafts, draft, { saved: true })
  return [notice('draftCreated', { title: draft.title }), ...warnings]
}

async function openEditor(orca: OrcaWorkerApi): Promise<{ opened: boolean; notice: Notice | null }> {
  // Custom editors open workspace files: a tiny launcher file in the focused workspace's `.orca/` folder.
  try {
    const context = await orca.host.call('workspace.readContext')
    const { workspaces } = await orca.host.call('workspace.list')
    const local = workspaces.filter((w) => w.hostId === LOCAL_HOST_ID || w.hostId === null)
    const workspace = local.find((w) => w.id === context?.workspaceId) ?? local[0]
    if (!workspace) return { opened: false, notice: notice('noWorkspace') }
    const body = JSON.stringify({ themeStudio: 1, note: 'Opens Theme Studio. Safe to delete.' }, null, 2) + '\n'
    writeFileAtomic(path.join(workspace.path, LAUNCHER_PATH), body, { root: path.join(workspace.path, LAUNCHER_DIR), backupDir: null })
    await orca.host.call('editor.open', { workspaceId: workspace.id, path: LAUNCHER_PATH })
    return { opened: true, notice: null }
  } catch (err) {
    return { opened: false, notice: toNotice(err) }
  }
}

/** Title of a duplicate: the original title plus the number its new id ended with. */
function duplicateTitle(title: string, id: string): string {
  const number = /-(\d+)$/.exec(id)?.[1]
  return number ? `${title} ${number}` : title
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('studio.getState', async (input) => buildState(orca, Boolean(input?.refresh)))

  orca.panels.handle('studio.derive', ({ appSource, terminalSource }) =>
    mutate(orca, async () => {
      const list = sources(true)
      const app = findSource(list, 'app', appSource)
      const terminal = findSource(list, 'terminal', terminalSource)
      if ((appSource && !app) || (terminalSource && !terminal)) throw new StudioError('sourceNotFound')
      const primary = app ?? terminal
      if (!primary) throw new StudioError('pickSource')
      const drafts = await readDrafts(orca, DRAFTS_KEY)
      const id = uniqueDraftId(primary.ref.themeId, Object.keys(drafts))
      return addDraft(orca, drafts, draftFromSources(id, app, terminal))
    })
  )

  orca.panels.handle('studio.select', ({ draftId }) =>
    mutate(orca, async () => {
      await requireDraft(orca, draftId)
      await orca.storage.set(ACTIVE_KEY, draftId)
      return []
    })
  )

  orca.panels.handle('studio.update', ({ draftId, patch }) =>
    mutate(orca, async () => {
      const { drafts, draft } = await requireDraft(orca, draftId)
      const safePatch: DraftPatch = patch ?? {}
      // Listing media walks the source plugin: only do it when the patch picks a new file.
      const choices = safePatch.background?.mediaPath ? mediaChoicesFor(draft) : []
      return storeDraft(orca, drafts, applyPatch(draft, safePatch, choices), { saved: false })
    })
  )

  orca.panels.handle('studio.save', ({ draftId }) =>
    mutate(orca, async () => {
      const { drafts, draft } = await requireDraft(orca, draftId)
      const warnings = await storeDraft(orca, drafts, draft, { saved: true, checkpoint: true })
      try {
        await orca.host.call('notifications.show', { title: NOTIFICATION_TITLE, body: `✓ ${draft.title}` })
      } catch {
        // Notifications are optional.
      }
      return [notice('draftSaved', { title: draft.title }), ...warnings]
    })
  )

  orca.panels.handle('studio.revert', ({ draftId }) =>
    mutate(orca, async () => {
      const { drafts } = await requireDraft(orca, draftId)
      const saved = (await readDrafts(orca, SAVED_KEY))[draftId]
      if (!saved) throw new StudioError('nothingSaved')
      const warnings = await storeDraft(orca, drafts, saved, { saved: false })
      return [notice('draftReverted'), ...warnings]
    })
  )

  orca.panels.handle('studio.resetFromSource', ({ draftId }) =>
    mutate(orca, async () => {
      const { drafts, draft } = await requireDraft(orca, draftId)
      const list = sources(true)
      const app = findSource(list, 'app', draft.appSource)
      const terminal = findSource(list, 'terminal', draft.terminalSource)
      if (!app && !terminal) throw new StudioError('sourceUninstalled')
      const fresh = { ...draftFromSources(draft.id, app, terminal), title: draft.title }
      const warnings = await storeDraft(orca, drafts, fresh, { saved: false })
      return [notice('draftReset'), ...warnings]
    })
  )

  orca.panels.handle('studio.duplicate', ({ draftId }) =>
    mutate(orca, async () => {
      const { drafts, draft } = await requireDraft(orca, draftId)
      const id = uniqueDraftId(draftIdBase(draft.id), Object.keys(drafts))
      return addDraft(orca, drafts, { ...structuredClone(draft), id, title: duplicateTitle(draft.title, id), updatedAt: Date.now() })
    })
  )

  orca.panels.handle('studio.remove', ({ draftId }) =>
    mutate(orca, async () => {
      const { drafts, draft } = await requireDraft(orca, draftId)
      delete drafts[draftId]
      await writeDrafts(orca, DRAFTS_KEY, drafts)
      const saved = await readDrafts(orca, SAVED_KEY)
      delete saved[draftId]
      await writeDrafts(orca, SAVED_KEY, saved)
      await orca.storage.set(ACTIVE_KEY, Object.keys(drafts)[0] ?? null)
      syncPack(drafts, null, true)
      return [notice('draftRemoved', { title: draft.title })]
    })
  )

  orca.panels.handle('studio.exportDraft', async ({ draftId }) => {
    const { draft } = await requireDraft(orca, draftId)
    return { json: JSON.stringify({ themeStudio: 1, ...draft }, null, 2), fileName: `${draft.id}.themestudio-export.json` }
  })

  orca.panels.handle('studio.importDraft', ({ json }) =>
    mutate(orca, async () => {
      const drafts = await readDrafts(orca, DRAFTS_KEY)
      return addDraft(orca, drafts, importDraft(json, Object.keys(drafts)))
    })
  )

  orca.panels.handle('studio.registerPack', () =>
    mutate(orca, async () => {
      const drafts = await readDrafts(orca, DRAFTS_KEY)
      if (Object.keys(drafts).length === 0) throw new StudioError('emptyPack')
      const warnings = syncPack(drafts, null, false)
      const { packDir } = studioPaths()
      const cli = resolveOrcaCli()
      if (!cli) throw new StudioError('cliMissing', { command: registerCommand(packDir) })
      try {
        const approval = await loadPack(cli, packDir)
        return [notice('packLoaded', { approval }), notice('selectStudioThemes'), ...warnings]
      } finally {
        packCache = null
      }
    })
  )

  orca.panels.handle('studio.openEditor', () => openEditor(orca))

  orca.commands.register('customize', async () => {
    const result = await openEditor(orca)
    // Workers get no `locale` from Orca, so the shared language rule (French only for an `fr` locale)
    // falls back to English here. The notification body above is language-neutral on purpose.
    if (result.opened) return 'Theme Studio opened.'
    return result.notice?.params.detail ?? 'Open a local workspace first, then run this command again.'
  })
}
