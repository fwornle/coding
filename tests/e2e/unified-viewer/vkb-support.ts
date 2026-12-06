// Shared steps for the VKB (/viewer/coding) specs.
//
// Three things the older specs assumed that no longer hold:
//   - D3 is the default renderer. `window.__viewerSigma` exists only after the
//     renderer toggle switches to Sigma, so specs about panels select through
//     the D3 canvas (`svg g.node[data-node-id]`), and only Sigma-specific specs
//     call `useSigma`.
//   - The filter rail keeps its filters in collapsed accordion sections
//     (Scope / Knowledge source / Content / Structure) and the navigators in
//     another set (Trending / Hierarchy / Quality); open one before asserting
//     on what it holds.
//   - The graph loads after the shell: wait for "Showing N of M nodes", N > 0.

import { expect, type Page } from '@playwright/test'

export type RailSection = 'scope' | 'source' | 'content' | 'structure'
export type Navigator = 'trending' | 'hierarchy' | 'quality'

/** Open /viewer/coding and wait until the graph shows nodes. */
export async function openVkb(page: Page, path = '/viewer/coding'): Promise<void> {
  await page.goto(path)
  await expect(page.getByTestId('viewer-canvas')).toBeVisible()
  await waitForGraph(page)
}

/** Wait until the footer reports a non-empty visible graph. */
export async function waitForGraph(page: Page): Promise<void> {
  await expect(page.getByTestId('viewer-footer')).toContainText(/Showing [1-9][\d,]* of [\d,]+ nodes/, {
    timeout: 60_000,
  })
}

/** The visible node count from the footer. */
export async function visibleNodeCount(page: Page): Promise<number> {
  const text = (await page.getByTestId('viewer-footer').textContent()) ?? ''
  const m = text.match(/Showing ([\d,]+) of/)
  return m ? Number(m[1].replace(/,/g, '')) : 0
}

async function expand(page: Page, testId: string): Promise<void> {
  const trigger = page.getByTestId(testId)
  await expect(trigger).toBeVisible()
  if ((await trigger.getAttribute('data-state')) !== 'open') await trigger.click()
  await expect(trigger).toHaveAttribute('data-state', 'open')
}

/** Open one of the filter rail's accordion sections. */
export const openRailSection = (page: Page, section: RailSection) => expand(page, `filter-advanced-${section}`)

/** Open one of the rail's navigator sections. */
export const openNavigator = (page: Page, nav: Navigator) => expand(page, `filter-nav-${nav}`)

/** Ids of the nodes the D3 canvas currently draws. */
export async function d3NodeIds(page: Page): Promise<string[]> {
  await expect.poll(() => page.locator('svg g.node[data-node-id]').count(), { timeout: 30_000 }).toBeGreaterThan(0)
  return page.locator('svg g.node[data-node-id]').evaluateAll((els) =>
    els.map((e) => e.getAttribute('data-node-id') ?? '').filter(Boolean),
  )
}

/**
 * Click a node on the D3 canvas. The force simulation keeps moving nodes, so
 * this dispatches on the element rather than at a coordinate.
 */
export async function clickD3Node(page: Page, id: string): Promise<void> {
  await page.evaluate((nodeId) => {
    const g = document.querySelector(`svg g.node[data-node-id="${CSS.escape(nodeId)}"]`)
    if (!g) throw new Error(`no D3 node ${nodeId}`)
    const target = g.querySelector('.node-shape') ?? g
    for (const ev of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      target.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }))
    }
  }, id)
  await expect(page.locator(`svg g.node[data-node-id="${id}"]`)).toHaveAttribute('data-focal', 'true')
}

/** Select the first drawn node; returns its id. */
export async function selectFirstD3Node(page: Page): Promise<string> {
  const [id] = await d3NodeIds(page)
  await clickD3Node(page, id)
  return id
}

interface SigmaWindow {
  __viewerSigma?: { getGraph(): { order: number } }
  __viewerStore?: { getState(): { renderer: 'd3' | 'sigma' } }
}

/** Switch the canvas to Sigma and wait for its graph. */
export async function useSigma(page: Page): Promise<void> {
  const renderer = await page.evaluate(() => (window as unknown as SigmaWindow).__viewerStore?.getState().renderer)
  if (renderer !== 'sigma') await page.getByTestId('renderer-toggle').click()
  await expect(page.getByTestId('sigma-canvas-root')).toBeVisible({ timeout: 30_000 })
  await expect
    .poll(() => page.evaluate(() => (window as unknown as SigmaWindow).__viewerSigma?.getGraph()?.order ?? 0), {
      timeout: 30_000,
    })
    .toBeGreaterThan(0)
}

/**
 * Click enabled LSL ticks in order until one selects at least `minNodes`
 * entities, with the focal one drawn on the canvas; returns that tick's index.
 * An enabled tick only promises observations: whether any of them resolves to
 * a drawn node depends on the data, so "the first tick" is not a fixture.
 * One resolved node drills straight into it; two or more open the bucket
 * card list.
 */
export async function clickTickSelecting(page: Page, minNodes = 1): Promise<number> {
  const ticks = page.locator('[data-testid^="lsl-tick-"]:not([aria-disabled="true"])')
  const n = await ticks.count()
  for (let i = 0; i < n; i++) {
    await page.keyboard.press('Escape')
    await ticks.nth(i).click()
    const hit = await page
      .waitForFunction(
        (min) => {
          const st = (window as unknown as {
            __viewerStore?: { getState(): { focalNodeId: string | null; selectedNodeIds: ReadonlySet<string> } }
          }).__viewerStore?.getState()
          if (!st?.focalNodeId || st.selectedNodeIds.size < min) return false
          return !!document.querySelector(`svg g.node[data-node-id="${CSS.escape(st.focalNodeId)}"]`)
        },
        minNodes,
        { timeout: 1_500 },
      )
      .then(() => true, () => false)
    if (hit) return i
  }
  throw new Error(`none of ${n} live LSL ticks selects ≥${minNodes} drawn node(s): the timeline data has no fixture for this test`)
}
