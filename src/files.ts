// Guarded file operations: path containment, atomic writes, timestamped backups, Trash instead of rm.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const MAX_RELATIVE_PATH_LENGTH = 512

/** Throws unless `target` resolves inside `root`; returns the resolved path. */
export function assertInside(root: string, target: string): string {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(target)
  if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Refused: ${resolved} is outside ${resolvedRoot}`)
  }
  return resolved
}

/** Joins a root-relative path, refusing absolute paths, NUL bytes and `..` traversal. */
export function safeJoin(root: string, relativePath: string): string {
  if (typeof relativePath !== 'string' || relativePath.length === 0 || relativePath.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new Error('Invalid path')
  }
  if (path.isAbsolute(relativePath) || relativePath.includes('\0') || relativePath.split(/[\\/]/).includes('..')) {
    throw new Error(`Refused path: ${relativePath}`)
  }
  return assertInside(root, path.join(root, relativePath))
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function trashDir(): string {
  const home = os.homedir()
  // THEME_STUDIO_TRASH_DIR lets tests (or unusual setups) point at another folder.
  if (process.env.THEME_STUDIO_TRASH_DIR) return process.env.THEME_STUDIO_TRASH_DIR
  return process.platform === 'darwin' ? path.join(home, '.Trash') : path.join(home, '.local', 'share', 'Trash', 'files')
}

/** First free name for `base` in `dir`: `base`, then `base.<timestamp>`, then `base.<timestamp>-2`... */
function freeName(dir: string, base: string): string {
  if (!fs.existsSync(path.join(dir, base))) return path.join(dir, base)
  const stamped = `${base}.${timestamp()}`
  let candidate = stamped
  for (let i = 2; fs.existsSync(path.join(dir, candidate)); i++) candidate = `${stamped}-${i}`
  return path.join(dir, candidate)
}

/** Moves a file or folder to the user's Trash (never deletes). Returns false when it could not. */
export function moveToTrash(target: string): boolean {
  if (!fs.existsSync(target)) return true
  const trash = trashDir()
  if (!fs.existsSync(trash)) return false
  try {
    fs.renameSync(target, freeName(trash, path.basename(target)))
    return true
  } catch {
    // Different volume: leave the file in place rather than deleting it.
    return false
  }
}

export type WriteOptions = {
  /** Root the target must live in. */
  root: string
  /** Where timestamped `.bak` copies go; null skips the backup. */
  backupDir: string | null
}

/**
 * Atomic write (temp file + rename) that skips identical content. Before overwriting, copies the
 * previous file to `<backupDir>/<relative path>.<timestamp>.bak`. Returns true when it wrote.
 */
export function writeFileAtomic(target: string, content: string | Buffer, options: WriteOptions): boolean {
  const file = assertInside(options.root, target)
  const next = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  if (fs.existsSync(file)) {
    const previous = fs.readFileSync(file)
    if (previous.equals(next)) return false
    if (options.backupDir) {
      const backup = path.join(options.backupDir, `${path.relative(options.root, file)}.${timestamp()}.bak`)
      fs.mkdirSync(path.dirname(backup), { recursive: true })
      fs.writeFileSync(backup, previous)
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(temp, next)
    fs.renameSync(temp, file)
  } catch (err) {
    fs.rmSync(temp, { force: true })
    throw err
  }
  return true
}

export function writeJsonAtomic(target: string, value: unknown, options: WriteOptions): boolean {
  return writeFileAtomic(target, JSON.stringify(value, null, 2) + '\n', options)
}

export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}
