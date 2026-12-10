import {
  DEFAULT_PRIORITY,
  STEP_STATUSES,
  type StepStatus,
  type Task,
  TkError,
  checkGroup,
  checkId,
  checkPriority,
  checkText,
  create,
  get,
  nameAgent,
  list,
  remove,
  stepAt,
  update,
} from "./store.ts"

const USAGE = `tk: track long tasks step by step, watched live in \`tk ui\`.

Start and plan
  tk start <id> "<title>" ["<step>" ...]   create a task with its steps, in order
      -g, --group <group>                  put it in a group, e.g. wave-1
      -p, --priority <p0|p1|p2|p3>         p0 urgent, p1 high, p2 normal (default), p3 low
  tk add <id> "<step>" [...]               add steps to the end

Progress
  tk step <id> <n> doing                   start step n
  tk step <id> <n> done ["<note>"]         finish step n, with what changed
  tk step <id> <n> you "<what you need>"   step n needs the user
  tk step <id> <n> todo|blocked            reset or block one step
  tk note <id> "<text>"                    log progress without changing a step
  tk block <id> "<reason>"                 the whole task is stuck
  tk done <id> ["<note>"]                  the task is finished

Change
  tk rename <id> "<title>"                 new title
  tk group <id> <group>                    move to another group
  tk priority <id> <p0|p1|p2|p3>           new priority
  tk agent <id> "<name>"                   name the agent behind a task ("" clears it)

Look
  tk show <id>                             one task
  tk ls                                    every task
  tk ui                                    the live viewer (mouse: drag the divider, click, scroll)
  tk mcp                                   MCP server that lets an agent drive a running viewer
  tk rm <id>                               delete a task

Writing tasks
  Title: the outcome in plain words, under 50 chars.
  Steps: 3 to 6 milestones in order, under 50 chars, no files, commands or code.
  Notes: one short phrase. Create tasks in the order they should be done.
  Groups: lowercase, under 20 chars, e.g. wave-1. Agent names: under 30 chars.
  Ids: lowercase letters, digits, "-", "_" or "."

Example
  tk start gaia-signins "Keep app sign-ins alive" "Spot expired sign-ins" "Renew them on time" -g wave-1 -p p1
  tk step gaia-signins 1 doing
  tk step gaia-signins 1 done "found 3 expired"
  tk step gaia-signins 2 you "Approve the renewal schedule"`

const MARK: Record<StepStatus, string> = { todo: "[ ]", doing: "[>]", you: "[?]", done: "[x]", blocked: "[!]" }

function render(task: Task): string {
  const done = task.steps.filter((step) => step.status === "done").length
  const group = task.group ? `  [${task.group}]` : ""
  const lines = [`${task.id}  ${task.priority}  ${task.status}  ${done}/${task.steps.length}  ${task.title}${group}`]
  task.steps.forEach((step, index) => {
    lines.push(`  ${index + 1}. ${MARK[step.status]} ${step.text}${step.note ? `  (${step.note})` : ""}`)
  })
  const last = task.log.at(-1)
  if (last) lines.push(`  last: ${last.text}  ${last.at}`)
  return lines.join("\n")
}

function need(value: string | undefined, what: string): string {
  if (!value?.trim()) throw new TkError(`missing ${what}`)
  return value
}

/** Takes `--group` and `--priority` (or -g / -p) out of the arguments, wherever they are. */
function flags(args: string[]): { positional: string[]; group: string; priority: string } {
  const positional: string[] = []
  let group = ""
  let priority = DEFAULT_PRIORITY as string
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--group" || arg === "-g") group = checkGroup(args[++index])
    else if (arg === "--priority" || arg === "-p") priority = checkPriority(args[++index])
    else positional.push(arg)
  }
  return { positional, group, priority }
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
        }),
      )
    case "group": {
      const group = checkGroup(rest[0])
      return render(
        update(need(id, "id"), (task) => {
          task.group = group
          return `moved to group ${group}`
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
          for (const text of rest) task.steps.push({ text: checkText(text, "step"), status: "todo", note: "" })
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
          step.status = status as StepStatus
          if (note) step.note = checkText(note, "note")
          if (status === "doing" && task.status === "blocked") task.status = "active"
          return `step ${number} ${status}: ${step.text}${note ? ` (${note})` : ""}`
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
    case "show":
      return render(get(need(id, "id")))
    case "ls": {
      const tasks = list().sort((a, b) => b.updated.localeCompare(a.updated))
      return tasks.length ? tasks.map(render).join("\n\n") : "no tasks yet"
    }
    case "rm":
      remove(need(id, "id"))
      return `removed ${id}`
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
