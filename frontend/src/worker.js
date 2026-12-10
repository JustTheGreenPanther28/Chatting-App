/**
 * Cloudflare Worker entry for tile chat:
 * - Proxies /api/*, /ws, /ws-notifications (and /storage/*) to API_GATEWAY_URL (or STORAGE_URL).
 * - Serves the built React SPA from ASSETS for all other routes.
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const { pathname, search } = url

    if (pathname.startsWith('/storage/') && env.STORAGE_URL) {
      const stripped = pathname.replace(/^\/storage/, '')
      const storageUrl = new URL(env.STORAGE_URL)
      const basePath = storageUrl.pathname.replace(/\/$/, '')
      const targetPath = basePath && stripped.startsWith(basePath + '/')
        ? stripped
        : basePath + stripped
      const target = new URL(targetPath + search, storageUrl.origin)
      return fetch(new Request(target, request))
    }

    if (
      pathname.startsWith('/api/') ||
      pathname === '/ws' ||
      pathname === '/ws-notifications' ||
      pathname.startsWith('/storage/')
    ) {
      if (!env.API_GATEWAY_URL) {
        return new Response(
          JSON.stringify({ message: 'Backend not configured: set API_GATEWAY_URL in Cloudflare Worker variables.' }),
          { status: 503, headers: { 'Content-Type': 'application/json' } },
        )
      }
      const target = new URL(pathname + search, env.API_GATEWAY_URL)
      return fetch(new Request(target, request))
    }

    return env.ASSETS.fetch(request)
  },
}
