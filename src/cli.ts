import { STEP_STATUSES, type StepStatus, type Task, TkError, create, get, list, remove, stepAt, update } from "./store.ts"

const USAGE = `tk tracks long tasks step by step. Every command names the task by its id.

  tk start <id> "<title>" ["<step>" ...]   create a task with its steps
  tk add <id> "<step>" [...]               add steps to the end
  tk step <id> <n> <todo|doing|done|blocked> ["<note>"]
  tk note <id> "<text>"                    log progress without changing a step
  tk block <id> "<reason>"                 the task is stuck on something
  tk done <id> ["<note>"]                  the task is finished
  tk show <id>                             print one task
  tk ls                                    list every task
  tk rm <id>                               delete a task
  tk ui                                    open the live viewer

ids: lowercase letters, digits, "-", "_" or ".", e.g. gaia-hil-replies.
Marking a step "doing" makes a blocked task active again.`

const MARK: Record<StepStatus, string> = { todo: "[ ]", doing: "[>]", done: "[x]", blocked: "[!]" }

function render(task: Task): string {
  const done = task.steps.filter((step) => step.status === "done").length
  const lines = [`${task.id}  ${task.status}  ${done}/${task.steps.length}  ${task.title}`]
  task.steps.forEach((step, index) => {
    lines.push(`  ${index + 1}. ${MARK[step.status]} ${step.text}${step.note ? `  (${step.note})` : ""}`)
  })
  const o = task.origin
  lines.push(`  by ${o.harness} in ${o.host}${o.workspace ? ` (${o.workspace})` : ""}  ${o.repo}@${o.branch}`)
  const last = task.log.at(-1)
  if (last) lines.push(`  last: ${last.text}  ${last.at}`)
  return lines.join("\n")
}

function need(value: string | undefined, what: string): string {
  if (!value?.trim()) throw new TkError(`missing ${what}`)
  return value
}

function run(args: string[]): string | null {
  const [command, id, ...rest] = args
  switch (command) {
    case "start":
      return render(create(need(id, "id"), need(rest[0], "title"), rest.slice(1)))
    case "add": {
      if (rest.length === 0) throw new TkError("missing step text")
      return render(
        update(need(id, "id"), (task) => {
          for (const text of rest) task.steps.push({ text, status: "todo", note: "" })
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
          if (note) step.note = note
          if (status === "doing" && task.status === "blocked") task.status = "active"
          return `step ${number} ${status}: ${step.text}${note ? ` (${note})` : ""}`
        }),
      )
    }
    case "note":
      return render(update(need(id, "id"), () => need(rest[0], "note text")))
    case "block":
      return render(
        update(need(id, "id"), (task) => {
          task.status = "blocked"
          return `blocked: ${need(rest[0], "reason")}`
        }),
      )
    case "done":
      return render(
        update(need(id, "id"), (task) => {
          task.status = "done"
          return rest[0] ? `done: ${rest[0]}` : "done"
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
