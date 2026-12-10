import { existsSync, watch } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { agentServer } from "tui/agent"
import { Dialog, type Frame, Input, type Mouse, type Rect, type StyleInput, center, paint, runApp, split, text, truncate, wrap } from "tui"
import type { Origin } from "./origin.ts"
import { DIR, type Priority, type StepStatus, type Task, TkError, agentNames, checkText, list, nameAgent, update } from "./store.ts"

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
const LIST_MIN = 30
const DETAIL_MIN = 30
const INDENT = 2
const STEP_INDENT = 2
const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
const SPINNER_MS = 80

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
  you: { label: "needs you", icon: "◆", color: C.pink },
  stuck: { label: "stuck", icon: "▲", color: C.amber },
  blocked: { label: "blocked", icon: "✕", color: C.red },
  active: { label: "active", icon: "●", color: C.green },
  queued: { label: "incomplete", icon: "○", color: C.muted },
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

/**
 * List lines: agents at the top level, their groups indented under them, tasks under those.
 * Every line but a gap can be selected, and is known by its key.
 */
type Row =
  | { kind: "gap" }
  | { kind: "agent"; key: string; name: string; tasks: Task[] }
  | { kind: "group"; key: string; name: string; agent: string; tasks: Task[] }
  | { kind: "task"; key: string; task: Task; depth: number }
type Selectable = Exclude<Row, { kind: "gap" }>

interface Editing {
  row: Selectable
  value: string
}

let tasks: Task[] = []
let live = new Map<string, Live>()
let names: Record<string, string> = {}
let highlighted = ""
let offset = 0
let editing: Editing | null = null
let detailOpen = true
const collapsed = new Set<string>()
/** The list's width once someone drags the divider; null keeps the automatic width. */
let listWidth: number | null = null
let dragging = false
/** Where the last frame drew the divider and each selectable line, for the mouse. */
let dividerX = -1
let lineKeys = new Map<number, string>()
let flash = { text: "", error: false, until: 0 }

const agentKey = (agent: string) => `agent:${agent}`
const groupKey = (agent: string, group: string) => `group:${agent}:${group}`
const taskKey = (id: string) => `task:${id}`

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
const inOrder = (a: Task, b: Task) => a.order - b.order

function bucket(items: Task[], key: (task: Task) => string): [string, Task[]][] {
  const buckets = new Map<string, Task[]>()
  for (const task of items) buckets.set(key(task), [...(buckets.get(key(task)) ?? []), task])
  return [...buckets.entries()]
}

/** Agents that need attention first; groups in the order their first task was created. */
const byAttention = ([a, ta]: [string, Task[]], [b, tb]: [string, Task[]]) => rank(ta) - rank(tb) || a.localeCompare(b)
const firstCreated = (group: Task[]) => group.map((task) => task.created).sort()[0]
const byCreation = ([, ta]: [string, Task[]], [, tb]: [string, Task[]]) => firstCreated(ta).localeCompare(firstCreated(tb))

/** Tasks in order, each followed by the work agents took on under it, one level deeper. */
function taskRows(own: Task[], depth: number): Row[] {
  return own.sort(inOrder).flatMap((task, index): Row[] => [
    { kind: "task", key: taskKey(task.id), task, depth },
    ...taskRows(
      tasks.filter((child) => child.parent === task.id),
      depth + 1,
    ),
  ])
}

/** These tasks and all the work nested under them. */
function family(top: Task[]): Task[] {
  const children = tasks.filter((task) => top.some((parent) => parent.id === task.parent))
  return children.length ? [...top, ...family(children)] : top
}

/** Tasks no other listed task owns: what the user asked for. */
const topLevel = (items: Task[]) => items.filter((task) => !tasks.some((other) => other.id === task.parent))

function rows(): Row[] {
  return bucket(topLevel(tasks), (task) => agentName(task.origin.session))
    .sort(byAttention)
    .flatMap(([agent, own], index): Row[] => {
      const header: Row[] = [...(index > 0 ? [{ kind: "gap" } as const] : []), { kind: "agent", key: agentKey(agent), name: agent, tasks: own }]
      if (collapsed.has(agentKey(agent))) return header
      const loose = own.filter((task) => !task.group)
      const groups = bucket(
        own.filter((task) => task.group),
        (task) => task.group,
      )
        .sort(byCreation)
        .flatMap(([group, grouped], at): Row[] => {
          const key = groupKey(agent, group)
          // A blank line before every group and after its heading; tasks inside sit together.
          return [
            ...(at > 0 || loose.length ? [{ kind: "gap" } as const] : []),
            { kind: "group", key, name: group, agent, tasks: grouped },
            ...(collapsed.has(key) ? [] : [{ kind: "gap" } as const, ...taskRows(grouped, 2)]),
          ]
        })
      return [...header, { kind: "gap" }, ...taskRows(loose, 1), ...groups]
    })
}

const selectable = (all: Row[]): Selectable[] => all.filter((row): row is Selectable => row.kind !== "gap")
const current = (): Selectable | undefined => selectable(rows()).find((row) => row.key === highlighted)

function reload(): void {
  tasks = list()
  names = agentNames()
  live = readLive([...new Set(tasks.map((task) => task.origin.session).filter(Boolean))])
  const keys = selectable(rows()).map((row) => row.key)
  if (!keys.includes(highlighted)) highlighted = keys.find((key) => key.startsWith("task:")) ?? keys[0] ?? ""
}

/** A label on a colored background, like a tag: returns where it ends. */
function pill(frame: Frame, x: number, y: number, label: string, bg: string): number {
  return text(frame, x, y, ` ${label} `, { fg: "#111111", bg, bold: true })
}

/** A thin progress line: filled in `color`, the rest a faint track. */
function drawProgress(frame: Frame, x: number, y: number, width: number, value: number, color: string, bg?: string): number {
  const filled = Math.round(Math.max(0, Math.min(1, value)) * width)
  const at = text(frame, x, y, "━".repeat(filled), { fg: color, bg })
  return text(frame, at, y, "━".repeat(width - filled), { fg: C.rule, bg })
}

/** Paints a selected line's background and accent bar; returns the background to draw text on. */
function selection(frame: Frame, area: Rect, y: number, key: string): string | undefined {
  if (key !== highlighted) return undefined
  paint(frame, { x: area.x, y, columns: area.columns, rows: 1 }, { bg: C.raised })
  text(frame, area.x, y, "▎", { fg: C.blue, bg: C.raised })
  return C.raised
}

function drawRow(frame: Frame, area: Rect, y: number, row: Selectable): void {
  const bg = selection(frame, area, y, row.key)
  const right = area.x + area.columns - PAD
  if (row.kind === "task") {
    const { task } = row
    const state = shown(task)
    const { tag, color } = PRIORITY[task.priority]
    // Work under a task shows when it was added, at the right edge.
    const age = task.parent ? ago(task.created) : ""
    const ageX = right - age.length
    const tagX = tag ? ageX - (age ? 2 : 0) - tag.length : ageX
    const x = area.x + PAD + INDENT * row.depth
    if (task.parent) text(frame, x - INDENT, y, "└", { fg: C.faint, bg })
    text(frame, x, y, iconOf(frame, state), { fg: SHOWN[state].color, bg })
    text(frame, x + 2, y, truncate(task.title, tagX - x - 4), { fg: state === "done" ? C.faint : C.text, bg, bold: row.key === highlighted })
    if (tag) text(frame, tagX, y, tag, { fg: color, bg, bold: task.priority === "p0" })
    if (age) text(frame, ageX, y, age, { fg: C.faint, bg })
    return
  }
  const open = family(row.tasks).filter((task) => task.status !== "done").length
  const chevron = collapsed.has(row.key) ? "▸" : "▾"
  let x = area.x + PAD + (row.kind === "group" ? INDENT : 0)
  x = text(frame, x, y, `${chevron} `, { fg: C.faint, bg })
  if (row.kind === "agent") {
    const badge = appBadge(row.tasks[0].origin)
    x = text(frame, x, y, ` ${badge.label} `, { fg: "#ffffff", bg: badge.bg, bold: true }) + 1
    x = text(frame, x, y, truncate(row.name, right - x - 10), { fg: C.text, bg, bold: true })
  } else {
    x = text(frame, x, y, truncate(row.name, right - x - 10), { fg: C.muted, bg, bold: true })
  }
  const needs = family(row.tasks).filter((task) => shown(task) === "you").length
  x = text(frame, x + 2, y, `${open}`, { fg: C.faint, bg })
  if (needs && collapsed.has(row.key)) text(frame, x + 2, y, `◆ ${needs}`, { fg: C.pink, bg })
}

function drawList(frame: Frame, area: Rect): void {
  const all = rows()
  const at = all.findIndex((row) => row.kind !== "gap" && row.key === highlighted)
  const end = at
  if (at - 1 < offset) offset = Math.max(0, at - 2)
  if (end >= offset + area.rows) offset = end + 1 - area.rows
  lineKeys = new Map()
  all.slice(offset, offset + area.rows).forEach((row, index) => {
    if (row.kind === "gap") return
    lineKeys.set(area.y + index, row.key)
    drawRow(frame, area, area.y + index, row)
  })
}

function detailWriter(frame: Frame, area: Rect) {
  let y = area.y
  const line = (draw: (x: number) => void) => {
    if (y < area.y + area.rows) draw(area.x)
    y++
  }
  return {
    line,
    space: () => {
      y++
    },
    y: () => y,
    title: (value: string) => {
      for (const part of wrap(value, area.columns).slice(0, 2)) line((x) => text(frame, x, y, part, fg(C.text, { bold: true }), area))
    },
    heading: (label: string) => line((x) => text(frame, x, y, label, fg(C.text, { bold: true }), area)),
    /** A label and its value, the values lined up in one column. */
    field: (label: string, value: string, style: StyleInput = fg(C.muted)) =>
      line((x) => {
        text(frame, x, y, label, fg(C.faint))
        text(frame, x + LABEL_WIDTH, y, value, style, area)
      }),
    progress: (label: string, done: number, total: number, color: string) =>
      line((x) => {
        text(frame, x, y, label, fg(C.faint))
        const end = drawProgress(frame, x + LABEL_WIDTH, y, 16, total ? done / total : 0, color)
        text(frame, end + 1, y, `${done}/${total}`, fg(color))
      }),
  }
}

function drawTaskDetail(frame: Frame, area: Rect, task: Task): void {
  const out = detailWriter(frame, area)
  const state = shown(task)
  const done = task.steps.filter((step) => step.status === "done").length
  out.title(task.title)
  const parent = tasks.find((other) => other.id === task.parent)
  if (parent) out.line((x) => text(frame, x, out.y(), `part of ${parent.title}`, fg(C.faint), area))
  if (task.description) {
    out.space()
    for (const part of wrap(task.description, area.columns)) out.line((x) => text(frame, x, out.y(), part, fg(C.muted), area))
  }
  out.space()
  out.line((x) => {
    const y = out.y()
    let at = pill(frame, x, y, `${iconOf(frame, state)} ${SHOWN[state].label}`, SHOWN[state].color) + 2
    const { tag, color } = PRIORITY[task.priority]
    if (tag) at = text(frame, at, y, tag, fg(color, { bold: true })) + 2
    if (task.group) text(frame, at, y, `# ${task.group}`, fg(C.muted), area)
  })
  out.line((x) => {
    const y = out.y()
    let at = drawProgress(frame, x, y, 16, task.steps.length ? done / task.steps.length : 0, SHOWN[state].color)
    at = text(frame, at + 1, y, `${done}/${task.steps.length}`, fg(SHOWN[state].color)) + 3
    text(frame, at, y, `added ${ago(task.created)} · updated ${ago(task.updated)}`, fg(C.faint), area)
  })
  out.space()
  task.steps.forEach((step) => {
    const { icon, style } = STEP[step.status]
    const textStyle = step.status === "todo" ? fg(C.muted) : step.status === "done" ? fg(C.text) : style
    const needsYou = step.status === "you"
    const label = " needs you "
    const width = area.columns - STEP_INDENT - (needsYou ? label.length + 2 : 0)
    wrap(step.text, width).forEach((part, index) =>
      out.line((x) => {
        const y = out.y()
        if (index === 0) {
          text(frame, x, y, step.status === "doing" ? iconOf(frame, "active") : icon, style)
          if (needsYou) pill(frame, x + area.columns - label.length, y, label.trim(), C.pink)
        }
        text(frame, x + STEP_INDENT, y, part, textStyle, area)
      }),
    )
    if (!step.note) return
    const noteStyle = needsYou ? fg(C.pink) : fg(C.faint)
    const note = needsYou ? step.note : `↳ ${step.note}`
    wrap(note, area.columns - STEP_INDENT).forEach((part) => out.line((x) => text(frame, x + STEP_INDENT, out.y(), part, noteStyle, area)))
  })
  const under = tasks.filter((child) => child.parent === task.id).sort(inOrder)
  if (under.length === 0) return
  out.space()
  out.heading("Work under this task")
  for (const child of under) {
    const childState = shown(child)
    out.line((x) => {
      const y = out.y()
      text(frame, x, y, iconOf(frame, childState), fg(SHOWN[childState].color))
      const end = text(frame, x + 2, y, child.title, fg(childState === "done" ? C.faint : C.text), area)
      const by = child.origin.session === task.origin.session ? "" : `${agentName(child.origin.session)} · `
      text(frame, end + 2, y, `${by}${ago(child.created)}`, fg(C.faint), area)
    })
  }
}

/** An agent's or a group's summary: how its tasks stand, and the tasks themselves. */
function drawGroupDetail(frame: Frame, area: Rect, row: Exclude<Selectable, { kind: "task" }>): void {
  const out = detailWriter(frame, area)
  const done = row.tasks.filter((task) => task.status === "done").length
  out.title(row.name)
  out.space()
  out.line((x) => {
    const y = out.y()
    let at = row.kind === "agent" ? pill(frame, x, y, appBadge(row.tasks[0].origin).label, appBadge(row.tasks[0].origin).bg) + 2 : x
    for (const state of Object.keys(SHOWN_ORDER) as Shown[]) {
      const count = row.tasks.filter((task) => shown(task) === state).length
      if (count) at = text(frame, at, y, `${SHOWN[state].icon} ${count}`, fg(SHOWN[state].color)) + 3
    }
  })
  out.line((x) => {
    const at = drawProgress(frame, x, out.y(), 16, row.tasks.length ? done / row.tasks.length : 0, C.green)
    text(frame, at + 1, out.y(), `${done}/${row.tasks.length} done`, fg(C.green))
  })
  out.space()
  for (const task of [...row.tasks].sort(inOrder)) {
    const state = shown(task)
    out.line((x) => {
      text(frame, x, out.y(), iconOf(frame, state), fg(SHOWN[state].color))
      text(frame, x + 2, out.y(), task.title, fg(state === "done" ? C.faint : C.text), area)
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
    x = text(frame, x, area.y, `${count} ${SHOWN[state].label}`, fg(C.muted)) + 3
  }
}

function drawFooter(frame: Frame, area: Rect, row: Selectable | undefined): void {
  if (Date.now() < flash.until) {
    text(frame, area.x + PAD, area.y, `${flash.error ? "✕" : "✓"} ${flash.text}`, fg(flash.error ? C.red : C.green), area)
    return
  }
  const details = detailOpen ? "hide details" : "show details"
  const toggles: [string, string][] =
    row && row.kind !== "task"
      ? [
          ["enter", collapsed.has(row.key) ? "expand" : "collapse"],
          ["esc", details],
        ]
      : [["enter/esc", details]]
  const hints: [string, string][] = [
    ["↑↓", "move"],
    ...toggles,
    ["r", "rename"],
    ["q", "quit"],
  ]
  let x = area.x + PAD
  for (const [key, label] of hints) {
    x = text(frame, x, area.y, key, fg(C.text, { bold: true }))
    x = text(frame, x + 1, area.y, label, fg(C.faint)) + 3
  }
}

const EDITOR_TITLE: Record<Selectable["kind"], string> = { task: " Rename task ", agent: " Rename agent ", group: " Rename group " }
const EDITOR_HINT: Record<Selectable["kind"], string> = {
  task: "The outcome in plain words",
  agent: "Empty goes back to the chat title",
  group: "A theme in plain words",
}

function drawEditor(frame: Frame): void {
  const open = editing
  Dialog.Root(
    frame,
    {
      id: "editor",
      open: open !== null,
      title: open ? EDITOR_TITLE[open.row.kind] : "",
      onOpenChange: (isOpen) => {
        if (!isOpen) editing = null
        frame.redraw()
      },
    },
    (root) =>
      Dialog.Content(root, center(frame.rect, Math.min(64, frame.rect.columns - 4), 5), (content) => {
        if (!open) return
        const inside = { ...content.rect, x: content.rect.x + 1, columns: content.rect.columns - 2 }
        Input.Root(
          frame,
          {
            id: "editor-input",
            label: EDITOR_TITLE[open.row.kind].trim(),
            value: open.value,
            autoFocus: true,
            placeholder: EDITOR_HINT[open.row.kind],
            onValueChange: (value) => {
              open.value = value
            },
            onSubmit: (value) => save(open.row, value),
          },
          (input) => Input.Field(input, { ...inside, rows: 1 }),
        )
        text(frame, inside.x, inside.y + 2, "enter saves · esc cancels", fg(C.faint), inside)
      }),
  )
}

/** Renames what a row stands for: a task's title, an agent's name, or a group across its tasks. */
function rename(row: Selectable, value: string): string {
  if (row.kind === "task") {
    const title = checkText(value, "title")
    update(row.task.id, (stored) => {
      stored.title = title
      return `renamed to ${title}`
    })
    return "Task renamed"
  }
  if (row.kind === "agent") {
    nameAgent(row.tasks[0].id, value)
    collapsed.delete(row.key)
    return value.trim() ? `Agent renamed to ${value.trim()}` : "Agent name cleared"
  }
  const group = checkText(value, "group")
  for (const task of row.tasks) {
    update(task.id, (stored) => {
      stored.group = group
      return `moved to group ${group}`
    })
  }
  return `Group renamed to ${group}`
}

function save(row: Selectable, value: string): void {
  try {
    flash = { text: rename(row, value), error: false, until: Date.now() + FLASH_MS }
  } catch (error) {
    if (!(error instanceof TkError)) throw error
    flash = { text: error.message, error: true, until: Date.now() + FLASH_MS }
  }
  editing = null
  reload()
  if (row.kind === "task") highlighted = row.key
}

export function view(frame: Frame): void {
  const [header, , body, , footer] = split(frame.rect, "rows", [1, 1, -1, 1, 1])
  const row = current()
  drawHeader(frame, header)
  drawFooter(frame, footer, row)
  if (tasks.length === 0) {
    text(frame, PAD, body.y + 1, "No tasks yet.", fg(C.text, { bold: true }))
    text(frame, PAD, body.y + 2, `Agents add them with tk start <id> "<title>" "<step>" ...`, fg(C.faint))
    return
  }
  if (!detailOpen) {
    dividerX = -1
    drawList(frame, { ...body, columns: Math.min(LIST_ALONE_MAX, body.columns) })
  } else {
    const auto = Math.min(LIST_MAX, Math.max(44, Math.floor(body.columns * 0.45)))
    const width = Math.min(body.columns - DETAIL_MIN, Math.max(LIST_MIN, listWidth ?? auto))
    const [left, rule, right] = split(body, "columns", [width, 1, -1])
    dividerX = rule.x
    drawList(frame, left)
    const ruleStyle = fg(dragging ? C.blue : C.rule)
    for (let y = rule.y; y < rule.y + rule.rows; y++) text(frame, rule.x, y, "│", ruleStyle)
    const area = { ...right, x: right.x + PAD + 1, columns: right.columns - PAD * 2 - 1 }
    if (row?.kind === "task") drawTaskDetail(frame, area, row.task)
    else if (row) drawGroupDetail(frame, area, row)
  }
  drawEditor(frame)
}

function move(by: number): void {
  const keys = selectable(rows()).map((row) => row.key)
  const at = keys.indexOf(highlighted)
  highlighted = keys[Math.min(keys.length - 1, Math.max(0, at + by))] ?? highlighted
}

function enter(): void {
  const row = current()
  if (!row || row.kind === "task") {
    detailOpen = !detailOpen
    return
  }
  if (collapsed.has(row.key)) collapsed.delete(row.key)
  else collapsed.add(row.key)
}

function startRename(): void {
  const row = current()
  if (!row) return
  const value = row.kind === "task" ? row.task.title : row.kind === "group" ? row.name : (names[row.tasks[0].origin.session] ?? row.name)
  editing = { row, value }
}

/** Drag the divider to resize, click a line to select it (a second click folds a heading), wheel to move. */
function mouse(event: Mouse): boolean {
  if (event.action === "scroll-down") move(1)
  else if (event.action === "scroll-up") move(-1)
  else if (event.action === "press" && Math.abs(event.x - dividerX) <= 1) dragging = true
  else if (event.action === "drag" && dragging) listWidth = event.x
  else if (event.action === "release") dragging = false
  else if (event.action === "press") {
    const key = lineKeys.get(event.y)
    if (!key) return false
    if (key === highlighted) enter()
    else highlighted = key
  } else return false
  return true
}

export function keys(key: { name: string; text?: string; mouse?: Mouse }, stop: () => void): boolean {
  if (editing) return false
  if (key.name === "mouse" && key.mouse) return mouse(key.mouse)
  const name = key.name === "char" ? key.text : key.name
  if (name === "q") stop()
  else if (name === "down" || name === "j") move(1)
  else if (name === "up" || name === "k") move(-1)
  else if (name === "r") startRename()
  else if (name === "enter") enter()
  else if (name === "escape") detailOpen = !detailOpen
  else return false
  return true
}

export function startUi(): void {
  reload()
  const app = runApp({
    view,
    mouse: true,
    // `tk mcp` lets an agent read and drive this viewer while it runs.
    agent: agentServer({ name: "tk", allow: () => true }),
    keys: (key) => keys(key, () => app.stop()),
  })
  const refresh = () => {
    reload()
    app.redraw()
  }
  watch(DIR, refresh)
  setInterval(refresh, REFRESH_MS)
  app.done().then((code) => process.exit(code))
}

export const loadForTest = reload
