import { existsSync, watch } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { type Frame, type Rect, type StyleInput, runApp, split, text, truncate } from "tui"
import { DIR, type Priority, type StepStatus, type Task, list } from "./store.ts"

const CONDUCTOR_DB = join(homedir(), "Library", "Application Support", "com.conductor.app", "conductor.db")
const REFRESH_MS = 5_000
const STUCK_AFTER_MS = 20 * 60_000
const LOG_LINES = 12
const NO_GROUP = "ungrouped"
const MARK: Record<StepStatus, string> = { todo: "[ ]", doing: "[>]", done: "[x]", blocked: "[!]" }

/** What a row shows: the stored status, refined by what the steps and the chat say. */
type Shown = "stuck" | "blocked" | "active" | "queued" | "done"
const SHOWN_ORDER: Record<Shown, number> = { stuck: 0, blocked: 1, active: 2, queued: 3, done: 4 }

interface Live {
  title: string
  status: string
  model: string
  context: number | null
  cost: number | null
  lastMessage: string
}

type Row = { kind: "group"; name: string; tasks: Task[] } | { kind: "task"; task: Task }

let tasks: Task[] = []
let live = new Map<string, Live>()
let highlighted = ""
let offset = 0

function ago(iso: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h`
  return `${Math.round(seconds / 86_400)}d`
}

function shown(task: Task): Shown {
  if (task.status !== "active") return task.status
  if (task.steps.every((step) => step.status === "todo")) return "queued"
  const quiet = Date.now() - Date.parse(task.updated) > STUCK_AFTER_MS
  return quiet && live.get(task.origin.session)?.status !== "working" ? "stuck" : "active"
}

function priorityStyle(frame: Frame, priority: Priority): StyleInput | undefined {
  const { theme } = frame
  return { p0: theme.destructive, p1: theme.warning, p2: undefined, p3: theme.muted }[priority]
}

function shownStyle(frame: Frame, value: Shown): StyleInput | undefined {
  const { theme } = frame
  return { stuck: theme.destructive, blocked: theme.destructive, active: theme.success, queued: theme.muted, done: theme.muted }[value]
}

function readLive(sessions: string[]): Map<string, Live> {
  const found = new Map<string, Live>()
  if (sessions.length === 0 || !existsSync(CONDUCTOR_DB)) return found
  const db = new DatabaseSync(CONDUCTOR_DB, { readOnly: true })
  try {
    const query = db.prepare(
      `select id, title, status, model, context_used_percent as context, estimated_cost_usd as cost, last_message_at as lastMessage
       from sessions where id in (${sessions.map(() => "?").join(",")})`,
    )
    for (const row of query.all(...sessions) as unknown as (Live & { id: string })[]) found.set(row.id, row)
  } finally {
    db.close()
  }
  return found
}

function rows(): Row[] {
  const groups = new Map<string, Task[]>()
  for (const task of tasks) {
    const name = task.group || NO_GROUP
    groups.set(name, [...(groups.get(name) ?? []), task])
  }
  const rank = (group: Task[]) => Math.min(...group.map((task) => SHOWN_ORDER[shown(task)]))
  return [...groups.entries()]
    .sort(([a, ga], [b, gb]) => (a === NO_GROUP ? 1 : b === NO_GROUP ? -1 : rank(ga) - rank(gb) || a.localeCompare(b)))
    .flatMap(([name, group]): Row[] => [
      { kind: "group", name, tasks: group },
      ...group
        .sort(
          (a, b) =>
            SHOWN_ORDER[shown(a)] - SHOWN_ORDER[shown(b)] ||
            a.priority.localeCompare(b.priority) ||
            b.updated.localeCompare(a.updated),
        )
        .map((task): Row => ({ kind: "task", task })),
    ])
}

function taskIds(all: Row[]): string[] {
  return all.flatMap((row) => (row.kind === "task" ? [row.task.id] : []))
}

function reload(): void {
  tasks = list()
  live = readLive([...new Set(tasks.map((task) => task.origin.session).filter(Boolean))])
  const ids = taskIds(rows())
  if (!ids.includes(highlighted)) highlighted = ids[0] ?? ""
}

function drawList(frame: Frame, area: Rect): void {
  const all = rows()
  const at = all.findIndex((row) => row.kind === "task" && row.task.id === highlighted)
  if (at < offset) offset = Math.max(0, at - 1)
  if (at >= offset + area.rows) offset = at - area.rows + 1
  all.slice(offset, offset + area.rows).forEach((row, index) => {
    const y = area.y + index
    if (row.kind === "group") {
      const counts = (["stuck", "blocked", "active", "queued", "done"] as const)
        .map((value) => [value, row.tasks.filter((task) => shown(task) === value).length] as const)
        .filter(([, count]) => count > 0)
        .map(([value, count]) => `${count} ${value}`)
        .join(" · ")
      const x = text(frame, area.x, y, row.name, frame.theme.heading, area)
      text(frame, x + 2, y, counts, frame.theme.muted, area)
      return
    }
    const { task } = row
    const selected = task.id === highlighted
    const done = task.steps.filter((step) => step.status === "done").length
    const state = shown(task)
    const base: StyleInput = selected ? { inverse: true } : {}
    const cell = (x: number, value: string, style?: StyleInput) =>
      text(frame, x, y, value, { ...(style as object), ...base }, area)
    let x = cell(area.x, selected ? "> " : "  ")
    x = cell(x, `${task.priority} `, priorityStyle(frame, task.priority))
    const idWidth = Math.max(8, area.columns - 24)
    x = cell(x, truncate(task.id, idWidth).padEnd(idWidth + 1))
    x = cell(x, `${done}/${task.steps.length}`.padEnd(6))
    x = cell(x, ago(task.created).padStart(4).padEnd(5), frame.theme.muted)
    cell(x, state, shownStyle(frame, state))
  })
}

function drawDetail(frame: Frame, area: Rect, task: Task): void {
  let y = area.y
  const line = (value: string, style?: StyleInput) => {
    if (y < area.y + area.rows) text(frame, area.x, y++, value, style, area)
  }
  const { theme } = frame
  line(task.title, theme.heading)
  const state = shown(task)
  line(`${task.priority} · ${state} · ${task.group || NO_GROUP}`, priorityStyle(frame, task.priority) ?? shownStyle(frame, state))
  line(`added ${ago(task.created)} ago · updated ${ago(task.updated)} ago`, theme.muted)
  const o = task.origin
  line(`${o.harness} in ${o.host}${o.workspace ? ` · ${o.workspace}` : ""} · ${o.repo}@${o.branch}`, theme.muted)
  const session = live.get(o.session)
  if (session) {
    line(`chat: ${session.title}`, theme.info)
    const context = session.context === null ? "" : ` · context ${Math.round(session.context)}%`
    const cost = session.cost === null ? "" : ` · $${session.cost.toFixed(2)}`
    line(`${session.status} · ${session.model}${context}${cost} · last message ${ago(session.lastMessage)} ago`, theme.muted)
  }
  y++
  task.steps.forEach((step, index) => {
    const style =
      step.status === "done" ? theme.success : step.status === "blocked" ? theme.destructive : step.status === "doing" ? theme.warning : undefined
    line(`${index + 1}. ${MARK[step.status]} ${step.text}${step.note ? `  (${step.note})` : ""}`, style)
  })
  y++
  line("log", theme.heading)
  for (const entry of task.log.slice(-LOG_LINES).reverse()) {
    const by = entry.by && entry.by !== o.session ? ` [${live.get(entry.by)?.title ?? entry.by.slice(0, 8)}]` : ""
    line(`${ago(entry.at).padStart(4)}  ${entry.text}${by}`, theme.muted)
  }
}

export function view(frame: Frame): void {
  const [body, footer] = split(frame.rect, "rows", [-1, 1])
  if (tasks.length === 0) {
    text(frame, 1, body.y + 1, `No tasks yet. Agents add them with \`tk start <id> "<title>" "<step>" ...\`.`, frame.theme.muted)
  } else {
    const [left, right] = split(body, "columns", [Math.min(64, Math.max(44, Math.floor(body.columns * 0.5))), -1], 2)
    drawList(frame, left)
    const task = tasks.find((candidate) => candidate.id === highlighted)
    if (task) drawDetail(frame, right, task)
  }
  text(frame, 1, footer.y, `j/k move · q quit · age = time since added · p0 red, p1 yellow, p3 dim   ${DIR}`, frame.theme.muted)
}

function move(by: number): void {
  const ids = taskIds(rows())
  const at = ids.indexOf(highlighted)
  highlighted = ids[Math.min(ids.length - 1, Math.max(0, at + by))] ?? highlighted
}

export function keys(key: { name: string; text?: string }, stop: () => void): boolean {
  const name = key.name === "char" ? key.text : key.name
  if (name === "q") stop()
  else if (name === "down" || name === "j") move(1)
  else if (name === "up" || name === "k") move(-1)
  else return false
  return true
}

export function startUi(): void {
  reload()
  const app = runApp({ view, keys: (key) => keys(key, () => app.stop()) })
  const refresh = () => {
    reload()
    app.redraw()
  }
  watch(DIR, refresh)
  setInterval(refresh, REFRESH_MS)
  app.done().then((code) => process.exit(code))
}

export const loadForTest = reload
