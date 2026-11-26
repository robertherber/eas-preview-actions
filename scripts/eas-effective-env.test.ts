import { describe, expect, it } from 'bun:test'

import {
  githubOutput,
  jobOverrides,
  parseEnvironmentDump,
  publicEnvironmentHash,
  resolveOverlay,
} from './eas-effective-env'

const localEnvironment = {
  EXPO_PUBLIC_API_BASE_URL: 'https://pr-12.example.test',
  HOME: '/home/runner',
  PWD: '/work',
}

// What `eas env:exec` sees: the shared EAS environment over the local one,
// here with another PR's URL written into it.
const easEnvironment = {
  ...localEnvironment,
  EXPO_PUBLIC_API_BASE_URL: 'https://pr-99.example.test',
  EXPO_PUBLIC_CLIENT_ID: 'client-id',
  PWD: '/tmp/elsewhere',
  SENTRY_ENVIRONMENT: 'development',
}

describe('resolveOverlay', () => {
  it("keeps the job's API URL however the shared EAS environment changed", () => {
    const overlay = resolveOverlay(localEnvironment, easEnvironment, jobOverrides('https://pr-12.example.test', ''))

    expect(overlay.EXPO_PUBLIC_API_BASE_URL).toBe('https://pr-12.example.test')
    expect(overlay.EXPO_PUBLIC_CLIENT_ID).toBe('client-id')
    expect(overlay.SENTRY_ENVIRONMENT).toBe('development')
    expect(overlay.EXPO_NO_DOTENV).toBe('1')
    expect(overlay.PWD).toBeUndefined()
  })

  it("leaves the EAS environment's value when the job has none", () => {
    const overlay = resolveOverlay(localEnvironment, easEnvironment, jobOverrides('', 'EXPO_PUBLIC_OTHER_URL='))
    expect(overlay.EXPO_PUBLIC_API_BASE_URL).toBe('https://pr-99.example.test')
    expect(overlay.EXPO_PUBLIC_OTHER_URL).toBeUndefined()
  })

  it('applies the extra overrides last, over the API URL too', () => {
    const overrides = jobOverrides(
      'https://a.test',
      'EXPO_PUBLIC_API_BASE_URL=https://b.test\nEXPO_PUBLIC_CLIENT_ID=mine',
    )
    const overlay = resolveOverlay(localEnvironment, easEnvironment, overrides)
    expect(overlay.EXPO_PUBLIC_API_BASE_URL).toBe('https://b.test')
    expect(overlay.EXPO_PUBLIC_CLIENT_ID).toBe('mine')
  })
})

describe('jobOverrides', () => {
  it('reads dotenv-style lines, skipping blanks and comments and unquoting values', () => {
    const overrides = jobOverrides(
      undefined,
      ['# preview values', '', 'export EXPO_PUBLIC_A="x=1"', "  EXPO_PUBLIC_B='two words'  ", 'NOT A LINE'].join('\n'),
    )
    expect(overrides).toEqual({ EXPO_PUBLIC_A: 'x=1', EXPO_PUBLIC_B: 'two words' })
  })

  it('rejects values with a carriage return or line feed', () => {
    expect(() => jobOverrides(undefined, 'EXPO_PUBLIC_A=one\rtwo=forged')).toThrow('carriage return or line feed')
    expect(() => jobOverrides('https://a.test\rforged=1', '')).toThrow('api-base-url')
    expect(() => jobOverrides('https://a.test\nforged=1', '')).toThrow('api-base-url')
  })

  it('rejects an invalid variable name', () => {
    expect(() => jobOverrides(undefined, 'BAD-NAME=1')).toThrow('BAD-NAME')
  })
})

describe('publicEnvironmentHash', () => {
  it('changes with any inlined EXPO_PUBLIC_ value and ignores the rest', () => {
    const base = publicEnvironmentHash({ EXPO_PUBLIC_API_BASE_URL: 'https://a.test', HOME: '/a' })
    expect(publicEnvironmentHash({ EXPO_PUBLIC_API_BASE_URL: 'https://a.test', HOME: '/b' })).toBe(base)
    expect(publicEnvironmentHash({ EXPO_PUBLIC_API_BASE_URL: 'https://b.test', HOME: '/a' })).not.toBe(base)
  })
})

describe('parseEnvironmentDump', () => {
  it('reads NUL-separated variables whose values contain = and newlines', () => {
    expect(parseEnvironmentDump('A=1\0B=x=y\0C=line1\nline2\0')).toEqual({ A: '1', B: 'x=y', C: 'line1\nline2' })
  })
})

describe('githubOutput', () => {
  it('writes each value between random delimiters', () => {
    const output = githubOutput({ 'api-base-url': 'https://a.test' })
    const [header, value, footer] = output.split('\n')
    expect(header).toMatch(/^api-base-url<<EOF_[0-9a-f]{16}$/)
    expect(value).toBe('https://a.test')
    expect(footer).toBe(header?.split('<<')[1])
  })
})
