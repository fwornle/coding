import { Link, useLocation } from 'react-router-dom'
import { Badge } from '@/components/ui/badge'
import { useEffect, useState } from 'react'
import { Sun, Moon, Monitor, SlidersHorizontal, Users, GalleryHorizontalEnd } from 'lucide-react'
import { type Theme, getStoredTheme, cycleTheme } from '@/lib/theme'
import { useAppSelector } from '@/store'
import type { FeatureId } from '@/store/slices/featuresSlice'

function ThemeToggle() {
  const [theme, setThemeState] = useState<Theme>(() => getStoredTheme())
  const Icon = theme === 'light' ? Sun : theme === 'dark' ? Moon : Monitor
  const label = theme === 'light' ? 'Light' : theme === 'dark' ? 'Dark' : 'System'
  return (
    <button
      type="button"
      onClick={() => setThemeState(cycleTheme(theme))}
      title={`Theme: ${label} (click to change)`}
      aria-label={`Theme: ${label}. Click to change.`}
      className="flex items-center justify-center h-8 w-8 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
    >
      <Icon className="h-4 w-4" />
    </button>
  )
}

/**
 * The timeline app (github.com/fwornle/timeline, `npm run dev` in its checkout)
 * shows the knowledge base in 3D, each observation, digest and insight at its
 * own date. It is opened with this dashboard's theme, read at click time, so
 * the two look the same; timeline keeps it as its own setting from there.
 */
const TIMELINE_URL = 'http://localhost:3001'

function timelineHref(): string {
  const url = new URL(TIMELINE_URL)
  url.searchParams.set('source', 'dolt')
  url.searchParams.set('theme', getStoredTheme())
  return url.toString()
}

// Same-origin /api/* — matches the performanceSlice thunks (WR-05). The dashboard's
// static-server reverse-proxies /api/* to the Health API, so badge counts survive
// behind a reverse proxy / non-local host instead of hardcoding http://localhost:3033.

const DOCS_URL = 'https://fwornle.github.io/coding/'
const RELEASE_NOTES_URL = 'https://fwornle.github.io/coding/release-notes/'

/**
 * "coding v8.8.0" at the left of the nav bar, as glass shows its own. The name
 * opens the documentation; the version opens the release notes. The version is
 * the installed one, read by the host coordinator at request time (/api/release
 * → withLiveVersion), so a pull or an update shows without waiting for the next
 * release check. Nothing is shown while it is unknown — a display that fails
 * open must not invent a version.
 */
function Brand() {
  const [rel, setRel] = useState<{ current?: string | null; channel?: string | null; available?: string | null }>({})
  useEffect(() => {
    let alive = true
    fetch('/api/release').then((r) => (r.ok ? r.json() : {})).then((x) => { if (alive) setRel(x ?? {}) }).catch(() => {})
    return () => { alive = false }
  }, [])
  return (
    <div className="flex items-baseline gap-1.5 pr-2" data-testid="nav-brand">
      <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" title="coding documentation"
        className="text-sm font-semibold tracking-tight hover:underline underline-offset-4">coding</a>
      {rel.current && (
        <a href={RELEASE_NOTES_URL} target="_blank" rel="noopener noreferrer" data-testid="nav-version"
          title={`${rel.channel === 'dev' ? 'dev checkout' : 'release'} ${rel.current}${rel.available ? ` — ${rel.available} is available` : ''} · release notes`}
          className="text-xs text-muted-foreground hover:text-foreground hover:underline underline-offset-4">
          v{rel.current}{rel.channel === 'dev' ? ' (dev)' : ''}
        </a>
      )}
    </div>
  )
}

export function NavBar() {
  const location = useLocation()
  const [obsCount, setObsCount] = useState<number | null>(null)
  const [digestCount, setDigestCount] = useState<number | null>(null)
  const [insightCount, setInsightCount] = useState<number | null>(null)
  const features = useAppSelector(state => state.features.features)

  useEffect(() => {
    let retry: ReturnType<typeof setTimeout> | undefined
    // A partial answer (obs-api still loading older history) counts only the
    // recent window; ask again shortly for the full count.
    const loadObsCount = () => fetch(`/api/observations?limit=0`)
      .then(r => r.json())
      .then(d => {
        setObsCount(d.total ?? null)
        if (d._metadata?.partial) retry = setTimeout(loadObsCount, 2_000)
      })
      .catch(() => setObsCount(null))
    loadObsCount()

    fetch(`/api/consolidation/status`)
      .then(r => r.json())
      .then(d => {
        setDigestCount(d.totalDigests ?? null)
        setInsightCount(d.totalInsights ?? null)
      })
      .catch(() => { setDigestCount(null); setInsightCount(null) })
    return () => { if (retry) clearTimeout(retry) }
  }, [location.pathname])

  // Tabs for disabled features are OMITTED, not greyed. A greyed nav item that
  // routes nowhere is worse than no item: it invites a click that goes to a
  // dead page. The route still resolves (see App.tsx) and renders an
  // explanation, so a bookmarked URL is not a mystery either — and the Features
  // tab below is always present, so there is always a way back.
  const allTabs: Array<{
    label: string; path: string; testId?: string; count?: number | null; feature?: FeatureId
  }> = [
    { label: 'Health', path: '/', feature: 'health' },
    { label: 'Sessions', path: '/sessions', testId: 'sessions-tab', feature: 'lsl' },
    { label: 'Observations', path: '/observations', count: obsCount, feature: 'observations' },
    { label: 'Digests', path: '/digests', count: digestCount, feature: 'observations' },
    { label: 'Insights', path: '/insights', count: insightCount, feature: 'observations' },
    { label: 'Coverage', path: '/coverage', feature: 'knowledge' },
    { label: 'Token Usage', path: '/token-usage', feature: 'llm-proxy' },
    { label: 'Performance', path: '/performance', testId: 'performance-tab', feature: 'performance' },
    // The page itself still says when no cluster is configured or none can be reached.
    { label: 'Cluster', path: '/cluster', testId: 'cluster-nav-tab', feature: 'cluster' },
  ]

  const tabs = allTabs.filter(tab => !tab.feature || features[tab.feature]?.enabled !== false)

  return (
    <nav className="border-b border-border px-6">
      <div className="flex items-center gap-6 h-12">
        <Brand />
        {tabs.map(tab => {
          const isActive = location.pathname === tab.path ||
            (tab.path !== '/' && location.pathname.startsWith(tab.path))
          return (
            <Link
              key={tab.path}
              to={tab.path}
              data-testid={tab.testId}
              className={`relative h-full flex items-center gap-2 text-sm font-medium transition-colors ${
                isActive
                  ? 'text-foreground border-b-2 border-primary'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {tab.label}
              {tab.count != null && (
                <Badge variant="secondary" className="text-xs">
                  {tab.count}
                </Badge>
              )}
            </Link>
          )
        })}
        <div className="ml-auto flex items-center gap-1">
          {features.teams?.enabled !== false && (
            <Link
              to="/teams"
              data-testid="teams-tab"
              title="Teams — which repos make up which team"
              aria-label="Teams"
              className={`flex items-center justify-center h-8 w-8 rounded-md transition-colors ${
                location.pathname === '/teams'
                  ? 'text-foreground bg-accent'
                  : 'text-muted-foreground hover:text-foreground hover:bg-accent'
              }`}
            >
              <Users className="h-4 w-4" />
            </Link>
          )}
          {features.observations?.enabled !== false && (
            <a
              href={timelineHref()}
              onClick={(e) => { e.currentTarget.href = timelineHref() }}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="timeline-link"
              title="Timeline — the knowledge base in 3D, opened in this theme"
              aria-label="Timeline"
              className="flex items-center justify-center h-8 w-8 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            >
              <GalleryHorizontalEnd className="h-4 w-4" />
            </a>
          )}
          <Link
            to="/features"
            data-testid="features-tab"
            title="Choose which parts of coding are active"
            aria-label="Features"
            className={`flex items-center justify-center h-8 w-8 rounded-md transition-colors ${
              location.pathname === '/features'
                ? 'text-foreground bg-accent'
                : 'text-muted-foreground hover:text-foreground hover:bg-accent'
            }`}
          >
            <SlidersHorizontal className="h-4 w-4" />
          </Link>
          <ThemeToggle />
        </div>
      </div>
    </nav>
  )
}
