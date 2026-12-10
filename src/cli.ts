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
  nameAgent,
  list,
  remove,
  stepAt,
  update,
} from "./store.ts"

const USAGE = `tk tracks long tasks step by step. Every command names the task by its id.

  tk start <id> "<title>" ["<step>" ...] [--group <g>] [--priority p0-p3]
                                           create a task with its steps
  tk add <id> "<step>" [...]               add steps to the end
  tk step <id> <n> <todo|doing|you|done|blocked> ["<note>"]
                                           "you" means the step needs the user; the note says what
  tk note <id> "<text>"                    log progress without changing a step
  tk block <id> "<reason>"                 the task is stuck on something
  tk done <id> ["<note>"]                  the task is finished
  tk group <id> <group>                    move a task into a group
  tk priority <id> <p0|p1|p2|p3>           p0 is most urgent; p2 is the default
  tk rename <id> "<title>"                 change a task's title
  tk agent <id> "<name>"                   name the agent that owns a task ("" clears it)
  tk show <id>                             print one task
  tk ls                                    list every task
  tk rm <id>                               delete a task
  tk ui                                    open the live viewer

Writing tasks: a title says the outcome in plain words (under 50 chars). Steps are
3 to 6 milestones, in the order they happen, a person would recognise, not files, commands or code. Notes are
one short phrase of what changed or was found. Create tasks in the order
they should be done; the viewer numbers them that way.

ids: lowercase letters, digits, "-", "_" or ".", e.g. gaia-hil-replies.
Marking a step "doing" makes a blocked task active again.`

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
    if (arg === "--group" || arg === "-g") group = checkId(args[++index], "group")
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
      const group = checkId(rest[0], "group")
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
  console.error(`tk: ${error.message}\n\n${USAGE}`)
  process.exit(1)
}
