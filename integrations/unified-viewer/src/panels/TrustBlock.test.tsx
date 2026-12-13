// KM roadmap P5 — TrustBlock renders km-core's stored trust, or nothing.

import { describe, test, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { TrustBlock, readTrust } from './TrustBlock'

afterEach(cleanup)

const trust = {
  score: 0.737, authority: 0.65, freshness: 1, verification: null, confirmations: 0, feedback: 0,
  basis: { authority: 'provider:consolidation', freshness: 'churn', verification: null },
  computedAt: '2026-12-13T08:27:33.022Z',
}

describe('TrustBlock', () => {
  test('score, band, components and cite', () => {
    render(<TrustBlock metadata={{ trust }} cite="kb://coding/Insight/abc" />)
    expect(screen.getByTestId('trust-score').textContent).toBe('Moderate · 74%')
    expect(screen.getByText('not checkable')).toBeTruthy()
    expect(screen.getByText('provider:consolidation')).toBeTruthy()
    expect(screen.getByTestId('trust-cite').textContent).toBe('kb://coding/Insight/abc')
  })

  test('below the 0.35 floor says so', () => {
    render(<TrustBlock metadata={{ trust: { ...trust, score: 0.2 } }} />)
    expect(screen.getByTestId('trust-score').textContent).toBe('Below floor · 20%')
  })

  test('no stored trust → nothing (no second trust model in the viewer)', () => {
    const { container } = render(<TrustBlock metadata={{ confidence: 0.9 }} />)
    expect(container.innerHTML).toBe('')
    expect(readTrust({ trust: JSON.stringify(trust) })?.score).toBe(0.737)
    expect(readTrust({ trust: { score: 'x' } })).toBeNull()
  })
})
