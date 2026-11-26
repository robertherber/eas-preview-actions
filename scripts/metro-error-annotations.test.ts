import { describe, expect, it } from 'bun:test'
import { annotation, parseMetroErrors } from './metro-error-annotations'

// Trimmed from real `expo export --platform ios`.
const syntaxErrorLog = [
  'SyntaxError: SyntaxError: /home/runner/work/my-repo/my-repo/apps/mobile/index.tsx: `import` can only be used in `import()` or `import.meta`. (2:0)',
  '',
  "\u001b[31m\u001b[1m>\u001b[22m\u001b[39m\u001b[90m 2 |\u001b[39m \u001b[36mimport\u001b[39m \u001b[32m'./polyfills'\u001b[39m",
].join('\n')
const unresolvedModuleLog = [
  'Error: Unable to resolve module ./missing-module from /home/runner/work/my-repo/my-repo/apps/mobile/index.tsx: ',
  '',
  'None of these files exist:',
  '  * missing-module',
  "\u001b[31m\u001b[1m>\u001b[22m\u001b[39m\u001b[90m 1 |\u001b[39m \u001b[36mimport\u001b[39m \u001b[32m'./missing-module'\u001b[39m",
].join('\n')
const repoRoot = '/home/runner/work/my-repo/my-repo'

describe('parseMetroErrors', () => {
  it('points a syntax error at its file and line', () => {
    const errors = parseMetroErrors(syntaxErrorLog, repoRoot, 'apps/mobile')
    expect(errors).toHaveLength(1)
    expect(errors[0]?.file).toBe('apps/mobile/index.tsx')
    expect(errors[0]?.line).toBe(2)
    expect(errors[0]?.message).toStartWith('SyntaxError:')
  })

  it('points an unresolved import at the importing file and line, despite colour codes', () => {
    const errors = parseMetroErrors(unresolvedModuleLog, repoRoot, 'apps/mobile')
    expect(errors).toHaveLength(1)
    expect(errors[0]?.file).toBe('apps/mobile/index.tsx')
    expect(errors[0]?.line).toBe(1)
    expect(errors[0]?.message).toContain('missing-module')
  })

  it('finds nothing in a log without bundling errors', () => {
    expect(parseMetroErrors('iOS Bundled 1234ms index.tsx (2345 modules)\n', repoRoot, 'apps/mobile')).toEqual([])
  })
})

describe('annotation', () => {
  it('escapes the workflow command properties and data', () => {
    expect(annotation({ file: 'app/a,b.tsx', line: 3, message: 'bad: 100%\nnext' })).toBe(
      '::error file=app/a%2Cb.tsx,line=3,title=bundle::bad: 100%25%0Anext',
    )
  })
})
