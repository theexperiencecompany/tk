# tk

[![npm](https://img.shields.io/npm/v/@theexperiencecompany/tk?label=npm)](https://www.npmjs.com/package/@theexperiencecompany/tk)

A task tracker for coding agents, with a live terminal viewer for the person watching them.

Agents log long work step by step with a small CLI. You keep `tk ui` open on a side monitor and see what each agent is doing, what is left, and which steps are for humans.

![A tour of tk ui: moving through asks, folding a theme, a step finishing live, copying, renaming, and the By agent view](docs/demo.gif)

## How work is shaped

- **Task**: one thing you asked for, in your words. Agents never invent tasks of their own.
- **Steps**: the milestones that deliver it, in order. Any agent or subagent adds its part as steps (`tk add`), and each step shows who added it and when. A step a person does, not an agent (an approval, a login, a pick, a merge), is marked for humans (`tk human`, ◆ pink). It says who does it, not how urgent it is. Steps run to the outcome you get, not to "code written". Code work adds its PR steps once per PR: checks, PR open, CI green, then a human step to merge it. A PR that ships several asks gets its own "Ship" task.
- **Group**: a theme several asks share, in plain words ("Quieter messages").

tk refuses text that is too long to skim: titles and steps under 50 characters, descriptions under 160.

## Install

Needs Node 24 or newer.

```sh
npm install -g @theexperiencecompany/tk
```

Or run it without installing:

```sh
npx @theexperiencecompany/tk --help
```

To work on tk itself, run it from a checkout instead:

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
- The details panel scrolls with the wheel when the pointer is over it; its bar appears while you hover.
- `tab` switches between **By theme** (your asks under each group, with how far along each is) and **By agent** (each agent's work log: every step it took, under the ask it served).
- **All tasks** sits at the top of the list: select it to see every ask, under its theme, in the details panel.
- In the details panel, click an ask to fold or open its steps (done asks start folded); `o` folds or opens them all.
- `→` moves the keys into the details panel: `↑↓` go through asks and steps, `→`/`←` open and fold an ask (`←` on a step jumps to its ask), `enter` folds or copies, `x` ticks a step or marks a task or theme done (again reopens it), `d` deletes the step, task or theme you're on, `esc` or `←` goes back to the list. Themes in All tasks fold too.
- `x` on a group in the list marks all its asks done, or reopens them.
- `u` undoes deletes one at a time, newest first, however many you made.
- `enter` folds a heading, or shows a task's details; `esc` toggles the details.
- `r` renames whatever is selected: a task, a group, or the agent.
- On a task: `e` edits its description, `g` moves it to another group (empty takes it out), `p` cycles its priority, `x` marks it done or reopens it.
- `d` (or delete) deletes the selected task, or a group with all its tasks; `tk restore <id>` brings one back later.
- Click a task or a step (or press `c`) to copy `tk show <id> [<n>]`. Paste it to any agent: running it prints the task, the step, and the workspace, branch and folder its work lives in.
- Drag the divider to resize the panels.
- `q` or `Ctrl+C` quits.

Agents go by their tab name in Conductor or OpenCode until renamed. Tasks with no update for 20 minutes, whose chat is not working, show as stuck.

## Agents driving the viewer

`tk mcp` is an MCP server (from `tui/agent`) that lets an agent read and drive a running `tk ui`:

```sh
claude mcp add --scope user tk -- tk mcp
```

## Storage

One JSON file per task in `~/.tk/tasks` (`TK_DIR` overrides it), written atomically under a per-task lock, so parallel agents never clobber each other.

Built on [tui](https://github.com/vercel-labs/tui). `pnpm screenshot` regenerates the image above from made-up tasks.
