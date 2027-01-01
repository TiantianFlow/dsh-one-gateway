import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertSafeConfig } from './core/config.mjs'
import { PACKAGE_NAME, UPSTREAM_ORIGIN } from './core/constants.mjs'
import { requiredExecutables } from './providers/registry.mjs'

export const name = PACKAGE_NAME
export const inject = ['subprocess', 'webServer']

// Resolve on demand: the Token listener may register after this plugin.
export function launchToken(ctx) {
  if (ctx.webServer.getOrigin() !== UPSTREAM_ORIGIN) return undefined
  const entries = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', UPSTREAM_ORIGIN, entries)
  // Before the standalone Token provider, Connection owned the entry URL.
  if (!entries.length) {
    const connection = ctx.get?.('connection')
    if (typeof connection?.authenticatedUrl === 'function') {
      entries.push({ label: 'dsh web', url: connection.authenticatedUrl(UPSTREAM_ORIGIN) })
    }
  }
  for (const entry of entries) {
    if (entry.label !== 'dsh web' || !URL.canParse(entry.url)) continue
    const url = new URL(entry.url)
    const tokens = url.searchParams.getAll('token')
    if (url.origin === UPSTREAM_ORIGIN && url.pathname === '/' && tokens.length === 1 && tokens[0]) return tokens[0]
  }
}

const here = dirname(fileURLToPath(import.meta.url))
const sidecarFile = join(here, 'sidecar.mjs')

export function apply(ctx, suppliedConfig = {}) {
  const config = assertSafeConfig(suppliedConfig)
  if (!config.enabled) {
    console.log(`[${PACKAGE_NAME}] installed but disabled`)
    return
  }

  let handle
  let disposed = false
  const encodedConfig = Buffer.from(JSON.stringify(suppliedConfig ?? {})).toString('base64url')
  ctx.effect(async () => {
    try {
      const node = await ctx.subprocess.resolveExecutable('node')
      const env = { DSH_GATEWAY_CONFIG: encodedConfig }
      for (const command of requiredExecutables(config)) {
        const resolved = await ctx.subprocess.resolveExecutable(command)
        if (typeof resolved !== 'string' || !isAbsolute(resolved)) {
          throw new Error(`DSH resolved a non-absolute ${command} executable path`)
        }
        if (command === 'tailscale') env.DSH_GATEWAY_TAILSCALE_BINARY = resolved
      }
      if (!disposed) {
        handle = ctx.subprocess.spawn({
          argv: [node, sidecarFile],
          cwd: here,
          env,
          stdio: { stdin: 'ignore', control: 'pipe', stdout: { maxBytes: 131072 }, stderr: { maxBytes: 131072 } },
          graceMs: 5_000,
        })
        // Never put the launch token in argv, the environment or the profile.
        const channel = handle.control
        channel?.on('error', () => channel.destroy())
        channel?.on('data', bytes => {
          for (const byte of bytes) {
            if (disposed || byte !== 1) return channel.destroy()
            let token
            try { token = launchToken(ctx) } catch { /* fail closed during reload */ }
            channel.write(JSON.stringify(token ?? null) + '\n')
          }
        })
        handle.done.then(
          outcome => {
            const stderr = handle?.collected?.stderr?.readFrom(0).text.trim()
            const detail = stderr ? ` stderr=${JSON.stringify(stderr)}` : ''
            console.log(`[${PACKAGE_NAME}] sidecar exited code=${outcome.exitCode} signal=${outcome.signal}${detail}`)
          },
          error => console.error(`[${PACKAGE_NAME}] sidecar failed: ${error instanceof Error ? error.message : String(error)}`),
        )
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      console.error(`[${PACKAGE_NAME}] could not start: ${detail}`)
    }
    return async () => {
      disposed = true
      const current = handle
      if (!current) return
      try { await current.terminate() } catch { /* DSH owns final process-tree cleanup too. */ }
      try { await current.done } catch { /* The exit was already reported above. */ }
    }
  }, 'dsh-one-gateway sidecar lifecycle')
}
