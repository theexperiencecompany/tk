// Lets Node run tk's TypeScript after `npm install -g`: Node refuses to strip types under node_modules,
// so this strips them for tk's own src/ files on load. No build step, no install scripts.
import { registerHooks, stripTypeScriptTypes } from "node:module"

const src = new URL("../src/", import.meta.url).href
registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith(src) || !url.endsWith(".ts")) return nextLoad(url, context)
    const loaded = nextLoad(url, { ...context, format: "module" })
    return { ...loaded, format: "module", source: stripTypeScriptTypes(String(loaded.source)) }
  },
})
