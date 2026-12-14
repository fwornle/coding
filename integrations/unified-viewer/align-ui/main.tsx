// align ui — the standalone review page (source alignment). The viewer's own
// Changes view, opened on Sources, against the server that serves this page
// (lib/align/ui-server.mjs): it answers /api/v1/changesets from the KB or from
// the local review store in align's workdir. Built by `npm run build:align`
// into dist-align/; the align package ships it as ui/.

import React from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ApiClient } from '@/api/ApiClient'
import { ChangesPanel } from '@/panels/ChangesPanel'
import { useThemeMode } from '@/hooks/useThemeMode'
import '@/index.css'

const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000, refetchOnWindowFocus: true } } })
const api = new ApiClient(window.location.origin)

if (!new URLSearchParams(window.location.search).has('scope')) {
  window.history.replaceState({}, '', `${window.location.pathname}?scope=sources`)
}

function AlignReview() {
  useThemeMode()
  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <header className="flex items-baseline gap-3 border-b border-border px-6 py-3">
        <span className="text-lg font-semibold">align</span>
        <span className="text-sm text-muted-foreground">
          review the findings: accept or reject; <code>align apply</code> carries out what you accept
        </span>
      </header>
      <div className="min-h-0 flex-1">
        <ChangesPanel apiClient={api} system="coding" />
      </div>
    </div>
  )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <AlignReview />
    </QueryClientProvider>
  </React.StrictMode>,
)
