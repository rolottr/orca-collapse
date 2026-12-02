import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSectionKeyByRepo,
  classifySections,
  classifyWorkspace,
  createPairedServerFetcher,
  mergePairedServerData,
  orcaCliCandidates,
  planCollapse
} from './main.mjs'

const setup = (repoId, projectId, extra = {}) => ({
  id: repoId,
  repoId,
  projectId,
  hostId: 'local',
  path: `/code/${repoId}`,
  kind: 'git',
  setupMethod: 'imported-existing-folder',
  ...extra
})
const wt = (repoId, extra = {}) => ({ repoId, hostId: 'local', agents: [], ...extra })
const ui = { workspaceHostScope: 'all', visibleWorkspaceHostIds: null }

test('section key is project:<id>, or setup-scoped when one project has two checkouts', () => {
  const keys = buildSectionKeyByRepo([
    setup('a', 'github:o/a'),
    setup('b1', 'github:o/b'),
    setup('b2', 'github:o/b'),
    setup('b3', 'github:o/b', { setupMethod: 'provisioned' })
  ])
  assert.equal(keys.get('a'), 'project:github:o/a')
  assert.equal(keys.get('b1'), 'project:github:o/b::setup:b1')
  assert.equal(keys.get('b2'), 'project:github:o/b::setup:b2')
  assert.equal(keys.get('b3'), 'project:github:o/b')
})

test('workspace states', () => {
  const opts = { keepWorkingOpen: true }
  assert.equal(classifyWorkspace(wt('a', { agents: [{ state: 'done' }] }), opts), 'clean')
  assert.equal(classifyWorkspace(wt('a', { unread: true }), opts), 'attention')
  assert.equal(classifyWorkspace(wt('a', { agents: [{ state: 'waiting' }] }), opts), 'attention')
  assert.equal(classifyWorkspace(wt('a', { isActive: true }), opts), 'busy')
  assert.equal(classifyWorkspace(wt('a', { agents: [{ state: 'working' }] }), opts), 'busy')
  assert.equal(
    classifyWorkspace(wt('a', { agents: [{ state: 'working' }] }), { keepWorkingOpen: false }),
    'clean'
  )
})

test('a section takes its most urgent workspace; unknown repos fall back to repo:<id>', () => {
  const states = classifySections({
    worktrees: [wt('a'), wt('a', { unread: true }), wt('z'), wt('a', { isArchived: true, isActive: true })],
    setups: [setup('a', 'github:o/a')],
    ui,
    keepWorkingOpen: true
  })
  assert.deepEqual(states, { 'project:github:o/a': 'attention', 'repo:z': 'clean' })
})

test('collapses on the transition to clean only, so a section opened by hand stays open', () => {
  const base = { collapsed: new Set(), excluded: new Set(), autoExpand: true }
  const states = { 'project:x': 'clean' }
  assert.deepEqual(planCollapse({ ...base, states, previous: { 'project:x': 'busy' } }).collapse, [
    'project:x'
  ])
  assert.deepEqual(planCollapse({ ...base, states, previous: { 'project:x': 'clean' } }).collapse, [])
  assert.deepEqual(
    planCollapse({ ...base, states, previous: { 'project:x': 'clean' }, sweep: true }).collapse,
    ['project:x']
  )
})

test('expands a collapsed section when it starts needing you', () => {
  const plan = planCollapse({
    states: { 'project:x': 'attention' },
    previous: { 'project:x': 'clean' },
    collapsed: new Set(['project:x']),
    excluded: new Set(),
    autoExpand: true
  })
  assert.deepEqual(plan, { collapse: [], expand: ['project:x'] })
})

test('excluded projects match by key or by project id', () => {
  const plan = planCollapse({
    states: {
      'project:github:o/a': 'clean',
      'project:github:o/b::setup:b1': 'clean',
      'project:github:o/c:host:runtime:env-1': 'clean',
      'project:github:o/d::setup:d1:host:runtime:env-1': 'clean'
    },
    previous: {},
    collapsed: new Set(),
    excluded: new Set(['github:o/a', 'github:o/b', 'github:o/c', 'github:o/d']),
    autoExpand: true
  })
  assert.deepEqual(plan.collapse, [])
})

test('paired-server worktrees and setups merge with runtime:<envId> and classify in all and host-scoped views', () => {
  const { worktrees, setups } = mergePairedServerData(
    [wt('local-a')],
    [setup('local-a', 'github:o/local-a')],
    [
      {
        envId: 'env-remote-1',
        setups: [setup('r-alpha', 'github:o/alpha'), setup('r-beta', 'github:o/beta')],
        worktrees: [
          wt('r-alpha', { agents: [{ state: 'done' }] }),
          wt('r-beta', { unread: true })
        ]
      }
    ]
  )
  const statesAll = classifySections({ worktrees, setups, ui, keepWorkingOpen: true })
  assert.deepEqual(statesAll, {
    'project:github:o/local-a': 'clean',
    'project:github:o/alpha': 'clean',
    'project:github:o/beta': 'attention'
  })
  const statesHostScoped = classifySections({
    worktrees,
    setups,
    ui: { workspaceHostScope: 'selected', visibleWorkspaceHostIds: ['runtime:env-remote-1'] },
    keepWorkingOpen: true
  })
  assert.deepEqual(statesHostScoped, {
    'project:github:o/local-a': 'clean',
    'project:github:o/alpha:host:runtime:env-remote-1': 'clean',
    'project:github:o/beta:host:runtime:env-remote-1': 'attention'
  })
})

test('paired-server fetcher runs strictly sequentially, caches metadata, and preserves snapshot on transient failure', async () => {
  let clock = 1_000_000
  let inFlight = 0
  let maxInFlight = 0
  let failEnv2 = false
  const calls = []

  const runCli = async (args) => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    calls.push(args.join(' '))
    await new Promise((r) => setTimeout(r, 5))
    try {
      if (args[0] === 'environment') {
        return { environments: [{ id: 'env-1' }, { id: 'env-2' }] }
      }
      const envId = args[args.length - 1]
      if (failEnv2 && envId === 'env-2') throw new Error('offline')
      if (args[0] === 'worktree') {
        return { worktrees: [wt(`${envId}-wt`, { unread: envId === 'env-2' })] }
      }
      if (args[0] === 'project') {
        return { setups: [setup(`${envId}-wt`, `github:o/${envId}`)] }
      }
      return {}
    } finally {
      inFlight--
    }
  }

  const fetchPaired = createPairedServerFetcher({ runCli, now: () => clock })

  // First call fetches environments + worktrees + setups for both environments sequentially.
  const first = await fetchPaired()
  assert.equal(maxInFlight, 1)
  assert.equal(first.length, 2)
  assert.deepEqual(calls, [
    'environment list',
    'worktree ps --limit 300 --environment env-1',
    'project setups --environment env-1',
    'worktree ps --limit 300 --environment env-2',
    'project setups --environment env-2'
  ])

  // Second call within cache window only refreshes worktrees; transient env-2 failure retains prior snapshot.
  calls.length = 0
  clock += 120_000
  failEnv2 = true
  const second = await fetchPaired()
  assert.equal(maxInFlight, 1)
  assert.deepEqual(calls, [
    'worktree ps --limit 300 --environment env-1',
    'worktree ps --limit 300 --environment env-2'
  ])
  assert.equal(second[1].worktrees.length, 1)
  assert.equal(second[1].setups.length, 1)

  // forceMetadata bypasses metadata cache and refreshes environments + setups.
  calls.length = 0
  failEnv2 = false
  await fetchPaired({ forceMetadata: true })
  assert.equal(maxInFlight, 1)
  assert.equal(calls.filter((c) => c === 'environment list').length, 1)
  assert.equal(calls.filter((c) => c.startsWith('project setups')).length, 2)
})

test('CLI candidates respect platform conventions and never invoke bare orca on Linux', () => {
  const linux = orcaCliCandidates('linux', '/home/demo', {})
  assert.equal(linux.includes('orca'), false)
  assert.ok(linux.includes('/home/demo/.config/orca/linux-orca-cli-shim/orca'))
  assert.ok(linux.includes('orca-ide'))

  const win = orcaCliCandidates('win32', 'C:\\Users\\demo', {}, 'C:\\Program Files\\Orca\\resources')
  assert.equal(win[0], 'C:\\Program Files\\Orca\\resources\\bin\\orca.exe')
  assert.ok(win.includes('orca.exe'))

  const mac = orcaCliCandidates('darwin', '/Users/demo', {})
  assert.ok(mac.includes('/Applications/Orca.app/Contents/Resources/bin/orca'))
})
