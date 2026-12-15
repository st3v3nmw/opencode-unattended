import { randomBytes } from "node:crypto"
import { lookup as dnsLookup } from "node:dns/promises"
import { chmodSync, mkdirSync, rmSync } from "node:fs"
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http"
import { connect as netConnect, createServer as createNetServer, isIP, type AddressInfo, type Socket } from "node:net"
import { dirname, join } from "node:path"

/** `deny` cuts off all network and unix sockets. `loopback` leaves this machine's own addresses, on macOS only: on Linux bubblewrap shares the whole network or none of it. */
export const NETWORKS = ["allow", "deny", "loopback"] as const
export type NetworkMode = (typeof NETWORKS)[number]

/** Domain-allowlisted networking enforced through a host-side HTTP/CONNECT proxy and in-process tool guards. */
export interface NetworkAllowlist {
  allow: string[]
  /** When true, allows `webfetch` to follow public URLs outside `allow` (still enforcing SSRF/private-IP and redirect checks, while OpenCode permissions and the judge govern URL approval). */
  webfetch?: boolean
  websearch?: boolean
}

export type Network = NetworkMode | NetworkAllowlist

export const isAllowlist = (network: Network): network is NetworkAllowlist => typeof network === "object" && network !== null

export interface AllowRule {
  raw: string
  host: string
  wildcard: boolean
  port?: number
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export function parseAllowRule(entry: string): AllowRule {
  const raw = entry.trim()
  if (!raw || /\s/.test(raw) || /[:/@?#]/.test(raw.replace(/:\d+$/, ""))) {
    throw new Error(`invalid host "${entry}": use a hostname such as "proxy.golang.org" or "*.github.com" (optionally with :port)`)
  }

  let hostPart = raw
  let port: number | undefined
  const colon = raw.lastIndexOf(":")
  if (colon !== -1) {
    const portText = raw.slice(colon + 1)
    if (!/^\d+$/.test(portText)) {
      throw new Error(`invalid port in "${entry}": port must be an integer between 1 and 65535`)
    }
    port = Number(portText)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`invalid port in "${entry}": port must be between 1 and 65535`)
    }
    hostPart = raw.slice(0, colon)
  }

  let normalized = hostPart.toLowerCase()
  if (normalized.endsWith(".")) normalized = normalized.slice(0, -1)
  if (!normalized || normalized === "*" || normalized === "**") {
    throw new Error(`invalid host "${entry}": bare wildcards are not allowed`)
  }

  let wildcard = false
  if (normalized.startsWith("*.")) {
    wildcard = true
    normalized = normalized.slice(2)
    if (!normalized.includes(".")) {
      throw new Error(`invalid host "${entry}": wildcard must include a domain such as "*.github.com"`)
    }
  }

  if (normalized.includes("*")) {
    throw new Error(`invalid host "${entry}": * is only allowed as a leading subdomain wildcard such as "*.github.com"`)
  }
  if (isIP(normalized) !== 0) {
    throw new Error(`invalid host "${entry}": IP literals are not allowed in host allowlists`)
  }

  const labels = normalized.split(".")
  if (labels.some((label) => !LABEL.test(label))) {
    throw new Error(`invalid host "${entry}": not a valid DNS hostname`)
  }

  return { raw, host: normalized, wildcard, ...(port !== undefined ? { port } : {}) }
}

export function compileAllowlist(allow: readonly string[]): AllowRule[] {
  return allow.map(parseAllowRule)
}

export function normalizeHost(host: string): string {
  let clean = host.trim().toLowerCase()
  if (clean.startsWith("[") && clean.endsWith("]")) clean = clean.slice(1, -1)
  if (clean.endsWith(".")) clean = clean.slice(0, -1)
  return clean
}

export function hasSshRule(network: Network): boolean {
  if (!isAllowlist(network)) return false
  return compileAllowlist(network.allow).some((rule) => rule.port === 22)
}

export function matchHost(host: string, port: number, rules: readonly AllowRule[]): boolean {
  const normalized = normalizeHost(host)
  if (!normalized || isIP(normalized) !== 0) return false
  for (const rule of rules) {
    const portOk = rule.port !== undefined ? port === rule.port : port === 80 || port === 443
    if (!portOk) continue
    const hostOk = rule.wildcard ? normalized.endsWith("." + rule.host) : normalized === rule.host
    if (hostOk) return true
  }
  return false
}

export function isLoopbackHost(host: string): boolean {
  const normalized = normalizeHost(host)
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1"
}

function parseIPv4(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split(".")
  if (parts.length !== 4) return undefined
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith("0"))) return undefined
    const n = Number(part)
    if (n < 0 || n > 255) return undefined
    nums.push(n)
  }
  return nums as [number, number, number, number]
}

function isPrivateIPv4([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true // multicast (224/4) & reserved (240/4)
  return false
}

function parseIPv6(ip: string): number[] | undefined {
  let clean = ip.toLowerCase()
  const zone = clean.indexOf("%")
  if (zone !== -1) clean = clean.slice(0, zone)

  const halves = clean.split("::")
  if (halves.length > 2) return undefined

  const parseSide = (side: string): number[] | undefined => {
    if (!side) return []
    const tokens = side.split(":")
    const words: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return undefined
        const v4 = parseIPv4(token)
        if (!v4) return undefined
        words.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined
        words.push(parseInt(token, 16))
      }
    }
    return words
  }

  const left = parseSide(halves[0]!)
  if (!left) return undefined
  if (halves.length === 1) return left.length === 8 ? left : undefined

  const right = parseSide(halves[1]!)
  if (!right) return undefined
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return undefined
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

export function isPrivateIP(ip: string): boolean {
  const clean = ip.trim()
  const kind = isIP(clean.split("%")[0]!)
  if (kind === 4) {
    const v4 = parseIPv4(clean)
    return v4 ? isPrivateIPv4(v4) : true
  }
  if (kind === 6) {
    const words = parseIPv6(clean)
    if (!words) return true
    const [w0, w1, w2, w3, w4, w5, w6, w7] = words as [number, number, number, number, number, number, number, number]
    const allZero6 = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0
    if (allZero6 && w6 === 0 && (w7 === 0 || w7 === 1)) return true // :: and ::1
    if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
      // IPv4-mapped ::ffff:0:0/96
      return isPrivateIPv4([w6 >> 8, w6 & 0xff, w7 >> 8, w7 & 0xff])
    }
    if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
      // NAT64 well-known prefix 64:ff9b::/96
      return isPrivateIPv4([w6 >> 8, w6 & 0xff, w7 >> 8, w7 & 0xff])
    }
    if (allZero6) {
      // Deprecated IPv4-compatible ::/96
      return isPrivateIPv4([w6 >> 8, w6 & 0xff, w7 >> 8, w7 & 0xff])
    }
    if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) return true // 100::/64 discard
    if (w0 === 0x2001 && w1 === 0x0db8) return true // 2001:db8::/32 documentation
    if ((w0 & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
    if ((w0 & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    if ((w0 & 0xffc0) === 0xfec0) return true // fec0::/10 site-local
    if ((w0 & 0xff00) === 0xff00) return true // ff00::/8 multicast
    return false
  }
  return true
}

export interface LookupAddress {
  address: string
  family: 4 | 6
}

export type HostLookup = (host: string) => Promise<readonly LookupAddress[]>

export const defaultLookup: HostLookup = async (host) => {
  const results = await dnsLookup(host, { all: true, verbatim: true })
  return results.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }))
}

export type ResolveResult =
  | { ok: true; address: string; family: 4 | 6 }
  | { ok: false; kind: "private" | "dns"; reason: string }

export async function resolvePublicHost(host: string, lookup: HostLookup = defaultLookup): Promise<ResolveResult> {
  let records: readonly LookupAddress[]
  try {
    records = await lookup(host)
  } catch (error) {
    return { ok: false, kind: "dns", reason: error instanceof Error ? error.message : String(error) }
  }
  if (records.length === 0) return { ok: false, kind: "dns", reason: "no DNS records" }
  for (const record of records) {
    if (isPrivateIP(record.address)) {
      return { ok: false, kind: "private", reason: `${host} resolved to private address ${record.address}` }
    }
  }
  return { ok: true, address: records[0]!.address, family: records[0]!.family }
}

export interface NetworkDecision {
  effect: "allow" | "deny"
  host: string
  port: number
  reason?: string
}

export type ProxyEndpoint =
  | { kind: "unix"; socketPath: string }
  | { kind: "tcp"; host: string; port: number }

export interface NetworkProxy {
  endpoint: ProxyEndpoint
  close(): Promise<void>
}

export interface ProxyOptions {
  rules: readonly AllowRule[]
  listen: { kind: "unix"; path: string } | { kind: "tcp"; host?: string; port?: number }
  onDecision?: (decision: NetworkDecision) => void
  lookup?: HostLookup
  connectTimeoutMs?: number
}

function parseAuthority(authority: string): { host: string; port: number } | undefined {
  if (!authority) return undefined
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]")
    if (end === -1 || authority[end + 1] !== ":") return undefined
    const host = authority.slice(1, end)
    const port = Number(authority.slice(end + 2))
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
    return { host, port }
  }
  const colon = authority.lastIndexOf(":")
  if (colon <= 0) return undefined
  const host = authority.slice(0, colon)
  const portText = authority.slice(colon + 1)
  if (!/^\d+$/.test(portText)) return undefined
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return { host, port }
}

const HOP_BY_HOP = new Set([
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

const socks5Reply = (code: number) => Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0])

function formatIPv4Bytes(b: Buffer, offset: number): string {
  return `${b[offset]}.${b[offset + 1]}.${b[offset + 2]}.${b[offset + 3]}`
}

function handleSocks5(
  clientSocket: Socket,
  initial: Buffer,
  rules: readonly AllowRule[],
  lookup: HostLookup,
  connectTimeoutMs: number,
  track: (s: Socket) => void,
  onDecision?: (d: NetworkDecision) => void,
) {
  let buf = initial
  let stage: "greeting" | "request" | "done" = "greeting"

  const fail = (code: number) => {
    stage = "done"
    clientSocket.off("data", onData)
    if (!clientSocket.destroyed && clientSocket.writable) clientSocket.end(socks5Reply(code))
    clientSocket.destroy()
  }

  const processBuffer = () => {
    if (stage === "greeting") {
      if (buf.length < 2) return
      if (buf[0] !== 0x05) {
        clientSocket.destroy()
        stage = "done"
        return
      }
      const nmethods = buf[1]!
      if (buf.length < 2 + nmethods) return
      const methods = buf.subarray(2, 2 + nmethods)
      buf = buf.subarray(2 + nmethods)
      if (!methods.includes(0x00)) {
        stage = "done"
        clientSocket.off("data", onData)
        clientSocket.end(Buffer.from([0x05, 0xff]))
        clientSocket.destroy()
        return
      }
      clientSocket.write(Buffer.from([0x05, 0x00]))
      stage = "request"
    }

    if (stage === "request") {
      if (buf.length < 4) return
      if (buf[0] !== 0x05) {
        fail(0x01)
        return
      }
      const cmd = buf[1]!
      const atyp = buf[3]!
      let headerLen = 0
      let host = ""
      let isIpLiteral = false

      if (atyp === 0x03) {
        if (buf.length < 5) return
        const domainLen = buf[4]!
        headerLen = 5 + domainLen + 2
        if (buf.length < headerLen) return
        host = buf.subarray(5, 5 + domainLen).toString("utf8")
      } else if (atyp === 0x01) {
        headerLen = 4 + 4 + 2
        if (buf.length < headerLen) return
        host = formatIPv4Bytes(buf, 4)
        isIpLiteral = true
      } else if (atyp === 0x04) {
        headerLen = 4 + 16 + 2
        if (buf.length < headerLen) return
        host = "ipv6-literal"
        isIpLiteral = true
      } else {
        fail(0x08) // Address type not supported
        return
      }

      const port = buf.readUInt16BE(headerLen - 2)
      const trailing = buf.subarray(headerLen)
      stage = "done"
      clientSocket.off("data", onData)
      clientSocket.pause()

      if (cmd !== 0x01) {
        fail(0x07) // Command not supported (TCP CONNECT only)
        return
      }

      if (isIpLiteral) {
        onDecision?.({ effect: "deny", host, port, reason: "IP literals are not allowed; use socks5h:// with a hostname" })
        fail(0x02) // Connection not allowed by ruleset
        return
      }

      const normalized = normalizeHost(host)
      if (!matchHost(normalized, port, rules)) {
        onDecision?.({ effect: "deny", host: normalized, port, reason: "host not in allowlist" })
        fail(0x02)
        return
      }

      void (async () => {
        const resolved = await resolvePublicHost(normalized, lookup)
        if (!resolved.ok) {
          if (resolved.kind === "private") {
            onDecision?.({ effect: "deny", host: normalized, port, reason: resolved.reason })
            fail(0x02)
            return
          }
          fail(0x04) // Host unreachable
          return
        }

        onDecision?.({ effect: "allow", host: normalized, port })

        const upstream = netConnect({ host: resolved.address, port, family: resolved.family })
        track(upstream)
        let connected = false

        const timer = setTimeout(() => {
          if (!connected) upstream.destroy(new Error("connect timeout"))
        }, connectTimeoutMs)

        upstream.once("connect", () => {
          connected = true
          clearTimeout(timer)
          if (clientSocket.destroyed) {
            upstream.destroy()
            return
          }
          clientSocket.write(socks5Reply(0x00))
          if (trailing.length > 0) upstream.write(trailing)
          clientSocket.resume()
          upstream.pipe(clientSocket)
          clientSocket.pipe(upstream)
        })

        upstream.on("error", () => {
          clearTimeout(timer)
          if (!connected) {
            fail(0x05) // Connection refused
          } else {
            clientSocket.destroy()
          }
        })

        clientSocket.on("error", () => {
          clearTimeout(timer)
          upstream.destroy()
        })
        clientSocket.on("close", () => {
          clearTimeout(timer)
          upstream.destroy()
        })
      })()
    }
  }

  const onData = (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk])
    processBuffer()
  }

  clientSocket.on("data", onData)
  clientSocket.on("error", () => {
    stage = "done"
    clientSocket.off("data", onData)
  })
  processBuffer()
}

export async function startNetworkProxy({
  rules,
  listen,
  onDecision,
  lookup = defaultLookup,
  connectTimeoutMs = 15_000,
}: ProxyOptions): Promise<NetworkProxy> {
  const sockets = new Set<Socket>()

  const track = (socket: Socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
  }

  const replyHttpError = (res: ServerResponse, status: number, text: string) => {
    if (res.headersSent) return
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" })
    res.end(text + "\n")
  }

  const replySocketError = (socket: Socket, status: number, statusText: string, body: string) => {
    if (!socket.destroyed && socket.writable) {
      socket.end(`HTTP/1.1 ${status} ${statusText}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${body}\n`)
    }
    socket.destroy()
  }

  const httpServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      let target: URL
      try {
        target = new URL(req.url ?? "")
      } catch {
        replyHttpError(res, 400, "Bad proxy request URL")
        return
      }
      if (target.protocol !== "http:") {
        replyHttpError(res, 403, `Scheme "${target.protocol}" is blocked by sandbox network policy`)
        return
      }
      const host = normalizeHost(target.hostname)
      const port = target.port ? Number(target.port) : 80
      if (!matchHost(host, port, rules)) {
        onDecision?.({ effect: "deny", host, port, reason: "host not in allowlist" })
        replyHttpError(res, 403, `Blocked by sandbox network policy: ${host}:${port}`)
        return
      }

      const resolved = await resolvePublicHost(host, lookup)
      if (!resolved.ok) {
        if (resolved.kind === "private") {
          onDecision?.({ effect: "deny", host, port, reason: resolved.reason })
          replyHttpError(res, 403, `Blocked by sandbox network policy: ${resolved.reason}`)
          return
        }
        replyHttpError(res, 502, `DNS lookup failed for ${host}: ${resolved.reason}`)
        return
      }

      onDecision?.({ effect: "allow", host, port })

      const headers: Record<string, string | string[] | undefined> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v
      }
      headers.host = target.host

      const upstream = httpRequest(
        {
          host: resolved.address,
          port,
          family: resolved.family,
          method: req.method,
          path: target.pathname + target.search,
          headers,
          timeout: connectTimeoutMs,
        },
        (upRes) => {
          const resHeaders: Record<string, string | string[] | undefined> = {}
          for (const [k, v] of Object.entries(upRes.headers)) {
            if (!HOP_BY_HOP.has(k.toLowerCase())) resHeaders[k] = v
          }
          res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, resHeaders)
          upRes.pipe(res)
        },
      )

      upstream.on("timeout", () => {
        upstream.destroy(new Error("upstream request timed out"))
      })
      upstream.on("error", (err) => {
        replyHttpError(res, 502, `Upstream error: ${err.message}`)
      })
      req.on("aborted", () => upstream.destroy())
      req.pipe(upstream)
    })()
  })

  httpServer.on("connect", (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    track(clientSocket)
    void (async () => {
      const target = parseAuthority(req.url ?? "")
      if (!target) {
        replySocketError(clientSocket, 400, "Bad Request", "Malformed CONNECT target")
        return
      }
      const host = normalizeHost(target.host)
      const { port } = target

      if (!matchHost(host, port, rules)) {
        onDecision?.({ effect: "deny", host, port, reason: "host not in allowlist" })
        replySocketError(clientSocket, 403, "Forbidden", `Blocked by sandbox network policy: ${host}:${port}`)
        return
      }

      const resolved = await resolvePublicHost(host, lookup)
      if (!resolved.ok) {
        if (resolved.kind === "private") {
          onDecision?.({ effect: "deny", host, port, reason: resolved.reason })
          replySocketError(clientSocket, 403, "Forbidden", `Blocked by sandbox network policy: ${resolved.reason}`)
          return
        }
        replySocketError(clientSocket, 502, "Bad Gateway", `DNS lookup failed for ${host}: ${resolved.reason}`)
        return
      }

      onDecision?.({ effect: "allow", host, port })

      const upstream = netConnect({ host: resolved.address, port, family: resolved.family })
      track(upstream)
      let connected = false

      const timer = setTimeout(() => {
        if (!connected) upstream.destroy(new Error("connect timeout"))
      }, connectTimeoutMs)

      upstream.once("connect", () => {
        connected = true
        clearTimeout(timer)
        if (clientSocket.destroyed) {
          upstream.destroy()
          return
        }
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        if (head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })

      upstream.on("error", (err) => {
        clearTimeout(timer)
        if (!connected) {
          replySocketError(clientSocket, 502, "Bad Gateway", `Upstream connect failed: ${err.message}`)
        } else {
          clientSocket.destroy()
        }
      })

      clientSocket.on("error", () => {
        clearTimeout(timer)
        upstream.destroy()
      })
      clientSocket.on("close", () => {
        clearTimeout(timer)
        upstream.destroy()
      })
    })()
  })

  // Multiplex HTTP/CONNECT and SOCKS5 on the same listener: SOCKS5 always starts with byte 0x05,
  // whereas HTTP requests always begin with an ASCII letter.
  const server = createNetServer((socket: Socket) => {
    track(socket)
    socket.once("data", (firstChunk: Buffer) => {
      if (firstChunk.length === 0) {
        socket.destroy()
        return
      }
      if (firstChunk[0] === 0x05) {
        handleSocks5(socket, firstChunk, rules, lookup, connectTimeoutMs, track, onDecision)
        return
      }
      socket.unshift(firstChunk)
      httpServer.emit("connection", socket)
    })
    socket.on("error", () => {})
  })

  let endpoint: ProxyEndpoint
  if (listen.kind === "unix") {
    mkdirSync(dirname(listen.path), { recursive: true, mode: 0o700 })
    rmSync(listen.path, { force: true })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(listen.path, () => {
        server.off("error", reject)
        resolve()
      })
    })
    chmodSync(listen.path, 0o600)
    endpoint = { kind: "unix", socketPath: listen.path }
  } else {
    const host = listen.host ?? "127.0.0.1"
    const port = listen.port ?? 0
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(port, host, () => {
        server.off("error", reject)
        resolve()
      })
    })
    const addr = server.address() as AddressInfo
    endpoint = { kind: "tcp", host: addr.address, port: addr.port }
  }

  let closed = false
  const unlinkSocket = () => {
    if (endpoint.kind === "unix") {
      try {
        rmSync(endpoint.socketPath, { force: true })
      } catch {}
    }
  }
  const onExit = () => unlinkSocket()
  if (endpoint.kind === "unix") process.once("exit", onExit)

  return {
    endpoint,
    async close() {
      if (closed) return
      closed = true
      if (endpoint.kind === "unix") process.off("exit", onExit)
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      unlinkSocket()
    },
  }
}

export function proxySocketPath(dir: string): string {
  return join(dir, `proxy-${process.pid}-${randomBytes(4).toString("hex")}.sock`)
}

/**
 * In-sandbox TCP-to-Unix bridge (for Linux bwrap --unshare-net) and SSH ProxyCommand helper
 * (`--connect <proxyHost:proxyPort> <targetHost> <targetPort>`).
 */
export const PROXY_BRIDGE_SCRIPT = `import { createConnection, createServer } from "node:net";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);

if (argv[0] === "--connect") {
  const [, proxyAddr, targetHost, targetPort] = argv;
  if (!proxyAddr || !targetHost || !targetPort || !/^[A-Za-z0-9._-]+$/.test(targetHost) || !/^\\d+$/.test(targetPort)) {
    process.stderr.write("sandbox proxy connect: invalid target\\n");
    process.exit(1);
  }
  const sep = proxyAddr.lastIndexOf(":");
  const proxyHost = proxyAddr.slice(0, sep);
  const proxyPort = Number(proxyAddr.slice(sep + 1));
  const sock = createConnection(proxyPort, proxyHost, () => {
    sock.write("CONNECT " + targetHost + ":" + targetPort + " HTTP/1.1\\r\\nHost: " + targetHost + ":" + targetPort + "\\r\\n\\r\\n");
  });
  let buf = Buffer.alloc(0);
  let established = false;
  sock.on("data", (chunk) => {
    if (established) {
      process.stdout.write(chunk);
      return;
    }
    buf = Buffer.concat([buf, chunk]);
    const end = buf.indexOf("\\r\\n\\r\\n");
    if (end === -1) return;
    const head = buf.subarray(0, end).toString("utf8");
    const rest = buf.subarray(end + 4);
    const statusLine = head.split("\\r\\n")[0] || "";
    if (!/^HTTP\\/1\\.[01] 200\\b/.test(statusLine)) {
      process.stderr.write("sandbox proxy connect failed: " + statusLine + "\\n");
      sock.destroy();
      process.exit(1);
    }
    established = true;
    if (rest.length > 0) process.stdout.write(rest);
    process.stdin.pipe(sock);
    process.stdin.resume();
  });
  sock.on("end", () => process.exit(established ? 0 : 1));
  sock.on("error", (err) => {
    process.stderr.write("sandbox proxy connect: " + err.message + "\\n");
    process.exit(1);
  });
  process.stdin.on("end", () => sock.end());
} else {
  let enableSsh = false;
  let i = 0;
  if (argv[0] === "--ssh") {
    enableSsh = true;
    i = 1;
  }
  const socketPath = argv[i];
  const shell = argv[i + 1];
  const args = argv.slice(i + 2);
  if (!socketPath || !shell) {
    process.stderr.write("sandbox proxy bridge: missing arguments\\n");
    process.exit(125);
  }

  const active = new Set();
  const server = createServer((client) => {
    const upstream = createConnection(socketPath);
    active.add(client);
    active.add(upstream);
    const drop = () => {
      active.delete(client);
      active.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", drop);
    upstream.on("error", drop);
    client.on("close", () => { active.delete(client); upstream.destroy(); });
    upstream.on("close", () => { active.delete(upstream); client.destroy(); });
    client.pipe(upstream);
    upstream.pipe(client);
  });

  server.on("error", (err) => {
    process.stderr.write("sandbox proxy bridge: " + err.message + "\\n");
    process.exit(125);
  });

  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const httpUrl = "http://127.0.0.1:" + addr.port;
    const socksUrl = "socks5h://127.0.0.1:" + addr.port;
    const env = { ...process.env };
    const isBun = Boolean(process.versions && process.versions.bun);
    delete env.BUN_BE_BUN;
    env.HTTP_PROXY = httpUrl;
    env.HTTPS_PROXY = httpUrl;
    env.http_proxy = httpUrl;
    env.https_proxy = httpUrl;
    env.ALL_PROXY = socksUrl;
    env.all_proxy = socksUrl;
    env.NO_PROXY = "localhost,127.0.0.1,::1";
    env.no_proxy = "localhost,127.0.0.1,::1";
    if (enableSsh && !env.GIT_SSH_COMMAND) {
      const q = (s) => "'" + s.replace(/'/g, "'\\\\''") + "'";
      const rt = (isBun ? "/usr/bin/env BUN_BE_BUN=1 " : "") + q(process.execPath) + " " + q(process.argv[1]);
      env.GIT_SSH_COMMAND = "ssh -o ProxyCommand=" + q(rt + " --connect 127.0.0.1:" + addr.port + " %h %p");
    }

    const child = spawn(shell, args, { stdio: "inherit", env });
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(sig, () => { try { child.kill(sig); } catch {} });
    }
    child.on("error", (err) => {
      process.stderr.write("sandbox proxy bridge: " + err.message + "\\n");
      for (const s of active) s.destroy();
      server.close();
      process.exit(126);
    });
    child.on("exit", (code, signal) => {
      for (const s of active) s.destroy();
      server.close();
      if (signal) {
        const codes = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };
        process.exit(128 + (codes[signal] ?? 1));
      }
      process.exit(code ?? 0);
    });
  });
}
`

export function formatNetwork(network: Network | undefined): string {
  if (network === undefined || network === "allow") return "allow"
  if (typeof network === "string") return network
  const hosts = network.allow.length ? network.allow.join(", ") : "none"
  const extras = [...(network.webfetch ? ["webfetch"] : []), ...(network.websearch ? ["websearch"] : [])]
  return `allowlist (${hosts})${extras.length ? ` + ${extras.join(", ")}` : ""}`
}
