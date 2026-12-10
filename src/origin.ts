import { execFileSync } from "node:child_process"

export interface Origin {
  harness: string
  host: string
  session: string
  workspace: string
  rexBlock: string
  repo: string
  branch: string
  cwd: string
}

const env = process.env

function git(args: string[]): string {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
  } catch {
    return ""
  }
}

function harness(): string {
  if (env.CLAUDECODE) return "claude-code"
  if (Object.keys(env).some((key) => key.startsWith("CODEX_"))) return "codex"
  if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT) return "cursor"
  if (env.OPENCODE) return "opencode"
  return "shell"
}

function host(): string {
  if (env.CONDUCTOR_WORKSPACE_ID) return "conductor"
  if (env.REX_BLOCK) return "rex"
  return env.TERM_PROGRAM ?? "terminal"
}

/** Who is running this command, read from the harness's own environment; nothing is passed in. */
export function currentOrigin(): Origin {
  const remote = git(["remote", "get-url", "origin"])
  const top = remote || git(["rev-parse", "--show-toplevel"])
  return {
    harness: harness(),
    host: host(),
    session: env.CONDUCTOR_SESSION_ID ?? env.CLAUDE_CODE_SESSION_ID ?? env.CODEX_SESSION_ID ?? "",
    workspace: env.CONDUCTOR_WORKSPACE_NAME ?? "",
    rexBlock: env.REX_BLOCK ?? "",
    repo: top ? (top.split("/").at(-1) ?? "").replace(/\.git$/, "") : "",
    branch: git(["branch", "--show-current"]),
    cwd: process.cwd(),
  }
}
