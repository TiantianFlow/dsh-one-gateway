import { createHash, randomBytes } from 'node:crypto'
import { get } from 'node:http'
import { Socket } from 'node:net'
import { UPSTREAM_AUTHORITY, UPSTREAM_ORIGIN } from './constants.mjs'

const browserKey = '__Host-dsh-one-gateway-browser'
const upstreamName = 'dsh-auth-' + createHash('sha256').update(UPSTREAM_AUTHORITY).digest('base64url')

// DSH subprocess/control: inherited duplex pipe, not a network listener.
export function tokenSource() {
  if (process.env.DSH_SUBPROCESS_CONTROL !== 'pipe') throw new Error('missing DSH control pipe')
  delete process.env.DSH_SUBPROCESS_CONTROL
  const pipe = new Socket({ fd: 7, readable: true, writable: true })
  // An idle control channel must not keep a failed startup alive.
  pipe.unref()
  let pending
  let text = ''
  pipe.setEncoding('utf8')
  pipe.on('error', () => pipe.destroy())
  pipe.on('close', () => pending?.finish(null))
  pipe.on('data', chunk => {
    text += chunk
    if (!pending || text.length > 4096) return pipe.destroy()
    if (!text.endsWith('\n')) return
    try { pending.finish(JSON.parse(text)) } catch { pipe.destroy() }
    text = ''
  })
  return () => {
    if (pipe.destroyed) return Promise.resolve(null)
    if (!pending) {
      // Keep at most one exchange in flight. A slow host may still respond;
      // time out individual callers without losing the framing of later replies.
      let finish
      const promise = new Promise(resolve => {
        const timer = setTimeout(() => resolve(null), 5000)
        finish = value => { clearTimeout(timer); pending = undefined; resolve(value) }
      })
      pending = { finish, promise }
      pipe.write(Buffer.from([1]))
    }
    return pending.promise
  }
}

// Never follow a redirect. Only the User-Agent is needed for device attribution.
export function exchange(token, userAgent) {
  if (typeof token !== 'string' || !token) throw new Error('DSH login unavailable')
  const url = new URL(UPSTREAM_ORIGIN)
  url.searchParams.set('token', token)
  return new Promise((resolve, reject) => {
    const req = get(url, {
      agent: false, signal: AbortSignal.timeout(5000),
      headers: userAgent ? { 'user-agent': userAgent } : {},
    }, res => {
      res.resume()
      const cookies = res.headers['set-cookie'] ?? []
      const pair = cookies[0]?.split(';')[0]
      const age = Number(/; Max-Age=(\d+);/i.exec(cookies[0])?.[1])
      if (res.statusCode !== 303 || res.headers.location !== './' || cookies.length !== 1 ||
          !pair?.startsWith(`${upstreamName}=v1.`) || !Number.isSafeInteger(age) || age < 1) {
        reject(new Error('DSH login rejected'))
      } else resolve({ cookie: pair, expires: Date.now() + age * 1000 })
    })
    req.once('error', () => reject(new Error('DSH login failed')))
  })
}

// Called only AFTER provider authorization. An opaque browser id alone grants nothing.
export function createSessions(getToken, login = exchange) {
  const sessions = new Map()
  return async (headers, principal, response) => {
    const ids = (headers.cookie ?? '').split(';').map(s => s.trim()).filter(s => s.startsWith(`${browserKey}=`))
    const id = ids.length === 1 ? ids[0].slice(browserKey.length + 1) : undefined
    const old = sessions.get(id)
    if (old && old.principal === principal && old.expires > Date.now()) {
      sessions.delete(id)
      sessions.set(id, old)
      return { cookie: old.cookie, invalidate: () => sessions.delete(id) }
    }
    const fresh = await login(await getToken(), headers['user-agent'])
    if (!response) return fresh // A direct WebSocket has no later HTTP response to set a cookie on.
    const key = randomBytes(32).toString('base64url')
    if (sessions.size >= 512) sessions.delete(sessions.keys().next().value)
    sessions.set(key, { ...fresh, principal })
    response.setHeader('Set-Cookie', `${browserKey}=${key}; Path=/; Secure; HttpOnly; SameSite=Strict`)
    return { cookie: fresh.cookie, invalidate: () => sessions.delete(key) }
  }
}
