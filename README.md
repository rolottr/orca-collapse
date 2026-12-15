# Auto Collapse: an Orca plugin

![Animated example sidebar with five made-up projects. Projects you have checked collapse; an agent that finishes keeps its project open with a bell; when you switch workspace, the project you left collapses; when an agent asks for input, its project opens again](.github/assets/showcase.webp)

This plugin keeps Orca's sidebar short. When you have checked a project, it collapses that
project's section. A project counts as checked when none of its workspaces is unread, no agent in
it is working or waiting for you, and it is not the workspace you are in. When a collapsed project
gets something new, such as an unread result or an agent asking for input, the plugin opens it
again.

## What it does

The plugin looks at each project section in the sidebar and gives it one of three states, taking
the most urgent of its workspaces:

| State | When | What the plugin does |
| --- | --- | --- |
| **Needs you** | A workspace is unread (the bell), or an agent is `blocked` or `waiting` | Opens the section if it is collapsed |
| **Busy** | You are in one of its workspaces, or an agent is `working` | Leaves it alone |
| **Checked** | Everything else: agents are `done` and you have read them | Collapses the section |

The plugin acts only when a section **changes** state. If you open a checked project by hand, it
stays open until something in it changes and it becomes checked again. To tidy everything at once,
run **Auto Collapse: Collapse all checked projects now** from the command palette.

The plugin runs only when the sidebar is grouped by project. Visible folder and repository workspaces
also count toward their Project Group and its known parent groups. A group collapses when all its
visible children become checked. Your active workspace keeps an open group open. A working agent does the same
when **Keep projects with a working agent open** is on. When a child starts needing you,
**Expand projects that need you** reopens its collapsed group and known ancestors if enabled.

## How it works

The plugin host API has no call for the sidebar. The plugin's worker therefore talks to Orca's
local runtime socket the way the `orca` CLI does. It reads the socket and token from
`orca-runtime.json` in Orca's data folder.

- `worktree.ps` gives each workspace's `unread`, `isActive` and agent states.
- `projectHostSetup.list` maps each repo to its sidebar section key, `project:<projectId>`.
- `repo.list` gives each local repo's group membership, and `projectGroup.list` gives the parent
  links. Folder workspaces use the shared sidebar key `project-group:<groupId>` across hosts.
- `ui.get` / `ui.set` read and write `collapsedGroups`, the list Orca saves when you collapse a
  section. Main sends every UI change to the window as `ui:stateChanged`, and the window applies it
  live. A paired phone's sidebar changes reach the desktop through this same path.

The worker runs on the `workspace.changed` event (you switched workspace) and the
`agent.status.changed` event (an agent started, finished or asked for input). It runs once about
0.6 s after the event and again about 2.5 s after it, so the unread flag has time to settle. The
plugin remembers each section's last state in its own storage, because Orca stops idle workers.

If you have paired servers, the worker also polls their workspaces sequentially every 2 minutes via
the `orca` CLI. It reads activity with `worktree ps` and group membership with `repo list` for each
paired environment. It caches the results of `environment list` and `project setups` for 10 minutes
and forwards the **Orca data folder** setting as `ORCA_USER_DATA_PATH` when set.
Paired-server polling runs independently from local event handling, so a slow or offline server
never blocks local sidebar updates. Each paired server's own workspaces
are merged under `runtime:<envId>`, while any SSH target hosts on that server keep their own host
ids. Local events use only the local runtime socket without spawning CLI processes.

The paired CLI cannot list remote groups, so parent links known only to a paired server may be
unavailable. In the all-host view, the plugin may defer collapsing idle groups if it cannot tell
which group contains an active child.

## Install

This plugin needs Orca **1.4.246 or later**. That is the first release with plugin settings and
the `workspace.changed` event, and the manifest says `>=1.4.246`. Orca 1.4.245 and older refuse it
with "requires Orca >=1.4.246". The plugin uses no hooks or status bar items, so it does not need
1.4.248.

First, turn on plugins: Settings → Plugins → **Turn on plugins**.

- **From the plugin directory:** search for "Auto Collapse" in Settings → Plugins. It installs as
  `rolottr.auto-collapse`.
- **From a Git URL:** Settings → Plugins → **Add plugin → From a Git URL…** →
  `https://github.com/rolottr/orca-collapse`.
- **For development:** Settings → Plugins → **⋯ → Development folders…** → add your clone. Or run
  `orca plugin dev load <dir>`. The plugin loads as `local.auto-collapse` and reloads on every
  save.

Review the plugin and enable it. It runs as a `trusted-worker`, which it needs in order to open
the runtime socket. It asks for these capabilities:

- `workspace:read` and `agent:read`, to receive the two events.
- `storage:own`, to remember section states.
- `settings:own`, to read its settings.

To see what the plugin collapsed and opened, run `orca plugin logs rolottr.auto-collapse` (or
`local.auto-collapse` for a development folder).

The plugin reads Orca's state locally and, if you have paired servers, through Orca's CLI.
It collects no telemetry.

## Settings (Settings → Plugins → Auto Collapse)

| Setting | Default | Meaning |
| --- | --- | --- |
| Auto collapse | On | `Off` turns the plugin off without uninstalling it. |
| Expand projects that need you | On | Opens a collapsed project when it gets an unread workspace or an agent waits for input. |
| Keep projects with a working agent open | On | If you turn this off, projects with running agents collapse too. They open again when the agents finish. |
| Projects never to collapse | empty | Project ids such as `github:owner/repo`, separated by commas or new lines. |
| Orca data folder | empty | Set this only if you run Orca with `ORCA_USER_DATA_PATH`. |

## Development

```sh
node --test          # planning logic, paired-server polling, and worker lifecycle
orca plugin validate .
```
