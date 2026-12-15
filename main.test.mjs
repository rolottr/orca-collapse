import { test } from 'node:test'
import assert from 'node:assert/strict'
import activate, {
  buildSectionKeyByRepo,
  classifySections,
  classifyWorkspace,
  cliEnv,
  createPairedServerFetcher,
  deactivate,
  mergePairedServerData,
  mergePersistedStates,
  orcaCliCandidates,
  planCollapse,
  runOrcaCli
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

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function waitFor(predicate, timeoutMs = 1_000) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve()
      if (Date.now() - start >= timeoutMs) return reject(new Error('waitFor timed out'))
      setTimeout(tick, 5)
    }
    tick()
  })
}

function createMockOrca({ settings = {}, storage = {} } = {}) {
  const events = new Map()
  const commands = new Map()
  const logs = []
  const store = new Map(Object.entries(storage))
  let currentSettings = { ...settings }

  return {
    logs,
    store,
    setSettings(next) {
      currentSettings = { ...next }
    },
    emit(event) {
      for (const fn of events.get(event) ?? []) fn()
    },
    async runCommand(id) {
      const fn = commands.get(id)
      assert.ok(fn, `command ${id} registered`)
      return await fn()
    },
    orca: {
      settings: {
        get: async () => ({ ...currentSettings })
      },
      storage: {
        get: async (key) => (store.has(key) ? structuredClone(store.get(key)) : undefined),
        set: async (key, value) => {
          store.set(key, structuredClone(value))
        }
      },
      events: {
        on(event, fn) {
          if (!events.has(event)) events.set(event, new Set())
          events.get(event).add(fn)
          return () => events.get(event)?.delete(fn)
        }
      },
      commands: {
        register(id, fn) {
          commands.set(id, fn)
          return () => commands.delete(id)
        }
      },
      log(msg) {
        logs.push(String(msg))
      }
    }
  }
}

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

test('folder workspaces collapse and expand their project group and leave busy groups alone', () => {
  const states = classifySections({
    worktrees: [
      wt('folder-workspace:clean'),
      wt('folder-workspace:attention', { unread: true }),
      wt('folder-workspace:busy', { agents: [{ state: 'working' }] }),
      wt('folder-workspace:busy')
    ],
    groups: [{ id: 'clean' }, { id: 'busy' }, { id: 'attention' }],
    setups: [],
    ui,
    keepWorkingOpen: true
  })
  assert.deepEqual(states, {
    'project-group:clean': 'clean',
    'project-group:attention': 'attention',
    'project-group:busy': 'busy'
  })
  const plan = planCollapse({
    states,
    previous: { 'project-group:clean': 'busy', 'project-group:attention': 'clean' },
    collapsed: new Set(['project-group:attention']),
    excluded: new Set(),
    autoExpand: true
  })
  assert.deepEqual(plan, { collapse: ['project-group:clean'], expand: ['project-group:attention'] })
})

test('folder workspaces share a project group across selected hosts while repo keys stay host-scoped', () => {
  const { worktrees, setups } = mergePairedServerData([wt('folder-workspace:shared')], [], [{
    envId: 'paired',
    worktrees: [wt('folder-workspace:shared', { isActive: true }), wt('repo-without-setup')],
    setups: []
  }])
  const states = classifySections({
    worktrees,
    setups,
    ui: { workspaceHostScope: 'selected', visibleWorkspaceHostIds: ['local', 'runtime:paired'] },
    keepWorkingOpen: true
  })
  assert.deepEqual(states, {
    'project-group:shared': 'busy',
    'repo:repo-without-setup:host:runtime:paired': 'clean'
  })
})

test('mixed groups follow child transitions through nested ancestors and honor settings', () => {
  const repos = [{ id: 'child', projectGroupId: 'inner' }]
  const groups = [{ id: 'outer', parentGroupId: null }, { id: 'inner', parentGroupId: 'outer' }]
  const classify = (extra, options = {}) => classifySections({
    ...mergePairedServerData([wt('folder-workspace:outer'), wt('child', extra)], [], [], repos),
    groups, ui, keepWorkingOpen: true, ...options
  })
  const working = classify({ agents: [{ state: 'working' }] })
  const attention = classify({ unread: true })
  const clean = classify({})
  const keys = ['project-group:inner', 'project-group:outer', 'repo:child']
  const plan = (states, previous, collapsed, autoExpand = true) => planCollapse({
    states, previous, collapsed: new Set(collapsed), excluded: new Set(), autoExpand
  })
  assert.deepEqual(Object.keys(working).sort(), keys)
  assert.ok(keys.every(key => working[key] === 'busy'))
  assert.deepEqual(plan(working, {}, []), { collapse: [], expand: [] })
  assert.deepEqual(plan(attention, working, keys).expand.sort(), keys)
  assert.deepEqual(plan(attention, working, keys, false).expand, [])
  assert.deepEqual(plan(clean, attention, []).collapse.sort(), keys)
  assert.deepEqual(classify({ agents: [{ state: 'working' }] }, { keepWorkingOpen: false }), clean)
  const excludedChild = classify({}, { excluded: new Set(['repo:child']) })
  assert.equal(excludedChild['project-group:outer'], 'busy')
  assert.deepEqual(classify({ isArchived: true, unread: true }), { 'project-group:outer': 'clean' })
})

test('mixed groups use membership from the owning runtime and only visible hosts', () => {
  const merged = mergePairedServerData([wt('same')], [], [{
    envId: 'paired', worktrees: [wt('same', { unread: true })],
    repos: [{ id: 'same', projectGroupId: 'remote-group' }]
  }], [{ id: 'same', projectGroupId: 'local-group' }])
  const groups = [{ id: 'local-group' }, { id: 'remote-group', parentGroupId: 'parent' }, { id: 'parent' }]
  const classify = scope => classifySections({ ...merged, groups, ui: scope, keepWorkingOpen: true })
  assert.equal(classify(ui)['project-group:parent'], 'attention')
  assert.deepEqual(classify({ workspaceHostScope: 'local' }), {
    'repo:same': 'clean', 'repo:same:host:runtime:paired': 'attention', 'project-group:local-group': 'clean'
  })
  const remote = classify({ workspaceHostScope: 'all', visibleWorkspaceHostIds: ['runtime:paired'] })
  assert.equal(remote['project-group:local-group'], undefined)
  assert.equal(remote['project-group:remote-group'], 'attention')
})

test('mixed groups with missing membership or missing parents defer clean collapses', () => {
  const worktrees = [wt('folder-workspace:outer'), wt('child', { isActive: true })]
  for (const repos of [undefined, [], [{ id: 'child', projectGroupId: 'unlisted' }]]) {
    const states = classifySections({
      ...mergePairedServerData(worktrees, [], [], repos),
      groups: [{ id: 'outer' }], ui, keepWorkingOpen: true
    })
    const plan = planCollapse({ states, previous: {}, collapsed: new Set(), excluded: new Set(), sweep: true })
    assert.deepEqual(plan.collapse, [])
    assert.equal(states['repo:child'], 'busy')
  }
})

test('unlisted folder group leaves unrelated idle groups eligible and respects manual state on recovery', () => {
  const orphan = 'project-group:missing'
  const idle = 'project-group:idle'
  const parent = 'project-group:parent'
  const groups = [{ id: 'idle' }, { id: 'parent' }]
  const classify = (extra, catalog, previous) => classifySections({
    worktrees: [wt('folder-workspace:idle'), wt('folder-workspace:parent'), wt('folder-workspace:missing', extra)],
    setups: [], groups: catalog, completeGroupCatalog: true, ui, previous, keepWorkingOpen: true
  })
  const plan = (states, previous, collapsed) => planCollapse({
    states, previous, collapsed: new Set(collapsed), excluded: new Set(), autoExpand: true
  })
  // The missing group had been clean and manually opened before disappearing from the catalog.
  const previous = { [orphan]: 'clean', [idle]: 'busy', [parent]: 'clean' }
  for (const extra of [{}, { isActive: true }, { unread: true }]) {
    const first = classify(extra, groups, {})
    assert.deepEqual(plan(first, {}, [orphan]), { collapse: [idle, parent], expand: [] })
    assert.deepEqual(plan(first, {}, []), { collapse: [idle, parent], expand: [] })
    const states = classify(extra, groups, previous)
    assert.deepEqual(plan(states, previous, []), { collapse: [idle], expand: [] })
    assert.deepEqual(plan(states, previous, [orphan, parent]), { collapse: [idle], expand: [] })
    const stored = mergePersistedStates(states, previous)
    assert.equal(stored[orphan], 'clean')
    assert.deepEqual(plan(classify(extra, groups, stored), stored, []), { collapse: [], expand: [] })
  }
  const restored = [...groups, { id: 'missing', parentGroupId: 'parent' }]
  const stored = mergePersistedStates(classify({ unread: true }, groups, previous), previous)
  const busy = classify({ isActive: true }, restored, stored)
  assert.equal(busy[parent], 'busy')
  assert.deepEqual(plan(busy, stored, []), { collapse: [], expand: [] })
  const attention = classify({ unread: true }, restored, busy)
  assert.deepEqual(plan(attention, busy, [parent, orphan]).expand.sort(), [orphan, parent])
  const clean = classify({}, restored, attention)
  assert.deepEqual(plan(clean, attention, []).collapse.sort(), [orphan, parent])
})

test('unlisted folder group with uncertain ancestry keeps the conservative fallback', () => {
  for (const opts of [
    { completeGroupCatalog: false },
    { completeGroupCatalog: true, incompleteActivity: true },
    { completeGroupCatalog: true, groups: [{ id: 'idle' }, { id: 'child', parentGroupId: 'missing' }] }
  ]) {
    const states = classifySections({
      worktrees: [wt('folder-workspace:missing', { unread: true }), wt('folder-workspace:idle')],
      groups: [{ id: 'idle' }], setups: [], ui, keepWorkingOpen: true, ...opts
    })
    assert.equal(states['project-group:idle'], 'unknown')
    assert.deepEqual(planCollapse({ states, previous: {}, collapsed: new Set(), excluded: new Set(), sweep: true }).collapse, [])
  }
})

test('worker: unlisted folder group can be isolated only with complete visible runtime data', async () => {
  const env = createMockOrca()
  let scope = 'all'
  let paired = true
  let truncated = false
  let groupList = { groups: [{ id: 'idle' }] }
  let collapsedGroups = []
  const rpcCall = async (_path, method, params) => {
    if (method === 'ui.get') return { ui: { groupBy: 'repo', workspaceHostScope: scope, collapsedGroups } }
    if (method === 'worktree.ps') return {
      worktrees: [wt('folder-workspace:idle'), wt('folder-workspace:missing', { unread: true })], truncated
    }
    if (method === 'projectGroup.list') {
      if (!groupList) throw new Error('group catalog unavailable')
      return groupList
    }
    if (method === 'repo.list') return { repos: [] }
    if (method === 'projectHostSetup.list') return { setups: [] }
    if (method === 'ui.set') collapsedGroups = params.collapsedGroups
    return {}
  }
  const runCli = async ([cmd]) => {
    if (cmd === 'environment') return { environments: paired ? [{ id: 'paired' }] : [] }
    if (cmd === 'worktree') return { worktrees: [] }
    return { setups: [] }
  }
  const sweep = () => env.runCommand('auto-collapse.collapse-checked')
  try {
    activate(env.orca, { rpcCall, runCli, remotePollMs: 60_000 })
    await waitFor(() => env.store.has('sectionStates'))
    await sweep()
    assert.deepEqual(collapsedGroups, [])
    scope = 'local'
    await sweep()
    assert.deepEqual(collapsedGroups, ['project-group:idle'])
    collapsedGroups = []
    scope = 'all'
    paired = false
    truncated = true
    await sweep()
    assert.deepEqual(collapsedGroups, [])
    truncated = false
    groupList = null
    await sweep()
    assert.deepEqual(collapsedGroups, [])
    groupList = { groups: [{ id: 'idle' }], truncated: true }
    await sweep()
    assert.deepEqual(collapsedGroups, [])
    groupList.truncated = false
    await sweep()
    assert.deepEqual(collapsedGroups, ['project-group:idle'])
  } finally {
    deactivate()
  }
})

test('mixed groups preserve manual state across incomplete snapshots and handle parent cycles', () => {
  const previous = { 'project-group:outer': 'clean' }
  const opts = { ui, previous, keepWorkingOpen: true, setups: [] }
  const states = classifySections({ ...opts, worktrees: [wt('folder-workspace:outer')], incompleteActivity: true })
  assert.deepEqual(mergePersistedStates(states, previous), previous)
  const cycle = classifySections({
    ...opts, worktrees: [wt('folder-workspace:a', { unread: true })],
    groups: [{ id: 'a', parentGroupId: 'b' }, { id: 'b', parentGroupId: 'a' }]
  })
  assert.deepEqual(cycle, { 'project-group:a': 'attention', 'project-group:b': 'attention' })
})

test('worker: mixed groups reconcile paired membership, failed reads and visibility', async () => {
  const env = createMockOrca()
  const sweep = () => env.runCommand('auto-collapse.collapse-checked')
  let collapsedGroups = ['project-group:outer', 'project-group:inner']
  let scope = 'all'
  let failPairedActivity = false
  let failMembership = false
  let truncated = false
  let remoteUnread = true
  let localUnread = false
  let pairedCalls = 0
  const rpcCall = async (_path, method, params) => {
    if (method === 'ui.get') return { ui: { groupBy: 'repo', workspaceHostScope: scope, collapsedGroups } }
    if (method === 'worktree.ps') {
      return { worktrees: [wt('folder-workspace:outer'), wt('sibling', { unread: localUnread })], truncated }
    }
    if (method === 'repo.list') return { repos: [{ id: 'sibling', projectGroupId: 'outer' }] }
    if (method === 'projectGroup.list') return { groups: [{ id: 'outer' }, { id: 'inner', parentGroupId: 'outer' }] }
    if (method === 'projectHostSetup.list') return { setups: [] }
    if (method === 'ui.set') collapsedGroups = params.collapsedGroups
    return {}
  }
  const runCli = async ([cmd]) => {
    pairedCalls++
    if (cmd === 'environment') return { environments: [{ id: 'paired' }] }
    if (cmd === 'project') return { setups: [] }
    if (cmd === 'worktree') {
      if (failPairedActivity) throw new Error('offline')
      return { worktrees: [wt('child', { unread: remoteUnread })] }
    }
    if (failMembership) throw new Error('catalog unavailable')
    return { repos: [{ id: 'child', projectGroupId: 'inner' }] }
  }
  try {
    activate(env.orca, { rpcCall, runCli, remotePollMs: 60_000, debounceMs: 1 })
    await waitFor(() => env.store.get('sectionStates')?.['project-group:outer'] === 'attention')
    assert.deepEqual(collapsedGroups, ['repo:sibling'])
    failMembership = true
    await sweep()
    assert.deepEqual(collapsedGroups, ['repo:sibling'])
    failPairedActivity = true
    await sweep()
    assert.deepEqual(collapsedGroups, ['repo:sibling'])
    scope = 'local'
    truncated = true
    await sweep()
    assert.deepEqual(collapsedGroups, ['repo:sibling'])
    truncated = false
    await sweep()
    assert.ok(collapsedGroups.includes('project-group:outer'))
    scope = 'all'
    failPairedActivity = false
    failMembership = false
    remoteUnread = false
    await sweep()
    assert.ok(collapsedGroups.includes('project-group:inner'))
    const callsBeforeLocalEvent = pairedCalls
    localUnread = true
    env.emit('workspace.changed')
    await waitFor(() => !collapsedGroups.includes('project-group:outer'))
    assert.ok(collapsedGroups.includes('project-group:inner'))
    assert.equal(pairedCalls, callsBeforeLocalEvent)
  } finally {
    deactivate()
  }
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
      'project:github:o/d::setup:d1:host:runtime:env-1': 'clean',
      'project:github:o/e:host:ssh:box-1': 'clean'
    },
    previous: {},
    collapsed: new Set(),
    excluded: new Set(['github:o/a', 'github:o/b', 'github:o/c', 'github:o/d', 'github:o/e']),
    autoExpand: true
  })
  assert.deepEqual(plan.collapse, [])
})

test('paired-server worktrees and setups merge with runtime:<envId> and preserve non-local SSH host IDs', () => {
  const { worktrees, setups } = mergePairedServerData(
    [wt('local-a')],
    [setup('local-a', 'github:o/local-a')],
    [
      {
        envId: 'env-remote-1',
        setups: [
          setup('r-alpha', 'github:o/alpha'),
          setup('r-missing', 'github:o/missing', { hostId: undefined, executionHostId: undefined }),
          setup('r-shared-rt', 'github:o/shared', { hostId: 'local', path: '/srv/shared' }),
          setup('r-shared-ssh', 'github:o/shared', {
            hostId: 'ssh:box-1',
            executionHostId: 'ssh:box-1',
            path: '/home/dev/shared'
          }),
          setup('r-ssh-implicit-exec', 'github:o/ssh-only', {
            hostId: 'ssh:box-2',
            executionHostId: undefined,
            path: '/home/dev/ssh-only'
          })
        ],
        worktrees: [
          wt('r-alpha', { agents: [{ state: 'done' }] }),
          wt('r-missing', { hostId: undefined, unread: true }),
          wt('r-shared-rt', { hostId: 'local' }),
          wt('r-shared-ssh', { hostId: 'ssh:box-1', unread: true }),
          wt('r-ssh-implicit-exec', { hostId: 'ssh:box-2' })
        ]
      }
    ]
  )

  const byRepo = new Map(setups.map((s) => [s.repoId, s]))
  assert.equal(byRepo.get('r-alpha').hostId, 'runtime:env-remote-1')
  assert.equal(byRepo.get('r-alpha').executionHostId, 'runtime:env-remote-1')
  assert.equal(byRepo.get('r-missing').hostId, 'runtime:env-remote-1')
  assert.equal(byRepo.get('r-missing').executionHostId, 'runtime:env-remote-1')
  assert.equal(byRepo.get('r-shared-ssh').hostId, 'ssh:box-1')
  assert.equal(byRepo.get('r-shared-ssh').executionHostId, 'ssh:box-1')
  assert.equal(byRepo.get('r-ssh-implicit-exec').hostId, 'ssh:box-2')
  assert.equal(byRepo.get('r-ssh-implicit-exec').executionHostId, 'ssh:box-2')

  // Distinct hosts for the same project do not collide into ::setup: keys.
  const keys = buildSectionKeyByRepo(setups)
  assert.equal(keys.get('r-shared-rt'), 'project:github:o/shared')
  assert.equal(keys.get('r-shared-ssh'), 'project:github:o/shared')

  const statesAll = classifySections({ worktrees, setups, ui, keepWorkingOpen: true })
  assert.deepEqual(statesAll, {
    'project:github:o/local-a': 'clean',
    'project:github:o/alpha': 'clean',
    'project:github:o/missing': 'attention',
    'project:github:o/shared': 'attention',
    'project:github:o/ssh-only': 'clean'
  })

  const statesHostScoped = classifySections({
    worktrees,
    setups,
    ui: { workspaceHostScope: 'selected', visibleWorkspaceHostIds: ['runtime:env-remote-1', 'ssh:box-1'] },
    keepWorkingOpen: true
  })
  assert.deepEqual(statesHostScoped, {
    'project:github:o/local-a': 'clean',
    'project:github:o/alpha:host:runtime:env-remote-1': 'clean',
    'project:github:o/missing:host:runtime:env-remote-1': 'attention',
    'project:github:o/shared:host:runtime:env-remote-1': 'clean',
    'project:github:o/shared:host:ssh:box-1': 'attention',
    'project:github:o/ssh-only:host:ssh:box-2': 'clean'
  })
})

test('mergePersistedStates preserves failed remote scopes and prunes succeeded ones', () => {
  const previous = {
    'project:github:o/local-removed': 'clean',
    'project:github:o/env1-removed:host:runtime:env-1': 'clean',
    'project:github:o/env2-open:host:runtime:env-2': 'clean',
    'project:github:o/all-view-remote': 'clean',
    'project:github:o/ssh-remote:host:ssh:box-1': 'clean'
  }
  const states = { 'project:github:o/local-active': 'busy' }

  // Complete fetch: prunes everything missing from states.
  assert.deepEqual(
    mergePersistedStates(states, previous, { remoteIncomplete: false, incompleteEnvIds: [] }),
    { 'project:github:o/local-active': 'busy' }
  )

  // Discovery failure: preserves all missing keys from previous.
  assert.deepEqual(
    mergePersistedStates(states, previous, { remoteIncomplete: true, incompleteEnvIds: [] }),
    { ...previous, ...states }
  )

  // Partial failure (env-2 failed, env-1 succeeded): prunes env-1 host key, preserves env-2 + ambiguous keys.
  assert.deepEqual(
    mergePersistedStates(states, previous, { remoteIncomplete: false, incompleteEnvIds: ['env-2'] }),
    {
      'project:github:o/local-active': 'busy',
      'project:github:o/local-removed': 'clean',
      'project:github:o/env2-open:host:runtime:env-2': 'clean',
      'project:github:o/all-view-remote': 'clean',
      'project:github:o/ssh-remote:host:ssh:box-1': 'clean'
    }
  )
})

test('paired-server fetcher runs strictly sequentially, caches metadata, and preserves snapshot on transient failure', async () => {
  let clock = 1_000_000
  let inFlight = 0
  let maxInFlight = 0
  let failEnv2 = false
  const calls = []
  const logs = []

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

  const fetchPaired = createPairedServerFetcher({
    runCli,
    now: () => clock,
    log: (m) => logs.push(m)
  })

  // First call fetches environments + worktrees + setups for both environments sequentially.
  const first = await fetchPaired()
  assert.equal(maxInFlight, 1)
  assert.equal(first.discoveryFailed, false)
  assert.deepEqual(first.incompleteEnvIds, [])
  assert.equal(first.bundles.length, 2)
  assert.deepEqual(calls, [
    'environment list',
    'worktree ps --limit 300 --environment env-1',
    'project setups --environment env-1',
    'repo list --environment env-1',
    'worktree ps --limit 300 --environment env-2',
    'project setups --environment env-2',
    'repo list --environment env-2'
  ])

  // Within the cache window refresh activity and membership. A failed runtime retains its prior worktrees.
  calls.length = 0
  clock += 120_000
  failEnv2 = true
  const second = await fetchPaired()
  assert.equal(maxInFlight, 1)
  assert.equal(second.discoveryFailed, false)
  assert.deepEqual(second.incompleteEnvIds, [])
  assert.deepEqual(calls, [
    'worktree ps --limit 300 --environment env-1',
    'repo list --environment env-1',
    'worktree ps --limit 300 --environment env-2'
  ])
  assert.equal(second.bundles[1].worktrees.length, 1)
  assert.equal(second.bundles[1].setups.length, 1)
  assert.ok(logs.some((l) => l.includes('worktree ps failed (env-2)')))

  // forceMetadata bypasses metadata cache and refreshes environments + setups.
  calls.length = 0
  failEnv2 = false
  await fetchPaired({ forceMetadata: true })
  assert.equal(maxInFlight, 1)
  assert.equal(calls.filter((c) => c === 'environment list').length, 1)
  assert.equal(calls.filter((c) => c.startsWith('project setups')).length, 2)
})

test('paired-server fetcher handles initial vs cached environment list failure, setups failure, projectHostSetups fallback, and userDataPath reset', async () => {
  let clock = 1_000_000
  let failEnvList = true
  let failSetups = false
  let wtRevision = 1
  const calls = []
  const logs = []

  const runCli = async (args, opts) => {
    calls.push({ cmd: args.join(' '), userDataPath: opts?.userDataPath ?? '' })
    if (args[0] === 'environment') {
      if (failEnvList) throw new Error('env list down')
      return { environments: [{ id: 'env-1' }] }
    }
    if (args[0] === 'worktree') {
      return { worktrees: [wt(`r-${wtRevision}`, { unread: wtRevision === 2 })] }
    }
    if (args[0] === 'project') {
      if (failSetups) throw new Error('setups down')
      // Exercise projectHostSetups fallback key.
      return { projectHostSetups: [setup(`r-${wtRevision}`, `github:o/proj-${wtRevision}`)] }
    }
    return {}
  }

  const fetchPaired = createPairedServerFetcher({
    runCli,
    now: () => clock,
    log: (m) => logs.push(m)
  })

  // 1. Initial environment list failure reports discoveryFailed: true and logs.
  const initialFail = await fetchPaired({ userDataPath: '/profile-a' })
  assert.equal(initialFail.discoveryFailed, true)
  assert.deepEqual(initialFail.bundles, [])
  assert.ok(logs.some((l) => l.includes('environment list failed')))

  // 2. Recovery: worktree ps succeeds, project setups fails on first env poll -> keeps fresh worktrees, marks env incomplete, retries setups next poll.
  failEnvList = false
  failSetups = true
  const partialFirst = await fetchPaired({ userDataPath: '/profile-a' })
  assert.equal(partialFirst.discoveryFailed, false)
  assert.deepEqual(partialFirst.incompleteEnvIds, ['env-1'])
  assert.equal(partialFirst.bundles[0].worktrees[0].repoId, 'r-1')
  assert.deepEqual(partialFirst.bundles[0].setups, [])
  assert.ok(logs.some((l) => l.includes('project setups failed (env-1)')))

  // 3. Next poll within cache window retries project setups because setupsAt was not advanced.
  failSetups = false
  clock += 10_000
  const recovered = await fetchPaired({ userDataPath: '/profile-a' })
  assert.deepEqual(recovered.incompleteEnvIds, [])
  assert.equal(recovered.bundles[0].setups[0].projectId, 'github:o/proj-1')

  // 4. After cache expires: environment list fails (uses cachedEnvs), worktree ps succeeds with fresh r-2,
  //    project setups fails -> keeps fresh r-2 worktrees paired with previous setups and retries setups next poll.
  clock += 700_000
  failEnvList = true
  failSetups = true
  wtRevision = 2
  const cachedEnvAndSetups = await fetchPaired({ userDataPath: '/profile-a' })
  assert.equal(cachedEnvAndSetups.discoveryFailed, false)
  assert.deepEqual(cachedEnvAndSetups.incompleteEnvIds, [])
  assert.equal(cachedEnvAndSetups.bundles[0].worktrees[0].repoId, 'r-2')
  assert.equal(cachedEnvAndSetups.bundles[0].worktrees[0].unread, true)
  assert.equal(cachedEnvAndSetups.bundles[0].setups[0].projectId, 'github:o/proj-1')

  // Next poll 10s later retries both environment list and project setups.
  calls.length = 0
  clock += 10_000
  failEnvList = false
  failSetups = false
  const refreshed = await fetchPaired({ userDataPath: '/profile-a' })
  assert.ok(calls.some((c) => c.cmd === 'environment list' && c.userDataPath === '/profile-a'))
  assert.ok(calls.some((c) => c.cmd === 'project setups --environment env-1' && c.userDataPath === '/profile-a'))
  assert.equal(refreshed.bundles[0].setups[0].projectId, 'github:o/proj-2')

  // 5. Changing userDataPath invalidates cached environments and setups immediately even within cache window.
  calls.length = 0
  clock += 5_000
  await fetchPaired({ userDataPath: '/profile-b' })
  assert.deepEqual(calls, [
    { cmd: 'environment list', userDataPath: '/profile-b' },
    { cmd: 'worktree ps --limit 300 --environment env-1', userDataPath: '/profile-b' },
    { cmd: 'project setups --environment env-1', userDataPath: '/profile-b' },
    { cmd: 'repo list --environment env-1', userDataPath: '/profile-b' }
  ])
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

test('cliEnv sets Windows APPDATA defaults and forwards ORCA_USER_DATA_PATH when provided', () => {
  const winDefault = cliEnv('win32', 'C:\\Users\\demo', { PATH: 'C:\\Windows' })
  assert.equal(winDefault.APPDATA, 'C:\\Users\\demo\\AppData\\Roaming')
  assert.equal(winDefault.LOCALAPPDATA, 'C:\\Users\\demo\\AppData\\Local')
  assert.equal('ORCA_USER_DATA_PATH' in winDefault, false)

  const winCustom = cliEnv(
    'win32',
    'C:\\Users\\demo',
    { APPDATA: 'D:\\Custom\\Roaming', LOCALAPPDATA: 'D:\\Custom\\Local' },
    'D:\\OrcaProfile'
  )
  assert.equal(winCustom.APPDATA, 'D:\\Custom\\Roaming')
  assert.equal(winCustom.LOCALAPPDATA, 'D:\\Custom\\Local')
  assert.equal(winCustom.ORCA_USER_DATA_PATH, 'D:\\OrcaProfile')

  const basePosix = { PATH: '/usr/bin' }
  assert.equal(cliEnv('darwin', '/Users/demo', basePosix, ''), basePosix)
  const posixCustom = cliEnv('darwin', '/Users/demo', basePosix, ' /tmp/orca-data ')
  assert.equal(posixCustom.ORCA_USER_DATA_PATH, '/tmp/orca-data')
  assert.equal('ORCA_USER_DATA_PATH' in basePosix, false)
})

test('runOrcaCli falls back on ENOENT/EACCES, handles ok:false and malformed JSON, and forwards ORCA_USER_DATA_PATH', async () => {
  const tried = []
  let capturedEnv = null
  const result = await runOrcaCli(['environment', 'list'], {
    candidates: ['/missing/orca', '/no-exec/orca', '/good/orca'],
    baseEnv: { PATH: '/usr/bin' },
    platform: 'darwin',
    userDataPath: '/custom/orca',
    execFileFn: (bin, args, opts, cb) => {
      tried.push({ bin, args })
      capturedEnv = opts.env
      if (bin === '/missing/orca') return cb(Object.assign(new Error('not found'), { code: 'ENOENT' }))
      if (bin === '/no-exec/orca') return cb(Object.assign(new Error('denied'), { code: 'EACCES' }))
      cb(null, JSON.stringify({ ok: true, result: { environments: [{ id: 'e1' }] } }))
    }
  })
  assert.deepEqual(
    tried.map((t) => t.bin),
    ['/missing/orca', '/no-exec/orca', '/good/orca']
  )
  assert.deepEqual(tried[2].args, ['environment', 'list', '--json'])
  assert.equal(capturedEnv.ORCA_USER_DATA_PATH, '/custom/orca')
  assert.deepEqual(result, { environments: [{ id: 'e1' }] })

  await assert.rejects(
    runOrcaCli(['environment', 'list'], {
      candidates: ['/good/orca'],
      execFileFn: (_bin, _args, _opts, cb) =>
        cb(null, JSON.stringify({ ok: false, error: { message: 'daemon offline' } }))
    }),
    /daemon offline/
  )

  await assert.rejects(
    runOrcaCli(['environment', 'list'], {
      candidates: ['/good/orca'],
      execFileFn: (_bin, _args, _opts, cb) => cb(null, 'not-json')
    }),
    SyntaxError
  )
})

test('worker: slow remote poll does not block local events or collapse from stale local state', async () => {
  const remoteGate = deferred()
  let activeRepo = 'a'
  let collapsedGroups = []
  let cliCalls = 0

  const env = createMockOrca({
    storage: {
      sectionStates: {
        'project:github:o/a': 'busy',
        'project:github:o/b': 'clean',
        'project:github:o/remote-open': 'clean'
      }
    }
  })

  const rpcCall = async (_path, method, params) => {
    if (method === 'ui.get') {
      return { ui: { groupBy: 'repo', workspaceHostScope: 'all', visibleWorkspaceHostIds: null, collapsedGroups } }
    }
    if (method === 'worktree.ps') {
      return {
        worktrees: [
          wt('a', { isActive: activeRepo === 'a' }),
          wt('b', { isActive: activeRepo === 'b' })
        ]
      }
    }
    if (method === 'projectHostSetup.list') {
      return { setups: [setup('a', 'github:o/a'), setup('b', 'github:o/b')] }
    }
    if (method === 'ui.set') {
      collapsedGroups = [...params.collapsedGroups]
      return {}
    }
    return {}
  }

  const runCli = async (args) => {
    cliCalls++
    if (args[0] === 'environment') {
      await remoteGate.promise
      return { environments: [{ id: 'env-1' }] }
    }
    if (args[0] === 'worktree') {
      return { worktrees: [wt('r-open')] }
    }
    if (args[0] === 'project') {
      return { setups: [setup('r-open', 'github:o/remote-open')] }
    }
    return {}
  }

  try {
    activate(env.orca, { rpcCall, runCli, debounceMs: 10, followUpMs: 25, remotePollMs: 60_000 })

    // Wait until startup remote poll is blocked inside CLI.
    await waitFor(() => cliCalls === 1)

    // User switches from project A into project B while remote poll is still hanging.
    activeRepo = 'b'
    env.emit('workspace.changed')

    // Local reconcile runs immediately without waiting for the hung remote CLI call.
    await waitFor(() => collapsedGroups.includes('project:github:o/a'))
    assert.deepEqual(collapsedGroups, ['project:github:o/a'])
    // Persisted remote section state was NOT wiped while remote poll was still in flight.
    assert.equal(env.store.get('sectionStates')['project:github:o/remote-open'], 'clean')
    assert.equal(cliCalls, 1)

    // Now unblock the slow remote poll; follow-up reconcile reads fresh local state (B is still busy!).
    remoteGate.resolve()
    await waitFor(() => cliCalls === 4)
    await new Promise((r) => setTimeout(r, 30))

    // Project B was NOT collapsed from stale state, and manually-opened remote project stayed open.
    assert.deepEqual(collapsedGroups, ['project:github:o/a'])
    assert.equal(env.store.get('sectionStates')['project:github:o/b'], 'busy')
    assert.equal(env.store.get('sectionStates')['project:github:o/remote-open'], 'clean')
  } finally {
    deactivate()
  }
})

test('worker: local events never invoke CLI even if startup returned early or remotePollMs elapsed', async () => {
  let clock = 1_000_000
  let cliCalls = 0
  let rpcCalls = 0
  const env = createMockOrca({ settings: { mode: 'off' } })

  const rpcCall = async (_path, method) => {
    rpcCalls++
    if (method === 'ui.get') {
      return { ui: { groupBy: 'repo', workspaceHostScope: 'all', visibleWorkspaceHostIds: null, collapsedGroups: [] } }
    }
    if (method === 'worktree.ps') return { worktrees: [wt('a', { isActive: true })] }
    if (method === 'projectHostSetup.list') return { setups: [setup('a', 'github:o/a')] }
    return {}
  }

  const runCli = async () => {
    cliCalls++
    return { environments: [] }
  }

  try {
    activate(env.orca, {
      rpcCall,
      runCli,
      now: () => clock,
      debounceMs: 10,
      followUpMs: 25,
      remotePollMs: 60_000
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(cliCalls, 0)

    // Turn plugin on and advance clock far past REMOTE_POLL_MS, then emit local events.
    env.setSettings({ mode: 'on' })
    clock += 600_000
    env.emit('workspace.changed')
    env.emit('agent.status.changed')

    await waitFor(() => rpcCalls >= 3)
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(cliCalls, 0)
  } finally {
    deactivate()
  }
})

test('worker: sweep refreshes remote before reading fresh local state', async () => {
  const remoteGate = deferred()
  let activeRepo = 'a'
  let collapsedGroups = []
  const order = []

  const env = createMockOrca({
    storage: {
      sectionStates: {
        'project:github:o/a': 'clean',
        'project:github:o/b': 'clean',
        'project:github:o/remote-clean': 'clean'
      }
    }
  })

  const rpcCall = async (_path, method, params) => {
    if (method === 'ui.get') {
      return { ui: { groupBy: 'repo', workspaceHostScope: 'all', visibleWorkspaceHostIds: null, collapsedGroups } }
    }
    if (method === 'worktree.ps') {
      order.push(`local-ps:${activeRepo}`)
      return {
        worktrees: [
          wt('a', { isActive: activeRepo === 'a' }),
          wt('b', { isActive: activeRepo === 'b' })
        ]
      }
    }
    if (method === 'projectHostSetup.list') {
      return { setups: [setup('a', 'github:o/a'), setup('b', 'github:o/b')] }
    }
    if (method === 'ui.set') {
      collapsedGroups = [...params.collapsedGroups]
      return {}
    }
    return {}
  }

  let sweepStarted = false
  const runCli = async (args) => {
    if (args[0] === 'environment') {
      if (sweepStarted) {
        order.push('remote-sweep-start')
        await remoteGate.promise
        order.push('remote-sweep-done')
      }
      return { environments: [{ id: 'env-1' }] }
    }
    if (args[0] === 'worktree') return { worktrees: [wt('r-1')] }
    if (args[0] === 'project') return { setups: [setup('r-1', 'github:o/remote-clean')] }
    return {}
  }

  try {
    activate(env.orca, { rpcCall, runCli, debounceMs: 50, followUpMs: 100, remotePollMs: 60_000 })
    await waitFor(() => order.includes('local-ps:a'))

    order.length = 0
    sweepStarted = true
    const sweepPromise = env.runCommand('auto-collapse.collapse-checked')
    await waitFor(() => order.includes('remote-sweep-start'))

    // While sweep's remote refresh is in flight, user switches into project B.
    activeRepo = 'b'
    remoteGate.resolve()
    await sweepPromise

    // Local worktree.ps was read AFTER remote refresh finished, so B stays open while A & remote collapse.
    assert.deepEqual(order, ['remote-sweep-start', 'remote-sweep-done', 'local-ps:b'])
    assert.deepEqual(
      [...collapsedGroups].sort(),
      ['project:github:o/a', 'project:github:o/remote-clean']
    )
  } finally {
    deactivate()
  }
})

test('worker: preserves persisted STATE_KEY on post-restart remote failures so manually opened sections stay open on reconnect', async () => {
  let failEnvList = true
  let failEnv1 = false
  let collapsedGroups = []

  const env = createMockOrca({
    storage: {
      sectionStates: {
        'project:github:o/local-a': 'clean',
        'project:github:o/remote-open': 'clean'
      }
    }
  })

  const rpcCall = async (_path, method, params) => {
    if (method === 'ui.get') {
      return { ui: { groupBy: 'repo', workspaceHostScope: 'all', visibleWorkspaceHostIds: null, collapsedGroups } }
    }
    if (method === 'worktree.ps') return { worktrees: [wt('local-a')] }
    if (method === 'projectHostSetup.list') return { setups: [setup('local-a', 'github:o/local-a')] }
    if (method === 'ui.set') {
      collapsedGroups = [...params.collapsedGroups]
      return {}
    }
    return {}
  }

  let envListCalls = 0
  const runCli = async (args) => {
    if (args[0] === 'environment') {
      envListCalls++
      if (failEnvList) throw new Error('cli offline')
      return { environments: [{ id: 'env-1' }] }
    }
    if (args[0] === 'worktree') {
      if (failEnv1) throw new Error('env-1 offline')
      return { worktrees: [wt('r-open')] }
    }
    if (args[0] === 'project') return { setups: [setup('r-open', 'github:o/remote-open')] }
    return {}
  }

  try {
    activate(env.orca, { rpcCall, runCli, debounceMs: 10, followUpMs: 25, remotePollMs: 40 })

    // 1. Startup environment list fails -> persisted remote state stays intact.
    await waitFor(() => envListCalls >= 1 && env.logs.some((l) => l.includes('environment list failed')))
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(env.store.get('sectionStates')['project:github:o/remote-open'], 'clean')
    assert.deepEqual(collapsedGroups, [])

    // 2. Environment list recovers, but env-1 fails on first fetch -> persisted remote state STILL stays intact.
    failEnvList = false
    failEnv1 = true
    await waitFor(() => env.logs.some((l) => l.includes('worktree ps failed (env-1)')))
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(env.store.get('sectionStates')['project:github:o/remote-open'], 'clean')
    assert.deepEqual(collapsedGroups, [])

    // 3. env-1 comes online -> sees previous === 'clean', does NOT spuriously collapse manually-opened section.
    failEnv1 = false
    const callsBefore = envListCalls
    await waitFor(() => envListCalls >= callsBefore)
    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(collapsedGroups, [])
    assert.equal(env.store.get('sectionStates')['project:github:o/remote-open'], 'clean')
  } finally {
    deactivate()
  }
})

test('worker: deactivate stops timers, ignores post-deactivate events, and discards in-flight remote results', async () => {
  const remoteGate = deferred()
  let rpcCount = 0
  let cliCount = 0
  let capturedWorkspaceHandler = null

  const env = createMockOrca()
  const origOn = env.orca.events.on
  env.orca.events.on = (event, fn) => {
    if (event === 'workspace.changed') capturedWorkspaceHandler = fn
    return origOn(event, fn)
  }

  const rpcCall = async (_path, method) => {
    rpcCount++
    if (method === 'ui.get') {
      return { ui: { groupBy: 'repo', workspaceHostScope: 'all', visibleWorkspaceHostIds: null, collapsedGroups: [] } }
    }
    if (method === 'worktree.ps') return { worktrees: [wt('a')] }
    if (method === 'projectHostSetup.list') return { setups: [setup('a', 'github:o/a')] }
    return {}
  }

  const runCli = async (args) => {
    cliCount++
    if (args[0] === 'environment') {
      await remoteGate.promise
      return { environments: [{ id: 'env-1' }] }
    }
    return { worktrees: [wt('r-1')], setups: [setup('r-1', 'github:o/r1')] }
  }

  activate(env.orca, { rpcCall, runCli, debounceMs: 10, followUpMs: 25, remotePollMs: 30 })
  await waitFor(() => cliCount === 1)

  const rpcBeforeDeactivate = rpcCount
  deactivate()

  // Even if the host invokes an old event callback directly after deactivate, no timers/reconciles run.
  capturedWorkspaceHandler?.()
  remoteGate.resolve()
  await new Promise((r) => setTimeout(r, 60))

  assert.equal(rpcCount, rpcBeforeDeactivate)
  assert.equal(cliCount, 1)
  assert.equal(env.store.size, 0)
})

test('worker: forwards settings.userDataPath to CLI and resets cached remote data when it changes', async () => {
  const seenPaths = []
  let collapsedGroups = []
  const env = createMockOrca({ settings: { userDataPath: '/profile-1' } })

  const rpcCall = async (dataPath, method, params) => {
    if (method === 'ui.get') {
      return { ui: { groupBy: 'repo', workspaceHostScope: 'all', visibleWorkspaceHostIds: null, collapsedGroups } }
    }
    if (method === 'worktree.ps') return { worktrees: [] }
    if (method === 'projectHostSetup.list') return { setups: [] }
    if (method === 'ui.set') {
      collapsedGroups = [...params.collapsedGroups]
      return {}
    }
    return { dataPath }
  }

  const runCli = async (args, opts) => {
    const p = opts?.userDataPath ?? ''
    seenPaths.push({ cmd: args[0], userDataPath: p })
    if (args[0] === 'environment') return { environments: [{ id: 'env-1' }] }
    if (args[0] === 'worktree') {
      return { worktrees: [wt(p === '/profile-1' ? 'r-p1' : 'r-p2')] }
    }
    if (args[0] === 'project') {
      return { setups: [setup(p === '/profile-1' ? 'r-p1' : 'r-p2', p === '/profile-1' ? 'github:o/p1' : 'github:o/p2')] }
    }
    return {}
  }

  try {
    activate(env.orca, { rpcCall, runCli, debounceMs: 10, followUpMs: 25, remotePollMs: 60_000 })
    await waitFor(() => collapsedGroups.includes('project:github:o/p1'))
    assert.ok(seenPaths.every((s) => s.userDataPath === '/profile-1'))

    // Switch userDataPath and trigger a local event -> profile-1 remote bundles must NOT be reused, and no CLI spawned.
    const callsBeforeSwitch = seenPaths.length
    env.setSettings({ userDataPath: '/profile-2' })
    collapsedGroups = []
    env.emit('workspace.changed')
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(seenPaths.length, callsBeforeSwitch)
    assert.deepEqual(collapsedGroups, [])

    // Manual sweep fetches fresh environments + setups for profile-2 with ORCA_USER_DATA_PATH=/profile-2.
    await env.runCommand('auto-collapse.collapse-checked')
    assert.deepEqual(collapsedGroups, ['project:github:o/p2'])
    assert.ok(seenPaths.slice(callsBeforeSwitch).every((s) => s.userDataPath === '/profile-2'))
    assert.ok(seenPaths.slice(callsBeforeSwitch).some((s) => s.cmd === 'environment'))
    assert.ok(seenPaths.slice(callsBeforeSwitch).some((s) => s.cmd === 'project'))
  } finally {
    deactivate()
  }
})
