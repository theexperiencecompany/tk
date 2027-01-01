import assert from "node:assert/strict"
import { test } from "node:test"
import type { Origin } from "../src/origin.ts"
import type { Step, Task } from "../src/store.ts"
import { liveSessions, shown } from "../src/ui.ts"

const QUIET = new Date(Date.now() - 21 * 60_000).toISOString()

const origin = (session: string): Origin => ({
  harness: "claude-code",
  host: "conductor",
  session,
  workspace: "",
  rexBlock: "",
  repo: "",
  branch: "",
  cwd: "",
})

const step = (text: string, status: Step["status"], by: string, human = false): Step => ({
  text,
  status,
  note: "",
  by,
  added: QUIET,
  changed: QUIET,
  human,
})

const task = (steps: Step[], session = "A"): Task => ({
  id: "demo",
  title: "Handoff",
  status: "active",
  group: "",
  priority: "p2",
  description: "",
  order: 0,
  origin: origin(session),
  created: QUIET,
  updated: QUIET,
  steps,
  log: [],
})

const statuses = (map: Record<string, string>) => (session: string) => map[session]

test("a quiet task stays active while the agent on the doing step is working", () => {
  const handedOff = task([step("Opened", "done", "A"), step("Took over", "doing", "B")])
  assert.equal(shown(handedOff, statuses({ A: "idle", B: "working" })), "active")
})

test("a quiet task is stuck when the agent on the doing step is idle, even if the owner works", () => {
  const handedOff = task([step("Opened", "done", "A"), step("Took over", "doing", "B")])
  assert.equal(shown(handedOff, statuses({ A: "working", B: "idle" })), "stuck")
})

test("a quiet task with nobody working on its doing step is stuck", () => {
  const handedOff = task([step("Opened", "done", "A"), step("Took over", "doing", "B")])
  assert.equal(shown(handedOff, statuses({ A: "idle", B: "idle" })), "stuck")
})

test("with no step in progress, the owner's chat decides", () => {
  const waiting = task([step("Opened", "done", "A"), step("Next", "todo", "A")])
  assert.equal(shown(waiting, statuses({ A: "working" })), "active")
  assert.equal(shown(waiting, statuses({ A: "idle" })), "stuck")
})

test("any working agent on a doing step keeps the task active", () => {
  const split = task([step("Part one", "doing", "A"), step("Part two", "doing", "B")])
  assert.equal(shown(split, statuses({ A: "idle", B: "working" })), "active")
  assert.equal(shown(split, statuses({ A: "idle", B: "idle" })), "stuck")
})

test("a step for a human or a fresh plan is not stuck, however quiet", () => {
  const human = task([step("Opened", "done", "A"), step("Approve", "todo", "A", true)])
  assert.equal(shown(human, statuses({ A: "idle" })), "human")
  const planned = task([step("One", "todo", "A"), step("Two", "todo", "A")])
  assert.equal(shown(planned, statuses({ A: "idle" })), "queued")
})

test("live chat state is read for every agent that added a step, not just the owner", () => {
  const handedOff = task([step("Opened", "done", "A"), step("Took over", "doing", "B")])
  assert.deepEqual(liveSessions([handedOff]).sort(), ["A", "B"])
})
