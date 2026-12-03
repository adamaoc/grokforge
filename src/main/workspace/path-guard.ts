import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { shouldIgnoreFsEntry } from './ignore-globs'

/**
 * Lexical check: true if `candidate` is exactly a root path or a descendant of one of
 * `roots`. Does NOT follow symlinks; use `resolveRealPathWithinRoots` for paths an agent
 * supplies before reading or writing them.
 */
export function isPathWithinWorkspaceRoots(
  candidate: string,
  roots: readonly { path: string }[],
): boolean {
  if (!roots.length) return false
  const resolvedCandidate = resolve(candidate)
  return roots.some((root) => isWithin(resolve(root.path), resolvedCandidate))
}

function isWithin(rootAbs: string, candidateAbs: string): boolean {
  if (candidateAbs === rootAbs) return true
  const rel = relative(rootAbs, candidateAbs)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function errnoCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code
}

/**
 * Canonical path of `abs` with every symlink resolved. For a path that does not exist yet,
 * the nearest existing ancestor is resolved and the missing tail appended. A dangling
 * symlink anywhere on the way is refused, since writing through it would create its target.
 */
export async function canonicalizePath(abs: string): Promise<string> {
  const tail: string[] = []
  let cur = resolve(abs)
  for (;;) {
    try {
      const real = await realpath(cur)
      return tail.length ? join(real, ...tail.reverse()) : real
    } catch (e) {
      const code = errnoCode(e)
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw e
      const st = await lstat(cur).catch(() => null)
      if (st?.isSymbolicLink()) throw new Error(`Refusing to follow a broken symlink: ${cur}`, { cause: e })
      const parent = dirname(cur)
      if (parent === cur) throw e
      tail.push(basename(cur))
      cur = parent
    }
  }
}

async function canonicalRoots(roots: readonly { path: string }[]): Promise<{ path: string }[]> {
  return Promise.all(
    roots.map(async (r) => ({ path: await canonicalizePath(r.path).catch(() => resolve(r.path)) })),
  )
}

/**
 * Resolves `candidate` through symlinks and returns the real path when it stays inside a
 * (real) workspace root. Returns null for paths that escape a root, lexically or via a link.
 */
export async function resolveRealPathWithinRoots(
  candidate: string,
  roots: readonly { path: string }[],
): Promise<string | null> {
  if (!isPathWithinWorkspaceRoots(candidate, roots)) return null
  let real: string
  try {
    real = await canonicalizePath(candidate)
  } catch {
    return null
  }
  const realRoots = await canonicalRoots(roots)
  return realRoots.some((r) => isWithin(r.path, real)) ? real : null
}

/**
 * Throws unless `absPath` is inside a project root and not excluded by the manifest's
 * ignore globs. Lexical only; agent writes use `resolveWritableWorkspacePath`.
 */
export function assertWritableWorkspacePath(
  absPath: string,
  roots: readonly { path: string }[],
  ignorePatterns: readonly string[],
): void {
  if (!isPathWithinWorkspaceRoots(absPath, roots)) {
    throw new Error('Path is outside workspace roots.')
  }
  if (shouldIgnoreFsEntry(absPath, roots, ignorePatterns)) {
    throw new Error('Path matches manifest ignore rules.')
  }
}

/**
 * Write target for an agent: the lexical checks of `assertWritableWorkspacePath`, then the
 * same checks on the symlink-resolved path. Returns the real path to write to.
 */
export async function resolveWritableWorkspacePath(
  absPath: string,
  roots: readonly { path: string }[],
  ignorePatterns: readonly string[],
): Promise<string> {
  assertWritableWorkspacePath(absPath, roots, ignorePatterns)
  const real = await resolveRealPathWithinRoots(absPath, roots)
  if (!real) throw new Error('Path resolves (through a symlink) outside workspace roots.')
  const realRoots = await canonicalRoots(roots)
  if (shouldIgnoreFsEntry(real, realRoots, ignorePatterns)) {
    throw new Error('Path matches manifest ignore rules.')
  }
  return real
}
