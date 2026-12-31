// Opens this page in the Blood version of the viewer (the `blood` repo), which
// carries the matching button back. Which version answers is the server's choice
// by `?ui=` (lib/viewer/mount.mjs), so this is a page load, not a route change.
// Shown only where the server has that build; the Vite dev server never does.

import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Logger } from '@/lib/logging'

/** This page's URL with `ui=blood`; the rest of the query is kept. */
function bloodUrl(pathname: string, search: string): string {
  const query = new URLSearchParams(search)
  query.set('ui', 'blood')
  // The port has no Changes view.
  query.delete('mode')
  return `${pathname}?${query}`
}

export function BloodVersionLink() {
  const { pathname, search } = useLocation()
  const [available, setAvailable] = useState(false)

  useEffect(() => {
    let live = true
    fetch(`${pathname}?ui=blood`, { method: 'HEAD' })
      .then((r) => { if (live) setAvailable(r.headers.get('X-Coding-Viewer-UI') === 'blood') })
      .catch(() => { if (live) setAvailable(false) })
    return () => { live = false }
  }, [pathname])

  if (!available) return null
  return (
    <Button asChild variant="outline" size="sm">
      <a
        href={bloodUrl(pathname, search)}
        title="Open the experimental Blood/WebAssembly version of this viewer"
        data-testid="switch-to-blood"
        onClick={() => Logger.info(Logger.Categories.ROUTING, 'NavBar → Blood version')}
      >
        Blood version
      </a>
    </Button>
  )
}
