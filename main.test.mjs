import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSectionKeyByRepo,
  classifySections,
  classifyWorkspace,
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
    states: { 'project:github:o/a': 'clean', 'project:github:o/b::setup:b1': 'clean' },
    previous: {},
    collapsed: new Set(),
    excluded: new Set(['github:o/a', 'github:o/b']),
    autoExpand: true
  })
  assert.deepEqual(plan.collapse, [])
})
