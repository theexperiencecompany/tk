import { existsSync, watch } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { type Frame, type Rect, Listbox, runApp, split, text } from "tui"
import { DIR, type StepStatus, type Task, list } from "./store.ts"

const CONDUCTOR_DB = join(homedir(), "Library", "Application Support", "com.conductor.app", "conductor.db")
const REFRESH_MS = 5_000
const LOG_LINES = 12
const STATUS_ORDER = { blocked: 0, active: 1, done: 2 } as const
const MARK: Record<StepStatus, string> = { todo: "[ ]", doing: "[>]", done: "[x]", blocked: "[!]" }

interface Live {
  title: string
  status: string
  model: string
  context: number | null
  cost: number | null
  lastMessage: string
}

let tasks: Task[] = []
let live = new Map<string, Live>()
let highlighted = ""

function ago(iso: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h`
  return `${Math.round(seconds / 86_400)}d`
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

function reload(): void {
  tasks = list().sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.updated.localeCompare(a.updated),
  )
  live = readLive([...new Set(tasks.map((task) => task.origin.session).filter(Boolean))])
  if (!tasks.some((task) => task.id === highlighted)) highlighted = tasks[0]?.id ?? ""
}

function label(task: Task): string {
  const done = task.steps.filter((step) => step.status === "done").length
  const status = task.status === "active" ? "      " : `${task.status.padEnd(7)}`
  return `${status} ${task.id}  ${done}/${task.steps.length}  ${ago(task.updated)}`
}

function detail(frame: Frame, area: Rect, task: Task): void {
  let y = area.y
  const line = (value: string, style?: Parameters<typeof text>[4]) => {
    if (y < area.y + area.rows) text(frame, area.x, y++, value, style, area)
  }
  const { theme } = frame
  line(task.title, theme.heading)
  line(`${task.status} · started ${ago(task.created)} ago · updated ${ago(task.updated)} ago`, theme.muted)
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
    const style = step.status === "done" ? theme.success : step.status === "blocked" ? theme.destructive : step.status === "doing" ? theme.warning : undefined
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
    const [left, right] = split(body, "columns", [Math.min(48, Math.floor(body.columns * 0.4)), -1], 2)
    Listbox.Root(
      frame,
      {
        id: "tasks",
        items: tasks.map((task) => ({ value: task.id, label: label(task) })),
        highlighted,
        onHighlight: (value) => (highlighted = value),
      },
      (root) => Listbox.Content(root, left),
    )
    const task = tasks.find((candidate) => candidate.id === highlighted)
    if (task) detail(frame, right, task)
  }
  const counts = `${tasks.filter((t) => t.status === "active").length} active · ${tasks.filter((t) => t.status === "blocked").length} blocked · ${tasks.filter((t) => t.status === "done").length} done`
  text(frame, 1, footer.y, `${counts}   up/down to move · q to quit   ${DIR}`, frame.theme.muted)
}

export function keys(key: { name: string; text?: string }, _frame: Frame, stop: () => void): boolean {
  if (key.name === "char" && key.text === "q") {
    stop()
    return true
  }
  return false
}

export function startUi(): void {
  reload()
  const app = runApp({ view, keys: (key, frame) => keys(key, frame, () => app.stop()) })
  const refresh = () => {
    reload()
    app.redraw()
  }
  watch(DIR, refresh)
  setInterval(refresh, REFRESH_MS)
  app.done().then((code) => process.exit(code))
}

export const loadForTest = reload
