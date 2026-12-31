import { readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, posix, relative } from 'node:path'
import { LIMITS, type FolderList } from '../shared/types.ts'
import { requireHuman, type Actor, type App } from './app.ts'
import { AppError, badRequest } from './errors.ts'
import { hasControlCharacter } from './input.ts'
import { projectById } from './projects.ts'

/** The folders of a sub-project, relative to the project folder. Nothing here reads a file. */

const compareNames = new Intl.Collator('en', { numeric: true }).compare

/** Checked, without duplicates, in the given order. */
export function checkedFolders(root: string, folders: string[]): string[] {
  return [
    ...new Set(
      folders.map((folder) => {
        const path = pathInProject(root, folder)
        if (path === '') throw badRequest(`"${folder}" is the project folder itself. Choose a folder in it.`)
        checkOnDisk(root, path, folder)
        return path
      }),
    ),
  ]
}

/** The direct subfolders for the form of the user. */
export function listFolders(app: App, actor: Actor, projectId: string, path: string): FolderList {
  requireHuman(actor)
  const { root } = projectById(app, projectId)
  const folder = path === '' ? '' : pathInProject(root, path)
  if (folder !== '') checkOnDisk(root, folder, path)
  let entries
  try {
    entries = readdirSync(join(root, folder), { withFileTypes: true })
  } catch {
    throw new AppError('unavailable', `The board cannot read the folder ${join(root, folder)}`)
  }
  const names = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .map(({ name }) => name)
    .sort(compareNames)
    .slice(0, LIMITS.listedFolders)
  return { path: folder, folders: names.map((name) => posix.join(folder, name)) }
}

/** Without a look at the disk. An empty text is the project folder itself. */
function pathInProject(root: string, folder: string): string {
  if (folder.trim() === '') throw badRequest('A folder must not be empty')
  if (hasControlCharacter(folder)) throw badRequest('A folder must not contain line breaks or control characters')
  if (folder.length > LIMITS.folder) throw badRequest(`A folder is too long. The limit is ${LIMITS.folder} characters.`)
  const path = posix.normalize(isAbsolute(folder) ? fromRoot(root, folder) : folder).replace(/\/$/, '')
  if (path === '..' || path.startsWith('../')) throw outside(folder)
  return path === '.' ? '' : path
}

/** The project folder can have a symbolic link in its path. */
function fromRoot(root: string, folder: string): string {
  const paths = [root, realPath(root) ?? root].map((base) => relative(base, folder))
  return (paths.find((path) => path !== '..' && !path.startsWith('../')) ?? paths[0]!) || '.'
}

function realPath(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/** If macOS does not let the server read the folder, only the text counts. */
function checkOnDisk(root: string, path: string, folder: string): void {
  try {
    const real = realpathSync(join(root, path))
    const inside = relative(realpathSync(root), real)
    if (inside === '..' || inside.startsWith('../')) throw outside(folder)
    if (inside === '') throw badRequest(`"${folder}" is the project folder itself. Choose a folder in it.`)
    if (!statSync(real).isDirectory()) throw badRequest(`"${folder}" is not a folder`)
  } catch (error) {
    if (error instanceof AppError) throw error
    const { code } = error as NodeJS.ErrnoException
    if (code === 'EPERM' || code === 'EACCES') return
    throw badRequest(
      code === 'ENOENT' ? `The folder "${folder}" does not exist in the project` : `The board cannot use the folder "${folder}" (${code})`,
    )
  }
}

function outside(folder: string): AppError {
  return badRequest(`"${folder}" is outside of the project folder`)
}
