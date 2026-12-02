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

function cliEnv(platform = process.platform, home = os.homedir(), env = process.env) {
  if (platform !== 'win32') return env
  return {
    ...env,
    APPDATA: env?.APPDATA || path.win32.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: env?.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local')
  }
}

function runOrcaCli(args) {
  const candidates = orcaCliCandidates()
  const env = cliEnv()
  return new Promise((resolve, reject) => {
    const go = (idx) =>
      execFile(
        candidates[idx],
        [...args, '--json'],
        { timeout: CLI_TIMEOUT_MS, maxBuffer: 16e6, env },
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

/** Merge paired-server worktrees and setups into the same shape as local runtime RPC results. */
export function mergePairedServerData(localWorktrees, localSetups, remoteBundles) {
  const worktrees = [...(localWorktrees ?? [])]
  const setups = [...(localSetups ?? [])]
  for (const bundle of remoteBundles ?? []) {
    const hostId = `runtime:${bundle.envId}`
    for (const s of bundle.setups ?? []) {
      setups.push({ ...s, hostId, executionHostId: hostId })
    }
    for (const w of bundle.worktrees ?? []) {
      worktrees.push({ ...w, hostId })
    }
  }
  return { worktrees, setups }
}

/**
 * Fetch paired-server worktrees sequentially (concurrency = 1, never spawning parallel CLI processes).
 * Environments and project setups are cached for SETUPS_CACHE_MS because they rarely change.
 */
export function createPairedServerFetcher({ runCli = runOrcaCli, now = () => Date.now() } = {}) {
  let cachedEnvs = null
  let cachedEnvsAt = 0
  const cachedByEnv = new Map()

  return async function fetchPairedServers({ forceMetadata = false } = {}) {
    const ts = now()
    if (forceMetadata || !cachedEnvs || ts - cachedEnvsAt >= SETUPS_CACHE_MS) {
      try {
        const res = await runCli(['environment', 'list'])
        cachedEnvs = Array.isArray(res?.environments) ? res.environments : []
        cachedEnvsAt = ts
      } catch {
        if (!cachedEnvs) return []
      }
    }
    const bundles = []
    for (const env of cachedEnvs) {
      if (!env?.id) continue
      const prev = cachedByEnv.get(env.id)
      try {
        const psRes = await runCli(['worktree', 'ps', '--limit', '300', '--environment', env.id])
        const worktrees = psRes?.worktrees ?? []
        let setups = prev?.setups ?? []
        let setupsAt = prev?.setupsAt ?? 0
        if (forceMetadata || !prev || ts - setupsAt >= SETUPS_CACHE_MS) {
          const setupRes = await runCli(['project', 'setups', '--environment', env.id])
          setups = setupRes?.setups ?? setupRes?.projectHostSetups ?? []
          setupsAt = ts
        }
        cachedByEnv.set(env.id, { worktrees, setups, setupsAt })
        bundles.push({ envId: env.id, worktrees, setups })
      } catch {
        // Keep the last snapshot across transient blips so sections don't re-collapse on reconnect.
        bundles.push({ envId: env.id, worktrees: prev?.worktrees ?? [], setups: prev?.setups ?? [] })
      }
    }
    return bundles
  }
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

/** Section key → its most urgent workspace state. */
export function classifySections({ worktrees, setups, ui, keepWorkingOpen }) {
  const keyByRepo = buildSectionKeyByRepo(setups)
  const hostScoped = ui.workspaceHostScope !== 'all' || (ui.visibleWorkspaceHostIds ?? null) !== null
  const states = {}
  for (const worktree of worktrees) {
    if (worktree.isArchived) continue
    let key = keyByRepo.get(worktree.repoId) ?? `repo:${worktree.repoId}`
    const hostId = worktree.hostId ?? 'local'
    if (hostScoped && hostId !== 'local') key = `${key}:host:${hostId}`
    const state = classifyWorkspace(worktree, { keepWorkingOpen })
    if (!(key in states) || RANK[state] > RANK[states[key]]) states[key] = state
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
    const projectId = key.startsWith('project:') ? key.slice('project:'.length).split(/:host:|::/)[0] : null
    if (excluded.has(key) || (projectId && excluded.has(projectId))) continue
    const was = previous[key]
    if (state === 'clean' && !collapsed.has(key) && (sweep || was !== 'clean')) collapse.push(key)
    if (state === 'attention' && autoExpand && collapsed.has(key) && was !== 'attention') expand.push(key)
  }
  return { collapse, expand }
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

export default function activate(orca) {
  deactivate()
  const fetchPairedServers = createPairedServerFetcher()
  let activeRun = null
  let pendingOptions = null
  let debounce = null
  let followUp = null
  let pollTimer = null
  let stopped = false
  let cachedRemoteBundles = []
  let lastRemoteFetchAt = 0

  async function readSettings() {
    try {
      if (orca.settings?.get) return (await orca.settings.get()) ?? {}
      return (await orca.host.call('settings.get', {}))?.settings ?? {}
    } catch (error) {
      orca.log(`settings.get failed, using defaults: ${error?.message ?? error}`)
      return {}
    }
  }

  async function reconcile({ sweep = false, refreshRemote = false } = {}) {
    if (stopped) return
    const settings = await readSettings()
    if (settings.mode === 'off') return
    const userDataPath = settings.userDataPath?.trim() || defaultUserDataPath()
    const call = (method, params) => rpc(userDataPath, method, params)

    const { ui } = await call('ui.get')
    // Only project sections are ours; other groupings use other keys.
    if (ui?.groupBy !== 'repo') return

    const now = Date.now()
    const shouldRefreshRemote = refreshRemote || sweep || now - lastRemoteFetchAt >= REMOTE_POLL_MS
    const [{ worktrees: localWorktrees }, { setups: localSetups }] = await Promise.all([
      call('worktree.ps'),
      call('projectHostSetup.list')
    ])
    if (shouldRefreshRemote) {
      cachedRemoteBundles = await fetchPairedServers({ forceMetadata: sweep })
      lastRemoteFetchAt = Date.now()
    }
    if (stopped) return
    const { worktrees, setups } = mergePairedServerData(localWorktrees, localSetups, cachedRemoteBundles)
    const states = classifySections({
      worktrees,
      setups,
      ui,
      keepWorkingOpen: settings.keepWorkingOpen !== false
    })
    const previous = (await orca.storage.get(STATE_KEY)) ?? {}
    const plan = planCollapse({
      states,
      previous,
      collapsed: new Set(ui.collapsedGroups ?? []),
      excluded: parseList(settings.excludedProjects),
      autoExpand: settings.autoExpand !== false,
      sweep
    })

    if (plan.collapse.length > 0 || plan.expand.length > 0) {
      // Apply the diff to a fresh read so a toggle you made meanwhile is kept.
      const fresh = new Set((await call('ui.get')).ui?.collapsedGroups ?? [])
      for (const key of plan.collapse) fresh.add(key)
      for (const key of plan.expand) fresh.delete(key)
      await call('ui.set', { collapsedGroups: [...fresh] })
      if (plan.collapse.length) orca.log(`collapsed ${plan.collapse.join(', ')}`)
      if (plan.expand.length) orca.log(`expanded ${plan.expand.join(', ')}`)
    }
    await orca.storage.set(STATE_KEY, states)
  }

  function enqueue(options = {}) {
    if (stopped) return Promise.resolve()
    if (activeRun) {
      pendingOptions = {
        sweep: Boolean(pendingOptions?.sweep || options.sweep),
        refreshRemote: Boolean(pendingOptions?.refreshRemote || options.refreshRemote)
      }
      return activeRun
    }
    const runLoop = async (opts) => {
      let current = opts
      while (current && !stopped) {
        try {
          await reconcile(current)
        } catch (error) {
          orca.log(`reconcile failed: ${error?.message ?? error}`)
        }
        current = pendingOptions
        pendingOptions = null
      }
    }
    activeRun = runLoop(options).finally(() => {
      activeRun = null
    })
    return activeRun
  }

  function schedule() {
    clearTimeout(debounce)
    clearTimeout(followUp)
    debounce = setTimeout(() => enqueue({ refreshRemote: false }), DEBOUNCE_MS)
    // A second look catches unread flags that clear after the focus event (local socket only).
    followUp = setTimeout(() => enqueue({ refreshRemote: false }), FOLLOW_UP_MS)
  }

  orca.events.on('workspace.changed', schedule)
  orca.events.on('agent.status.changed', schedule)
  orca.commands.register('auto-collapse.collapse-checked', () => enqueue({ sweep: true, refreshRemote: true }))
  // Initial reconcile + gentle paired-server poll (sequential CLI, never parallel fork-storm).
  enqueue({ refreshRemote: true })
  pollTimer = setInterval(() => enqueue({ refreshRemote: true }), REMOTE_POLL_MS)
  pollTimer.unref?.()

  stopWorker = () => {
    stopped = true
    clearTimeout(debounce)
    clearTimeout(followUp)
    clearInterval(pollTimer)
    debounce = null
    followUp = null
    pollTimer = null
    pendingOptions = null
  }
}
