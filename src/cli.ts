import {
  DEFAULT_PRIORITY,
  STEP_STATUSES,
  type StepStatus,
  type Task,
  TkError,
  checkId,
  checkPriority,
  checkText,
  create,
  get,
  move,
  newStep,
  agentNames,
  nameAgent,
  now,
  list,
  remove,
  removeStep,
  restore,
  stepAt,
  update,
} from "./store.ts"

const USAGE = `tk: track long tasks step by step, watched live in \`tk ui\`.

Start and plan
  tk start <id> "<title>" ["<step>" ...]   create a task with its steps, in order
      -d, --description "<text>"           what the user asked for and why, in plain words
      -g, --group "<group>"                put it in a group, e.g. "Quieter messages"
      -p, --priority <p0|p1|p2|p3>         p0 urgent, p1 high, p2 normal (default), p3 low
  tk add <id> "<step>" [...]               add steps to the end

Progress
  tk step <id> <n> doing                   start step n
  tk step <id> <n> done ["<note>"]         finish step n, with what changed
  tk human <id> <n> "<what they do>"       step n is for humans: a person does it, not an agent
  tk step <id> <n> todo|blocked            reset or block one step
  tk note <id> "<text>"                    log progress without changing a step
  tk block <id> "<reason>"                 the whole task is stuck
  tk done <id> ["<note>"]                  the task is finished

Change
  tk rename <id> "<title>"                 new title
  tk describe <id> "<text>"                new description
  tk move <id> <n>                         put it nth among its siblings, to show the flow
  tk group <id> "<group>"                  move to another group ("" takes it out)
  tk priority <id> <p0|p1|p2|p3>           new priority
  tk agent <id> "<name>"                   name the agent behind a task ("" clears it)

Look
  tk show <id> [<n>]                       one task, where its work lives, and step n if given
  tk ls                                    every task
  tk ui                                    the live viewer (mouse: drag the divider, click, scroll)
  tk mcp                                   MCP server that lets an agent drive a running viewer
  tk rm <id>                               delete a task (kept in the trash)
  tk rm <id> <n>                           delete step n
  tk restore <id>                          bring a deleted task back

Groups, tasks and steps
  Task:  one thing the user asked for, in their terms. Long, complex asks are
         one task each; agents never invent tasks of their own.
  Steps: the milestones that deliver it, in order. Any agent or subagent adds
         its own work as steps (tk add); each step shows who added it and when.
  Group: a theme that several asks share, in plain words ("Quieter messages").
         Under 24 chars. A lone ask needs no group.

Writing tasks
  Title: the outcome in plain words, under 50 chars.
  Description: what the user asked for and why, in their words, under 160 chars.
         Shown in the details panel.
  Steps: under 50 chars, no files, commands or code. Notes: one short phrase.
  Order: tasks show in the order they were created; tk move fixes the flow.
  Finish line: the outcome the user gets. Code work adds, once per PR:
         "Checks pass locally", "PR open", "CI green, threads resolved", then a
         human step "Merge PR #<n>". A PR shipping several asks gets its own
         "Ship <what>" task; those asks end with "Ships with <its id>".
  Agent names under 30 chars. Ids: lowercase letters, digits, "-", "_" or "."

Example
  tk start gaia-signins "Keep app sign-ins alive" "Spot expired sign-ins" "Renew them on time" \\
    -d "PostHog keeps signing out; renew connected apps before they expire" -g "Quieter messages" -p p1
  tk add gaia-signins "Renew tokens on a schedule"      # a subagent adding its part
  tk step gaia-signins 1 doing
  tk step gaia-signins 1 done "found 3 expired"
  tk human gaia-signins 2 "Approve the renewal schedule"`

const MARK: Record<StepStatus, string> = { todo: "[ ]", doing: "[>]", done: "[x]", blocked: "[!]" }

function render(task: Task, focus?: number): string {
  const done = task.steps.filter((step) => step.status === "done").length
  const group = task.group ? `  [${task.group}]` : ""
  const lines = [`${task.id}  ${task.priority}  ${task.status}  ${done}/${task.steps.length}  ${task.title}${group}`]
  if (task.description) lines.push(`  ${task.description}`)
  task.steps.forEach((step, index) => {
    const mark = index + 1 === focus ? "->" : "  "
    lines.push(`${mark}${index + 1}. ${MARK[step.status]} ${step.text}${step.human ? " (for humans)" : ""}${step.note ? `  (${step.note})` : ""}`)
  })
  const last = task.log.at(-1)
  if (last) lines.push(`  last: ${last.text}  ${last.at}`)
  return lines.join("\n")
}

/** Where the task's work lives, so another agent can pick it up. */
function where(task: Task): string {
  const { workspace, branch, cwd, session } = task.origin
  const agent = agentNames()[session]
  return [
    agent && `  agent: ${agent}`,
    workspace && `  workspace: ${workspace}`,
    branch && `  branch: ${branch}`,
    cwd && `  folder: ${cwd}`,
  ]
    .filter(Boolean)
    .join("\n")
}

function need(value: string | undefined, what: string): string {
  if (!value?.trim()) throw new TkError(`missing ${what}`)
  return value
}

/** Takes `--group` and `--priority` (or -g / -p) out of the arguments, wherever they are. */
function flags(args: string[]): { positional: string[]; group: string; priority: string; description: string } {
  const positional: string[] = []
  let group = ""
  let priority = DEFAULT_PRIORITY as string
  let description = ""
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--group" || arg === "-g") group = checkText(args[++index], "group")
    else if (arg === "--priority" || arg === "-p") priority = checkPriority(args[++index])
    else if (arg === "--description" || arg === "-d") description = checkText(args[++index], "description")
    else positional.push(arg)
  }
  return { positional, group, priority, description }
}

function run(args: string[]): string | null {
  const parsed = flags(args)
  const [command, id, ...rest] = parsed.positional
  switch (command) {
    case "start":
      return render(
        create(need(id, "id"), need(rest[0], "title"), rest.slice(1), {
          group: parsed.group,
          priority: checkPriority(parsed.priority),
          description: parsed.description,
        }),
      )
    case "group": {
      const group = rest[0] === "" ? "" : checkText(rest[0], "group")
      return render(
        update(need(id, "id"), (task) => {
          task.group = group
          return group ? `moved to group ${group}` : "left its group"
        }),
      )
    }
    case "priority": {
      const priority = checkPriority(rest[0])
      return render(
        update(need(id, "id"), (task) => {
          task.priority = priority
          return `priority ${priority}`
        }),
      )
    }
    case "move": {
      const position = Number(rest[0])
      if (!Number.isInteger(position) || position < 1) throw new TkError("position must be a whole number from 1 (first)")
      return render(move(need(id, "id"), position))
    }
    case "describe": {
      const description = checkText(rest[0], "description")
      return render(
        update(need(id, "id"), (task) => {
          task.description = description
          return "new description"
        }),
      )
    }
    case "rename": {
      const title = checkText(rest[0], "title")
      return render(
        update(need(id, "id"), (task) => {
          task.title = title
          return `renamed to ${title}`
        }),
      )
    }
    case "agent":
      nameAgent(need(id, "id"), rest[0] ?? "")
      return rest[0]?.trim() ? `named the agent behind ${id} "${rest[0].trim()}"` : `cleared the agent name behind ${id}`
    case "add": {
      if (rest.length === 0) throw new TkError("missing step text")
      return render(
        update(need(id, "id"), (task) => {
          for (const text of rest) task.steps.push(newStep(text))
          task.status = "active"
          return `added ${rest.length} step${rest.length === 1 ? "" : "s"}`
        }),
      )
    }
    case "step": {
      const [number, status, note] = rest
      if (!STEP_STATUSES.includes(status as StepStatus)) {
        throw new TkError(`step status must be one of ${STEP_STATUSES.join(", ")}`)
      }
      return render(
        update(need(id, "id"), (task) => {
          const step = stepAt(task, number)
          if (step.status !== status) step.changed = now()
          step.status = status as StepStatus
          if (note) step.note = checkText(note, "note")
          if (status !== "done" && status !== "blocked") task.status = "active"
          return `step ${number} ${status}: ${step.text}${note ? ` (${note})` : ""}`
        }),
      )
    }
    case "human": {
      const [number, note] = rest
      return render(
        update(need(id, "id"), (task) => {
          const step = stepAt(task, number)
          step.human = true
          if (note) step.note = checkText(note, "note")
          return `step ${number} is for humans: ${step.text}${note ? ` (${note})` : ""}`
        }),
      )
    }
    case "note":
      return render(update(need(id, "id"), () => checkText(rest[0], "note")))
    case "block":
      return render(
        update(need(id, "id"), (task) => {
          task.status = "blocked"
          return `blocked: ${checkText(rest[0], "note")}`
        }),
      )
    case "done":
      return render(
        update(need(id, "id"), (task) => {
          task.status = "done"
          return rest[0] ? `done: ${checkText(rest[0], "note")}` : "done"
        }),
      )
    case "show": {
      const task = get(need(id, "id"))
      if (!rest[0]) return `${render(task)}\n${where(task)}`
      const focus = task.steps.indexOf(stepAt(task, rest[0])) + 1
      return `${render(task, focus)}\n${where(task)}\nThe user is pointing you at step ${focus} (marked ->).`
    }
    case "ls": {
      const tasks = list().sort((a, b) => b.updated.localeCompare(a.updated))
      return tasks.length ? tasks.map((task) => render(task)).join("\n\n") : "no tasks yet"
    }
    case "rm":
      if (rest[0] !== undefined) {
        const { step } = removeStep(need(id, "id"), rest[0])
        return `removed step ${rest[0]} of ${id}: ${step.text}`
      }
      remove(need(id, "id"))
      return `removed ${id} (tk restore ${id} brings it back)`
    case "restore":
      return render(restore(need(id, "id")))
    case "ui":
    case "mcp":
      return null
    case undefined:
    case "help":
    case "-h":
    case "--help":
      return USAGE
    default:
      throw new TkError(`unknown command "${command}"`)
  }
}

try {
  const output = run(process.argv.slice(2))
  if (output === null) (await import("./ui.ts")).startUi()
  else console.log(output)
} catch (error) {
  if (!(error instanceof TkError)) throw error
  console.error(`tk: ${error.message}\n(tk --help lists every command)`)
  process.exit(1)
}
