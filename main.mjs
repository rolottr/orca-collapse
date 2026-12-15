// Auto Collapse: collapses sidebar project sections you have already checked, and opens them again
// when something in them needs you.
//
// The plugin host API has no sidebar call, so this worker talks to Orca's local runtime socket, as
// the `orca` CLI does: `worktree.ps` for unread and agent state, `projectHostSetup.list` for section
// keys, and `ui.get` / `ui.set` for `collapsedGroups`. Main forwards each `ui.set` to the window,
// which re-applies it live. A paired phone's sidebar changes reach the desktop through the same path.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const STATE_KEY = 'sectionStates'
const RPC_TIMEOUT_MS = 10_000
const CLI_TIMEOUT_MS = 15_000
const REMOTE_POLL_MS = 120_000
const SETUPS_CACHE_MS = 600_000
// Focus and unread settle a moment after the event that announces them.
const DEBOUNCE_MS = 600
const FOLLOW_UP_MS = 2_500

const ATTENTION_AGENT_STATES = new Set(['blocked', 'waiting'])
const RANK = { clean: 0, busy: 1, attention: 2 }
const FOLDER_WORKSPACE_PREFIX = 'folder-workspace:'

// ---------------------------------------------------------------------------------------------
// Paired servers (via Orca CLI — sequential & cached to avoid spawning parallel CLI processes)

export function orcaCliCandidates(
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  resourcesPath = process.resourcesPath ?? ''
) {
  const custom = env?.ORCA_CLI_COMMAND?.trim()
  const list = custom ? [custom] : []
  if (platform === 'linux') {
    // Never fall back to bare `orca` on Linux — that is the GNOME screen reader.
    list.push(
      path.posix.join(home, '.config', 'orca', 'linux-orca-cli-shim', 'orca'),
      path.posix.join(home, '.local', 'bin', 'orca-ide'),
      'orca-ide'
    )
  } else if (platform === 'win32') {
    if (resourcesPath) list.push(path.win32.join(resourcesPath, 'bin', 'orca.exe'))
    list.push(
      path.win32.join(home, 'AppData', 'Local', 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
      'orca.exe',
      'orca'
    )
  } else {
    if (resourcesPath) list.push(path.posix.join(resourcesPath, 'bin', 'orca'))
    list.push('/Applications/Orca.app/Contents/Resources/bin/orca', 'orca')
  }
  return [...new Set(list)]
}

export function cliEnv(
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  userDataPath = ''
) {
  const customDataPath = userDataPath?.trim() || ''
  if (platform !== 'win32') {
    return customDataPath ? { ...env, ORCA_USER_DATA_PATH: customDataPath } : env
  }
  return {
    ...env,
    ...(customDataPath ? { ORCA_USER_DATA_PATH: customDataPath } : {}),
    APPDATA: env?.APPDATA || path.win32.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: env?.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local')
  }
}

export function runOrcaCli(
  args,
  {
    userDataPath = '',
    platform = process.platform,
    home = os.homedir(),
    baseEnv = process.env,
    candidates = orcaCliCandidates(platform, home, baseEnv),
    execFileFn = execFile,
    timeoutMs = CLI_TIMEOUT_MS
  } = {}
) {
  const env = cliEnv(platform, home, baseEnv, userDataPath)
  return new Promise((resolve, reject) => {
    if (!candidates.length) return reject(new Error('no orca cli candidate available'))
    const go = (idx) =>
      execFileFn(
        candidates[idx],
        [...args, '--json'],
        { timeout: timeoutMs, maxBuffer: 16e6, env },
        (err, out) => {
          if (err && idx + 1 < candidates.length && (err.code === 'ENOENT' || err.code === 'EACCES')) {
            return go(idx + 1)
          }
          if (err) return reject(err)
          try {
            const parsed = JSON.parse(out)
            if (parsed?.ok === false) return reject(new Error(parsed.error?.message ?? 'orca cli failed'))
            resolve(parsed?.result ?? {})
          } catch (parseErr) {
            reject(parseErr)
          }
        }
      )
    go(0)
  })
}

function normalizeRemoteHostId(hostId, runtimeHostId) {
  const trimmed = typeof hostId === 'string' ? hostId.trim() : ''
  return !trimmed || trimmed === 'local' ? runtimeHostId : trimmed
}

function normalizeRemoteExecutionHostId(executionHostId, normalizedHostId, runtimeHostId) {
  const trimmed = typeof executionHostId === 'string' ? executionHostId.trim() : ''
  if (trimmed === 'local') return runtimeHostId
  if (!trimmed) return normalizedHostId
  return trimmed
}

// Repo IDs belong to one runtime. Resolve membership before combining the snapshots.
function withGroupMembership(worktrees, repos) {
  const memberships = new Map((repos ?? []).map(repo => [repo.id, repo.projectGroupId ?? null]))
  return (worktrees ?? []).map(w => ({ ...w, projectGroupId: memberships.get(w.repoId) }))
}

export function mergePairedServerData(localWorktrees, localSetups, remoteBundles, localRepos) {
  const worktrees = withGroupMembership(localWorktrees, localRepos)
  const setups = [...(localSetups ?? [])]
  for (const bundle of remoteBundles ?? []) {
    const runtimeHostId = `runtime:${bundle.envId}`
    for (const s of bundle.setups ?? []) {
      const hostId = normalizeRemoteHostId(s.hostId, runtimeHostId)
      const executionHostId = normalizeRemoteExecutionHostId(s.executionHostId, hostId, runtimeHostId)
      setups.push({ ...s, hostId, executionHostId })
    }
    for (const w of withGroupMembership(bundle.worktrees, bundle.repos)) {
      worktrees.push({
        ...w,
        staleGroupActivity: bundle.staleWorktrees,
        hostId: normalizeRemoteHostId(w.hostId, runtimeHostId)
      })
    }
  }
  return { worktrees, setups }
}

/**
 * Fetch paired-server worktrees sequentially (concurrency = 1, never spawning parallel CLI processes).
 * Environments and project setups are cached for SETUPS_CACHE_MS because they rarely change.
 */
export function createPairedServerFetcher({
  runCli = runOrcaCli,
  now = () => Date.now(),
  log = () => {}
} = {}) {
  let cachedEnvs = null
  let cachedEnvsAt = 0
  let lastUserDataPath = null
  let generation = 0
  const cachedByEnv = new Map()

  function reset() {
    generation++
    cachedEnvs = null
    cachedEnvsAt = 0
    lastUserDataPath = null
    cachedByEnv.clear()
  }

  async function fetchPairedServers({ forceMetadata = false, userDataPath = '' } = {}) {
    const normalizedUserDataPath = userDataPath?.trim() || ''
    if (lastUserDataPath !== null && lastUserDataPath !== normalizedUserDataPath) {
      reset()
    }
    lastUserDataPath = normalizedUserDataPath
    const gen = generation

    const cliOpts = { userDataPath: normalizedUserDataPath }
    const ts = now()
    let incompleteDiscovery = false
    if (forceMetadata || !cachedEnvs || ts - cachedEnvsAt >= SETUPS_CACHE_MS) {
      try {
        const res = await runCli(['environment', 'list'], cliOpts)
        if (gen !== generation) return { bundles: [], discoveryFailed: true, incompleteEnvIds: [] }
        if (!Array.isArray(res?.environments)) throw new Error('missing environments')
        cachedEnvs = res.environments
        cachedEnvsAt = ts
        const activeIds = new Set(cachedEnvs.map((e) => e?.id).filter(Boolean))
        for (const id of cachedByEnv.keys()) {
          if (!activeIds.has(id)) cachedByEnv.delete(id)
        }
      } catch (error) {
        log(`paired-server environment list failed: ${error?.message ?? error}`)
        if (gen !== generation || !cachedEnvs) {
          return { bundles: [], discoveryFailed: true, incompleteEnvIds: [] }
        }
        incompleteDiscovery = true
        cachedEnvsAt = -Infinity
      }
    }

    const bundles = []
    const incompleteEnvIds = []
    for (const env of cachedEnvs) {
      if (!env?.id) continue
      const prev = cachedByEnv.get(env.id)

      let worktrees
      let worktreesOk = false
      let truncated = false
      let omittedHosts = []
      try {
        const psRes = await runCli(['worktree', 'ps', '--limit', '300', '--environment', env.id], cliOpts)
        if (gen !== generation) return { bundles: [], discoveryFailed: true, incompleteEnvIds: [] }
        if (!Array.isArray(psRes?.worktrees)) throw new Error('missing worktrees')
        worktrees = psRes.worktrees
        truncated = psRes.truncated === true
        omittedHosts = (psRes.hostScope?.omittedHostIds ?? [])
          .filter(host => !host.startsWith('runtime:'))
          .map(host => normalizeRemoteHostId(host, `runtime:${env.id}`))
        worktreesOk = true
      } catch (error) {
        log(`paired-server worktree ps failed (${env.id}): ${error?.message ?? error}`)
        if (gen !== generation) return { bundles: [], discoveryFailed: true, incompleteEnvIds: [] }
        if (prev?.hasWorktrees) {
          worktrees = prev.worktrees
        } else {
          incompleteEnvIds.push(env.id)
          bundles.push({ envId: env.id, worktrees: [], setups: prev?.setups ?? [], staleWorktrees: true })
          continue
        }
      }

      let setups = prev?.setups ?? []
      let setupsAt = prev?.setupsAt ?? 0
      let hasSetups = Boolean(prev?.hasSetups)
      const shouldFetchSetups = forceMetadata || !hasSetups || ts - setupsAt >= SETUPS_CACHE_MS
      if (worktreesOk && shouldFetchSetups) {
        try {
          const setupRes = await runCli(['project', 'setups', '--environment', env.id], cliOpts)
          if (gen !== generation) return { bundles: [], discoveryFailed: true, incompleteEnvIds: [] }
          const rawSetups = setupRes?.setups ?? setupRes?.projectHostSetups
          setups = Array.isArray(rawSetups) ? rawSetups : []
          setupsAt = ts
          hasSetups = true
        } catch (error) {
          log(`paired-server project setups failed (${env.id}): ${error?.message ?? error}`)
          if (gen !== generation) return { bundles: [], discoveryFailed: true, incompleteEnvIds: [] }
          // Keep fresh worktrees paired with prev?.setups ?? [] and do not advance setupsAt.
        }
      }

      if (!hasSetups) {
        incompleteEnvIds.push(env.id)
      }
      let repos
      if (worktreesOk && worktrees.length) {
        try {
          const result = await runCli(['repo', 'list', '--environment', env.id], cliOpts)
          if (Array.isArray(result?.repos)) repos = result.repos
        } catch (error) {
          log(`paired-server repo list failed (${env.id}): ${error?.message ?? error}`)
        }
        if (gen !== generation) return { bundles: [], discoveryFailed: true, incompleteEnvIds: [] }
      }
      cachedByEnv.set(env.id, { worktrees, setups, setupsAt, hasWorktrees: true, hasSetups })
      bundles.push({ envId: env.id, worktrees, setups, repos, truncated, omittedHosts, staleWorktrees: !worktreesOk })
    }
    return { bundles, discoveryFailed: false, incompleteDiscovery, incompleteEnvIds }
  }

  fetchPairedServers.reset = reset
  return fetchPairedServers
}

// ---------------------------------------------------------------------------------------------
// Pure planning (exported for tests)

export function parseList(value) {
  if (typeof value !== 'string') return new Set()
  return new Set(
    value
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  )
}

function executionSurface(setup) {
  const connectionId = setup.connectionId?.trim()
  if (connectionId) return `ssh:${encodeURIComponent(connectionId)}`
  return setup.executionHostId?.trim() || setup.hostId
}

function pathSurface(setup) {
  const p = setup.path ?? ''
  const wsl = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)/i.exec(p)
  if (wsl) return `wsl:${wsl[1].toLowerCase()}`
  if (/^[a-z]:[\\/]/i.test(p)) return 'windows-host'
  return 'default'
}

function isDistinctUserCheckout(setup) {
  return setup.setupMethod !== 'provisioned' && setup.kind !== 'folder'
}

/** repoId → sidebar section key, as Orca's `getProjectGroupingForRepo` derives it. */
export function buildSectionKeyByRepo(setups) {
  const checkoutsBySurface = new Map()
  for (const setup of setups) {
    if (!isDistinctUserCheckout(setup)) continue
    const surface = `${setup.projectId}::${setup.hostId}::${executionSurface(setup)}::${pathSurface(setup)}`
    const checkout = (setup.path ?? '').trim() || setup.repoId || setup.id
    if (!checkoutsBySurface.has(surface)) checkoutsBySurface.set(surface, new Set())
    checkoutsBySurface.get(surface).add(checkout)
  }
  const keys = new Map()
  for (const setup of setups) {
    const surface = `${setup.projectId}::${setup.hostId}::${executionSurface(setup)}::${pathSurface(setup)}`
    const scoped = isDistinctUserCheckout(setup) && (checkoutsBySurface.get(surface)?.size ?? 0) > 1
    keys.set(
      setup.repoId,
      scoped ? `project:${setup.projectId}::setup:${setup.repoId}` : `project:${setup.projectId}`
    )
  }
  return keys
}

/** clean: nothing to look at. busy: you are in it, or an agent is working. attention: unread or waiting on you. */
export function classifyWorkspace(worktree, { keepWorkingOpen }) {
  const agents = Array.isArray(worktree.agents) ? worktree.agents : []
  if (worktree.unread === true) return 'attention'
  if (agents.some((a) => ATTENTION_AGENT_STATES.has(a?.state))) return 'attention'
  if (worktree.isActive === true) return 'busy'
  if (keepWorkingOpen && agents.some((a) => a?.state === 'working')) return 'busy'
  return 'clean'
}

function visibleHostIds(ui) {
  const scope = ui.workspaceHostScope ?? 'all'
  return ui.visibleWorkspaceHostIds ?? (scope === 'all' ? null : [scope])
}

function groupActivityIncomplete(localPs, remote, ui) {
  const visible = visibleHostIds(ui)
  // SSH hosts may belong to either runtime. A paired snapshot never contains the desktop's local host.
  const localVisible = !visible || visible.some(host => !host.startsWith('runtime:'))
  if (localPs.truncated && localVisible) return true
  const remoteVisible = !visible || visible.some(host => host !== 'local')
  if ((remote.discoveryFailed || remote.incompleteDiscovery) && remoteVisible) return true
  const isVisible = host => !visible || visible.includes(host)
  const pairedHosts = new Set(remote.bundles.map(bundle => `runtime:${bundle.envId}`))
  if (localPs.hostScope?.omittedHostIds?.some(host => isVisible(host) && !pairedHosts.has(host))) return true
  return remote.bundles.some(bundle => {
    if (bundle.omittedHosts?.some(isVisible)) return true
    if (!bundle.truncated && !bundle.staleWorktrees) return false
    return !visible || visible.some(host =>
      host === `runtime:${bundle.envId}` || (host !== 'local' && !host.startsWith('runtime:'))
    )
  })
}

function recordState(states, key, state) {
  if (!(key in states) || RANK[state] > RANK[states[key]]) states[key] = state
}

function isExcluded(key, excluded) {
  const projectId = key.startsWith('project:') ? key.slice('project:'.length).split(/:host:|::/)[0] : null
  return excluded.has(key) || (projectId && excluded.has(projectId))
}

/** Section key → its most urgent workspace state. */
export function classifySections({
  worktrees, setups, groups = [], ui, keepWorkingOpen, completeGroupCatalog = false,
  incompleteActivity = false, previous = {}, excluded = new Set()
}) {
  const keyByRepo = buildSectionKeyByRepo(setups)
  const parents = new Map(groups.map(group => [group.id, group.parentGroupId ?? null]))
  const referencedGroups = new Set([...parents.values(), ...worktrees.map(worktree => worktree.projectGroupId)])
  const visible = visibleHostIds(ui)
  const hostScoped = ui.workspaceHostScope !== 'all' || ui.visibleWorkspaceHostIds != null
  const states = {}
  let uncertain = incompleteActivity
  let missingMembership = false
  for (const worktree of worktrees) {
    if (worktree.isArchived) continue
    const { repoId } = worktree
    const host = worktree.hostId ?? 'local'
    let state = classifyWorkspace(worktree, { keepWorkingOpen })
    let group = typeof repoId === 'string' && repoId.startsWith(FOLDER_WORKSPACE_PREFIX)
      ? repoId.slice(FOLDER_WORKSPACE_PREFIX.length) : null
    // Orca renders no header or ancestor path for a folder absent from the complete sidebar catalog.
    if (group && completeGroupCatalog && !incompleteActivity && !parents.has(group) && !referencedGroups.has(group)) {
      const key = `project-group:${group}`
      if (key in previous) states[key] = 'unknown'
      continue
    }
    if (!group) {
      const base = keyByRepo.get(repoId) ?? `repo:${repoId}`
      const key = hostScoped && host !== 'local' ? `${base}:host:${host}` : base
      recordState(states, key, state)
      if (state === 'clean' && isExcluded(key, excluded)) state = 'busy'
      group = worktree.projectGroupId
    }
    if ((visible && !visible.includes(host)) || worktree.staleGroupActivity) continue
    const seen = new Set()
    while (group && !seen.has(group)) {
      seen.add(group)
      const key = `project-group:${group}`
      if (state === 'clean' && excluded.has(key)) state = 'busy'
      recordState(states, key, state)
      group = parents.get(group)
    }
    // Missing repo or ancestor lookup. A known ungrouped repo or root ends at null.
    if (group === undefined) {
      missingMembership = true
      if (state !== 'clean') uncertain = true
    }
  }
  if (uncertain || missingMembership) {
    // An unobserved child could belong to any clean group. Known activity can still open its ancestors.
    for (const key of new Set([...Object.keys(previous), ...Object.keys(states)])) {
      if (key.startsWith('project-group:') && (!states[key] || (uncertain && states[key] === 'clean'))) {
        states[key] = 'unknown'
      }
    }
  }
  return states
}

/**
 * What to change. A section collapses when it *becomes* clean and opens when it *becomes* urgent,
 * so a section you open by hand stays open until its state changes again. `sweep` collapses every
 * clean section regardless.
 */
export function planCollapse({ states, previous, collapsed, excluded, autoExpand, sweep = false }) {
  const collapse = []
  const expand = []
  for (const [key, state] of Object.entries(states)) {
    if (isExcluded(key, excluded)) continue
    const was = previous[key]
    if (state === 'clean' && !collapsed.has(key) && (sweep || was !== 'clean')) collapse.push(key)
    if (state === 'attention' && autoExpand && collapsed.has(key) && was !== 'attention') expand.push(key)
  }
  return { collapse, expand }
}

/**
 * Keep persisted section states for remote scopes whose fetch failed before an in-memory snapshot
 * existed, so manually-opened remote sections do not spuriously collapse on reconnect.
 */
export function mergePersistedStates(
  states,
  previous,
  { remoteIncomplete = false, incompleteEnvIds = [] } = {}
) {
  const next = { ...states }
  for (const [key, state] of Object.entries(next)) {
    if (state !== 'unknown') continue
    if (previous?.[key]) next[key] = previous[key]
    else delete next[key]
  }
  const incompleteSet = new Set(incompleteEnvIds)
  if (!remoteIncomplete && incompleteSet.size === 0) return next
  const runtimeMarker = ':host:runtime:'
  for (const [key, value] of Object.entries(previous ?? {})) {
    if (key in next) continue
    if (!remoteIncomplete) {
      const runtimeIdx = key.lastIndexOf(runtimeMarker)
      if (runtimeIdx !== -1) {
        const envId = key.slice(runtimeIdx + runtimeMarker.length)
        if (!incompleteSet.has(envId)) continue
      }
    }
    next[key] = value
  }
  return next
}

// ---------------------------------------------------------------------------------------------
// Runtime socket (newline-delimited JSON, as src/cli/runtime/transport.ts speaks it)

export function defaultUserDataPath(platform = process.platform, home = os.homedir()) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'orca')
  if (platform === 'win32') return path.join(home, 'AppData', 'Roaming', 'orca')
  return path.join(home, '.config', 'orca')
}

let rpcSeq = 0

function rpc(userDataPath, method, params) {
  // Re-read each time: a restarted Orca has a new socket and token.
  const metadata = JSON.parse(fs.readFileSync(path.join(userDataPath, 'orca-runtime.json'), 'utf8'))
  const transport = metadata?.transports?.find((t) => t.kind === 'unix' || t.kind === 'named-pipe')
  if (!transport || !metadata.authToken) throw new Error('Orca runtime metadata has no local socket')
  const id = `auto-collapse-${process.pid}-${++rpcSeq}`
  return new Promise((resolve, reject) => {
    const socket = net.connect(transport.endpoint)
    let buffer = ''
    const done = (error, value) => {
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => done(new Error(`${method} timed out`)), RPC_TIMEOUT_MS)
    socket.setEncoding('utf8')
    socket.on('error', (error) => done(error))
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ id, authToken: metadata.authToken, method, params })}\n`)
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      let newline
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        let frame
        try {
          frame = JSON.parse(line)
        } catch {
          return done(new Error(`${method}: invalid response frame`))
        }
        if (frame._keepalive || frame.id !== id) continue
        if (frame.ok === false) {
          const message = frame.error?.message ?? frame.error?.code ?? JSON.stringify(frame.error)
          return done(new Error(`${method}: ${message}`))
        }
        return done(null, frame.result)
      }
    })
  })
}

// ---------------------------------------------------------------------------------------------
// Worker

let stopWorker = null

export function deactivate() {
  stopWorker?.()
  stopWorker = null
}

export default function activate(
  orca,
  {
    rpcCall = rpc,
    runCli = runOrcaCli,
    createFetcher = createPairedServerFetcher,
    now = () => Date.now(),
    debounceMs = DEBOUNCE_MS,
    followUpMs = FOLLOW_UP_MS,
    remotePollMs = REMOTE_POLL_MS
  } = {}
) {
  deactivate()
  const fetchPairedServers = createFetcher({
    runCli,
    now,
    log: (message) => orca.log(message)
  })
  let activeRun = null
  let pendingRun = false
  let pendingSweep = false
  let activeRemoteRun = null
  let pendingRemote = null
  let debounce = null
  let followUp = null
  let pollTimer = null
  let stopped = false
  let lastConfiguredUserDataPath = null
  let cachedRemote = { bundles: [], discoveryFailed: true, incompleteEnvIds: [] }

  function syncUserDataPath(configuredUserDataPath) {
    if (lastConfiguredUserDataPath !== null && lastConfiguredUserDataPath !== configuredUserDataPath) {
      fetchPairedServers.reset?.()
      cachedRemote = { bundles: [], discoveryFailed: true, incompleteEnvIds: [] }
    }
    lastConfiguredUserDataPath = configuredUserDataPath
  }

  async function readSettings() {
    try {
      if (orca.settings?.get) return (await orca.settings.get()) ?? {}
      return (await orca.host.call('settings.get', {}))?.settings ?? {}
    } catch (error) {
      orca.log(`settings.get failed, using defaults: ${error?.message ?? error}`)
      return {}
    }
  }

  async function reconcile({ sweep = false } = {}) {
    if (stopped) return
    const settings = await readSettings()
    if (stopped || settings.mode === 'off') return
    const configuredUserDataPath = settings.userDataPath?.trim() || ''
    syncUserDataPath(configuredUserDataPath)
    const userDataPath = configuredUserDataPath || defaultUserDataPath()
    const call = (method, params) => rpcCall(userDataPath, method, params)

    const { ui } = await call('ui.get')
    // Only project sections are ours; other groupings use other keys.
    if (stopped || ui?.groupBy !== 'repo') return

    const [localPs, { setups: localSetups }, repoList, groupList] = await Promise.all([
      call('worktree.ps'),
      call('projectHostSetup.list'),
      call('repo.list').catch(() => null),
      call('projectGroup.list').catch(() => null)
    ])
    if (stopped) return
    if (!Array.isArray(localPs?.worktrees)) throw new Error('worktree.ps missing worktrees')
    const previous = (await orca.storage.get(STATE_KEY)) ?? {}
    if (stopped) return
    const excluded = parseList(settings.excludedProjects)
    const remote = cachedRemote
    const { worktrees, setups } = mergePairedServerData(
      localPs.worktrees, localSetups, remote.bundles, Array.isArray(repoList?.repos) ? repoList.repos : []
    )
    // The paired CLI does not expose group catalogs. A paired view can have additional parent links.
    const localCatalogCoversView = remote.bundles.length === 0 || visibleHostIds(ui)?.every(host => host === 'local')
    const states = classifySections({
      worktrees,
      setups,
      groups: Array.isArray(groupList?.groups) ? groupList.groups : [],
      completeGroupCatalog: localCatalogCoversView && Array.isArray(groupList?.groups) && !groupList.truncated &&
        Array.isArray(repoList?.repos) && !repoList.truncated,
      incompleteActivity: groupActivityIncomplete(localPs, remote, ui),
      previous,
      excluded,
      ui,
      keepWorkingOpen: settings.keepWorkingOpen !== false
    })
    const plan = planCollapse({
      states,
      previous,
      collapsed: new Set(ui.collapsedGroups ?? []),
      excluded,
      autoExpand: settings.autoExpand !== false,
      sweep
    })

    if (plan.collapse.length > 0 || plan.expand.length > 0) {
      // Apply the diff to a fresh read so a toggle you made meanwhile is kept.
      const { ui: freshUi } = await call('ui.get')
      if (stopped || freshUi?.groupBy !== 'repo') return
      if (remote !== cachedRemote || JSON.stringify(visibleHostIds(ui)) !== JSON.stringify(visibleHostIds(freshUi))) {
        pendingRun = true
        pendingSweep ||= sweep
        return
      }
      const fresh = new Set(freshUi.collapsedGroups ?? [])
      for (const key of plan.collapse) fresh.add(key)
      for (const key of plan.expand) fresh.delete(key)
      await call('ui.set', { collapsedGroups: [...fresh] })
      if (plan.collapse.length) orca.log(`collapsed ${plan.collapse.join(', ')}`)
      if (plan.expand.length) orca.log(`expanded ${plan.expand.join(', ')}`)
    }
    if (stopped) return
    const nextStored = mergePersistedStates(states, previous, {
      remoteIncomplete: remote.discoveryFailed,
      incompleteEnvIds: remote.incompleteEnvIds
    })
    await orca.storage.set(STATE_KEY, nextStored)
  }

  function enqueue({ sweep = false } = {}) {
    if (stopped) return Promise.resolve()
    if (activeRun) {
      pendingRun = true
      pendingSweep = pendingSweep || Boolean(sweep)
      return activeRun
    }
    const runLoop = async (initialSweep) => {
      let currentSweep = Boolean(initialSweep)
      let hasWork = true
      while (hasWork && !stopped) {
        try {
          await reconcile({ sweep: currentSweep })
        } catch (error) {
          orca.log(`reconcile failed: ${error?.message ?? error}`)
        }
        hasWork = pendingRun
        currentSweep = pendingSweep
        pendingRun = false
        pendingSweep = false
      }
    }
    activeRun = runLoop(sweep).finally(() => {
      activeRun = null
    })
    return activeRun
  }

  async function refreshRemoteOnce({ forceMetadata = false, reconcileAfter = true } = {}) {
    if (stopped) return
    const settings = await readSettings()
    if (stopped || settings.mode === 'off') return
    const configuredUserDataPath = settings.userDataPath?.trim() || ''
    syncUserDataPath(configuredUserDataPath)
    const userDataPath = configuredUserDataPath || defaultUserDataPath()

    const { ui } = await rpcCall(userDataPath, 'ui.get')
    if (stopped || ui?.groupBy !== 'repo') return

    const result = await fetchPairedServers({
      forceMetadata,
      userDataPath: configuredUserDataPath
    })
    if (stopped) return
    // Discard stale results if settings.userDataPath changed while the CLI poll was in flight.
    if (lastConfiguredUserDataPath !== configuredUserDataPath) return
    cachedRemote = result
    if (reconcileAfter) {
      await enqueue({ sweep: false })
    }
  }

  function enqueueRemoteRefresh({ forceMetadata = false, reconcileAfter = true } = {}) {
    if (stopped) return Promise.resolve()
    if (activeRemoteRun) {
      pendingRemote = {
        forceMetadata: Boolean(pendingRemote?.forceMetadata || forceMetadata),
        reconcileAfter: Boolean(pendingRemote?.reconcileAfter || reconcileAfter)
      }
      return activeRemoteRun
    }
    const runLoop = async (opts) => {
      let current = opts
      while (current && !stopped) {
        try {
          await refreshRemoteOnce(current)
        } catch (error) {
          orca.log(`remote refresh failed: ${error?.message ?? error}`)
        }
        current = pendingRemote
        pendingRemote = null
      }
    }
    activeRemoteRun = runLoop({ forceMetadata, reconcileAfter }).finally(() => {
      activeRemoteRun = null
    })
    return activeRemoteRun
  }

  async function sweepNow() {
    if (stopped) return
    await enqueueRemoteRefresh({ forceMetadata: true, reconcileAfter: false })
    if (stopped) return
    await enqueue({ sweep: true })
  }

  function schedule() {
    if (stopped) return
    clearTimeout(debounce)
    clearTimeout(followUp)
    debounce = setTimeout(() => enqueue({ sweep: false }), debounceMs)
    // A second look catches unread flags that clear after the focus event (local socket only).
    followUp = setTimeout(() => enqueue({ sweep: false }), followUpMs)
  }

  const unsubWorkspace = orca.events.on('workspace.changed', schedule)
  const unsubAgent = orca.events.on('agent.status.changed', schedule)
  const unsubCommand = orca.commands.register('auto-collapse.collapse-checked', () => sweepNow())
  // Initial remote refresh + reconcile, then gentle paired-server polling (sequential CLI, decoupled from local events).
  enqueueRemoteRefresh({ forceMetadata: false, reconcileAfter: true })
  pollTimer = setInterval(() => {
    enqueueRemoteRefresh({ forceMetadata: false, reconcileAfter: true })
  }, remotePollMs)
  pollTimer.unref?.()

  const dispose = (handle) => {
    if (typeof handle === 'function') handle()
    else if (typeof handle?.dispose === 'function') handle.dispose()
  }

  stopWorker = () => {
    stopped = true
    clearTimeout(debounce)
    clearTimeout(followUp)
    clearInterval(pollTimer)
    debounce = null
    followUp = null
    pollTimer = null
    pendingRun = false
    pendingSweep = false
    pendingRemote = null
    fetchPairedServers.reset?.()
    dispose(unsubWorkspace)
    dispose(unsubAgent)
    dispose(unsubCommand)
  }
}
