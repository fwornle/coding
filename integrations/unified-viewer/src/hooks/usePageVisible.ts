// Whether this tab is visible (document.visibilityState), live.
//
// The viewer's live streams (StatsBar /api/v1/stream, EtmTailSheet
// /api/coding/observations/stream) hold a connection each for as long as they
// are open. Chrome allows six HTTP/1.1 connections per host:port per browser
// profile, shared by every tab, so three open viewer tabs used to fill the
// pool and a fourth never got its data (measured 2026-12-06: tabs 1-3 drew the
// graph in ~1 s, tabs 4 and 5 not within 40 s, with no error anywhere). The
// streams close while their tab is hidden and reopen when it is shown again.

import { useEffect, useState } from 'react'

const visibleNow = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'

export function usePageVisible(): boolean {
  const [visible, setVisible] = useState(visibleNow)
  useEffect(() => {
    const update = () => setVisible(visibleNow())
    document.addEventListener('visibilitychange', update)
    update()
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  return visible
}
