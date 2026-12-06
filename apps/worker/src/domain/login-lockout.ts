import { canonicalIpAddress } from "./target.ts"
import { hashSessionToken } from "./auth.ts"

const WINDOW_MS = 10 * 60 * 1000

/** Only Cloudflare's platform header is trusted; forwarding headers are ignored.
 * Missing headers are accepted solely for HTTP loopback development. */
export async function loginIpKey(request: Request): Promise<string | null> {
  const header = request.headers.get("CF-Connecting-IP")
  if (header !== null) {
    const ip = canonicalIpAddress(header)
    return ip ? hashSessionToken(ip) : null
  }
  const url = new URL(request.url)
  if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    return hashSessionToken("local-development")
  }
  return null
}

export function loginBlockedResponse(until: number, now = Date.now()): Response {
  const seconds = Math.max(1, Math.ceil((until - now) / 1000))
  return Response.json({ error: { code: "LOGIN_LOCKED", message: "Too many incorrect passwords; try again later" } }, {
    status: 429, headers: { "Cache-Control": "no-store", "Retry-After": String(seconds) },
  })
}

export async function checkLoginBlock(request: Request, db: D1Database): Promise<Response | null> {
  const key = await loginIpKey(request)
  if (!key) return Response.json({ error: { code: "INTERNAL", message: "Trusted client IP is unavailable" } }, {
    status: 503, headers: { "Cache-Control": "no-store" },
  })
  const row = await db.prepare("SELECT blocked_until FROM login_ip_lockouts WHERE ip_key = ?").bind(key).first<{ blocked_until: number }>()
  return row && row.blocked_until > Date.now() ? loginBlockedResponse(row.blocked_until) : null
}

export async function recordPasswordFailure(request: Request, db: D1Database, now = Date.now()): Promise<Response | null> {
  const key = await loginIpKey(request)
  if (!key) return checkLoginBlock(request, db)
  // D1 batches are transactional. Keep at most five recent timestamps, and never
  // extend an existing block. A completed block starts with a fresh history.
  await db.batch([
    db.prepare(`INSERT INTO login_ip_lockouts(ip_key, failures, blocked_until, updated_at)
      VALUES (?, json_array(?), 0, ?)
      ON CONFLICT(ip_key) DO UPDATE SET
        failures = CASE WHEN blocked_until > ? THEN failures ELSE
          json_insert((SELECT json_group_array(value) FROM json_each(failures)
            WHERE value > ? AND blocked_until = 0), '$[#]', ?) END,
        blocked_until = CASE WHEN blocked_until > ? THEN blocked_until ELSE 0 END,
        updated_at = CASE WHEN blocked_until > ? THEN updated_at ELSE ? END`)
      .bind(key, now, now, now, now - WINDOW_MS, now, now, now, now),
    db.prepare(`UPDATE login_ip_lockouts SET blocked_until = ?
      WHERE ip_key = ? AND blocked_until = 0 AND json_array_length(failures) >= 5`)
      .bind(now + WINDOW_MS, key),
  ])
  return checkLoginBlock(request, db)
}

export async function clearPasswordFailures(request: Request, db: D1Database): Promise<void> {
  const key = await loginIpKey(request)
  if (key) await db.prepare("DELETE FROM login_ip_lockouts WHERE ip_key = ? AND blocked_until <= ?")
    .bind(key, Date.now()).run()
}
