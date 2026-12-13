import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { type Origin, currentOrigin } from "./origin.ts"

export const STEP_STATUSES = ["todo", "doing", "done", "blocked"] as const
export type StepStatus = (typeof STEP_STATUSES)[number]
export type TaskStatus = "active" | "blocked" | "done"
export const PRIORITIES = ["p0", "p1", "p2", "p3"] as const
export type Priority = (typeof PRIORITIES)[number]
export const DEFAULT_PRIORITY: Priority = "p2"

export interface Step {
  text: string
  status: StepStatus
  note: string
  /** The agent session that added it, so a subagent's steps show whose they are. */
  by: string
  added: string
  /** When its status last changed: when it was started or done. */
  changed: string
  /** A step a person does, not an agent: an approval, a login, a pick, a merge. */
  human: boolean
}

export interface LogEntry {
  at: string
  text: string
  by: string
}

export interface Task {
  id: string
  title: string
  status: TaskStatus
  group: string
  priority: Priority
  /** One sentence on what changes and why, shown under the title. */
  description: string
  /** Where it sits among its siblings; agents set it with `tk move` to show the flow. */
  order: number
  origin: Origin
  created: string
  updated: string
  steps: Step[]
  log: LogEntry[]
}

export class TkError extends Error {}

export const DIR = process.env.TK_DIR ?? join(homedir(), ".tk", "tasks")
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
const LOCK_STALE_MS = 10_000
const LOCK_WAIT_MS = 5_000

const pathOf = (id: string) => join(DIR, `${id}.json`)

export function checkId(id: string | undefined, what = "id"): string {
  if (!id || !ID_PATTERN.test(id)) {
    throw new TkError(`bad ${what} "${id ?? ""}": use lowercase letters, digits, "-", "_" or ".", up to 64 chars`)
  }
  return id
}

function readFile(id: string): Task | null {
  try {
    const task = JSON.parse(readFileSync(pathOf(id), "utf8")) as Task
    task.group ??= ""
    task.priority ??= DEFAULT_PRIORITY
    task.description ??= ""
    task.steps.forEach((step, index) => {
      step.by ??= task.origin.session
      step.added ??= task.created
      step.human ??= false
      // Steps written before "changed" existed: their last status change is in the log.
      step.changed ??= task.log.findLast((entry) => entry.text.startsWith(`step ${index + 1} `))?.at ?? step.added
    })
    task.order ??= Date.parse(task.created)
    return task
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

export function get(id: string): Task {
  const task = readFile(checkId(id))
  if (!task) throw new TkError(`no task "${id}". \`tk ls\` lists them.`)
  return task
}

export function list(): Task[] {
  mkdirSync(DIR, { recursive: true })
  return readdirSync(DIR)
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      const task = readFile(name.slice(0, -".json".length))
      return task ? [task] : []
    })
}

function write(task: Task): void {
  const tmp = `${pathOf(task.id)}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(task, null, 2)}\n`)
  renameSync(tmp, pathOf(task.id))
}

function withLock<T>(id: string, fn: () => T): T {
  mkdirSync(DIR, { recursive: true })
  const lock = `${pathOf(id)}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      mkdirSync(lock)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const held = statSync(lock, { throwIfNoEntry: false })
      if (!held) continue
      if (Date.now() - held.mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true })
      else if (Date.now() > deadline) throw new TkError(`task "${id}" is locked by another writer; try again`)
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
  try {
    return fn()
  } finally {
    rmdirSync(lock)
  }
}

export const now = () => new Date().toISOString()

const AGENTS = join(DIR, ".agents")

/** Names people gave agents, by session id. An agent without one shows its chat title. */
export function agentNames(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(AGENTS, "utf8")) as Record<string, string>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw error
  }
}

/** Names the agent that owns a task; an empty name goes back to the chat title. */
export function nameAgent(id: string, name: string): string {
  const session = get(id).origin.session
  if (!session) throw new TkError(`task "${id}" was started outside an agent chat, so it has no agent to name`)
  return nameSession(session, name)
}

/** Names the agent behind a chat session; an empty name goes back to the chat's own title. */
export function nameSession(session: string, name: string): string {
  withLock(".agents", () => {
    const names = agentNames()
    if (name.trim()) names[session] = checkText(name, "agent")
    else delete names[session]
    const tmp = `${AGENTS}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(names, null, 2)}\n`)
    renameSync(tmp, AGENTS)
  })
  return session
}

/** Longest title, step and note, so the viewer stays skimmable. */
export const MAX = { title: 50, description: 160, step: 50, note: 60, group: 24, agent: 30 } as const

/** Trims text and refuses what is empty or too long to read at a glance. */
export function checkText(value: string | undefined, what: keyof typeof MAX): string {
  const trimmed = value?.trim() ?? ""
  if (!trimmed) throw new TkError(`missing ${what}`)
  if (trimmed.length > MAX[what]) {
    throw new TkError(
      `${what} is ${trimmed.length} chars; keep it under ${MAX[what]}. Say the outcome in plain words, not files or commands: "${trimmed.slice(0, 40)}…"`,
    )
  }
  return trimmed
}

export function checkPriority(value: string | undefined): Priority {
  if (!PRIORITIES.includes(value as Priority)) throw new TkError(`priority must be one of ${PRIORITIES.join(", ")} (p0 is most urgent)`)
  return value as Priority
}

export interface NewTask {
  group: string
  priority: Priority
  description: string
}

export function create(id: string, title: string, steps: string[], options: NewTask): Task {
  checkId(id)
  title = checkText(title, "title")
  steps = steps.map((step) => checkText(step, "step"))
  return withLock(id, () => {
    if (readFile(id)) throw new TkError(`task "${id}" already exists. Use \`tk add\` to add steps.`)
    const at = now()
    const origin = currentOrigin()
    const task: Task = {
      id,
      title,
      status: "active",
      group: options.group,
      priority: options.priority,
      description: options.description,
      order: Date.now(),
      origin,
      created: at,
      updated: at,
      steps: steps.map((text) => newStep(text)),
      log: [{ at, text: "started", by: origin.session }],
    }
    write(task)
    return task
  })
}

/** A new step, stamped with the agent adding it and when. */
export function newStep(text: string): Step {
  return { text: checkText(text, "step"), status: "todo", note: "", by: currentOrigin().session, added: now(), changed: now(), human: false }
}

/** Applies a change to a task under its lock; the change returns the line it logs. */
export function update(id: string, change: (task: Task) => string): Task {
  checkId(id)
  return withLock(id, () => {
    const task = get(id)
    const line = change(task)
    task.updated = now()
    task.log.push({ at: task.updated, text: line, by: currentOrigin().session })
    write(task)
    return task
  })
}

const TRASH = join(DIR, ".trash")
const trashOf = (id: string) => join(TRASH, `${id}.json`)

/** Deletes a task into the trash, so `tk restore` or the viewer's undo can bring it back. */
export function remove(id: string): void {
  get(id)
  mkdirSync(TRASH, { recursive: true })
  withLock(id, () => renameSync(pathOf(id), trashOf(id)))
}

/** Brings a deleted task back from the trash. */
export function restore(id: string): Task {
  checkId(id)
  withLock(id, () => {
    if (readFile(id)) throw new TkError(`task "${id}" already exists`)
    if (!statSync(trashOf(id), { throwIfNoEntry: false })) throw new TkError(`no deleted task "${id}" to restore`)
    renameSync(trashOf(id), pathOf(id))
  })
  return get(id)
}

/** Tasks shown side by side with this one: the same agent's tasks in the same group. */
export function siblings(task: Task): Task[] {
  return list()
    .filter((other) => other.group === task.group && other.origin.session === task.origin.session)
    .sort((a, b) => a.order - b.order)
}

/** Puts a task at a position among its siblings, from 1, and renumbers the rest to match. */
export function move(id: string, position: number): Task {
  const task = get(id)
  const rest = siblings(task).filter((other) => other.id !== id)
  const at = Math.min(rest.length, Math.max(0, position - 1))
  const ordered = [...rest.slice(0, at), task, ...rest.slice(at)]
  ordered.forEach((other, index) => {
    if (other.order !== index) update(other.id, (stored) => {
      stored.order = index
      return other.id === id ? `moved to position ${index + 1}` : "reordered"
    })
  })
  return get(id)
}

/** Deletes step n from a task; returns it and where it sat, so it can be put back. */
export function removeStep(id: string, number: string | undefined): { step: Step; index: number } {
  let removed: { step: Step; index: number } | undefined
  update(id, (task) => {
    const step = stepAt(task, number)
    const index = task.steps.indexOf(step)
    task.steps.splice(index, 1)
    removed = { step, index }
    return `removed step ${index + 1}: ${step.text}`
  })
  return removed as { step: Step; index: number }
}

/** Puts a deleted step back where it was. */
export function restoreStep(id: string, step: Step, index: number): Task {
  return update(id, (task) => {
    task.steps.splice(Math.min(index, task.steps.length), 0, step)
    return `restored step ${index + 1}: ${step.text}`
  })
}

export function stepAt(task: Task, number: string | undefined): Step {
  const index = Number(number) - 1
  const step = Number.isInteger(index) ? task.steps[index] : undefined
  if (!step) throw new TkError(`no step "${number ?? ""}" in "${task.id}": it has steps 1 to ${task.steps.length}`)
  return step
}
