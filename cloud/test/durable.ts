// The real `Project` Durable Object in Node, for tests: its SQL on node:sqlite, its analysis
// on the committed WebAssembly core, and only what it uses of the Workers runtime faked.
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

const FAKES: Record<string, string> = {
  'cloudflare:workers': 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } }',
  'cloudflare:sockets': 'export function connect() { throw new Error("No sockets in tests") }',
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier in FAKES) return { url: specifier, format: 'module', shortCircuit: true }
    // The Worker's own imports leave the extension out; its bundler adds it.
    if (/^\.\.?\//.test(specifier) && !/\.\w+(\?\w+)?$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url in FAKES) return { format: 'module', source: FAKES[url], shortCircuit: true }
    if (url.endsWith('.wasm?module')) {
      const bytes = readFileSync(new URL(url.replace('?module', ''))).toString('base64')
      return { format: 'module', source: `export default new WebAssembly.Module(Buffer.from('${bytes}', 'base64'))`, shortCircuit: true }
    }
    // Constructor parameter properties (HttpError) need more than types stripped.
    if (url.includes('/worker/') && url.endsWith('.ts')) {
      const source = stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'transform' })
      return { format: 'module', source, shortCircuit: true }
    }
    return next(url, context)
  },
})

Object.assign(globalThis, { WebSocketRequestResponsePair: class {} })

function storage() {
  const db = new DatabaseSync(':memory:')
  let alarm: number | null = null
  const exec = (sql: string, ...bindings: SQLInputValue[]) => {
    if (bindings.length === 0 && /;\s*\S/.test(sql)) db.exec(sql)
    const rows = /;\s*\S/.test(sql) ? [] : db.prepare(sql).all(...bindings)
    return {
      toArray: () => rows,
      one: () => {
        if (rows.length !== 1) throw new Error(`Expected one row, got ${rows.length}`)
        return rows[0]
      },
    }
  }
  return {
    sql: { exec },
    transactionSync<T>(fn: () => T): T {
      db.exec('BEGIN')
      try {
        const out = fn()
        db.exec('COMMIT')
        return out
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at
    },
  }
}

export const KEY = 'k'.repeat(16)

/** A new project with one backend, whose SDKs use `KEY`. */
export async function newProject() {
  const { Project } = await import('../worker/project.ts')
  const ctx = {
    storage: storage(),
    blockConcurrencyWhile: (fn: () => Promise<void>) => fn(),
    setWebSocketAutoResponse() {},
    getWebSockets: () => [],
  }
  const project = new Project(ctx as unknown as DurableObjectState, {} as Env)
  await project.create('0123456789ab', 'Shop')
  await project.addBackend('api', KEY)
  return project
}

/** The project's storage, to look at or prepare rows directly. */
export function sqlOf(project: Awaited<ReturnType<typeof newProject>>): SqlStorage {
  return (project as unknown as { ctx: DurableObjectState }).ctx.storage.sql
}
