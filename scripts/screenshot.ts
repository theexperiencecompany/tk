// Renders the viewer on made-up tasks and writes docs/screenshot.svg (converted to PNG for the README), for the README.
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.TK_DIR = mkdtempSync(join(tmpdir(), "tk-shot-"))
process.env.CONDUCTOR_WORKSPACE_ID = "demo"
const { createTestApp } = await import("tui")
const store = await import("../src/store.ts")
const ui = await import("../src/ui.ts")

function as(session: string, run: () => void): void {
  process.env.CONDUCTOR_SESSION_ID = session
  run()
}

const normal = { priority: "p2", description: "", parent: "", group: "" } as const
as("agent-a", () => {
  store.create("signins", "Stop app sign-outs", ["Find why it signed out", "Renew before expiry", "Tell the user once"], {
    ...normal,
    priority: "p1",
    group: "Quieter messages",
    description: "You asked why PostHog signed out. Apps should renew before they expire and say so once if one fails.",
  })
  store.create("one-message", "One message instead of nine", ["Collect questions", "Send them together"], {
    ...normal,
    priority: "p1",
    group: "Quieter messages",
  })
  store.create("renew-job", "Renew tokens on a schedule", ["Find expiring tokens", "Renew them"], { ...normal, parent: "signins" })
  store.create("action-page", "Act on email from a message", ["Prototype the page", "Pick a design", "Build it"], {
    ...normal,
    group: "Email",
  })
  store.nameAgent("signins", "Notifications cleanup")
})
as("agent-b", () => {
  store.create("tracker", "Task tracker for agents", ["Store and commands", "Viewer", "Polish"], normal)
  store.nameAgent("tracker", "Agent tools")
})
store.update("signins", (task) => {
  task.steps[0].status = "done"
  task.steps[0].note = "token refresh never ran"
  task.steps[1].status = "doing"
  return "progress"
})
store.update("renew-job", (task) => {
  task.steps[0].status = "doing"
  return "progress"
})
store.update("action-page", (task) => {
  task.steps[0].status = "done"
  task.steps[1].status = "you"
  task.steps[1].note = "Pick one of the two prototypes"
  return "needs you"
})
store.update("tracker", (task) => {
  for (const step of task.steps) step.status = "done"
  task.status = "done"
  return "done"
})

ui.loadForTest()
const COLUMNS = 120
const ROWS = 26
const app = createTestApp({ view: ui.view, keys: (key) => ui.keys(key, () => {}), columns: COLUMNS, rows: ROWS })
app.settle()

const CELL_W = 8.43
const CELL_H = 19
const BACKGROUND = "#0b0d10"
const hex = (color: unknown, fallback: string) =>
  typeof color === "number" ? `#${color.toString(16).padStart(6, "0")}` : typeof color === "string" && color ? color : fallback
const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
const parts: string[] = []
for (let y = 0; y < ROWS; y++) {
  for (let x = 0; x < COLUMNS; x++) {
    const cell = app.cell(x, y)
    const bg = hex(cell.bg, "")
    if (bg) parts.push(`<rect x="${x * CELL_W}" y="${y * CELL_H}" width="${CELL_W + 0.5}" height="${CELL_H}" fill="${bg}"/>`)
    if (cell.text && cell.text !== " ") {
      const weight = cell.bold ? ' font-weight="700"' : ""
      parts.push(`<text x="${x * CELL_W}" y="${y * CELL_H + 14}" fill="${hex(cell.fg, "#d4d4d4")}"${weight}>${escape(cell.text)}</text>`)
    }
  }
}
const width = COLUMNS * CELL_W
const height = ROWS * CELL_H
writeFileSync(
  new URL("../docs/screenshot.svg (converted to PNG for the README)", import.meta.url),
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="Menlo, monospace" font-size="14">` +
    `<rect width="${width}" height="${height}" fill="${BACKGROUND}"/>${parts.join("")}</svg>\n`,
)
console.log(app.screen().join("\n"))
