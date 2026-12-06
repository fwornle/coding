// The page and its APIs must name the loopback host the same way.
//
// The backends are 127.0.0.1 literals (config/system-endpoints.ts). Opened as
// http://localhost:3032/viewer/coding, Chrome holds every fetch from that page
// to 127.0.0.1 — measured 2026-12-06: still "Showing 0 of 0 nodes" after
// 135 s on localhost, the graph in 2 s on 127.0.0.1, same server, same build.
// `vkb` opens the 127.0.0.1 address, but a typed or bookmarked localhost URL
// gave an empty viewer with no error anywhere. So a page opened under another
// loopback name moves, once, to the host its backends use.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/**
 * The URL to move to, or null to stay. Moves only when the page is on a
 * loopback name and every backend is on one other loopback name.
 */
export function loopbackRedirect(pageHref: string, backendUrls: readonly string[]): string | null {
  const page = new URL(pageHref)
  if (!LOOPBACK.has(page.hostname)) return null
  const hosts = new Set<string>()
  for (const b of backendUrls) {
    let host: string
    try {
      host = new URL(b).hostname
    } catch {
      return null
    }
    if (!LOOPBACK.has(host)) return null
    hosts.add(host)
  }
  if (hosts.size !== 1) return null
  const [target] = hosts
  if (target === page.hostname) return null
  page.hostname = target
  return page.href
}
