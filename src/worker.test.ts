import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import activate from './worker.ts'
import { shiftColor } from './colors.ts'
import { moveToTrash, safeJoin, writeFileAtomic } from './files.ts'
import { discoverThemes, PACK_PLUGIN_KEY } from './themes.ts'
import type { DraftPatch, StudioResult } from './protocol.ts'

// ---------- fixture: a fake Orca user data folder with one installed theme plugin ----------
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-studio-test-'))
const userData = path.join(root, 'orca')
const trash = path.join(root, 'trash')
const workspace = path.join(root, 'workspace')
const pluginKey = 'acme.wallpapers'
const pluginDir = path.join(userData, 'plugins', pluginKey)
const v1 = path.join(pluginDir, 'hash-v1')
for (const d of [trash, workspace, path.join(v1, 'themes'), path.join(v1, 'terminal'), path.join(v1, 'images')]) {
  fs.mkdirSync(d, { recursive: true })
}
fs.writeFileSync(path.join(pluginDir, 'current'), 'hash-v1')
fs.writeFileSync(
  path.join(v1, 'orca-plugin.json'),
  JSON.stringify({
    manifestVersion: 2,
    execution: 'data',
    id: 'wallpapers',
    name: 'Acme Wallpapers',
    contributes: {
      themes: [{ id: 'koi-dark', title: 'Koi Dark', path: 'themes/koi.json' }],
      terminalThemes: [{ id: 'boats-term', title: 'Boats', path: 'terminal/boats.json' }]
    }
  })
)
fs.writeFileSync(
  path.join(v1, 'themes', 'koi.json'),
  JSON.stringify({
    schemaVersion: 1,
    base: 'dark',
    tokens: { '--background': '#123b3b', '--foreground': '#f0f9ee', '--primary': '#ffa36c', '--sidebar-border': '#ffffff12', '--ring': 'rgb(1 2 3)', '--bogus': '#000' },
    background: { path: 'images/koi.png', videoPath: 'images/koi.mp4', opacity: 1, size: 'cover', position: 'center' }
  })
)
fs.writeFileSync(
  path.join(v1, 'terminal', 'boats.json'),
  JSON.stringify({ schemaVersion: 1, mode: 'dark', terminal: { background: '#0a4958', foreground: '#effcf9', cursor: '#dcf6e9', red: '#ff8f8a' } })
)
fs.writeFileSync(path.join(v1, 'images', 'koi.png'), 'PNG-koi')
fs.writeFileSync(path.join(v1, 'images', 'koi.mp4'), 'MP4-koi')
fs.writeFileSync(path.join(v1, 'images', 'rain.png'), 'PNG-rain')

// Broken installs discovery must skip: a `current` escaping the plugin folder, a malformed entry.
const escaping = path.join(userData, 'plugins', 'acme.escaping')
fs.mkdirSync(escaping, { recursive: true })
fs.writeFileSync(path.join(escaping, 'current'), '..')
const malformed = path.join(userData, 'plugins', 'acme.malformed', 'v1')
fs.mkdirSync(malformed, { recursive: true })
fs.writeFileSync(path.join(userData, 'plugins', 'acme.malformed', 'current'), 'v1')
fs.writeFileSync(path.join(malformed, 'orca-plugin.json'), JSON.stringify({ contributes: { themes: [null, { id: 7 }] } }))

// A stand-in Orca CLI so tests never touch the real app.
const fakeCli = path.join(root, 'fake-orca')
fs.writeFileSync(fakeCli, `#!/bin/sh\necho '{"ok":true,"result":{"approval":"content-only","plugins":[]}}'\n`, { mode: 0o755 })

process.env.ORCA_USER_DATA_PATH = userData
process.env.ORCA_CLI_COMMAND = fakeCli
process.env.THEME_STUDIO_TRASH_DIR = trash

const packDir = path.join(userData, 'theme-studio', 'pack')
const backupDir = path.join(userData, 'theme-studio', 'backups')
const readPack = (rel: string) => JSON.parse(fs.readFileSync(path.join(packDir, rel), 'utf8'))

// One host for the whole file so storage (the drafts) carries over from test to test.
let mounted: ReturnType<typeof mountWorker> | null = null
function mount() {
  mounted ??= mountWorker({ default: activate }, { host: makeHost() })
  return mounted
}

function makeHost() {
  return mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws1', branch: 'main', displayName: 'ws', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'ws1', kind: 'folder', name: 'ws', path: workspace, branch: null, hostId: 'local' }], truncated: false },
      'editor.open': { opened: true },
      'notifications.show': { delivered: true }
    }
  })
}

// ---------- pure helpers ----------

test('color transforms: HSL shift keeps alpha, identity, extremes', () => {
  const none = { hue: 0, saturation: 0, lightness: 0 }
  assert.equal(shiftColor('#ABC', none), '#aabbcc')
  assert.equal(shiftColor('#ff0000', { ...none, hue: 120 }), '#00ff00')
  assert.equal(shiftColor('#ff000080', { ...none, hue: 240 }), '#0000ff80')
  assert.equal(shiftColor('#336699', { ...none, lightness: -100 }), '#000000')
  assert.equal(shiftColor('#336699', { ...none, lightness: 100 }), '#ffffff')
  assert.equal(shiftColor('#336699', { ...none, saturation: -100 }), '#666666')
  assert.equal(shiftColor('rgb(1,2,3)', { ...none, hue: 90 }), 'rgb(1,2,3)')
})

test('path validation refuses traversal and absolute paths', () => {
  assert.throws(() => safeJoin(v1, '../hash-v2/x.png'))
  assert.throws(() => safeJoin(v1, '/etc/passwd'))
  assert.ok(safeJoin(v1, 'images/koi.png').endsWith(path.join('images', 'koi.png')))
})

test('atomic write skips identical content and backs up before overwriting', () => {
  const dir = path.join(root, 'atomic')
  const file = path.join(dir, 'a.json')
  const opts = { root: dir, backupDir: path.join(root, 'atomic-bak') }
  assert.equal(writeFileAtomic(file, '1', opts), true)
  assert.equal(writeFileAtomic(file, '1', opts), false)
  assert.equal(writeFileAtomic(file, '2', opts), true)
  assert.equal(fs.readFileSync(file, 'utf8'), '2')
  const baks = fs.readdirSync(opts.backupDir)
  assert.equal(baks.length, 1)
  assert.ok(baks[0].startsWith('a.json.') && baks[0].endsWith('.bak'))
  assert.equal(fs.readFileSync(path.join(opts.backupDir, baks[0]), 'utf8'), '1')
  assert.deepEqual(fs.readdirSync(dir), ['a.json'])
  assert.throws(() => writeFileAtomic(path.join(root, 'outside.json'), 'x', opts))
})

test('theme discovery lists app and terminal themes with Orca setting ids', () => {
  const found = discoverThemes(path.join(userData, 'plugins'))
  const app = found.find((s) => s.ref.kind === 'app')
  const term = found.find((s) => s.ref.kind === 'terminal')
  assert.equal(app?.ref.settingId, `plugin:${pluginKey}/koi-dark`)
  assert.equal(app?.ref.hasMedia, true)
  assert.equal(term?.ref.settingId, `plugin:${pluginKey}/boats-term`)
  assert.equal(term?.ref.mode, 'dark')
  assert.equal(found.length, 2)
})

test('Trash never overwrites an earlier file with the same name', () => {
  for (const content of ['first', 'second']) {
    const dir = fs.mkdtempSync(path.join(root, 'same-name-'))
    fs.writeFileSync(path.join(dir, 'same.json'), content)
    assert.equal(moveToTrash(path.join(dir, 'same.json')), true)
  }
  const trashed = fs.readdirSync(trash).filter((n) => n.startsWith('same.json'))
  assert.deepEqual(trashed.map((n) => fs.readFileSync(path.join(trash, n), 'utf8')).sort(), ['first', 'second'])
})

// ---------- worker flow ----------

test('derive copies only the used media into the pack, with stable ids', async () => {
  const worker = await mount()
  const res = (await worker.request('studio.derive', {
    appSource: { pluginKey, themeId: 'koi-dark' },
    terminalSource: { pluginKey, themeId: 'boats-term' }
  })) as StudioResult
  assert.equal(res.ok, true, JSON.stringify(res.notices))
  const id = res.state.activeDraftId
  assert.equal(id, 'koi-dark-studio')
  assert.equal(res.state.built?.appSettingId, `plugin:${PACK_PLUGIN_KEY}/koi-dark-studio`)
  assert.equal(res.state.built?.terminalSettingId, `plugin:${PACK_PLUGIN_KEY}/koi-dark-studio-term`)
  assert.equal(res.state.draft?.tokens?.['--bogus'], undefined)

  const manifest = readPack('orca-plugin.json')
  assert.equal(manifest.execution, 'data')
  assert.equal(manifest.id, 'theme-studio-pack')
  assert.deepEqual(manifest.contributes.themes.map((t: { id: string }) => t.id), ['koi-dark-studio'])
  const theme = readPack('themes/koi-dark-studio.json')
  assert.equal(theme.background.path, 'media/koi-dark-studio/koi.png')
  assert.equal(theme.background.videoPath, 'media/koi-dark-studio/koi.mp4')
  assert.deepEqual(fs.readdirSync(path.join(packDir, 'media', 'koi-dark-studio')).sort(), ['koi.mp4', 'koi.png'])
  assert.equal(readPack('terminal/koi-dark-studio-term.json').terminal.red, '#ff8f8a')
  assert.ok(res.state.mediaChoices.some((m) => m.path === 'images/rain.png' && m.videoPath === null))
  assert.equal(worker.refusals.length, 0)
})

test('live update applies the HSL shift and keeps the same theme id', async () => {
  const worker = await mount()
  const res = (await worker.request('studio.update', {
    draftId: 'koi-dark-studio',
    patch: { adjust: { lightness: -100 }, background: { opacity: 0.4, size: 'contain' } }
  })) as StudioResult
  assert.equal(res.ok, true, JSON.stringify(res.notices))
  assert.equal(res.state.activeDraftId, 'koi-dark-studio')
  const theme = readPack('themes/koi-dark-studio.json')
  assert.equal(theme.tokens['--background'], '#000000')
  assert.equal(theme.tokens['--sidebar-border'], '#00000012')
  assert.equal(theme.background.opacity, 0.4)
  assert.equal(theme.background.size, 'contain')
  assert.equal(res.state.drafts[0].dirty, true)
  // first overwrite of the session is backed up outside the pack
  assert.ok(fs.existsSync(path.join(backupDir, 'themes')))
})

test('validation rejects bad colors, opacity, keys and media', async () => {
  const worker = await mount()
  // Deliberately invalid patches, typed loosely as a UI could send them.
  const bad: DraftPatch[] = [
    { tokens: { '--background': 'red' } },
    { tokens: { '--not-a-token': '#ffffff' } },
    { tokens: { '--background': '' } },
    { background: { opacity: 2 } },
    { background: { mediaPath: '../../../etc/passwd' } },
    { terminal: { background: '#12345' } },
    // Orca terminal themes take no alpha channel.
    { terminal: { background: '#11223344' } },
    { title: '   ' }
  ]
  for (const patch of bad) {
    const res = (await worker.request('studio.update', { draftId: 'koi-dark-studio', patch })) as StudioResult
    assert.equal(res.ok, false, JSON.stringify(patch))
  }
  const ok = (await worker.request('studio.update', {
    draftId: 'koi-dark-studio',
    patch: { background: { mediaPath: 'images/rain.png' } }
  })) as StudioResult
  assert.equal(ok.ok, true, JSON.stringify(ok.notices))
  assert.equal(readPack('themes/koi-dark-studio.json').background.videoPath, undefined)
  // the replaced koi media went to the Trash, not deleted
  assert.ok(fs.readdirSync(trash).includes('koi.mp4'))
})

test('the media copy follows a source file edited in place, even at the same size', async () => {
  const worker = await mount()
  const source = path.join(v1, 'images', 'rain.png')
  fs.writeFileSync(source, 'PNG-RAIN')
  fs.utimesSync(source, new Date(), new Date(Date.now() + 5_000))
  const res = (await worker.request('studio.update', { draftId: 'koi-dark-studio', patch: { adjust: { hue: 10 } } })) as StudioResult
  assert.equal(res.ok, true, JSON.stringify(res.notices))
  assert.equal(fs.readFileSync(path.join(packDir, 'media', 'koi-dark-studio', 'rain.png'), 'utf8'), 'PNG-RAIN')
})

test('pack keeps its media copy when the source plugin moves to a new hash', async () => {
  const worker = await mount()
  fs.writeFileSync(path.join(pluginDir, 'current'), 'hash-v2-missing')
  const res = (await worker.request('studio.update', { draftId: 'koi-dark-studio', patch: { adjust: { hue: 30 } } })) as StudioResult
  assert.equal(res.ok, true, JSON.stringify(res.notices))
  assert.equal(readPack('themes/koi-dark-studio.json').background.path, 'media/koi-dark-studio/rain.png')
  fs.writeFileSync(path.join(pluginDir, 'current'), 'hash-v1')
})

test('save checkpoints, duplicate gets a new stable id, export/import round-trips, remove trashes', async () => {
  const worker = await mount()
  const saved = (await worker.request('studio.save', { draftId: 'koi-dark-studio' })) as StudioResult
  assert.equal(saved.ok, true)
  assert.equal(saved.state.drafts[0].dirty, false)
  assert.equal(worker.host.callsOf('notifications.show').length, 1)

  const dup = (await worker.request('studio.duplicate', { draftId: 'koi-dark-studio' })) as StudioResult
  assert.equal(dup.state.activeDraftId, 'koi-dark-studio-2')

  const exported = await worker.request('studio.exportDraft', { draftId: 'koi-dark-studio' })
  const imported = (await worker.request('studio.importDraft', { json: exported.json })) as StudioResult
  assert.equal(imported.ok, true, JSON.stringify(imported.notices))
  assert.equal(imported.state.drafts.length, 3)
  assert.equal(dup.state.draft?.title, 'Koi Dark 2')
  const copy = imported.state.draft
  assert.equal(copy?.tokens?.['--ring'], undefined, 'non-hex values are dropped on import')
  assert.equal(copy?.background?.media?.path, 'images/rain.png')
  const bad = (await worker.request('studio.importDraft', { json: '{"tokens":{"--background":"nope","--foreground":"#fff"}}' })) as StudioResult
  assert.equal(bad.ok, false)
  assert.equal(bad.notices[0]?.key, 'sourceLacksBaseTokens')
  const hostile = (await worker.request('studio.importDraft', {
    json: JSON.stringify({
      title: 'Hostile',
      appSource: { pluginKey: { evil: true }, themeId: 'x' },
      tokens: { '--background': '#000', '--foreground': '#fff' },
      background: { media: { pluginKey: '..', path: 'orca-plugin.json' }, opacity: 0.5 }
    })
  })) as StudioResult
  assert.equal(hostile.ok, true, JSON.stringify(hostile.notices))
  assert.equal(hostile.state.draft?.appSource, null)
  assert.equal(hostile.state.draft?.background, null)
  await worker.request('studio.remove', { draftId: hostile.state.activeDraftId ?? '' })

  const removed = (await worker.request('studio.remove', { draftId: 'koi-dark-studio-2' })) as StudioResult
  assert.equal(removed.ok, true)
  assert.ok(!fs.existsSync(path.join(packDir, 'themes', 'koi-dark-studio-2.json')))
  assert.ok(fs.readdirSync(trash).some((n) => n.startsWith('koi-dark-studio-2')))
  assert.ok(!readPack('orca-plugin.json').contributes.themes.some((t: { id: string }) => t.id === 'koi-dark-studio-2'))
})

test('register pack uses the CLI without --approve; editor opens via a workspace launcher', async () => {
  const worker = await mount()
  const reg = (await worker.request('studio.registerPack', null)) as StudioResult
  assert.equal(reg.ok, true, JSON.stringify(reg.notices))
  const opened = await worker.request('studio.openEditor', null)
  assert.equal(opened.opened, true, JSON.stringify(opened.notice))
  assert.ok(fs.existsSync(path.join(workspace, '.orca', 'theme-studio', 'studio.themestudio.json')))
  assert.deepEqual(worker.host.callsOf('editor.open'), [{ workspaceId: 'ws1', path: '.orca/theme-studio/studio.themestudio.json' }])
  assert.equal(worker.refusals.length, 0, JSON.stringify(worker.refusals))
  const state = await worker.request('studio.getState', { refresh: true })
  assert.equal(state.appearance.readable, false)
  assert.equal(JSON.stringify(state).includes('undefined'), false)
})
