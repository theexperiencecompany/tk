import { existsSync, watch } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Dialog, type Frame, Input, type Rect, type StyleInput, center, paint, runApp, split, text, truncate, wrap } from "tui"
import type { Origin } from "./origin.ts"
import { DIR, type Priority, type StepStatus, type Task, TkError, agentNames, list, nameAgent, update } from "./store.ts"

const CONDUCTOR_DB = join(homedir(), "Library", "Application Support", "com.conductor.app", "conductor.db")
const OPENCODE_DB = join(homedir(), ".local", "share", "opencode", "opencode.db")
const OPENCODE_PREFIX = "ses_"
const REFRESH_MS = 5_000
const STUCK_AFTER_MS = 20 * 60_000
const FLASH_MS = 3_000
const PAD = 3
const LABEL_WIDTH = 10
const LIST_MAX = 60
const LIST_ALONE_MAX = 100
const INDENT = 2
const STEP_INDENT = 5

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
  pink: "#f472b6",
} as const
const fg = (color: string, extra: StyleInput = {}): StyleInput => ({ fg: color, ...(extra as object) }) as StyleInput

/** What a task looks like right now: its stored status, refined by its steps and its chat. */
type Shown = "you" | "stuck" | "blocked" | "active" | "queued" | "done"
const SHOWN_ORDER: Record<Shown, number> = { you: 0, stuck: 1, blocked: 2, active: 3, queued: 4, done: 5 }
const SHOWN: Record<Shown, { icon: string; color: string; label: string }> = {
  you: { icon: "◆", color: C.pink, label: "needs you" },
  stuck: { label: "stuck", icon: "▲", color: C.amber },
  blocked: { label: "blocked", icon: "✕", color: C.red },
  active: { label: "active", icon: "●", color: C.green },
  queued: { label: "queued", icon: "○", color: C.muted },
  done: { label: "done", icon: "✓", color: C.green },
}
const STEP: Record<StepStatus, { icon: string; style: StyleInput }> = {
  done: { icon: "✓", style: fg(C.green) },
  doing: { icon: "▸", style: fg(C.amber, { bold: true }) },
  you: { icon: "◆", style: fg(C.pink, { bold: true }) },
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
}

/** List lines: agents at the top level, their groups indented under them, tasks under those. */
type Row =
  | { kind: "gap" }
  | { kind: "agent"; name: string; tasks: Task[] }
  | { kind: "group"; name: string; tasks: Task[] }
  | { kind: "task"; task: Task; depth: number; number: number }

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
let detailOpen = true
let flash = { text: "", error: false, until: 0 }

const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
const SPINNER_MS = 80

/** A task's icon: a spinner while it is in progress, its fixed mark otherwise. Keeps frames coming while one spins. */
function iconOf(frame: Frame, state: Shown): string {
  if (state !== "active") return SHOWN[state].icon
  frame.animate()
  return SPINNER[Math.floor(frame.time / SPINNER_MS) % SPINNER.length]
}

function ago(iso: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h`
  return `${Math.round(seconds / 86_400)}d`
}

function shown(task: Task): Shown {
  if (task.status === "done") return "done"
  if (task.steps.some((step) => step.status === "you")) return "you"
  if (task.status === "blocked") return "blocked"
  if (task.steps.every((step) => step.status === "todo")) return "queued"
  const quiet = Date.now() - Date.parse(task.updated) > STUCK_AFTER_MS
  return quiet && live.get(task.origin.session)?.status !== "working" ? "stuck" : "active"
}

function agentName(session: string): string {
  return names[session] ?? live.get(session)?.title ?? (session ? session.slice(0, 8) : "no agent")
}

/** Rows of a read-only query against another app's database; none when the app isn't installed. */
function query<T>(path: string, sql: string, ids: string[]): T[] {
  if (ids.length === 0 || !existsSync(path)) return []
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare(sql.replace("?*", ids.map(() => "?").join(","))).all(...ids) as unknown as T[]
  } finally {
    db.close()
  }
}

/** Each agent's tab title and state, from Conductor, or from OpenCode for its "ses_" ids. */
/** The app an agent runs in, as a colored tag beside its name: Conductor first, then the harness. */
function appBadge(origin: Origin): { label: string; bg: string } {
  if (origin.host === "conductor") return { label: "Conductor", bg: "#8b5cf6" }
  const harness: Record<string, { label: string; bg: string }> = {
    opencode: { label: "OpenCode", bg: "#525252" },
    "claude-code": { label: "Claude Code", bg: "#d97757" },
    codex: { label: "Codex", bg: "#10a37f" },
    cursor: { label: "Cursor", bg: "#3b82f6" },
  }
  return harness[origin.harness] ?? { label: "Shell", bg: "#404040" }
}

function readLive(sessions: string[]): Map<string, Live> {
  const opencode = sessions.filter((id) => id.startsWith(OPENCODE_PREFIX))
  const rows = [
    ...query<Live & { id: string }>(CONDUCTOR_DB, "select id, title, status from sessions where id in (?*)", sessions),
    ...query<Live & { id: string }>(OPENCODE_DB, "select id, title, '' as status from session_v2 where id in (?*)", opencode),
  ]
  return new Map(rows.filter((row) => row.title).map((row) => [row.id, row]))
}

const rank = (group: Task[]) => Math.min(...group.map((task) => SHOWN_ORDER[shown(task)]))
/** Tasks in the order they were created, which is the order they are meant to be done. */
const inOrder = (a: Task, b: Task) => a.created.localeCompare(b.created)

/** Tasks bucketed by a key, the buckets that need attention first. */
function bucket(items: Task[], key: (task: Task) => string): [string, Task[]][] {
  const buckets = new Map<string, Task[]>()
  for (const task of items) buckets.set(key(task), [...(buckets.get(key(task)) ?? []), task])
  return [...buckets.entries()]
}

/** Agents that need attention first; groups in the order their first task was created. */
const byAttention = ([a, ta]: [string, Task[]], [b, tb]: [string, Task[]]) => rank(ta) - rank(tb) || a.localeCompare(b)
const firstCreated = (group: Task[]) => group.map((task) => task.created).sort()[0]
const byCreation = ([, ta]: [string, Task[]], [, tb]: [string, Task[]]) => firstCreated(ta).localeCompare(firstCreated(tb))

function rows(): Row[] {
  return bucket(tasks, (task) => agentName(task.origin.session)).sort(byAttention).flatMap(([name, own], index): Row[] => [
    ...(index > 0 ? [{ kind: "gap" } as const, { kind: "gap" } as const] : []),
    { kind: "agent", name, tasks: own },
    { kind: "gap" },
    ...own
      .filter((task) => !task.group)
      .sort(inOrder)
      .map((task, index): Row => ({ kind: "task", task, depth: 1, number: index + 1 })),
    ...bucket(
      own.filter((task) => task.group),
      (task) => task.group,
    ).sort(byCreation).flatMap(([group, grouped], at): Row[] => [
      ...(at > 0 || own.some((task) => !task.group) ? [{ kind: "gap" } as const] : []),
      { kind: "group", name: group, tasks: grouped },
      ...grouped.sort(inOrder).map((task, index): Row => ({ kind: "task", task, depth: 2, number: index + 1 })),
    ]),
  ])
}

function taskIds(all: Row[]): string[] {
  return all.flatMap((row) => (row.kind === "task" ? [row.task.id] : []))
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

function drawTaskRow(frame: Frame, area: Rect, y: number, task: Task, depth: number, number: number): void {
  const selected = task.id === highlighted
  const bg = selected ? C.raised : undefined
  if (selected) {
    paint(frame, { x: area.x, y, columns: area.columns, rows: 1 }, { bg })
    text(frame, area.x, y, "▎", { fg: C.blue, bg })
  }
  const state = shown(task)
  const { tag, color: tagColor } = PRIORITY[task.priority]
  const right = area.x + area.columns - PAD
  const tagX = tag ? right - tag.length : right
  const x = area.x + PAD + INDENT * depth
  text(frame, x, y, `${number}`.padStart(2), { fg: C.faint, bg })
  text(frame, x + 3, y, iconOf(frame, state), { fg: SHOWN[state].color, bg })
  text(frame, x + 5, y, truncate(task.title, tagX - x - 7), { fg: state === "done" ? C.faint : C.text, bg, bold: selected })
  if (tag) text(frame, tagX, y, tag, { fg: tagColor, bg, bold: task.priority === "p0" })
}

function drawList(frame: Frame, area: Rect): void {
  const all = rows()
  const at = all.findIndex((row) => row.kind === "task" && row.task.id === highlighted)
  if (at - 1 < offset) offset = Math.max(0, at - 2)
  if (at >= offset + area.rows) offset = at + 1 - area.rows
  all.slice(offset, offset + area.rows).forEach((row, index) => {
    const y = area.y + index
    if (row.kind === "gap") return
    if (row.kind === "task") return drawTaskRow(frame, area, y, row.task, row.depth, row.number)
    const open = row.tasks.filter((task) => task.status !== "done").length
    let x = area.x + PAD
    if (row.kind === "agent") {
      const badge = appBadge(row.tasks[0].origin)
      x = text(frame, x, y, ` ${badge.label} `, { fg: "#ffffff", bg: badge.bg, bold: true }) + 1
      x = text(frame, x, y, truncate(row.name, area.x + area.columns - x - 6), fg(C.text, { bold: true }), area)
    } else {
      x = text(frame, x + INDENT, y, row.name, fg(C.muted, { bold: true }), area)
    }
    text(frame, x + 2, y, `${open}`, fg(C.faint), area)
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
  field("Status", `${iconOf(frame, state)} ${SHOWN[state].label}`, fg(SHOWN[state].color, { bold: true }))
  field("Agent", agentName(task.origin.session), fg(C.blue, { bold: true }))
  if (task.group) field("Group", task.group, fg(C.text))
  field("Priority", PRIORITY[task.priority].label, fg(PRIORITY[task.priority].color))
  const done = task.steps.filter((step) => step.status === "done").length
  line((x) => {
    text(frame, x, y, "Progress", fg(C.faint))
    const end = drawProgress(frame, x + LABEL_WIDTH, y, 16, task.steps.length ? done / task.steps.length : 0, SHOWN[state].color)
    text(frame, end + 1, y, `${done}/${task.steps.length}`, fg(SHOWN[state].color))
  })
  field("Added", `${ago(task.created)} ago`)
  field("Updated", `${ago(task.updated)} ago`)
  field("Id", task.id, fg(C.faint))
  y++

  heading("Steps")
  y++
  task.steps.forEach((step, number) => {
    const { icon, style } = STEP[step.status]
    const textStyle = step.status === "todo" ? fg(C.muted) : step.status === "done" ? fg(C.text) : style
    const indent = STEP_INDENT
    wrap(step.text, area.columns - indent).forEach((part, index) =>
      line((x) => {
        if (index === 0) {
          text(frame, x, y, `${number + 1}`.padStart(2), fg(C.faint))
          text(frame, x + 3, y, step.status === "doing" ? iconOf(frame, "active") : icon, style)
        }
        text(frame, x + indent, y, part, textStyle, area)
      }),
    )
    if (!step.note) return
    const note = step.status === "you" ? `needs you: ${step.note}` : `↳ ${step.note}`
    const noteStyle = step.status === "you" ? fg(C.pink) : fg(C.faint)
    wrap(note, area.columns - indent).forEach((part) => line((x) => text(frame, x + indent, y, part, noteStyle, area)))
  })
}

function drawHeader(frame: Frame, area: Rect): void {
  let x = text(frame, area.x + PAD, area.y, "tk", fg(C.text, { bold: true }))
  x = text(frame, x + 1, area.y, "agent tasks", fg(C.faint)) + 3
  for (const state of Object.keys(SHOWN_ORDER) as Shown[]) {
    const count = tasks.filter((task) => shown(task) === state).length
    if (count === 0) continue
    x = text(frame, x, area.y, `${SHOWN[state].icon} `, fg(SHOWN[state].color))
    x = text(frame, x, area.y, `${count} ${SHOWN[state].label}`, fg(C.muted)) + 3
  }
}

function drawFooter(frame: Frame, area: Rect): void {
  if (Date.now() < flash.until) {
    text(frame, area.x + PAD, area.y, `${flash.error ? "✕" : "✓"} ${flash.text}`, fg(flash.error ? C.red : C.green), area)
    return
  }
  const hints: [string, string][] = [
    ["↑↓", "move"],
    detailOpen ? ["esc", "hide details"] : ["enter", "show details"],
    ["r", "name agent"],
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
  const task = tasks.find((candidate) => candidate.id === highlighted)
  if (!detailOpen) {
    drawList(frame, { ...body, columns: Math.min(LIST_ALONE_MAX, body.columns) })
    drawEditor(frame, task)
    return
  }
  const listWidth = Math.min(LIST_MAX, Math.max(44, Math.floor(body.columns * 0.45)))
  const [left, rule, right] = split(body, "columns", [listWidth, 1, -1])
  drawList(frame, left)
  for (let y = rule.y; y < rule.y + rule.rows; y++) text(frame, rule.x, y, "│", fg(C.rule))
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
  else if (name === "enter") detailOpen = true
  else if (name === "escape") detailOpen = false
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
