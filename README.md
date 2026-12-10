# tk

A task tracker for coding agents, with a live terminal viewer for the person watching them.

Agents log long work step by step with a small CLI. You keep `tk ui` open on a side monitor and see what each agent is doing, what is left, and what needs you.

![tk ui](docs/screenshot.png)

## How work is shaped

- **Task**: one thing you asked for, in your words. Agents never invent top-level tasks.
- **Work under a task**: what an agent or subagent takes on to deliver it (`--under <task-id>`), shown beneath it.
- **Group**: a theme several asks share, in plain words ("Quieter messages").
- **Steps**: the 3 to 6 milestones inside a task, in order. A step can need you (`you`), and the viewer shows it in pink.

tk refuses text that is too long to skim: titles and steps under 50 characters, descriptions under 160.

## Install

Needs Node 24 or newer (tk runs its TypeScript directly).

```sh
git clone https://github.com/theexperiencecompany/tk ~/Projects/tk
cd ~/Projects/tk && pnpm install
ln -sf ~/Projects/tk/bin/tk ~/.local/bin/tk
```

## Use

```sh
tk start signins "Stop app sign-outs" "Find why it signed out" "Renew before expiry" \
  -d "You asked why PostHog signed out; renew apps before they expire" -g "Quieter messages" -p p1
tk step signins 1 doing
tk step signins 1 done "token refresh never ran"
tk step signins 2 you "Approve the renewal schedule"
tk ui
```

`tk --help` lists every command. The harness, chat, workspace and branch are recorded automatically from the agent's environment.

## The viewer

- `↑↓` or `j`/`k` to move, or click and scroll with the mouse.
- `enter` folds an agent or group, or shows a task's details; `esc` toggles the details.
- `r` renames whatever is selected: a task, a group, or the agent.
- Drag the divider to resize the panels.

Agents are listed under their tab name in Conductor or OpenCode. Tasks with no update for 20 minutes, whose chat is not working, show as stuck.

## Agents driving the viewer

`tk mcp` is an MCP server (from `tui/agent`) that lets an agent read and drive a running `tk ui`:

```sh
claude mcp add --scope user tk -- tk mcp
```

## Storage

One JSON file per task in `~/.tk/tasks` (`TK_DIR` overrides it), written atomically under a per-task lock, so parallel agents never clobber each other.

Built on [tui](https://github.com/vercel-labs/tui). `pnpm screenshot` regenerates the image above from made-up tasks.
