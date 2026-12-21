// ChangesPanel: the review queue for /api/v1/changesets.

import { describe, test, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ApiClient, type ChangeSet } from '@/api/ApiClient'
import { ChangesPanel } from './ChangesPanel'

const BASE = 'http://kb.test'

function cs(over: Partial<ChangeSet>): ChangeSet {
  return {
    id: '0193-aaaa',
    source: 'agent',
    kind: 'add',
    ops: [{ type: 'putEntity', entity: { id: 'e1', name: 'Proposed insight', entityType: 'Insight', description: 'what it says' } }],
    provenance: { provider: 'claude', model: 'opus', runId: 's1', timestamp: '2026-12-12T10:00:00Z' },
    rationale: 'the KB had nothing on this',
    evidence: [{ kind: 'session', ref: 'lsl:2026-12-12#42' }],
    createdAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
    status: 'held',
    decision: { action: 'hold', rule: 8, reason: 'untrusted proposer', at: '2026-12-12T10:00:00Z' },
    ...over,
  }
}

const SUMMARY = { kb: 'coding', proposed: 0, applied: 5, held: 2, accepted: 1, rejected: 0, discarded: 0, failed: 0, reverted: 0, heldOldestAt: new Date(Date.now() - 2 * 86_400_000).toISOString() }

function mockFetch(routes: Record<string, (init?: RequestInit) => { status?: number; body: unknown }>) {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    const key = Object.keys(routes).find((k) => url.startsWith(`${BASE}${k}`) && (k.includes('?') || !url.slice(`${BASE}${k}`.length).match(/^[/]/)))
      ?? Object.keys(routes).find((k) => url.startsWith(`${BASE}${k}`))
    const r = key ? routes[key](init) : { status: 404, body: { success: false, error: 'Not Found' } }
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.body } as Response
  })
  globalThis.fetch = impl as unknown as typeof fetch
  return calls
}

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <ChangesPanel apiClient={new ApiClient(BASE)} system="coding" />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ChangesPanel', () => {
  test('lists held changesets with the policy reason and the summary', async () => {
    mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
      '/api/v1/changesets?': () => ({ body: { success: true, data: [cs({}), cs({ id: '0193-bbbb', source: 'gap-miner' })] } }),
    })
    renderPanel()
    expect(await screen.findAllByTestId('changeset-card')).toHaveLength(2)
    expect(screen.getByTestId('changes-summary').textContent).toMatch(/2 held \(oldest 2 days ago\) · 6 applied/)
    expect(screen.getAllByText(/Policy: hold — untrusted proposer/)).toHaveLength(2)
    expect(screen.getByTestId('changes-filter-held').textContent).toBe('Held (2)')
  })

  test('the held queue loads whole, beyond the 200 a history filter shows', async () => {
    const held = Array.from({ length: 537 }, (_, i) => cs({ id: `0193-h${i}` }))
    const calls = mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: { ...SUMMARY, held: 537 } } }),
      '/api/v1/changesets?': () => ({ body: { success: true, data: held } }),
    })
    renderPanel()
    await waitFor(() => expect(screen.getAllByTestId('changeset-card')).toHaveLength(537))
    const limits = calls.filter((c) => c.url.includes('/changesets?')).map((c) => Number(new URL(c.url).searchParams.get('limit')))
    expect(Math.max(...limits)).toBeGreaterThanOrEqual(537)
    expect(screen.queryByTestId('changes-truncated')).toBeNull()
  })

  test('opening a changeset shows its ops and evidence', async () => {
    mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
      '/api/v1/changesets?': () => ({ body: { success: true, data: [cs({})] } }),
    })
    renderPanel()
    fireEvent.click(await screen.findByTestId('changeset-toggle'))
    const detail = screen.getByTestId('changeset-detail')
    expect(await screen.findByText('1 added (Insight)')).toBeInTheDocument()
    expect(detail.textContent).toMatch(/\+ add\s*Insight\s*Proposed insight/)
    expect(detail.textContent).toMatch(/what it says/)
    expect(detail.textContent).toMatch(/session:\s*lsl:2026-12-12#42/)
  })

  test('a gap-miner draft shows its pre-proposal check: badge, questions, claims', async () => {
    mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
      '/api/v1/changesets?': () => ({
        body: {
          success: true,
          data: [
            cs({
              source: 'gap-miner',
              verification: {
                status: 'verified',
                reason: 'retrieved for 1/2 question(s), 2/2 code claims hold',
                at: '2026-12-17T10:00:00Z',
                questions: [
                  { question: 'where does the dolt server run?', injected: true, rank: 1, similarity: 0.83, droppedAt: null },
                  { question: 'which port is the KB on?', injected: false, rank: null, similarity: 0.61, droppedAt: 'idf-floor' },
                ],
                claims: { total: 2, verified: 2, failing: [] },
              },
            }),
            cs({ id: '0193-bbbb' }),
          ],
        },
      }),
    })
    renderPanel()
    const badges = await screen.findAllByTestId('changeset-verification')
    expect(badges).toHaveLength(1)
    expect(badges[0].textContent).toBe('verified')
    expect(badges[0].getAttribute('title')).toMatch(/retrieved for 1\/2/)
    fireEvent.click(screen.getAllByTestId('changeset-toggle')[0])
    const detail = screen.getByTestId('changeset-verification-detail')
    expect(detail.textContent).toMatch(/Checked before proposing: verified/)
    expect(detail.textContent).toMatch(/retrieved at #1 \(similarity 0\.83\):\s*where does the dolt server run\?/)
    expect(detail.textContent).toMatch(/not retrieved — idf-floor:\s*which port is the KB on\?/)
    expect(detail.textContent).toMatch(/Code claims: 2\/2 hold/)
  })

  test('an ontology changeset shows its class edits (P6)', async () => {
    mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
      '/api/v1/changesets?': () => ({
        body: {
          success: true,
          data: [cs({
            kind: 'ontology',
            ops: [],
            ontologyOps: [{ type: 'putClass', file: 'coding.lower.json', className: 'PluginHost', classDef: { extends: 'Component', description: 'hosts plugins', relationships: {} } }],
          })],
        },
      }),
    })
    renderPanel()
    expect((await screen.findByText(/1 op ·/)).textContent).toMatch(/1 op/)
    fireEvent.click(screen.getByTestId('changeset-toggle'))
    const op = screen.getByTestId('ontology-op')
    expect(op.textContent).toMatch(/\+ class\s*PluginHost\s*extends Component · coding\.lower\.json/)
    expect(op.textContent).toMatch(/hosts plugins/)
  })

  test('accept posts the reviewer and refreshes', async () => {
    const calls = mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
      '/api/v1/changesets?': () => ({ body: { success: true, data: [cs({})] } }),
      '/api/v1/changesets/0193-aaaa/accept': () => ({ body: { success: true, data: cs({ status: 'accepted' }) } }),
    })
    renderPanel()
    fireEvent.change(await screen.findByTestId('changes-reviewer'), { target: { value: 'frank' } })
    fireEvent.click(await screen.findByTestId('changeset-accept'))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/accept'))).toBe(true))
    const post = calls.find((c) => c.url.endsWith('/accept'))!
    expect(JSON.parse(String(post.init?.body))).toEqual({ by: 'frank' })
    await waitFor(() => expect(calls.filter((c) => c.url.includes('/changesets?')).length).toBeGreaterThan(1))
  })

  test('reject asks for a note', async () => {
    const calls = mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
      '/api/v1/changesets?': () => ({ body: { success: true, data: [cs({})] } }),
      '/api/v1/changesets/0193-aaaa/reject': () => ({ body: { success: true, data: cs({ status: 'rejected' }) } }),
    })
    renderPanel()
    fireEvent.click(await screen.findByTestId('changeset-reject'))
    fireEvent.change(screen.getByTestId('changeset-reject-note'), { target: { value: 'wrong repo' } })
    fireEvent.click(screen.getByTestId('changeset-reject-confirm'))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/reject'))).toBe(true))
    expect(JSON.parse(String(calls.find((c) => c.url.endsWith('/reject'))!.init?.body)).note).toBe('wrong repo')
  })

  test('bulk accept sends the selected ids', async () => {
    const calls = mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
      '/api/v1/changesets?': () => ({ body: { success: true, data: [cs({}), cs({ id: '0193-bbbb' })] } }),
      '/api/v1/changesets/accept-bulk': () => ({ body: { success: true, data: [{ id: '0193-aaaa', status: 'accepted' }, { id: '0193-bbbb', status: 'accepted' }] } }),
    })
    renderPanel()
    await screen.findAllByTestId('changeset-card')
    fireEvent.click(screen.getByText('Select all'))
    fireEvent.click(screen.getByTestId('changes-accept-selected'))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/accept-bulk'))).toBe(true))
    expect(JSON.parse(String(calls.find((c) => c.url.endsWith('/accept-bulk'))!.init?.body)).ids).toEqual(['0193-aaaa', '0193-bbbb'])
    expect(await screen.findByTestId('changes-message')).toHaveTextContent('2 accepted')
  })

  test('a large bulk accept goes out in parts under one batch, shows progress, and can be stopped', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `0193-${String(i).padStart(4, '0')}`)
    let release: () => void = () => {}
    const bodies: Array<{ ids: string[]; batch?: string }> = []
    const calls = mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: { ...SUMMARY, held: 12 } } }),
      '/api/v1/changesets?': () => ({ body: { success: true, data: ids.map((id) => cs({ id })) } }),
      '/api/v1/changesets/accept-bulk': (init) => {
        const b = JSON.parse(String(init?.body))
        bodies.push(b)
        // The second part names one changeset the server refuses.
        return { body: { success: true, data: b.ids.map((id: string) => ({ id, status: id === '0193-0006' ? 'failed' : 'accepted', ...(id === '0193-0006' ? { error: 'dangling relation' } : {}) })) } }
      },
    })
    // Hold the second request until the test has looked at the progress strip.
    const realFetch = globalThis.fetch
    let n = 0
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/accept-bulk') && ++n === 2) await new Promise<void>((r) => { release = r })
      return realFetch(url, init)
    }) as typeof fetch
    renderPanel()
    await screen.findAllByTestId('changeset-card')
    fireEvent.click(screen.getByText('Select all'))
    fireEvent.click(screen.getByTestId('changes-accept-selected'))

    expect(await screen.findByTestId('changes-bulk-progress')).toHaveTextContent('Accepting changesets…')
    await waitFor(() => expect(screen.getByTestId('changes-bulk-count')).toHaveTextContent('5 of 12'))
    expect(screen.getByTestId('changes-accept-selected')).toHaveTextContent('Accepting 5/12…')
    expect(screen.getAllByTestId('changeset-bulk-accepted')).toHaveLength(5)
    expect(screen.getAllByTestId('changeset-bulk-working')).toHaveLength(5)
    fireEvent.click(screen.getByTestId('changes-bulk-stop'))
    expect(screen.getByTestId('changes-bulk-progress')).toHaveTextContent('Stopping after the current part…')
    release()

    expect(await screen.findByTestId('changes-message')).toHaveTextContent('9 accepted, 1 not — stopped, 2 left in Held: dangling relation')
    expect(screen.queryByTestId('changes-bulk-progress')).toBeNull()
    expect(bodies.map((b) => b.ids.length)).toEqual([5, 5])
    expect(bodies[0].batch).toMatch(/^bulk-/)
    expect(bodies[1].batch).toBe(bodies[0].batch)
    expect(calls.filter((c) => c.url.endsWith('/accept-bulk'))).toHaveLength(2)
  })

  test('a backend without the routes says so instead of erroring', async () => {
    mockFetch({})
    renderPanel()
    expect(await screen.findByTestId('changes-unavailable')).toHaveTextContent(/does not record changesets yet/)
  })

  test('empty held queue', async () => {
    mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: { ...SUMMARY, held: 0, heldOldestAt: null } } }),
      '/api/v1/changesets?': () => ({ body: { success: true, data: [] } }),
    })
    renderPanel()
    expect(await screen.findByTestId('changes-empty')).toHaveTextContent('Nothing is waiting for review.')
  })
  test('a policy decision with similarity null renders (JSON has no undefined)', async () => {
    mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
      '/api/v1/changesets?': () => ({
        body: { success: true, data: [cs({ status: 'applied', decision: { action: 'apply', rule: 2, reason: 'trusted source', similarity: null, at: '2026-12-12T10:00:00Z' } })] },
      }),
    })
    renderPanel()
    expect(await screen.findByText('Policy: apply — trusted source')).toBeInTheDocument()
  })

  test('an applied update shows the entity by name and its field before → after', async () => {
    const before = { id: 'd1', name: 'Accessing RaaS APIs', entityType: 'DocumentSource', ontologyClass: 'DocumentSource', description: 'Confluence page. ## Overview | **Gateway** |' }
    mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
      '/api/v1/changesets?': () => ({
        body: {
          success: true,
          data: [cs({
            status: 'applied',
            ops: [{ type: 'mergeAttributes', id: 'd1', attributes: { description: 'Confluence page. RaaS exposes two API gateways.', updatedAt: 'x' } }],
            undo: { entities: { d1: before }, relations: {}, after: {} },
          })],
        },
      }),
    })
    renderPanel()
    fireEvent.click(await screen.findByTestId('changeset-toggle'))
    expect(screen.getByTestId('changeset-summary').textContent).toMatch(/1 updated \(DocumentSource\): description/)
    expect(screen.getByTestId('changeset-summary').textContent).toMatch(/as it was just before this was applied/)
    expect(screen.getByTestId('op-item').textContent).toMatch(/~ update\s*DocumentSource\s*Accessing RaaS APIs/)
    const diff = screen.getByTestId('field-diff')
    const text = (sel: string) => [...diff.querySelectorAll(sel)].map((e) => e.textContent).join(' ')
    expect(text('del')).toMatch(/##.*Overview.*Gateway/)
    expect(text('ins')).toMatch(/RaaS.*exposes.*gateways/)
    expect(screen.getAllByTestId('field-change')).toHaveLength(1) // updatedAt is not a change
  })

  test('a held update is compared with the entity as it is now, and links name both ends', async () => {
    const calls = mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
      '/api/v1/changesets?': () => ({
        body: {
          success: true,
          data: [cs({
            ops: [
              { type: 'mergeAttributes', id: 'i1', attributes: { entityType: 'Insight', ontologyClass: 'Insight' } },
              { type: 'addRelation', relation: { from: 'p1', to: 'i1', type: 'has_insight' } },
            ],
          })],
        },
      }),
      '/api/v1/entities/i1': () => ({ body: { success: true, data: { id: 'i1', name: 'Context Injection Service', entityType: 'Detail', ontologyClass: 'Detail' } } }),
      '/api/v1/entities/p1': () => ({ body: { success: true, data: { id: 'p1', name: 'Coding', entityType: 'Project', ontologyClass: 'Project' } } }),
    })
    renderPanel()
    fireEvent.click(await screen.findByTestId('changeset-toggle'))
    await waitFor(() => expect(screen.getAllByTestId('op-item')[1].textContent).toMatch(/Project\s*Coding\s*—has_insight→\s*Detail\s*Context Injection Service/))
    expect(calls.filter((c) => c.url.includes('/api/v1/entities/')).map((c) => c.url.split('/').pop()).sort()).toEqual(['i1', 'p1'])
    expect(screen.getByTestId('changeset-summary').textContent).toMatch(/Compared with the graph as it is now/)
    const fields = screen.getAllByTestId('field-change').map((f) => f.textContent)
    expect(fields).toEqual([expect.stringMatching(/^entityType.*Detail.*Insight/), expect.stringMatching(/^ontologyClass.*Detail.*Insight/)])
  })

  test('a similarity hold shows the existing entity it matched and how the two differ', async () => {
    mockFetch({
      '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
      '/api/v1/changesets?': () => ({
        body: {
          success: true,
          data: [cs({
            source: 'consolidation',
            ops: [{ type: 'putEntity', entity: { id: 'n1', name: 'Factory Simulation', entityType: 'Insight', description: 'R-DQ flow as a factory' } }],
            decision: { action: 'hold', rule: 2, reason: 'near-duplicate of an existing insight', similarity: 0.9, similarTo: 'old1', at: 't' },
          })],
        },
      }),
      '/api/v1/entities/old1': () => ({ body: { success: true, data: { id: 'old1', name: 'Factory Simulation', entityType: 'Insight', ontologyClass: 'Insight', description: 'RaaS flow as a factory' } } }),
    })
    renderPanel()
    fireEvent.click(await screen.findByTestId('changeset-toggle'))
    const box = await screen.findByTestId('closest-match')
    await waitFor(() => expect(box.textContent).toMatch(/Closest existing entity \(similarity 0\.90\): Insight\s*Factory Simulation/))
    const diff = screen.getByTestId('closest-match-diff')
    expect(diff.querySelector('del')?.textContent).toBe('RaaS')
    expect(diff.querySelector('ins')?.textContent).toBe('R-DQ')
  })

  describe('source edits (align)', () => {
    const finding = {
      id: 'f1', kind: 'outdated', topic: 'behaviour', priority: 'P1',
      sides: [
        { role: 'target' as const, source: 'pack-raas', sourceKind: 'pack', itemId: 'pack-raas:content/jobs.md', title: 'content/jobs.md', url: 'https://g/blob/abc/content/jobs.md#L2', locator: { path: 'content/jobs.md', commit: 'abc1234567', lines: [2, 2] as [number, number] }, quote: 'Submit jobs with POST /v1/jobs.', quoteVerified: true },
        { role: 'other' as const, source: 'confluence-raas', sourceKind: 'confluence', itemId: 'confluence:1761176449', title: 'RaaS API - Job', url: 'https://c/1761176449', locator: { pageId: '1761176449', version: '7' }, quote: 'Jobs are submitted with POST /v2/jobs.', quoteVerified: false },
      ],
      supports: { side: 'confluence-raas', reason: 'v1 was removed', by: 'judge' as const },
      readings: { agree: true, first: { supports: 'other', reason: 'v1 was removed' }, second: { real: true, supports: 'other', reason: 'v2 only' } },
    }
    const edit = {
      target: { kind: 'pack', source: 'pack-raas', itemId: 'pack-raas:content/jobs.md', title: 'content/jobs.md' },
      current: 'Submit jobs with POST /v1/jobs.', proposed: 'Submit jobs with POST /v2/jobs.', action: 'pull-request',
    }

    test('a source edit shows both quotes with links, the verdict and the proposed edit as a diff', async () => {
      mockFetch({
        '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
        '/api/v1/changesets?': () => ({ body: { success: true, data: [cs({ source: 'source-alignment', kind: 'source-edit', ops: [], sourceEdits: [edit], finding })] } }),
      })
      renderPanel()
      expect((await screen.findByTestId('changeset-card')).textContent).toMatch(/1 edit ·/)
      fireEvent.click(screen.getByTestId('changeset-toggle'))
      const sides = screen.getAllByTestId('align-side')
      expect(sides[0].textContent).toMatch(/pack\s*pack-raas\s*content\/jobs.md\s*content\/jobs.md@abc123456:2/)
      expect(sides[1].textContent).toMatch(/page 1761176449 v7/)
      expect(screen.getAllByTestId('align-side-link')[1].getAttribute('href')).toBe('https://c/1761176449')
      expect(screen.getByTestId('align-quote-unverified')).toBeInTheDocument()
      expect(screen.getByTestId('align-verdict').textContent).toMatch(/The evidence supports confluence-raas\.v1 was removed.*Second reading \(agrees\): v2 only/)
      expect(screen.getByTestId('source-edit-action').textContent).toBe('on accept: pull-request')
      const diff = screen.getByTestId('source-edit-diff')
      expect(diff.querySelector('del')?.textContent).toBe('/v1/jobs.')
      expect(diff.querySelector('ins')?.textContent).toBe('/v2/jobs.')
    })

    test('?scope=sources opens on the alignment findings (the dashboard chip links there)', async () => {
      const calls = mockFetch({
        '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
        '/api/v1/changesets/settings/source-alignment': () => ({ body: { success: true, data: null } }),
        '/api/v1/changesets?': () => ({ body: { success: true, data: [] } }),
      })
      window.history.pushState({}, '', '/viewer/coding?mode=changes&scope=sources')
      try {
        renderPanel()
        await waitFor(() => expect(calls.some((c) => c.url.includes('source=source-alignment'))).toBe(true))
        expect(screen.getByTestId('changes-scope-sources').className).toMatch(/secondary/)
      } finally {
        window.history.pushState({}, '', '/')
      }
    })

    test('an undecided finding says an owner decides', async () => {
      mockFetch({
        '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
        '/api/v1/changesets?': () => ({ body: { success: true, data: [cs({ source: 'source-alignment', kind: 'source-edit', ops: [], sourceEdits: [], finding: { ...finding, supports: { side: 'undecided', reason: 'readings disagree', by: 'judge' as const } } })] } }),
      })
      renderPanel()
      fireEvent.click(await screen.findByTestId('changeset-toggle'))
      expect(screen.getByTestId('align-verdict').textContent).toMatch(/could not tell/)
      expect(screen.getByTestId('source-edit-none')).toBeInTheDocument()
    })

    test('the KB\'s actions decide "on accept"; an accepted edit shows its outcome or that it waits for align apply', async () => {
      const accepted = (over: Record<string, unknown>) => cs({ source: 'source-alignment', kind: 'source-edit', ops: [], sourceEdits: [edit], finding, status: 'accepted', ...over })
      mockFetch({
        '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
        '/api/v1/changesets/settings/source-alignment': () => ({ body: { success: true, data: { by: 'frank', at: '2026-12-14T10:00:00Z', settings: { actions: { pack: { default: 'draft-pr' } } } } } }),
        '/api/v1/changesets?': () => ({ body: { success: true, data: [
          accepted({ id: '0193-aaaa' }),
          accepted({ id: '0193-bbbb', outcomes: [{ edit: 0, action: 'draft-pr', status: 'done', ref: 'https://g/pull/7', by: 'align', at: '2026-12-14T11:00:00Z' }] }),
          accepted({ id: '0193-cccc', outcomes: [{ edit: 0, action: 'pull-request', status: 'failed', error: 'the quote is not in the file', by: 'align', at: '2026-12-14T11:00:00Z' }] }),
        ] } }),
      })
      renderPanel()
      fireEvent.click(screen.getByTestId('changes-scope-sources'))
      await waitFor(() => expect(screen.getAllByTestId('changeset-toggle')).toHaveLength(3))
      for (const t of screen.getAllByTestId('changeset-toggle')) fireEvent.click(t)
      await waitFor(() => expect(screen.getAllByTestId('source-edit-action')[0].textContent).toBe('on accept: draft-pr'))
      const outcomes = screen.getAllByTestId('source-edit-outcome')
      expect(outcomes.map((o) => o.getAttribute('data-status'))).toEqual(['pending', 'done', 'failed'])
      expect(outcomes[0].textContent).toMatch(/align apply/)
      expect(outcomes[1].querySelector('a')?.getAttribute('href')).toBe('https://g/pull/7')
      expect(outcomes[2].textContent).toMatch(/Failed \(pull-request.*the quote is not in the file/)
    })

    test('the config button saves the actions to the KB', async () => {
      const calls = mockFetch({
        '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
        '/api/v1/changesets/settings/source-alignment': (init) => (init?.method === 'PUT'
          ? { body: { success: true, data: { by: 'frank', at: '2026-12-14T12:00:00Z', settings: JSON.parse(String(init.body)).settings } } }
          : { body: { success: true, data: null } }),
        '/api/v1/changesets?': () => ({ body: { success: true, data: [] } }),
      })
      renderPanel()
      // the cogwheel sits left of Select all, in every scope: no need to pick Sources first
      fireEvent.click(await screen.findByTestId('align-actions-button'))
      const config = await screen.findByTestId('align-actions-config')
      expect(config.textContent).toMatch(/not set in this KB yet/)
      expect((screen.getByTestId('align-action-confluence-default') as HTMLSelectElement).value).toBe('comment')
      fireEvent.change(screen.getByTestId('align-action-confluence-contradiction'), { target: { value: 'edit' } })
      fireEvent.change(screen.getByTestId('align-action-code-default'), { target: { value: 'draft-pr' } })
      fireEvent.click(screen.getByTestId('align-actions-save'))
      await waitFor(() => expect(calls.some((c) => c.init?.method === 'PUT')).toBe(true))
      const put = calls.find((c) => c.init?.method === 'PUT')!
      const body = JSON.parse(String(put.init!.body))
      expect(body.settings.actions.confluence).toEqual({ default: 'comment', contradiction: 'edit' })
      expect(body.settings.actions.code).toEqual({ default: 'draft-pr' })
      await waitFor(() => expect(screen.getByTestId('changes-message').textContent).toMatch(/Saved/))
    })

    test('the Sources scope asks the server for alignment changesets; Graph hides them', async () => {
      const calls = mockFetch({
        '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
        '/api/v1/changesets?': () => ({ body: { success: true, data: [cs({}), cs({ id: '0193-eeee', source: 'source-alignment', kind: 'source-edit', ops: [], sourceEdits: [edit], finding })] } }),
      })
      renderPanel()
      expect(await screen.findAllByTestId('changeset-card')).toHaveLength(2)
      fireEvent.click(screen.getByTestId('changes-scope-graph'))
      await waitFor(() => expect(screen.getAllByTestId('changeset-card')).toHaveLength(1))
      fireEvent.click(screen.getByTestId('changes-scope-sources'))
      await waitFor(() => expect(calls.some((c) => c.url.includes('source=source-alignment'))).toBe(true))
    })
  })

  describe('revert', () => {
    const appliedCs = cs({ id: '0193-cccc', status: 'applied', source: 'online-learning', undo: { entities: [] } })

    test('only applied changesets with an undo record offer Revert', async () => {
      mockFetch({
        '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
        '/api/v1/changesets?': () => ({
          body: { success: true, data: [appliedCs, cs({ id: '0193-dddd', status: 'applied' }), cs({})] },
        }),
      })
      renderPanel()
      await screen.findAllByTestId('changeset-card')
      expect(screen.getAllByTestId('changeset-revert')).toHaveLength(1)
      expect(screen.getByTestId('changeset-no-undo')).toHaveTextContent(/applied before undo was recorded/)
    })

    test('revert posts note, reviewer and hold, then refreshes', async () => {
      const calls = mockFetch({
        '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
        '/api/v1/changesets?': () => ({ body: { success: true, data: [appliedCs] } }),
        '/api/v1/changesets/0193-cccc/revert': () => ({ body: { success: true, data: { ...appliedCs, status: 'held', undo: undefined } } }),
      })
      renderPanel()
      fireEvent.change(await screen.findByTestId('changes-reviewer'), { target: { value: 'frank' } })
      fireEvent.click(await screen.findByTestId('changeset-revert'))
      fireEvent.change(screen.getByTestId('changeset-revert-note'), { target: { value: 'wrong project' } })
      fireEvent.click(screen.getByTestId('changeset-revert-hold'))
      fireEvent.click(screen.getByTestId('changeset-revert-confirm'))
      await waitFor(() => expect(calls.some((c) => c.url.endsWith('/revert'))).toBe(true))
      const post = calls.find((c) => c.url.endsWith('/revert'))!
      expect(JSON.parse(String(post.init?.body))).toEqual({ by: 'frank', note: 'wrong project', hold: true })
      expect(await screen.findByTestId('changes-message')).toHaveTextContent(/back in Held/)
      await waitFor(() => expect(calls.filter((c) => c.url.includes('/changesets?')).length).toBeGreaterThan(1))
    })

    test('a conflict is shown on the card and can be forced', async () => {
      let n = 0
      const calls = mockFetch({
        '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
        '/api/v1/changesets?': () => ({ body: { success: true, data: [appliedCs] } }),
        '/api/v1/changesets/0193-cccc/revert': () => (++n === 1
          ? { status: 409, body: { success: false, error: 'changeset 0193-cccc: 1 item has changed since it was applied (e1); revert the later change first, or force' } }
          : { body: { success: true, data: { ...appliedCs, status: 'reverted', undo: undefined } } }),
      })
      renderPanel()
      fireEvent.click(await screen.findByTestId('changeset-revert'))
      fireEvent.click(screen.getByTestId('changeset-revert-confirm'))
      expect(await screen.findByTestId('changeset-revert-error')).toHaveTextContent(/changed since it was applied/)
      fireEvent.click(screen.getByTestId('changeset-revert-force'))
      await waitFor(() => expect(calls.filter((c) => c.url.endsWith('/revert'))).toHaveLength(2))
      expect(JSON.parse(String(calls.filter((c) => c.url.endsWith('/revert'))[1].init?.body))).toEqual({ by: expect.any(String), force: true })
      expect(await screen.findByTestId('changes-message')).toHaveTextContent(/^Reverted 0193-ccc/)
    })

    test('a reverted changeset shows who reverted it', async () => {
      mockFetch({
        '/api/v1/changesets/summary': () => ({ body: { success: true, data: SUMMARY } }),
        '/api/v1/changesets?': () => ({
          body: { success: true, data: [cs({ status: 'reverted', reverts: [{ by: 'eval-gate', at: new Date().toISOString(), hold: false, note: 'score dropped 4 points' }] })] },
        }),
      })
      renderPanel()
      expect(await screen.findByTestId('changeset-revert-record')).toHaveTextContent(/Reverted by eval-gate 0 min ago — score dropped 4 points/)
      expect(screen.queryByTestId('changeset-revert')).toBeNull()
    })
  })
})
