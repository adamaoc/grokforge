/**
 * Paths that change how code runs or how approval works: git internals and hooks, agent
 * and editor settings, MCP config, CI workflows, and `.gitignore` (it decides what turn
 * checkpoints capture). Writes to these always ask, even in Auto-accept or after "Allow
 * all edits this turn".
 */

const SENSITIVE_DIRS = new Set(['.git', '.claude', '.grok', '.cursor', '.husky', '.vscode', '.idea'])

const SENSITIVE_FILES = new Set([
  '.gitignore',
  '.gitattributes',
  '.gitmodules',
  '.mcp.json',
  '.envrc',
  '.pre-commit-config.yaml',
  'lefthook.yml',
  'lefthook.yaml',
])

/** `relPath` is root-relative; either separator is accepted. */
export function isSensitiveAgentPath(relPath: string): boolean {
  const segments = relPath.split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase())
  if (!segments.length) return false
  if (segments.slice(0, -1).some((s) => SENSITIVE_DIRS.has(s))) return true
  const last = segments[segments.length - 1]!
  if (SENSITIVE_DIRS.has(last) || SENSITIVE_FILES.has(last)) return true
  const ghIdx = segments.indexOf('.github')
  if (ghIdx >= 0 && (segments[ghIdx + 1] === 'workflows' || segments[ghIdx + 1] === 'actions')) return true
  return false
}
