import { describe, expect, test } from 'vitest'
import { loopbackRedirect } from './loopback-origin'

const BACKENDS = ['http://127.0.0.1:12436', 'http://127.0.0.1:8090']

describe('loopbackRedirect', () => {
  test('localhost moves to the backends\' 127.0.0.1, keeping port, path, query and hash', () => {
    expect(loopbackRedirect('http://localhost:3032/viewer/okb?mode=triage#x', BACKENDS)).toBe(
      'http://127.0.0.1:3032/viewer/okb?mode=triage#x',
    )
  })

  test('already on the backends\' host: stay', () => {
    expect(loopbackRedirect('http://127.0.0.1:5173/viewer/coding', BACKENDS)).toBeNull()
  })

  test('backends built as localhost: a localhost page stays, a 127.0.0.1 page moves to localhost', () => {
    const local = ['http://localhost:12436', 'http://localhost:8090']
    expect(loopbackRedirect('http://localhost:3032/viewer/coding', local)).toBeNull()
    expect(loopbackRedirect('http://127.0.0.1:3032/viewer/coding', local)).toBe('http://localhost:3032/viewer/coding')
  })

  test('a non-loopback page, a remote backend, or mixed backend hosts: stay', () => {
    expect(loopbackRedirect('http://viewer.example:3032/viewer/coding', BACKENDS)).toBeNull()
    expect(loopbackRedirect('http://localhost:3032/', ['https://okm.example', 'http://127.0.0.1:12436'])).toBeNull()
    expect(loopbackRedirect('http://localhost:3032/', ['http://127.0.0.1:12436', 'http://localhost:8090'])).toBeNull()
  })
})
