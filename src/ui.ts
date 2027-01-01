import { spawnSync } from "node:child_process"
import { existsSync, watch } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { agentServer } from "tui/agent"
import { Dialog, type Frame, Input, type Mouse, type Rect, ScrollArea, type StyleInput, center, paint, runApp, split, text as drawText, truncate, wrap } from "tui"
import type { Origin } from "./origin.ts"
import { DIR, PRIORITIES, type Priority, type Step, type StepStatus, type Task, TkError, agentNames, checkText, list, nameSession, remove, removeStep, restore, restoreStep, update } from "./store.ts"

const CONDUCTOR_DB = join(homedir(), "Library", "Application Support", "com.conductor.app", "conductor.db")
const OPENCODE_DB = join(homedir(), ".local", "share", "opencode", "opencode.db")
const OPENCODE_PREFIX = "ses_"
const REFRESH_MS = 5_000
const STUCK_AFTER_MS = 20 * 60_000
const FLASH_MS = 3_000
const PAD = 3
const LIST_MAX = 66
const LIST_ALONE_MAX = 100
const LIST_MIN = 30
const DETAIL_MIN = 30
const INDENT = 2
const STEP_INDENT = 2
const BAR = 6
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
/** The background of the details line the keys are on, while it draws: text keeps it unless it brings its own. */
let lineBg: string | undefined
function text(frame: Frame, x: number, y: number, value: string, style: StyleInput = {}, clip?: Rect): number {
  const own = style as { bg?: unknown }
  return drawText(frame, x, y, value, lineBg && own.bg === undefined ? ({ ...own, bg: lineBg } as StyleInput) : style, clip)
}
const fg = (color: string, extra: StyleInput = {}): StyleInput => ({ fg: color, ...(extra as object) }) as StyleInput

/** What a task looks like right now: its stored status, refined by its steps and its chat. */
type Shown = "human" | "stuck" | "blocked" | "active" | "queued" | "done"
const SHOWN_ORDER: Record<Shown, number> = { human: 0, stuck: 1, blocked: 2, active: 3, queued: 4, done: 5 }
const SHOWN: Record<Shown, { icon: string; color: string; label: string }> = {
  human: { label: "with a human", icon: "◆", color: C.pink },
  stuck: { label: "stuck", icon: "▲", color: C.amber },
  blocked: { label: "blocked", icon: "✕", color: C.red },
  active: { label: "active", icon: "●", color: C.green },
  queued: { label: "incomplete", icon: "○", color: C.muted },
  done: { label: "done", icon: "✓", color: C.green },
}
const STEP: Record<StepStatus, { icon: string; style: StyleInput }> = {
  done: { icon: "✓", style: fg(C.green) },
  doing: { icon: "▸", style: fg(C.amber, { bold: true }) },
  todo: { icon: "○", style: fg(C.faint) },
  blocked: { icon: "✕", style: fg(C.red, { bold: true }) },
}
/** A step's mark: a human step still to do shows as a person's, in pink. */
const markOf = (step: Step) => (step.human && step.status === "todo" ? { icon: "◆", style: fg(C.pink) } : STEP[step.status])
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
 * List lines. By theme: a heading per group (ungrouped tasks under "Ungrouped"), your asks under each.
 * By agent: a heading per agent, the asks it worked on under it. Every line but a gap is selectable by its key.
 */
type Mode = "themes" | "agents"
type Row =
  | { kind: "gap" }
  | { kind: "all"; key: string; tasks: Task[] }
  | { kind: "now"; key: string; task: Task; step: Step }
  | { kind: "agent"; key: string; name: string; session: string; tasks: Task[] }
  | { kind: "group"; key: string; name: string; tasks: Task[] }
  | { kind: "task"; key: string; task: Task }
type Selectable = Exclude<Row, { kind: "gap" | "now" }>

/** What the editor changes: a row's name, or a task's description or group. */
type Field = "name" | "description" | "group"
/** Rows that stand for something with a name: everything but the all-tasks line. */
type NamedRow = Exclude<Selectable, { kind: "all" }>
interface Editing {
  row: NamedRow
  field: Field
  value: string
}

let tasks: Task[] = []
let live = new Map<string, Live>()
let names: Record<string, string> = {}
let highlighted = ""
let offset = 0
let editing: Editing | null = null
let detailOpen = true
let mode: Mode = "themes"
const collapsed = new Set<string>()
/** The list's width once someone drags the divider; null keeps the automatic width. */
let listWidth: number | null = null
let dragging = false
/** Where the last frame drew the divider and each selectable line, for the mouse. */
let dividerX = -1
let lineKeys = new Map<number, string>()
/** What a click on each line of the details panel copies: the tk command that shows that task or step. */
let detailRefs = new Map<number, string>()
/** Where the last frame drew the details panel, and whether the pointer was over it: its bar shows on hover. */
let detailRect: Rect | null = null
let detailHover = false
let flash = { text: "", error: false, until: 0 }
/** What each delete removed, newest last, so `u` can bring them back one by one: whole tasks, or one step. */
type Deleted = { tasks: string[] } | { task: string; step: Step; index: number }
const deleted: Deleted[] = []
/** Tasks whose steps the details panel shows the other way from the default: open, but folded once done. */
const flipped = new Set<string>()
const folded = (task: Task) => (task.status === "done") !== flipped.has(task.id)
/** Which task a click on each line of the details panel folds or opens. */
let detailFolds = new Map<number, string>()
/** What ←/→ put the keys on: the list, or the lines of the details panel. */
let focus: "list" | "detail" = "list"
/** One thing in the details panel the keys can land on: an ask that folds, or a task or step to copy. */
interface DetailItem {
  key: string
  start: number
  end: number
  ref: string
  /** The task and step it stands for, for keys that change them. */
  task: Task | undefined
  step: Step | undefined
  /** A theme heading in All tasks: its name and its tasks. */
  group: string
  tasks: Task[]
  fold: string
  /** The ask a step sits under, for ← to go back up to. */
  parent: string
}
let detailItems: DetailItem[] = []
let detailCursor = ""
/** The details panel's scroll, and the row it belongs to: a new row starts at the top. */
let detailOffset = 0
let detailFor = ""

const UNGROUPED = "Ungrouped"
const ALL_KEY = "all"
const agentKey = (session: string) => `agent:${session}`
const groupKey = (group: string) => `group:${group}`
/** A task can sit under several agents, so its key carries the heading it sits under. */
const taskKey = (parent: string, id: string) => `${parent}>task:${id}`
/** What to paste into any agent so it can read a task, or one of its steps, with tk. */
const refOf = (task: Task, step?: Step) => `tk show ${task.id}${step ? ` ${task.steps.indexOf(step) + 1}` : ""}`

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

/** The agents whose chats decide a quiet task's state: those on a step in progress, else the one that opened it. */
function workingOn(task: Task): string[] {
  const doing = task.steps.filter((step) => step.status === "doing").map((step) => step.by).filter(Boolean)
  return [...new Set(doing.length ? doing : [task.origin.session].filter(Boolean))]
}

export function shown(task: Task, statusOf: (session: string) => string | undefined = (session) => live.get(session)?.status): Shown {
  if (task.status === "done") return "done"
  if (task.status === "blocked") return "blocked"
  if (humanTurn(task)) return "human"
  if (task.steps.every((step) => step.status === "todo")) return "queued"
  const quiet = Date.now() - Date.parse(task.updated) > STUCK_AFTER_MS
  return quiet && !workingOn(task).some((session) => statusOf(session) === "working") ? "stuck" : "active"
}

function agentName(session: string): string {
  return names[session] ?? live.get(session)?.title ?? (session ? session.slice(0, 8) : "no agent")
}

/** The app an agent runs in, as a colored tag beside its name: Conductor first, then the harness. */
function appBadge(origin: Origin | undefined): { label: string; bg: string } {
  if (origin?.host === "conductor") return { label: "Conductor", bg: "#8b5cf6" }
  const harness: Record<string, { label: string; bg: string }> = {
    opencode: { label: "OpenCode", bg: "#525252" },
    "claude-code": { label: "Claude Code", bg: "#d97757" },
    codex: { label: "Codex", bg: "#10a37f" },
    cursor: { label: "Cursor", bg: "#3b82f6" },
  }
  return (origin && harness[origin.harness]) ?? { label: "Shell", bg: "#404040" }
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

/** Tasks in the order they were created, which is the order they are meant to be done. */
const inOrder = (a: Task, b: Task) => a.order - b.order

function bucket(items: Task[], key: (task: Task) => string): [string, Task[]][] {
  const buckets = new Map<string, Task[]>()
  for (const task of items) buckets.set(key(task), [...(buckets.get(key(task)) ?? []), task])
  return [...buckets.entries()]
}

const firstCreated = (group: Task[]) => group.map((task) => task.created).sort()[0]

function taskRows(parent: string, own: Task[]): Row[] {
  return own.sort(inOrder).flatMap((task): Row[] => {
    const key = taskKey(parent, task.id)
    return [{ kind: "task", key, task }, ...happening(task).map((step) => ({ kind: "now", key, task, step }) as const)]
  })
}

/** What is happening on a task right now: the step in progress, else the human step it waits on. */
function happening(task: Task): Step[] {
  if (task.status === "done") return []
  return [task.steps.find((step) => step.status === "doing") ?? humanTurn(task)].filter((step) => step !== undefined)
}

/** The human step a task waits on: nothing in progress, and the next open step is a person's. */
function humanTurn(task: Task): Step | undefined {
  if (task.steps.some((step) => step.status === "doing")) return undefined
  const next = task.steps.find((step) => step.status !== "done")
  return next?.human ? next : undefined
}

/** Every agent that touched a task: the one that started it, and any that added a step. */
const workers = (task: Task): string[] => [...new Set([task.origin.session, ...task.steps.map((step) => step.by)].filter(Boolean))]

/** Every session the viewer reads chat state for, so a handoff's new agent has its status too. */
export function liveSessions(tasks: Task[]): string[] {
  return [...new Set(tasks.flatMap((task) => workers(task)))]
}

function headings(): Exclude<Selectable, { kind: "task" }>[] {
  if (mode === "themes")
    return bucket(tasks, (task) => task.group || UNGROUPED).map(([name, own]) => ({ kind: "group", key: groupKey(name), name, tasks: own }))
  return [...new Set(tasks.flatMap(workers))].map((session) => ({
    kind: "agent",
    key: agentKey(session),
    name: agentName(session),
    session,
    tasks: tasks.filter((task) => workers(task).includes(session)),
  }))
}

/** Headings in the order their first task was created; a blank line around each heading, tasks inside sit together. */
function rows(): Row[] {
  return [{ kind: "all", key: ALL_KEY, tasks } as const, { kind: "gap" } as const, ...headingRows()]
}

function headingRows(): Row[] {
  return headings()
    .sort((a, b) => firstCreated(a.tasks).localeCompare(firstCreated(b.tasks)))
    .flatMap((header, index): Row[] => [
      ...(index > 0 ? [{ kind: "gap" } as const] : []),
      header,
      ...(collapsed.has(header.key) ? [] : [{ kind: "gap" } as const, ...taskRows(header.key, header.tasks)]),
    ])
}

const selectable = (all: Row[]): Selectable[] => all.filter((row): row is Selectable => row.kind !== "gap" && row.kind !== "now")
const selected = (): Selectable | undefined => selectable(rows()).find((row) => row.key === highlighted)

function reload(): void {
  tasks = list()
  names = agentNames()
  live = readLive(liveSessions(tasks))
  const keys = selectable(rows()).map((row) => row.key)
  if (!keys.includes(highlighted)) highlighted = keys.find((key) => key.includes(">task:")) ?? keys[0] ?? ""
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
    const done = task.steps.filter((step) => step.status === "done").length
    // Right side, at a glance: how far along, with urgency before it.
    const count = `${done}/${task.steps.length}`.padStart(5)
    const { tag, color } = PRIORITY[task.priority]
    const barX = right - count.length - 1 - BAR
    const tagX = tag ? barX - tag.length - 2 : barX
    const x = area.x + PAD + INDENT
    text(frame, x, y, iconOf(frame, state), { fg: SHOWN[state].color, bg })
    text(frame, x + 2, y, truncate(task.title, tagX - x - 4), { fg: state === "done" ? C.faint : C.text, bg, bold: row.key === highlighted })
    if (tag) text(frame, tagX, y, tag, { fg: color, bg, bold: task.priority === "p0" })
    const progressColor = state === "done" || state === "active" ? C.green : C.muted
    drawProgress(frame, barX, y, BAR, task.steps.length ? done / task.steps.length : 0, progressColor, bg)
    text(frame, right - count.length, y, count, { fg: C.faint, bg })
    return
  }
  const open = row.tasks.filter((task) => task.status !== "done").length
  if (row.kind === "all") {
    text(frame, area.x + PAD, y, "≡ ", { fg: C.faint, bg })
    text(frame, area.x + PAD + 2, y, "All tasks", { fg: C.text, bg, bold: true })
    const label = `${open} open`
    text(frame, right - label.length, y, label, { fg: C.faint, bg })
    return
  }
  let x = text(frame, area.x + PAD, y, `${collapsed.has(row.key) ? "▸" : "▾"} `, { fg: C.faint, bg })
  if (row.kind === "agent") x = badge(frame, x, y, appBadge(originOf(row.session))) + 1
  x = text(frame, x, y, truncate(row.name, right - x - 24), { fg: C.text, bg, bold: true })
  // Right side, right to left: open tasks, then how many have steps for humans.
  const humans = forHumans(row.tasks)
  const parts: [string, string][] = [[`${open} open`, C.faint], ...(humans ? [[`◆ ${humans}`, C.pink] as [string, string]] : [])]
  let at = right
  for (const [label, color] of parts) {
    at -= label.length
    text(frame, at, y, label, { fg: color, bg })
    at -= 2
  }
}

/** The line under a task saying what is happening now, in muted text with the step's own mark. */
function drawNow(frame: Frame, area: Rect, y: number, row: Extract<Row, { kind: "now" }>): void {
  const bg = selection(frame, area, y, row.key)
  // Lined up under the task's title, so it reads as that task's current state.
  const x = area.x + PAD + INDENT + 2
  const { icon, style } = markOf(row.step)
  text(frame, x, y, row.step.status === "doing" ? iconOf(frame, "active") : icon, { ...(style as object), bg, bold: false } as StyleInput)
  text(frame, x + 2, y, truncate(row.step.text, area.x + area.columns - PAD - x - 2), { fg: C.muted, bg })
}

/** Where an agent runs: the origin of a task it started, else of one it worked on. */
function originOf(session: string): Origin | undefined {
  return (tasks.find((task) => task.origin.session === session) ?? tasks.find((task) => workers(task).includes(session)))?.origin
}

function badge(frame: Frame, x: number, y: number, app: { label: string; bg: string }): number {
  return text(frame, x, y, ` ${app.label} `, { fg: "#ffffff", bg: app.bg, bold: true })
}

function drawList(frame: Frame, area: Rect): void {
  const all = rows()
  const at = all.findIndex((row) => row.kind !== "gap" && row.key === highlighted)
  const end = all.findLastIndex((row) => row.kind !== "gap" && row.key === highlighted)
  if (at - 1 < offset) offset = Math.max(0, at - 2)
  if (end >= offset + area.rows) offset = end + 1 - area.rows
  lineKeys = new Map()
  all.slice(offset, offset + area.rows).forEach((row, index) => {
    if (row.kind === "gap") return
    lineKeys.set(area.y + index, row.key)
    if (row.kind === "now") drawNow(frame, area, area.y + index, row)
    else drawRow(frame, area, area.y + index, row)
  })
}

const itemKey = (fold: string, ref: string) => (fold ? `fold:${fold}` : ref)

/**
 * Writes the details panel's lines, or only counts them for the scroll area: `drawing` false skips
 * drawing, and `offset` is how many rows scrolled above the view.
 */
function detailWriter(frame: Frame, area: Rect, offset = 0, drawing = true) {
  let at = 0
  let ref = ""
  let task: Task | undefined
  let step: Step | undefined
  let fold = ""
  let parent = ""
  let group = ""
  let groupTasks: Task[] = []
  let theme = ""
  const y = () => area.y + at - offset
  if (drawing) {
    detailRefs = new Map()
    detailFolds = new Map()
  } else detailItems = []
  const line = (draw: (x: number) => void) => {
    const row = y()
    const key = itemKey(fold, ref)
    if (!drawing && key) {
      const last = detailItems.at(-1)
      // A task's heading lines stay one item across the blank lines between them.
      if (last?.key === key) last.end = at
      else
        detailItems.push({ key, start: at, end: at, ref, task, step, group, tasks: groupTasks, fold, parent: group ? "" : fold ? theme : parent })
    }
    if (drawing && row >= area.y && row < area.y + area.rows) {
      if (focus === "detail" && key && key === detailCursor) {
        paint(frame, { x: area.x - 2, y: row, columns: area.columns + 2, rows: 1 }, { bg: C.raised })
        text(frame, area.x - 2, row, "▎", { fg: C.blue, bg: C.raised })
        lineBg = C.raised
      }
      try {
        draw(area.x)
      } finally {
        lineBg = undefined
      }
      if (fold) detailFolds.set(row, fold)
      else if (ref) detailRefs.set(row, ref)
    }
    at++
  }
  return {
    line,
    /** Lines drawn from here on copy this reference when clicked. */
    refer: (of?: Task, stepOf?: Step) => {
      ref = of ? refOf(of, stepOf) : ""
      task = of
      step = stepOf
      fold = ""
      group = ""
    },
    /** A theme heading: lines from here fold or open the theme, and the asks under it go back up to it. */
    theme: (name: string, own: Task[]) => {
      ref = ""
      task = undefined
      step = undefined
      group = name
      groupTasks = own
      fold = groupKey(name)
      theme = itemKey(fold, "")
    },
    /** Lines drawn from here on fold or open this task's steps when clicked, until the next refer. */
    folds: (id: string) => {
      fold = id
      parent = itemKey(id, "")
    },
    space: () => {
      at++
    },
    y,
    total: () => at,
    title: (value: string) => {
      for (const part of wrap(value, area.columns).slice(0, 2)) line((x) => text(frame, x, y(), part, fg(C.text, { bold: true }), area))
    },
  }
}

function drawTaskDetail(frame: Frame, area: Rect, task: Task, offset = 0, paint = true): number {
  const out = detailWriter(frame, area, offset, paint)
  out.refer(task)
  const state = shown(task)
  const done = task.steps.filter((step) => step.status === "done").length
  out.title(task.title)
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
    if (task.group) text(frame, at, y, task.group, fg(C.muted), area)
  })
  out.line((x) => {
    let at = x
    for (const session of workers(task)) {
      if (at > x + area.columns - 12) break
      at = badge(frame, at, out.y(), appBadge(originOf(session))) + 1
      at = text(frame, at, out.y(), truncate(agentName(session), 24), fg(C.muted)) + 3
    }
  })
  out.line((x) => {
    const y = out.y()
    let at = drawProgress(frame, x, y, 16, task.steps.length ? done / task.steps.length : 0, SHOWN[state].color)
    at = text(frame, at + 1, y, `${done}/${task.steps.length}`, fg(SHOWN[state].color)) + 3
    text(frame, at, y, `added ${ago(task.created)} · updated ${ago(task.updated)}`, fg(C.faint), area)
  })
  out.space()
  for (const step of task.steps) {
    out.refer(task, step)
    drawStep(frame, out, area, step, step.by === task.origin.session ? "" : step.by)
  }
  return out.total()
}

/** How a step sits: under its task with an arrow (in a heading's overview); brief drops who, when, and notes but a human step's. */
interface StepLayout {
  nested: boolean
  brief: boolean
}
const OWN_STEP: StepLayout = { nested: false, brief: false }
const NEST = "  ↳ "

/** One step: its mark, text, a needs-you tag, who added it (when it is not the owner) and when, then its note. */
function drawStep(frame: Frame, out: ReturnType<typeof detailWriter>, outer: Rect, step: Step, by: string, layout = OWN_STEP): void {
  const lead = layout.nested ? NEST.length : 0
  const area = { ...outer, x: outer.x + lead, columns: outer.columns - lead }
  const { icon, style } = markOf(step)
  const textStyle = step.status === "todo" ? fg(C.muted) : step.status === "done" ? fg(C.text) : style
  const human = step.human && step.status !== "done"
  const label = human ? "for humans" : ""
  const when = step.status === "todo" ? "" : ago(step.changed)
  const meta = layout.brief ? "" : [by && agentName(by), when].filter(Boolean).join(" · ")
  const side = meta.length + (label ? label.length + 2 : 0)
  const width = area.columns - STEP_INDENT - side - 2
  wrap(step.text, width).forEach((part, index) =>
    out.line((outerX) => {
      const y = out.y()
      const x = outerX + lead
      if (index === 0) {
        if (layout.nested) text(frame, outerX, y, NEST, fg(C.faint))
        text(frame, x, y, step.status === "doing" ? iconOf(frame, "active") : icon, style)
        const right = x + area.columns
        if (human) text(frame, right - label.length, y, label, fg(C.pink))
        text(frame, right - side, y, meta, fg(C.faint))
      }
      text(frame, x + STEP_INDENT, y, part, textStyle, area)
    }),
  )
  if (!step.note || (layout.brief && !human)) return
  const noteStyle = human ? fg(C.pink) : fg(C.faint)
  const note = human ? step.note : `↳ ${step.note}`
  wrap(note, area.columns - STEP_INDENT).forEach((part) => out.line((x) => text(frame, x + lead + STEP_INDENT, out.y(), part, noteStyle, area)))
}

/** How a set of tasks stands: a count per state and a done bar. */
function drawSummary(frame: Frame, out: ReturnType<typeof detailWriter>, own: Task[], lead: (x: number) => number): void {
  const done = own.filter((task) => task.status === "done").length
  out.line((x) => {
    let at = lead(x)
    for (const state of Object.keys(SHOWN_ORDER) as Shown[]) {
      const count = own.filter((task) => shown(task) === state).length
      if (count) at = text(frame, at, out.y(), `${SHOWN[state].icon} ${count} ${SHOWN[state].label}`, fg(SHOWN[state].color)) + 3
    }
  })
  out.line((x) => {
    const at = drawProgress(frame, x, out.y(), 16, own.length ? done / own.length : 0, C.green)
    text(frame, at + 1, out.y(), `${done}/${own.length} asks done`, fg(C.green))
  })
}

/** A task's line in an overview, with a fold chevron; a click on it folds or opens the steps under it. */
function drawFoldLine(frame: Frame, out: ReturnType<typeof detailWriter>, area: Rect, task: Task, steps: Step[]): boolean {
  const open = !folded(task)
  const state = shown(task)
  const done = task.steps.filter((step) => step.status === "done").length
  out.refer(task)
  out.folds(task.id)
  out.line((x) => {
    const y = out.y()
    const count = `${done}/${task.steps.length}`
    text(frame, x, y, steps.length ? (open ? "▾" : "▸") : " ", fg(C.faint))
    text(frame, x + 2, y, iconOf(frame, state), fg(SHOWN[state].color))
    text(frame, x + 4, y, truncate(task.title, area.columns - count.length - 6), fg(state === "done" ? C.faint : C.text, { bold: true }))
    text(frame, x + area.columns - count.length, y, count, fg(C.faint))
  })
  return open
}

/** Each ask with how far along it is, its steps under it unless folded. */
function drawOverview(frame: Frame, out: ReturnType<typeof detailWriter>, area: Rect, own: Task[]): void {
  for (const task of [...own].sort(inOrder)) {
    out.space()
    if (!drawFoldLine(frame, out, area, task, task.steps)) continue
    for (const step of task.steps) {
      out.refer(task, step)
      drawStep(frame, out, area, step, step.by === task.origin.session ? "" : step.by, { nested: true, brief: true })
    }
  }
}

/** A theme: how its asks stand, then each ask with how far along it is. */
function drawGroupDetail(frame: Frame, area: Rect, row: Extract<Selectable, { kind: "group" }>, offset = 0, paint = true): number {
  const out = detailWriter(frame, area, offset, paint)
  out.title(row.name)
  out.space()
  drawSummary(frame, out, row.tasks, (x) => x)
  drawOverview(frame, out, area, row.tasks)
  return out.total()
}

/** Every ask, under its theme heading, in the list's order. */
function drawAllDetail(frame: Frame, area: Rect, offset = 0, paint = true): number {
  const out = detailWriter(frame, area, offset, paint)
  out.title("All tasks")
  out.space()
  drawSummary(frame, out, tasks, (x) => x)
  const themes = bucket(tasks, (task) => task.group || UNGROUPED).sort((a, b) => firstCreated(a[1]).localeCompare(firstCreated(b[1])))
  for (const [name, own] of themes) {
    out.space()
    out.space()
    out.theme(name, own)
    const open = own.filter((task) => task.status !== "done").length
    const shut = flipped.has(groupKey(name))
    out.line((x) => {
      const label = `${open} open`
      text(frame, x, out.y(), shut ? "▸" : "▾", fg(C.faint))
      text(frame, x + 2, out.y(), truncate(name.toUpperCase(), area.columns - label.length - 4), fg(C.muted, { bold: true }))
      text(frame, x + area.columns - label.length, out.y(), label, fg(C.faint))
    })
    if (!shut) drawOverview(frame, out, area, own)
  }
  return out.total()
}

/** An agent's work log: every step it added or moved, under the ask it belongs to, newest ask first. */
function drawAgentDetail(frame: Frame, area: Rect, row: Extract<Selectable, { kind: "agent" }>, offset = 0, paint = true): number {
  const out = detailWriter(frame, area, offset, paint)
  out.title(row.name)
  out.space()
  drawSummary(frame, out, row.tasks, (x) => badge(frame, x, out.y(), appBadge(originOf(row.session))) + 2)
  const latest = (task: Task) => mine(task).map((step) => step.added).sort().at(-1) ?? task.created
  const mine = (task: Task): Step[] => task.steps.filter((step) => step.by === row.session)
  for (const task of [...row.tasks].sort((a, b) => latest(b).localeCompare(latest(a)))) {
    out.space()
    if (!drawFoldLine(frame, out, area, task, mine(task).length ? mine(task) : task.steps)) continue
    for (const step of mine(task)) {
      out.refer(task, step)
      drawStep(frame, out, area, step, "", { nested: true, brief: false })
    }
    if (!mine(task).length) out.line((x) => text(frame, x + STEP_INDENT, out.y(), "started this ask", fg(C.faint)))
  }
  return out.total()
}

function drawHeader(frame: Frame, area: Rect): void {
  let x = text(frame, area.x + PAD, area.y, "tk", fg(C.text, { bold: true })) + 2
  for (const [each, label] of [["themes", "By theme"], ["agents", "By agent"]] as const)
    x = text(frame, x, area.y, ` ${label} `, each === mode ? { fg: C.text, bg: C.raised, bold: true } : fg(C.faint)) + 1
  x += 2
  const counts: { icon: string; color: string; label: string; count: number }[] = [
    { icon: "◆", color: C.pink, label: "for humans", count: forHumans(tasks) },
    ...(["stuck", "blocked", "active", "queued", "done"] as const).map((state) => ({
      ...SHOWN[state],
      count: tasks.filter((task) => shown(task) === state).length,
    })),
  ]
  for (const { icon, color, label, count } of counts) {
    if (count === 0) continue
    x = text(frame, x, area.y, `${icon} `, fg(color))
    x = text(frame, x, area.y, `${count} ${label}`, fg(C.muted)) + 3
  }
}

/** Open tasks with a step for humans still to do. */
const forHumans = (own: Task[]) => own.filter((task) => task.status !== "done" && task.steps.some((step) => step.human && step.status !== "done")).length

function drawFooter(frame: Frame, area: Rect, row: Selectable | undefined): void {
  if (Date.now() < flash.until) {
    text(frame, area.x + PAD, area.y, `${flash.error ? "✕" : "✓"} ${flash.text}`, fg(flash.error ? C.red : C.green), area)
    return
  }
  if (focus === "detail") {
    let x = area.x + PAD
    const item = detailItems.find((each) => each.key === detailCursor)
    const hints: [string, string][] = [
      ["↑↓", "move"],
      ["←→", "fold/open"],
      ["enter", item?.fold ? "fold/open" : "copy"],
      ...(item?.ref ? [["c", "copy"] as [string, string]] : []),
      ...(item ? [["x", item.step ? (item.step.status === "done" ? "untick" : "tick") : "done/reopen"] as [string, string]] : []),
      ...(item ? [["d", item.step ? "delete step" : item.group ? "delete group" : "delete task"] as [string, string]] : []),
      ...(deleted.length ? [["u", undoLabel()] as [string, string]] : []),
      ["esc", "back to list"],
      ["q", "quit"],
    ]
    for (const [key, label] of hints) {
      x = text(frame, x, area.y, key, fg(C.text, { bold: true }))
      x = text(frame, x + 1, area.y, label, fg(C.faint)) + 3
    }
    return
  }
  const details = detailOpen ? "hide details" : "show details"
  const toggles: [string, string][] =
    row && row.kind !== "task" && row.kind !== "all"
      ? [
          ["enter", collapsed.has(row.key) ? "expand" : "collapse"],
          ["esc", details],
        ]
      : [["esc", details]]
  const edits: [string, string][] =
    row?.kind === "task"
      ? [["r", "rename"], ["e", "describe"], ["g", "group"], ["p", "priority"], ["x", row.task.status === "done" ? "reopen" : "done"], ["d", "delete"]]
      : row?.kind === "group"
        ? [["r", "rename"], ["x", row.tasks.every((task) => task.status === "done") ? "reopen all" : "all done"], ["d", "delete group"]]
        : row?.kind === "agent"
          ? [["r", "rename"]]
          : []
  const hints: [string, string][] = [
    ...toggles,
    ["tab", mode === "themes" ? "agents" : "themes"],
    ...(detailOpen ? [["→", "details"] as [string, string]] : []),
    ...(row?.kind === "task" ? [["c", "copy"] as [string, string]] : []),
    ...edits,
    ...(row && row.kind !== "task" && detailOpen ? [["o", row.tasks.some((task) => !folded(task)) ? "fold all" : "open all"] as [string, string]] : []),
    ...(deleted.length ? [["u", undoLabel()] as [string, string]] : []),
    ["q", "quit"],
  ]
  let x = area.x + PAD
  for (const [key, label] of hints) {
    x = text(frame, x, area.y, key, fg(C.text, { bold: true }))
    x = text(frame, x + 1, area.y, label, fg(C.faint)) + 3
  }
}

const NAME_TITLE: Record<NamedRow["kind"], string> = { task: " Rename task ", agent: " Rename agent ", group: " Rename group " }
const NAME_HINT: Record<NamedRow["kind"], string> = {
  task: "The outcome in plain words",
  agent: "Empty goes back to the chat title",
  group: "A theme in plain words",
}
const editorTitle = (open: Editing) =>
  open.field === "name" ? NAME_TITLE[open.row.kind] : open.field === "description" ? " Edit description " : " Move to group "
const editorHint = (open: Editing) =>
  open.field === "name" ? NAME_HINT[open.row.kind] : open.field === "description" ? "What was asked and why" : "Empty takes it out of its group"

function drawEditor(frame: Frame): void {
  const open = editing
  Dialog.Root(
    frame,
    {
      id: "editor",
      open: open !== null,
      title: open ? editorTitle(open) : "",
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
            label: editorTitle(open).trim(),
            value: open.value,
            autoFocus: true,
            placeholder: editorHint(open),
            onValueChange: (value) => {
              open.value = value
            },
            onSubmit: (value) => save(open, value),
          },
          (input) => Input.Field(input, { ...inside, rows: 1 }),
        )
        text(frame, inside.x, inside.y + 2, "enter saves · esc cancels", fg(C.faint), inside)
      }),
  )
}

/** Renames what a row stands for: a task's title, an agent's name, or a group across its tasks. */
function rename(row: NamedRow, value: string): string {
  if (row.kind === "task") {
    const title = checkText(value, "title")
    update(row.task.id, (stored) => {
      stored.title = title
      return `renamed to ${title}`
    })
    return "Task renamed"
  }
  if (row.kind === "agent") {
    nameSession(row.session, value)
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

/** Sets a task's description, or moves it to another group ("" takes it out). */
function edit(task: Task, field: Exclude<Field, "name">, value: string): string {
  if (field === "description") {
    const description = value.trim() ? checkText(value, "description") : ""
    update(task.id, (stored) => {
      stored.description = description
      return description ? "new description" : "description cleared"
    })
    return description ? "Description saved" : "Description cleared"
  }
  const group = value.trim() ? checkText(value, "group") : ""
  update(task.id, (stored) => {
    stored.group = group
    return group ? `moved to group ${group}` : "left its group"
  })
  // Follow the task to where it now sits.
  if (mode === "themes") highlighted = taskKey(groupKey(group || UNGROUPED), task.id)
  return group ? `Moved to ${group}` : "Taken out of its group"
}

function save(open: Editing, value: string): void {
  const { row, field } = open
  try {
    const done = field === "name" || row.kind !== "task" ? rename(row, value) : edit(row.task, field, value)
    if (field === "name" && row.kind === "group") highlighted = groupKey(value.trim())
    flash = { text: done, error: false, until: Date.now() + FLASH_MS }
  } catch (error) {
    if (!(error instanceof TkError)) throw error
    flash = { text: error.message, error: true, until: Date.now() + FLASH_MS }
  }
  editing = null
  reload()
}

/** Runs a change from a key, showing what it did or why it was refused. */
function act(change: () => string): void {
  try {
    flash = { text: change(), error: false, until: Date.now() + FLASH_MS }
  } catch (error) {
    if (!(error instanceof TkError)) throw error
    flash = { text: error.message, error: true, until: Date.now() + FLASH_MS }
  }
  reload()
}

/** The next priority round the cycle: urgent, high, normal, low. */
function cyclePriority(task: Task): string {
  const next = PRIORITIES[(PRIORITIES.indexOf(task.priority) + 1) % PRIORITIES.length]
  update(task.id, (stored) => {
    stored.priority = next
    return `priority ${next}`
  })
  return `Priority ${PRIORITY[next].label}`
}

/** Marks a task done, or reopens a finished one. */
function toggleDone(task: Task): string {
  const reopen = task.status === "done"
  update(task.id, (stored) => {
    stored.status = reopen ? "active" : "done"
    return reopen ? "reopened" : "done"
  })
  return reopen ? "Reopened" : "Marked done"
}

/** Ticks a step done, or back to do. */
function toggleStep(task: Task, step: Step): string {
  const index = task.steps.indexOf(step)
  const done = step.status !== "done"
  update(task.id, (stored) => {
    const own = stored.steps[index]
    own.status = done ? "done" : "todo"
    own.changed = new Date().toISOString()
    if (!done) stored.status = "active"
    return `step ${index + 1} ${own.status}: ${own.text}`
  })
  return done ? `Ticked "${step.text}"` : `Unticked "${step.text}"`
}

/** Marks every task in a group done, or reopens them all when they already are. */
function toggleTasks(own: Task[], group: string): string {
  const reopen = own.every((task) => task.status === "done")
  for (const task of own)
    update(task.id, (stored) => {
      stored.status = reopen ? "active" : "done"
      return reopen ? "reopened" : "done"
    })
  return reopen ? `Reopened ${group}` : `Marked ${group} done`
}

/** Deletes a task, or a group with every task in it, into the trash; `u` undoes it. */
function deleteRow(row: Selectable): string {
  if (row.kind === "agent") throw new TkError("Agents go away with their tasks; delete those instead")
  if (row.kind === "all") throw new TkError("Pick a group or a task to delete")
  return row.kind === "task" ? deleteTasks([row.task]) : deleteTasks(row.tasks, row.name)
}

/** Deletes tasks into the trash, as one step `u` undoes; `group` names the group they made up. */
function deleteTasks(own: Task[], group = ""): string {
  for (const task of own) remove(task.id)
  deleted.push({ tasks: own.map((task) => task.id) })
  const what = group ? `group ${group} and its ${plural(own.length, "task")}` : `"${own[0].title}"`
  return `Deleted ${what}. u undoes`
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`
const undoLabel = () => (deleted.length > 1 ? `undo (${deleted.length})` : "undo delete")

/** Deletes the step the details panel's keys are on; `u` puts it back. */
function deleteStep(task: Task, step: Step): string {
  const removed = removeStep(task.id, String(task.steps.indexOf(step) + 1))
  deleted.push({ task: task.id, ...removed })
  return `Deleted step "${step.text}". u undoes`
}

function undoDelete(): string {
  const undo = deleted.pop()
  if (!undo) throw new TkError("Nothing to undo")
  if ("step" in undo) {
    restoreStep(undo.task, undo.step, undo.index)
    return `Restored step "${undo.step.text}"${deleted.length ? `. ${deleted.length} more to undo` : ""}`
  }
  for (const id of undo.tasks) restore(id)
  return `Restored ${plural(undo.tasks.length, "task")}${deleted.length ? `. ${deleted.length} more to undo` : ""}`
}

export function view(frame: Frame): void {
  const [header, , body, , footer] = split(frame.rect, "rows", [1, 1, -1, 1, 1])
  const row = selected()
  detailRect = null
  detailHover = false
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
    if (row) {
      // The last column stays free for the bar, so the text doesn't reflow when it appears.
      const content = { ...area, columns: area.columns - 1 }
      if (row.key !== detailFor) {
        detailFor = row.key
        detailOffset = 0
        detailCursor = ""
        focus = "list"
      }
      const total = drawDetail(frame, content, row, 0, false)
      const cursor = detailItems.find((item) => item.key === detailCursor)
      if (focus === "detail" && !cursor) focus = "list"
      if (focus === "detail" && cursor) {
        // Keep the line the keys are on in view, with the line above it when it heads an ask.
        if (cursor.start - 1 < detailOffset) detailOffset = Math.max(0, cursor.start - 1)
        if (cursor.end >= detailOffset + content.rows) detailOffset = cursor.end + 1 - content.rows
      }
      detailRect = right
      detailHover = over(right, frame.pointer)
      const bar = detailHover && total > content.rows
      ScrollArea.Root(
        frame,
        {
          id: `detail:${row.key}`,
          label: "Details",
          total,
          scrollbar: bar,
          focusable: false,
          offset: detailOffset,
          onOffsetChange: (value) => {
            detailOffset = value
          },
        },
        (root) =>
          ScrollArea.Viewport(root, bar ? area : content, (viewport) => {
            drawDetail(frame, viewport.rect, row, viewport.api.offset())
          }),
      )
    }
  }
  drawEditor(frame)
}

/** Whether a point is inside a rect. */
function over(rect: Rect, at: { x: number; y: number }): boolean {
  return at.x >= rect.x && at.x < rect.x + rect.columns && at.y >= rect.y && at.y < rect.y + rect.rows
}

/** The selected row's details: drawn, or with `paint` false only counted. Returns their height. */
function drawDetail(frame: Frame, area: Rect, row: Selectable, offset = 0, paint = true): number {
  if (row.kind === "task") return drawTaskDetail(frame, area, row.task, offset, paint)
  if (row.kind === "group") return drawGroupDetail(frame, area, row, offset, paint)
  if (row.kind === "all") return drawAllDetail(frame, area, offset, paint)
  return drawAgentDetail(frame, area, row, offset, paint)
}

function move(by: number): void {
  const keys = selectable(rows()).map((row) => row.key)
  const at = keys.indexOf(highlighted)
  highlighted = keys[Math.min(keys.length - 1, Math.max(0, at + by))] ?? highlighted
}

function enter(): void {
  const row = selected()
  if (!row || row.kind === "task" || row.kind === "all") {
    detailOpen = !detailOpen
    return
  }
  if (collapsed.has(row.key)) collapsed.delete(row.key)
  else collapsed.add(row.key)
}

function startEdit(field: Field): void {
  const row = selected()
  if (!row || row.kind === "all") return
  if (field !== "name") {
    if (row.kind === "task") editing = { row, field, value: field === "description" ? row.task.description : row.task.group }
    return
  }
  const value = row.kind === "task" ? row.task.title : row.kind === "group" ? row.name : (names[row.session] ?? row.name)
  editing = { row, field, value }
}

/** Folds every ask the details panel shows, or opens them all when they are already folded. */
function foldAll(): void {
  const row = selected()
  if (!row || row.kind === "task" || !detailOpen) return
  const own = row.tasks
  const fold = own.some((task) => !folded(task))
  for (const task of own) {
    // Flipped means "the other way from its default", so set it to whatever lands on `fold`.
    if ((task.status === "done") !== fold) flipped.add(task.id)
    else flipped.delete(task.id)
  }
}

/** Runs a change on the selected task; headings ignore task-only keys. */
function onTask(change: (task: Task) => string): void {
  const row = selected()
  if (row?.kind === "task") act(() => change(row.task))
}

/** Drag the divider to resize, click a line to select it (a second click folds a heading), wheel to move. */
function mouse(event: Mouse): boolean {
  // Showing or hiding the details bar is the only reason a move needs a frame.
  if (event.action === "move") return detailRect !== null && over(detailRect, event) !== detailHover
  // The details panel scrolls itself: a wheel at its end must not move the list's selection.
  if ((event.action === "scroll-down" || event.action === "scroll-up") && dividerX >= 0 && event.x > dividerX) return true
  if (event.action === "scroll-down") move(1)
  else if (event.action === "scroll-up") move(-1)
  else if (event.action === "press" && Math.abs(event.x - dividerX) <= 1) dragging = true
  else if (event.action === "drag" && dragging) listWidth = event.x
  else if (event.action === "release") dragging = false
  else if (event.action === "press" && dividerX >= 0 && event.x > dividerX) {
    const fold = detailFolds.get(event.y)
    const ref = detailRefs.get(event.y)
    if (!fold && !ref) return false
    focus = "detail"
    detailCursor = itemKey(fold ?? "", ref ?? "")
    if (fold) toggleFold(fold)
    else if (ref) copy(ref)
  } else if (event.action === "press") {
    const key = lineKeys.get(event.y)
    if (!key) return false
    focus = "list"
    const row = selectable(rows()).find((each) => each.key === key)
    if (row?.kind === "task") copy(refOf(row.task))
    if (key === highlighted) enter()
    else highlighted = key
  } else return false
  return true
}

/** Deletes the list's selected row, then lands on the next line after it, else the one before. */
function deleteSelected(): void {
  const row = selected()
  if (!row) return
  const keys = selectable(rows()).map((each) => each.key)
  const gone = (key: string) => key === row.key || key.startsWith(`${row.key}>`)
  const at = keys.indexOf(row.key)
  const next = keys.slice(at).find((key) => !gone(key)) ?? keys.slice(0, at).findLast((key) => !gone(key))
  act(() => deleteRow(row))
  if (next && row.kind !== "agent" && row.kind !== "all") highlighted = next
}

function toggleFold(id: string): void {
  if (flipped.has(id)) flipped.delete(id)
  else flipped.add(id)
}

/** Keys while the details panel has them: move, fold and open with ←/→, copy, and ← or esc back to the list. */
function detailKeys(name: string | undefined): boolean {
  const at = detailItems.findIndex((item) => item.key === detailCursor)
  const item = detailItems[at]
  if (!item) {
    focus = "list"
    return false
  }
  const open = isOpen(item)
  if (name === "down" || name === "j") detailCursor = (detailItems[at + 1] ?? item).key
  else if (name === "up" || name === "k") detailCursor = (detailItems[at - 1] ?? item).key
  else if (name === "right" || name === "l") {
    if (item.fold && !open) toggleFold(item.fold)
  } else if (name === "left" || name === "h") {
    if (open) toggleFold(item.fold)
    else if (item.parent) detailCursor = item.parent
    else focus = "list"
  } else if (name === "escape") focus = "list"
  else if (name === "enter" || name === "space" || name === " ") {
    if (item.fold) toggleFold(item.fold)
    else copy(item.ref)
  } else if (name === "c") {
    if (item.ref) copy(item.ref)
  } else if (name === "x") act(() => toggleItem(item))
  else if (name === "d" || name === "delete" || name === "backspace") deleteItem(item, at)
  else return false
  return true
}

/** Whether a details line that folds is open: a theme stays open until folded, a task's default depends on whether it is done. */
function isOpen(item: DetailItem): boolean {
  if (item.group) return !flipped.has(item.fold)
  return item.fold !== "" && item.task !== undefined && !folded(item.task)
}

function toggleItem(item: DetailItem): string {
  if (item.group) return toggleTasks(item.tasks, item.group)
  if (!item.task) throw new TkError("Nothing to tick here")
  return item.step ? toggleStep(item.task, item.step) : toggleDone(item.task)
}

/** Deletes what a details line stands for: a step, a task, or a theme with its tasks. */
function deleteItem(item: DetailItem, at: number): void {
  const row = selected()
  const { task, step } = item
  // The selected task's own heading: delete it as the list would, so the list moves on too.
  if (task && !step && row?.kind === "task" && row.task.id === task.id) return deleteSelected()
  // Land on the next line that stays, else the one above. Steps go by number, so the next step takes this one's key.
  const goes = (other: DetailItem) =>
    item.group ? other.group === item.group || item.tasks.includes(other.task as Task) : step ? false : other.task?.id === task?.id
  const next = step ? (detailItems[at + 1]?.step && detailItems[at + 1].task?.id === task?.id ? item : undefined) : detailItems.slice(at + 1).find((other) => !goes(other))
  const land = next ?? detailItems[at - 1]
  if (item.group) act(() => deleteTasks(item.tasks, item.group))
  else if (task && step) act(() => deleteStep(task, step))
  else if (task) act(() => deleteTasks([task]))
  else return
  if (land) detailCursor = land.key
}

/** Puts a tk reference on the clipboard, to paste into any agent. */
function copy(ref: string): void {
  const result = spawnSync("pbcopy", { input: ref })
  const failed = result.error ?? (result.status !== 0 ? new Error(`pbcopy exited ${result.status}`) : null)
  flash = failed
    ? { text: `Couldn't copy: ${failed.message}`, error: true, until: Date.now() + FLASH_MS }
    : { text: `Copied "${ref}". Paste it to any agent`, error: false, until: Date.now() + FLASH_MS }
}

export function keys(key: { name: string; text?: string; ctrl?: boolean; alt?: boolean; mouse?: Mouse }, stop: () => void): boolean {
  if (key.ctrl && key.name === "char" && key.text === "c") {
    stop()
    return true
  }
  if (editing) return false
  if (key.name === "mouse" && key.mouse) return mouse(key.mouse)
  if (key.ctrl || key.alt) return false
  const name = key.name === "char" ? key.text : key.name
  if (focus === "detail" && detailKeys(name)) return true
  if (name === "q") stop()
  else if ((name === "right" || name === "l") && detailOpen && detailItems.length) {
    focus = "detail"
    if (!detailItems.some((item) => item.key === detailCursor)) detailCursor = detailItems[0].key
  }
  else if (name === "down" || name === "j") move(1)
  else if (name === "up" || name === "k") move(-1)
  else if (name === "r") startEdit("name")
  else if (name === "e") startEdit("description")
  else if (name === "g") startEdit("group")
  else if (name === "p") onTask(cyclePriority)
  else if (name === "x") {
    const row = selected()
    if (row?.kind === "task") act(() => toggleDone(row.task))
    else if (row?.kind === "group") act(() => toggleTasks(row.tasks, row.name))
  }
  else if (name === "d" || name === "delete" || name === "backspace") deleteSelected()
  else if (name === "u") act(undoDelete)
  else if (name === "o") foldAll()
  else if (name === "c" && !key.ctrl && !key.alt) {
    const row = selected()
    if (row?.kind === "task") copy(refOf(row.task))
  }
  else if (name === "enter") enter()
  else if (name === "escape") detailOpen = !detailOpen
  else if (name === "tab") mode = mode === "themes" ? "agents" : "themes"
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
