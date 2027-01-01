import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { createSessions, exchange } from '../src/core/dsh-session.mjs'
import { apply, launchToken } from '../src/plugin.mjs'
import { createGatewayServer } from '../src/core/server.mjs'
import { UPSTREAM_AUTHORITY, UPSTREAM_ORIGIN } from '../src/core/constants.mjs'
import { stubAuth, tailscaleConfig, TAILSCALE_ORIGIN } from './helpers.mjs'

test('login is lazy, bound to the local listener, and never taken from an unrelated URL', () => {
  const ctx = { webServer: { getOrigin: () => UPSTREAM_ORIGIN }, emit(server, event, base, entries) {
    assert.equal(server, ctx.webServer)
    assert.equal(event, 'webserver/entry-url')
    for (const url of ['https://example.invalid/?token=foreign', `${base}/?token=a&token=b`, `${base}/?token=test`]) {
      entries.push({ label: 'dsh web', url })
    }
  } }
  assert.equal(launchToken(ctx), 'test')
  ctx.emit = () => {}
  assert.equal(launchToken(ctx), undefined)
  ctx.get = () => ({ authenticatedUrl: base => `${base}/?token=legacy` })
  assert.equal(launchToken(ctx), 'legacy')
  ctx.get = () => ({ authenticatedUrl: () => 'https://example.invalid/?token=foreign' })
  assert.equal(launchToken(ctx), undefined)
  ctx.webServer.getOrigin = () => 'http://127.0.0.1:3089'
  assert.equal(launchToken(ctx), undefined)
  assert.throws(() => exchange(null), /unavailable/)
})

test('managed child requests a login through the inherited control pipe', { timeout: 8000 }, async () => {
  let task, done
  const ctx = {
    webServer: { getOrigin: () => UPSTREAM_ORIGIN },
    emit(server, event, base, entries) { entries.push({ label: 'dsh web', url: `${base}/?token=fixture` }) },
    effect(fn) { task = fn() },
    subprocess: {
      resolveExecutable: async () => process.execPath,
      spawn(spec) {
        assert.equal(spec.stdio.control, 'pipe')
        const code = `import { tokenSource } from './core/dsh-session.mjs';
          const get = tokenSource(); const tokens = await Promise.all([get(), get()]);
          process.exit(tokens.every(t => t === 'fixture') ? 0 : 1)`
        const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
          cwd: spec.cwd, env: { ...spec.env, DSH_SUBPROCESS_CONTROL: 'pipe' },
          stdio: ['ignore', 'ignore', 'inherit', 'ignore', 'ignore', 'ignore', 'ignore', 'pipe'], timeout: 6000,
        })
        done = once(child, 'close').then(([exitCode, signal]) => ({ exitCode, signal }))
        return { done, control: child.stdio[7], terminate() { child.kill() } }
      },
    },
  }
  apply(ctx, tailscaleConfig())
  const dispose = await task
  assert.equal((await done).exitCode, 0)
  await dispose()
})

test('opaque browser handles are principal-bound and invalidated without replaying writes', async () => {
  let count = 0
  const sessions = createSessions(() => 'test', async () => ({ cookie: `private=${++count}`, expires: Date.now() + 10000 }))
  let cookie
  const response = { setHeader(name, value) { assert.match(value, /Secure; HttpOnly; SameSite=Strict/); cookie = value.split(';')[0] } }
  const a = await sessions({}, 'a', response)
  const headers = { cookie }
  assert.doesNotMatch(cookie, /private/)
  assert.equal((await sessions(headers, 'a')).cookie, a.cookie)
  assert.notEqual((await sessions(headers, 'b', response)).cookie, a.cookie)
  a.invalidate()
  assert.notEqual((await sessions(headers, 'a', response)).cookie, a.cookie)
})

// Exercise the installed Token provider with an in-memory credential store. Both
// listeners use random ports; no test contacts the user's running DSH instance.
test('official DSH browser exchange, HTTP and WS use one private cookie after authorization', {
  skip: !process.env.DSH_INSTALL_DIR, timeout: 8000,
}, async t => {
  const base = join(process.env.DSH_INSTALL_DIR, 'node_modules', '@deepseek-ai')
  const { Context } = await import(pathToFileURL(join(base, 'cordis/lib/index.js')))
  const provider = await import(pathToFileURL(join(base, 'dsh-host-authentication-token/lib/index.js')))
  const events = {}, store = new Map(), cleanups = []
  const ctx = {
    [Context.root]: {}, logger: console,
    credentials: { async modifyRecord(key, fn) { const result = await fn(store.get(key)); if (result) store.set(key, result); return store.get(key) } },
    webServer: { protocol: 'http:', port: 3080, getOrigin: () => UPSTREAM_ORIGIN, register() {} },
    connection: { authentication: { register() {} } },
    effect(fn) { const cleanup = fn(); if (cleanup) cleanups.push(cleanup) },
    get(key) { return this[key] }, on(key, fn) { events[key] = fn; return () => {} },
    inject(keys, fn) { if (keys.includes('webServer')) fn(this) },
    emit(server, event, ...args) { events[event](...args) },
  }
  await provider.apply(ctx, {})
  t.after(async () => { for (const fn of cleanups.reverse()) await fn() })
  let issued = 0, privateCookie, wsCookie
  const upstream = http.createServer((req, res) => {
    if (req.url.startsWith('/?token=')) {
      issued++
      assert.equal(req.headers.cookie, undefined)
      return events['webserver/request'](req, res, () => res.end())
    }
    privateCookie = req.headers.cookie
    res.setHeader('Set-Cookie', 'not-for-browser=1')
    res.end('ok')
  })
  upstream.on('upgrade', (req, socket) => {
    wsCookie = req.headers.cookie
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
  })
  const auth = stubAuth({ authenticate: async req => ({ ok: req.headers['tailscale-user-login'] === 'test', principal: { id: 'a' } }) })
  const gateway = createGatewayServer(tailscaleConfig(), { auth, sessions: createSessions(() => launchToken(ctx)) })
  for (const server of [upstream, gateway]) {
    server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => server.close())
  }
  const get = http.get, request = http.request
  // Redirect only this test process's upstream connections; preserve the real cookie audience.
  t.after(() => { http.get = get; http.request = request; syncBuiltinESMExports() })
  http.get = (url, opts, cb) => get({ ...opts, host: '127.0.0.1', port: upstream.address().port, path: url.pathname + url.search, headers: { ...opts.headers, host: UPSTREAM_AUTHORITY } }, cb)
  http.request = (opts, cb) => request({ ...opts, port: upstream.address().port }, cb)
  syncBuiltinESMExports()
  const send = headers => get({ host: '127.0.0.1', port: gateway.address().port, headers: { host: new URL(TAILSCALE_ORIGIN).host, ...headers } })
  const [denied] = await once(send({}), 'response'); denied.resume()
  assert.equal(denied.statusCode, 403); assert.equal(issued, 0)
  const identity = { 'tailscale-user-login': 'test' }
  const [page] = await once(send({ ...identity, cookie: 'foreign=1' }), 'response'); page.resume()
  assert.equal(page.statusCode, 200)
  assert.match(privateCookie, /^dsh-auth-[\w-]{43}=v1\.[\w-]+\.[\w-]+$/)
  assert.equal(page.headers['set-cookie'].length, 1)
  const cookie = page.headers['set-cookie'][0].split(';')[0]
  assert.match(cookie, /^__Host-dsh-one-gateway-browser=[\w-]{43}$/)
  const [, socket] = await once(send({ ...identity, cookie, origin: TAILSCALE_ORIGIN, connection: 'Upgrade', upgrade: 'websocket' }), 'upgrade')
  socket.destroy()
  assert.equal(wsCookie, privateCookie); assert.equal(issued, 1)
})
