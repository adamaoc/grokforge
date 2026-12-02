import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  isPathWithinWorkspaceRoots,
  resolveRealPathWithinRoots,
  resolveWritableWorkspacePath,
} from '../path-guard'

describe('isPathWithinWorkspaceRoots', () => {
  const roots = [{ path: '/proj/apps/web' }, { path: '/proj/libs/shared' }]

  it('accepts exact root and descendants', () => {
    expect(isPathWithinWorkspaceRoots('/proj/apps/web', roots)).toBe(true)
    expect(isPathWithinWorkspaceRoots('/proj/apps/web/src/index.ts', roots)).toBe(true)
    expect(isPathWithinWorkspaceRoots('/proj/libs/shared/package.json', roots)).toBe(true)
  })

  it('rejects sibling paths and parents', () => {
    expect(isPathWithinWorkspaceRoots('/proj/apps', roots)).toBe(false)
    expect(isPathWithinWorkspaceRoots('/proj/other', roots)).toBe(false)
    expect(isPathWithinWorkspaceRoots('/etc/passwd', roots)).toBe(false)
  })
})

describe('symlink-aware root checks', () => {
  let base = ''
  let root = ''
  let outside = ''

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gf-guard-'))
    root = join(base, 'proj')
    outside = join(base, 'outside')
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(outside)
    writeFileSync(join(outside, 'secret'), 'x')
    symlinkSync(outside, join(root, 'link'))
    symlinkSync(join(outside, 'secret'), join(root, 'secret-link'))
    symlinkSync(join(outside, 'missing'), join(root, 'dangling'))
    symlinkSync(join(root, 'src'), join(root, 'src-alias'))
  })

  afterEach(() => rmSync(base, { recursive: true, force: true }))

  it('accepts real and not-yet-existing paths inside the root', async () => {
    const roots = [{ path: root }]
    expect(await resolveRealPathWithinRoots(join(root, 'src', 'a.ts'), roots)).toMatch(/proj[\\/]src[\\/]a\.ts$/)
    expect(await resolveRealPathWithinRoots(join(root, 'new', 'deep', 'b.ts'), roots)).not.toBeNull()
    // A link that stays inside the root is fine.
    expect(await resolveRealPathWithinRoots(join(root, 'src-alias', 'c.ts'), roots)).toMatch(/src[\\/]c\.ts$/)
  })

  it('rejects paths that leave the root through a symlink', async () => {
    const roots = [{ path: root }]
    expect(await resolveRealPathWithinRoots(join(root, 'link', 'secret'), roots)).toBeNull()
    expect(await resolveRealPathWithinRoots(join(root, 'link', 'new-file'), roots)).toBeNull()
    expect(await resolveRealPathWithinRoots(join(root, 'secret-link'), roots)).toBeNull()
    expect(await resolveRealPathWithinRoots(join(root, 'dangling'), roots)).toBeNull()
    await expect(resolveWritableWorkspacePath(join(root, 'link', 'authorized_keys'), roots, [])).rejects.toThrow(
      /symlink/,
    )
  })
})
