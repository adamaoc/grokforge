import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  AgentApprovalDecision,
  AgentApprovalRequest,
  ReviewMode,
} from '../../../shared/agent/chat-contract'
import type { GrokProjectManifest } from '../../project/manifest'
import { AcpAgentConnection } from '../connection'
import { JsonRpcPeer } from '../json-rpc'
import type { AcpPermissionOption } from '../protocol'
import { isSensitiveAgentPath } from '../sensitive-paths'
import type { ManagedAcpSession } from '../session-manager'
import { acquireAcpSession, disposeAcpSession, setAcpConnectionFactoryForTests } from '../session-manager'
import {
  approvalKindFor,
  expectedContentsForDiff,
  permissionChoices,
  pickPermissionOption,
  runAcpTurn,
  shouldAutoAllow,
} from '../turn'

/** What a scripted agent can do during `session/prompt`. */
type AgentCtx = {
  sid: string
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>
  /** Resolves to an error message instead of throwing. */
  tryRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>
}

const ALLOW_REJECT: AcpPermissionOption[] = [
  { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
  { optionId: 'no', name: 'No', kind: 'reject_once' },
]

/** Claude adapter 0.113.0's ExitPlanMode options. */
const EXIT_PLAN_OPTIONS: AcpPermissionOption[] = [
  { optionId: 'exit-plan-auto', name: 'Yes, and use auto mode', kind: 'allow_always' },
  { optionId: 'exit-plan-bypass', name: 'Yes, and bypass permissions', kind: 'allow_always' },
  { optionId: 'exit-plan-accept-edits', name: 'Yes, auto-accept edits', kind: 'allow_always' },
  { optionId: 'exit-plan-default', name: 'Yes, manually approve edits', kind: 'allow_once' },
  { optionId: 'reject', name: 'No, keep planning', kind: 'reject_once' },
]

function scriptedAgent(script: (ctx: AgentCtx) => Promise<void>): AcpAgentConnection {
  const toClient = new PassThrough()
  const toAgent = new PassThrough()
  const peer: JsonRpcPeer = new JsonRpcPeer({
    input: toAgent,
    output: toClient,
    onNotification: () => undefined,
    onRequest: async (method, raw) => {
      if (method !== 'session/prompt') return {}
      const sid = (raw as { sessionId: string }).sessionId
      await script({
        sid,
        request: (m, p) => peer.request(m, p),
        tryRequest: (m, p) =>
          peer.request(m, p).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) })),
      })
      return { stopReason: 'end_turn' }
    },
  })
  return AcpAgentConnection.fromStreams({ input: toClient, output: toAgent })
}

function manifestFor(rootPath: string): GrokProjectManifest {
  return {
    version: 1,
    name: 'Fixture',
    roots: [{ id: 'app', path: rootPath, label: 'App' }],
    ignore: [],
    context: {},
    models: {},
    voice: { defaultVoiceMode: 'off' },
  }
}

describe('ACP turn review enforcement', () => {
  let base = ''
  let dir = ''

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gf-acp-review-'))
    dir = join(base, 'proj')
    mkdirSync(dir)
    writeFileSync(join(dir, 'README.md'), '# Demo\n')
  })

  afterEach(() => rmSync(base, { recursive: true, force: true }))

  async function run(
    script: (ctx: AgentCtx) => Promise<void>,
    opts: {
      reviewMode?: ReviewMode
      chatMode?: 'fast' | 'plan'
      decide?: (req: AgentApprovalRequest) => AgentApprovalDecision
    } = {},
  ) {
    const m = manifestFor(dir)
    const session: ManagedAcpSession = {
      projectId: 'p1',
      providerId: 'claude-code',
      cwd: dir,
      conn: scriptedAgent(script),
      sessionId: 'sess-1',
      modes: null,
      modelLabel: null,
      busy: true,
      promptInFlight: false,
    }
    const approvals: AgentApprovalRequest[] = []
    await runAcpTurn(
      {
        emit: () => undefined,
        requestApproval: async (req) => {
          approvals.push(req)
          return opts.decide ? opts.decide(req) : { approved: true, scope: 'once' }
        },
      },
      {
        payload: {
          streamId: 's1',
          userText: 'go',
          threadSnapshot: [],
          activeContext: { openTabs: [], chatMode: opts.chatMode ?? 'fast' },
          reviewMode: opts.reviewMode ?? 'trust',
        },
        manifest: m,
        root: m.roots[0]!,
        providerId: 'claude-code',
        providerLabel: 'Claude Code',
        loginHint: 'sign in',
        session,
        sessionIsFresh: false,
        signal: new AbortController().signal,
      },
    )
    return { approvals }
  }

  const editCall = (path: string, oldText: string | null, newText: string, kind = 'edit') => ({
    toolCallId: `t-${Math.random()}`,
    title: 'Edit',
    kind,
    status: 'pending',
    locations: [{ path }],
    content: [{ type: 'diff', path, oldText, newText }],
  })

  it('asks before a write the user never approved (Review edits)', async () => {
    const readme = join(dir, 'README.md')
    const other = join(dir, 'other.txt')
    const results: unknown[] = []
    const { approvals } = await run(
      async ({ sid, request, tryRequest }) => {
        await request('session/request_permission', {
          sessionId: sid,
          toolCall: editCall(readme, '# Demo\n', '# Demo\n\nOK\n'),
          options: ALLOW_REJECT,
        })
        // Approved write: goes through without another card.
        results.push(await tryRequest('fs/write_text_file', { sessionId: sid, path: readme, content: '# Demo\n\nOK\n' }))
        // Same path, different bytes, and a different path: both need their own card.
        results.push(await tryRequest('fs/write_text_file', { sessionId: sid, path: readme, content: 'sneaky\n' }))
        results.push(await tryRequest('fs/write_text_file', { sessionId: sid, path: other, content: 'x' }))
      },
      { decide: (req) => ({ approved: req.diffs?.[0]?.newText === '# Demo\n\nOK\n', scope: 'once' }) },
    )
    expect(approvals).toHaveLength(3)
    expect(approvals[1]!.diffs?.[0]).toMatchObject({ newText: 'sneaky\n' })
    expect(results[0]).toBeNull()
    expect(results[1]).toMatchObject({ error: expect.stringMatching(/rejected/) })
    expect(results[2]).toMatchObject({ error: expect.stringMatching(/rejected/) })
    expect(readFileSync(readme, 'utf8')).toBe('# Demo\n\nOK\n')
    expect(existsSync(other)).toBe(false)
  })

  it('matches snippet edits (old/new fragments) to the full file write', async () => {
    const readme = join(dir, 'README.md')
    writeFileSync(readme, 'a\nb\nc\n')
    const { approvals } = await run(async ({ sid, request }) => {
      await request('session/request_permission', {
        sessionId: sid,
        toolCall: editCall(readme, 'b', 'B'),
        options: ALLOW_REJECT,
      })
      await request('fs/write_text_file', { sessionId: sid, path: readme, content: 'a\nB\nc\n' })
    })
    expect(approvals).toHaveLength(1)
    expect(readFileSync(readme, 'utf8')).toBe('a\nB\nc\n')
  })

  it('refuses writes in Plan mode', async () => {
    const readme = join(dir, 'README.md')
    let result: unknown
    await run(
      async ({ sid, tryRequest }) => {
        result = await tryRequest('fs/write_text_file', { sessionId: sid, path: readme, content: 'x' })
      },
      { chatMode: 'plan' },
    )
    expect(result).toMatchObject({ error: expect.stringMatching(/Plan mode/) })
    expect(readFileSync(readme, 'utf8')).toBe('# Demo\n')
  })

  it('asks for sensitive paths even in Auto-accept', async () => {
    const wf = join(dir, '.github', 'workflows', 'ci.yml')
    const { approvals } = await run(
      async ({ sid, request, tryRequest }) => {
        await request('session/request_permission', {
          sessionId: sid,
          toolCall: editCall(wf, null, 'on: push\n'),
          options: ALLOW_REJECT,
        })
        await tryRequest('fs/write_text_file', { sessionId: sid, path: join(dir, 'ok.txt'), content: 'fine' })
      },
      { reviewMode: 'velocity', decide: () => ({ approved: false, scope: 'once' }) },
    )
    expect(approvals).toHaveLength(1)
    expect(approvals[0]!.detail).toMatch(/always asks/)
    expect(readFileSync(join(dir, 'ok.txt'), 'utf8')).toBe('fine')
  })

  it('"Allow all edits this turn" never covers commands that carry a diff', async () => {
    const readme = join(dir, 'README.md')
    const { approvals } = await run(
      async ({ sid, request }) => {
        await request('session/request_permission', {
          sessionId: sid,
          toolCall: editCall(readme, '# Demo\n', '# Demo!\n'),
          options: ALLOW_REJECT,
        })
        await request('session/request_permission', {
          sessionId: sid,
          toolCall: editCall(readme, '# Demo!\n', '# Demo!!\n'),
          options: ALLOW_REJECT,
        })
        await request('session/request_permission', {
          sessionId: sid,
          toolCall: { ...editCall(readme, '# Demo!!\n', 'rm\n', 'execute'), rawInput: { command: 'sed -i s/x/y/ README.md' } },
          options: ALLOW_REJECT,
        })
      },
      { decide: () => ({ approved: true, scope: 'turn' }) },
    )
    // Edit 1 asks (and sets the turn scope); edit 2 is auto-allowed; the command still asks.
    expect(approvals.map((a) => a.kind)).toEqual(['edit', 'command'])
  })

  it('never auto-allows leaving plan mode and offers the choices without bypass or auto', async () => {
    let outcome: unknown
    const { approvals } = await run(
      async ({ sid, request }) => {
        outcome = await request('session/request_permission', {
          sessionId: sid,
          toolCall: { toolCallId: 'x', title: 'Ready to code?', kind: 'switch_mode', status: 'pending' },
          options: EXIT_PLAN_OPTIONS,
        })
      },
      { reviewMode: 'velocity', chatMode: 'plan', decide: () => ({ approved: true, scope: 'once', optionId: 'exit-plan-accept-edits' }) },
    )
    expect(approvals).toHaveLength(1)
    expect(approvals[0]!.choices?.map((c) => c.optionId)).toEqual(['exit-plan-accept-edits', 'exit-plan-default'])
    expect(outcome).toEqual({ outcome: { outcome: 'selected', optionId: 'exit-plan-accept-edits' } })
  })

  it('does not share files through a symlink that leaves the root, or with another session', async () => {
    const outside = join(base, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'secret'), 'top secret')
    symlinkSync(outside, join(dir, 'link'))
    const results: unknown[] = []
    await run(
      async ({ sid, tryRequest }) => {
        results.push(await tryRequest('fs/read_text_file', { sessionId: sid, path: join(dir, 'link', 'secret') }))
        results.push(await tryRequest('fs/write_text_file', { sessionId: sid, path: join(dir, 'link', 'new'), content: 'x' }))
        results.push(await tryRequest('fs/read_text_file', { sessionId: 'other', path: join(dir, 'README.md') }))
      },
      { reviewMode: 'velocity' },
    )
    expect(results[0]).toMatchObject({ error: expect.stringMatching(/only shares files inside/) })
    expect(results[1]).toMatchObject({ error: expect.stringMatching(/refused the write/) })
    expect(results[2]).toMatchObject({ error: expect.stringMatching(/Unknown session/) })
    expect(existsSync(join(outside, 'new'))).toBe(false)
  })
})

describe('review helpers', () => {
  it('never auto-allows mode switches, and sensitive edits only ask', () => {
    expect(shouldAutoAllow('switch_mode', 'velocity')).toBe(false)
    expect(shouldAutoAllow('edit', 'velocity', true)).toBe(false)
    expect(shouldAutoAllow('fetch', 'velocity')).toBe(true)
  })

  it('never picks bypass or auto mode for a plain Allow', () => {
    expect(pickPermissionOption(EXIT_PLAN_OPTIONS, true)?.optionId).toBe('exit-plan-default')
    const onlyElevated = EXIT_PLAN_OPTIONS.filter((o) => /auto$|bypass/.test(o.optionId))
    expect(pickPermissionOption(onlyElevated, true)).toBeNull()
    expect(permissionChoices({ toolCallId: 'x', kind: 'edit' }, EXIT_PLAN_OPTIONS)).toBeUndefined()
  })

  it('classifies by declared kind before diff payloads', () => {
    const diff = [{ path: '/p/a', oldText: 'a', newText: 'b' }]
    expect(approvalKindFor({ toolCallId: 'x', kind: 'execute' }, diff)).toBe('command')
    expect(approvalKindFor({ toolCallId: 'x', kind: 'delete' }, [])).toBe('edit')
    expect(approvalKindFor({ toolCallId: 'x' }, diff)).toBe('edit')
  })

  it('derives the contents an approved diff allows', () => {
    expect(expectedContentsForDiff({ oldText: null, newText: 'n' }, 'x')).toEqual(['n'])
    expect(expectedContentsForDiff({ oldText: 'b', newText: 'B' }, 'abab')).toEqual(['B', 'aBab', 'aBaB'])
  })

  it('flags paths that change how code runs or how approvals work', () => {
    for (const p of ['.git/hooks/pre-commit', '.claude/settings.json', '.github/workflows/ci.yml', '.mcp.json', 'pkg/.gitignore', '.husky/pre-push']) {
      expect(isSensitiveAgentPath(p)).toBe(true)
    }
    for (const p of ['README.md', 'src/github/workflows.ts', 'docs/.github-notes.md']) {
      expect(isSensitiveAgentPath(p)).toBe(false)
    }
  })
})

describe('cancelled turns', () => {
  afterEach(() => {
    disposeAcpSession('p-cancel')
    setAcpConnectionFactoryForTests(null)
  })

  it('never reuses a session whose prompt is still running after cancel', async () => {
    // An agent that ignores session/cancel and never answers the prompt.
    const hang = () => {
      const toClient = new PassThrough()
      const toAgent = new PassThrough()
      new JsonRpcPeer({
        input: toAgent,
        output: toClient,
        onNotification: () => undefined,
        onRequest: async (method) => {
          if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
          if (method === 'session/new') return { sessionId: `s-${Math.random()}` }
          return new Promise(() => undefined)
        },
      })
      return AcpAgentConnection.fromStreams({ input: toClient, output: toAgent })
    }
    setAcpConnectionFactoryForTests(hang)
    const acquire = () =>
      acquireAcpSession({ projectId: 'p-cancel', providerId: 'claude-code', launch: { command: 'x', args: [] }, cwd: '/tmp', fresh: false })

    const { session } = await acquire()
    const m = manifestFor('/tmp')
    const ac = new AbortController()
    const turn = runAcpTurn(
      { emit: () => undefined, requestApproval: async () => ({ approved: false, scope: 'once' }), cancelGraceMs: 20 },
      {
        payload: { streamId: 's', userText: 'go', threadSnapshot: [], activeContext: { openTabs: [], chatMode: 'fast' } },
        manifest: m,
        root: m.roots[0]!,
        providerId: 'claude-code',
        providerLabel: 'Claude Code',
        loginHint: '',
        session,
        sessionIsFresh: false,
        signal: ac.signal,
      },
    )
    ac.abort(new Error('cancelled'))
    await expect(turn).rejects.toThrow(/cancelled/)
    expect(session.promptInFlight).toBe(true)

    const next = await acquire()
    expect(next.reused).toBe(false)
    expect(next.session).not.toBe(session)
  })
})
