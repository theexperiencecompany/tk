import { existsSync, watch } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Dialog, type Frame, Input, type Rect, type StyleInput, center, paint, runApp, split, text, truncate, wrap } from "tui"
import { DIR, type Priority, type StepStatus, type Task, TkError, agentNames, list, nameAgent, update } from "./store.ts"

const CONDUCTOR_DB = join(homedir(), "Library", "Application Support", "com.conductor.app", "conductor.db")
const REFRESH_MS = 5_000
const STUCK_AFTER_MS = 20 * 60_000
const FLASH_MS = 3_000
const LOG_LINES = 10
const NO_GROUP = "ungrouped"
const PAD = 2
const LABEL_WIDTH = 10

const C = {
  text: "#ededed",
  muted: "#a1a1a1",
  faint: "#6e6e6e",
  rule: "#2e2e2e",
  raised: "#262f3d",
  blue: "#52a8ff",
  green: "#62c073",
  amber: "#ffb224",
  red: "#ff6166",
} as const
const fg = (color: string, extra: StyleInput = {}): StyleInput => ({ fg: color, ...(extra as object) }) as StyleInput

/** What a task looks like right now: its stored status, refined by its steps and its chat. */
type Shown = "stuck" | "blocked" | "active" | "queued" | "done"
const SHOWN_ORDER: Record<Shown, number> = { stuck: 0, blocked: 1, active: 2, queued: 3, done: 4 }
const SHOWN: Record<Shown, { icon: string; color: string }> = {
  stuck: { icon: "▲", color: C.amber },
  blocked: { icon: "✕", color: C.red },
  active: { icon: "●", color: C.green },
  queued: { icon: "○", color: C.muted },
  done: { icon: "✓", color: C.faint },
}
const STEP: Record<StepStatus, { icon: string; style: StyleInput }> = {
  done: { icon: "✓", style: fg(C.green) },
  doing: { icon: "▸", style: fg(C.amber, { bold: true }) },
  todo: { icon: "○", style: fg(C.faint) },
  blocked: { icon: "✕", style: fg(C.red, { bold: true }) },
}
/** Only urgent and high get a tag in the list; normal and low stay quiet. */
const PRIORITY: Record<Priority, { label: string; color: string; tag: string }> = {
  p0: { label: "urgent", color: C.red, tag: "urgent" },
  p1: { label: "high", color: C.amber, tag: "high" },
  p2: { label: "normal", color: C.muted, tag: "" },
  p3: { label: "low", color: C.faint, tag: "" },
}

interface Live {
  title: string
  status: string
  model: string
  context: number | null
  cost: number | null
  lastMessage: string
}

type Row =
  | { kind: "gap" }
  | { kind: "group"; name: string; tasks: Task[] }
  | { kind: "task"; task: Task; part: "title" | "detail" }

interface Editing {
  kind: "title" | "agent"
  value: string
}

let tasks: Task[] = []
let live = new Map<string, Live>()
let names: Record<string, string> = {}
let highlighted = ""
let offset = 0
let editing: Editing | null = null
let flash = { text: "", error: false, until: 0 }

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

function agentName(session: string): string {
  return names[session] ?? live.get(session)?.title ?? (session ? session.slice(0, 8) : "no agent")
}

/** One line on where a task is: the step in hand, the next one, or why it stopped. */
function whereItIs(task: Task, state: Shown): string {
  if (state === "done") return `finished ${ago(task.updated)} ago`
  if (state === "blocked") return task.log.at(-1)?.text ?? "blocked"
  const doing = task.steps.find((step) => step.status === "doing" || step.status === "blocked")
  if (doing) return `${state === "stuck" ? `quiet ${ago(task.updated)} · ` : ""}${doing.text}`
  const next = task.steps.find((step) => step.status === "todo")
  return next ? `next: ${next.text}` : "no steps"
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
    .flatMap(([name, group], index): Row[] => [
      ...(index > 0 ? [{ kind: "gap" } as const] : []),
      { kind: "group", name, tasks: group },
      ...group
        .sort(
          (a, b) =>
            SHOWN_ORDER[shown(a)] - SHOWN_ORDER[shown(b)] ||
            a.priority.localeCompare(b.priority) ||
            b.updated.localeCompare(a.updated),
        )
        .flatMap((task): Row[] => [
          { kind: "task", task, part: "title" },
          { kind: "task", task, part: "detail" },
        ]),
    ])
}

function taskIds(all: Row[]): string[] {
  return all.flatMap((row) => (row.kind === "task" && row.part === "title" ? [row.task.id] : []))
}

function reload(): void {
  tasks = list()
  names = agentNames()
  live = readLive([...new Set(tasks.map((task) => task.origin.session).filter(Boolean))])
  const ids = taskIds(rows())
  if (!ids.includes(highlighted)) highlighted = ids[0] ?? ""
}

/** A thin progress line: filled in `color`, the rest a faint track. */
function drawProgress(frame: Frame, x: number, y: number, width: number, value: number, color: string, bg?: string): number {
  const filled = Math.round(Math.max(0, Math.min(1, value)) * width)
  const at = text(frame, x, y, "━".repeat(filled), { fg: color, bg })
  return text(frame, at, y, "━".repeat(width - filled), { fg: C.rule, bg })
}

function drawTaskRow(frame: Frame, area: Rect, y: number, task: Task, part: "title" | "detail"): void {
  const selected = task.id === highlighted
  const bg = selected ? C.raised : undefined
  if (selected) {
    paint(frame, { x: area.x, y, columns: area.columns, rows: 1 }, { bg })
    text(frame, area.x, y, "▎", { fg: C.blue, bg })
  }
  const state = shown(task)
  const right = area.x + area.columns - PAD
  const indent = area.x + PAD + 2
  const done = task.steps.filter((step) => step.status === "done").length
  if (part === "title") {
    text(frame, area.x + PAD, y, SHOWN[state].icon, { fg: SHOWN[state].color, bg })
    const age = ago(task.created)
    const { tag, color } = PRIORITY[task.priority]
    const ageX = right - age.length
    const tagX = tag ? ageX - 2 - tag.length : ageX
    text(frame, ageX, y, age, { fg: C.faint, bg })
    if (tag) text(frame, tagX, y, tag, { fg: color, bg, bold: task.priority === "p0" })
    const titleColor = state === "done" ? C.faint : C.text
    text(frame, indent, y, truncate(task.title, tagX - indent - 2), { fg: titleColor, bg, bold: selected })
    return
  }
  const total = task.steps.length
  const count = `${done}/${total}`
  const meterWidth = area.columns >= 56 ? 8 : 0
  const countX = right - count.length
  const meterX = countX - (meterWidth ? meterWidth + 1 : 0)
  const meterColor = state === "done" ? C.faint : state === "blocked" ? C.red : state === "stuck" ? C.amber : C.green
  if (meterWidth) drawProgress(frame, meterX, y, meterWidth, total ? done / total : 0, meterColor, bg)
  text(frame, countX, y, count, { fg: C.faint, bg })
  const detailColor = state === "blocked" ? C.red : state === "stuck" ? C.amber : C.faint
  text(frame, indent, y, truncate(whereItIs(task, state), meterX - indent - 2), { fg: detailColor, bg })
}

function drawList(frame: Frame, area: Rect): void {
  const all = rows()
  const at = all.findIndex((row) => row.kind === "task" && row.part === "title" && row.task.id === highlighted)
  if (at - 1 < offset) offset = Math.max(0, at - 2)
  if (at + 1 >= offset + area.rows) offset = at + 2 - area.rows
  all.slice(offset, offset + area.rows).forEach((row, index) => {
    const y = area.y + index
    if (row.kind === "gap") return
    if (row.kind === "group") {
      const x = text(frame, area.x + PAD, y, row.name, fg(C.text, { bold: true }), area)
      const open = row.tasks.filter((task) => task.status !== "done").length
      text(frame, x + 2, y, `${open} open${open < row.tasks.length ? ` · ${row.tasks.length - open} done` : ""}`, fg(C.faint), area)
      return
    }
    drawTaskRow(frame, area, y, row.task, row.part)
  })
}

function drawDetail(frame: Frame, area: Rect, task: Task): void {
  let y = area.y
  const bottom = area.y + area.rows
  const line = (draw: (x: number) => void) => {
    if (y < bottom) draw(area.x)
    y++
  }
  const heading = (label: string, extra = "") =>
    line((x) => {
      const end = text(frame, x, y, label, fg(C.text, { bold: true }), area)
      if (extra) text(frame, end + 2, y, extra, fg(C.faint), area)
    })
  /** A label and its value, the values lined up in one column. */
  const field = (label: string, value: string, style: StyleInput = fg(C.muted)) =>
    line((x) => {
      text(frame, x, y, label, fg(C.faint))
      text(frame, x + LABEL_WIDTH, y, value, style, area)
    })

  for (const part of wrap(task.title, area.columns).slice(0, 2)) line((x) => text(frame, x, y, part, fg(C.text, { bold: true }), area))
  y++
  const state = shown(task)
  field("Status", `${SHOWN[state].icon} ${state}`, fg(SHOWN[state].color, { bold: true }))
  field("Priority", PRIORITY[task.priority].label, fg(PRIORITY[task.priority].color))
  field("Group", task.group || NO_GROUP)
  field("Added", `${ago(task.created)} ago`)
  field("Updated", `${ago(task.updated)} ago`)
  field("Id", task.id, fg(C.faint))
  y++

  const o = task.origin
  const session = live.get(o.session)
  heading("Agent", names[o.session] ? "r to rename" : "r to name")
  field("Name", agentName(o.session), fg(C.blue, { bold: true }))
  if (session) {
    const working = session.status === "working"
    field("Chat", `${working ? "●" : "○"} ${session.status} · ${ago(session.lastMessage)} ago`, fg(working ? C.green : C.muted))
    field("Model", `${session.model}${session.cost === null ? "" : ` · $${session.cost.toFixed(2)}`}`)
    if (session.context !== null) {
      const context = session.context
      line((x) => {
        text(frame, x, y, "Context", fg(C.faint))
        const end = drawProgress(frame, x + LABEL_WIDTH, y, 16, context / 100, context > 80 ? C.amber : C.blue)
        text(frame, end + 1, y, `${Math.round(context)}%`, fg(C.muted))
      })
    }
  }
  field("Where", [o.harness, o.host, o.workspace].filter(Boolean).join(" · "))
  field("Branch", `${o.repo}@${o.branch}`)
  y++

  const done = task.steps.filter((step) => step.status === "done").length
  heading("Steps", `${done} of ${task.steps.length}`)
  for (const step of task.steps) {
    const { icon, style } = STEP[step.status]
    const textStyle = step.status === "todo" ? fg(C.muted) : step.status === "done" ? fg(C.text) : style
    wrap(step.text, area.columns - 2).forEach((part, index) =>
      line((x) => {
        if (index === 0) text(frame, x, y, icon, style)
        text(frame, x + 2, y, part, textStyle, area)
      }),
    )
    if (step.note) wrap(step.note, area.columns - 2).forEach((part) => line((x) => text(frame, x + 2, y, part, fg(C.faint), area)))
  }
  y++

  heading("Activity")
  for (const entry of task.log.slice(-LOG_LINES).reverse()) {
    line((x) => {
      text(frame, x, y, `${ago(entry.at)} ago`, fg(C.faint))
      const at = text(frame, x + LABEL_WIDTH, y, entry.text, fg(C.muted), area)
      if (entry.by && entry.by !== o.session) text(frame, at + 2, y, agentName(entry.by), fg(C.blue), area)
    })
  }
}

function drawHeader(frame: Frame, area: Rect): void {
  let x = text(frame, area.x + PAD, area.y, "tk", fg(C.text, { bold: true }))
  x = text(frame, x + 1, area.y, "agent tasks", fg(C.faint)) + 3
  for (const state of Object.keys(SHOWN_ORDER) as Shown[]) {
    const count = tasks.filter((task) => shown(task) === state).length
    if (count === 0) continue
    x = text(frame, x, area.y, `${SHOWN[state].icon} `, fg(SHOWN[state].color))
    x = text(frame, x, area.y, `${count} ${state}`, fg(C.muted)) + 3
  }
}

function drawFooter(frame: Frame, area: Rect): void {
  if (Date.now() < flash.until) {
    text(frame, area.x + PAD, area.y, `${flash.error ? "✕" : "✓"} ${flash.text}`, fg(flash.error ? C.red : C.green), area)
    return
  }
  const hints: [string, string][] = [
    ["↑↓", "move"],
    ["r", "rename agent"],
    ["e", "edit title"],
    ["q", "quit"],
  ]
  let x = area.x + PAD
  for (const [key, label] of hints) {
    x = text(frame, x, area.y, key, fg(C.text, { bold: true }))
    x = text(frame, x + 1, area.y, label, fg(C.faint)) + 3
  }
}

function drawEditor(frame: Frame, task: Task | undefined): void {
  const current = editing
  Dialog.Root(
    frame,
    {
      id: "editor",
      open: current !== null && task !== undefined,
      title: current?.kind === "agent" ? " Name this agent " : " Edit title ",
      onOpenChange: (open) => {
        if (!open) editing = null
        frame.redraw()
      },
    },
    (root) =>
      Dialog.Content(root, center(frame.rect, Math.min(64, frame.rect.columns - 4), 5), (content) => {
        if (!current || !task) return
        const inside = { ...content.rect, x: content.rect.x + 1, columns: content.rect.columns - 2 }
        Input.Root(
          frame,
          {
            id: "editor-input",
            label: current.kind === "agent" ? "Agent name" : "Title",
            value: current.value,
            autoFocus: true,
            placeholder: current.kind === "agent" ? "Empty goes back to the chat title" : "Task title",
            onValueChange: (value) => {
              current.value = value
            },
            onSubmit: (value) => save(task, current.kind, value),
          },
          (input) => Input.Field(input, { ...inside, rows: 1 }),
        )
        text(frame, inside.x, inside.y + 2, "enter saves · esc cancels", fg(C.faint), inside)
      }),
  )
}

function save(task: Task, kind: Editing["kind"], value: string): void {
  try {
    if (kind === "agent") {
      nameAgent(task.id, value)
      flash = { text: value.trim() ? `Agent named ${value.trim()}` : "Agent name cleared", error: false, until: Date.now() + FLASH_MS }
    } else {
      if (!value.trim()) throw new TkError("a task needs a title")
      update(task.id, (stored) => {
        stored.title = value.trim()
        return `renamed to ${stored.title}`
      })
      flash = { text: "Title saved", error: false, until: Date.now() + FLASH_MS }
    }
  } catch (error) {
    if (!(error instanceof TkError)) throw error
    flash = { text: error.message, error: true, until: Date.now() + FLASH_MS }
  }
  editing = null
  reload()
}

export function view(frame: Frame): void {
  const [header, , body, , footer] = split(frame.rect, "rows", [1, 1, -1, 1, 1])
  drawHeader(frame, header)
  drawFooter(frame, footer)
  if (tasks.length === 0) {
    text(frame, PAD, body.y + 1, "No tasks yet.", fg(C.text, { bold: true }))
    text(frame, PAD, body.y + 2, `Agents add them with tk start <id> "<title>" "<step>" ...`, fg(C.faint))
    return
  }
  const listWidth = Math.min(80, Math.max(48, Math.floor(body.columns * 0.52)))
  const [left, rule, right] = split(body, "columns", [listWidth, 1, -1])
  drawList(frame, left)
  for (let y = rule.y; y < rule.y + rule.rows; y++) text(frame, rule.x, y, "│", fg(C.rule))
  const task = tasks.find((candidate) => candidate.id === highlighted)
  if (task) drawDetail(frame, { ...right, x: right.x + PAD + 1, columns: right.columns - PAD * 2 - 1 }, task)
  drawEditor(frame, task)
}

function move(by: number): void {
  const ids = taskIds(rows())
  const at = ids.indexOf(highlighted)
  highlighted = ids[Math.min(ids.length - 1, Math.max(0, at + by))] ?? highlighted
}

function startEditing(kind: Editing["kind"]): void {
  const task = tasks.find((candidate) => candidate.id === highlighted)
  if (!task) return
  editing = { kind, value: kind === "agent" ? (names[task.origin.session] ?? "") : task.title }
}

export function keys(key: { name: string; text?: string }, stop: () => void): boolean {
  if (editing) return false
  const name = key.name === "char" ? key.text : key.name
  if (name === "q") stop()
  else if (name === "down" || name === "j") move(1)
  else if (name === "up" || name === "k") move(-1)
  else if (name === "r") startEditing("agent")
  else if (name === "e") startEditing("title")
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
