import { afterEach, describe, expect, test, vi } from 'vitest'
import { OkmClient } from './okmClient'

// Writes are sent once: a POST that timed out may still be running on the
// server, and a retry starts it again behind the first.
describe('OkmClient — retries', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test('a POST that times out is not retried', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError'))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    await expect(new OkmClient('http://okb').analyzeCorrelations()).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test('a GET that fails on the network is retried', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(new TypeError('network'))
        .mockResolvedValue(new Response(JSON.stringify({ success: true, data: { isIngesting: false } })))
      globalThis.fetch = fetchMock as unknown as typeof fetch
      const p = new OkmClient('http://okb').rcaStatus()
      await vi.runAllTimersAsync()
      await expect(p).resolves.toEqual({ isIngesting: false })
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
