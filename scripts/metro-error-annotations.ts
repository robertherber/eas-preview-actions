// Turns Metro/Babel errors in an `expo export` log into inline annotations
// (::error file=...,line=...) so a bundling failure shows on the PR diff.
//
// Usage: bun metro-error-annotations.ts <log-file> <repo-root> <project-dir> [cause-file]
//   project-dir: the app directory relative to the repo root (Expo prints
//   some paths relative to it). The first error's message goes to cause-file.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

export interface MetroError {
  file: string
  line?: number
  message: string
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal colour codes is the point
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g
// "SyntaxError: /abs/file.tsx: Unexpected token (14:6)"
const BABEL_ERROR = /(?:^|\s)(\w*Error): (\/[^:]+\.[cm]?[jt]sx?): (.+?)(?: \((\d+):(\d+)\))?$/
// Expo CLI: 'Unable to resolve "./missing" from "components/Foo.tsx"'
const EXPO_UNRESOLVED = /Unable to resolve "([^"]+)" from "([^"]+)"/
// Metro: "Unable to resolve module ./missing from /abs/lib/foo.ts: ..."
const METRO_UNRESOLVED = /Unable to resolve module (\S+) from (\/\S+?):?(?:\s|$)/
// Code frame line pointing at the error: "> 14 |"
const CODE_FRAME_LINE = /^\s*>\s*(\d+)\s*\|/
const CODE_FRAME_LOOKAHEAD = 40

function codeFrameLine(lines: string[], startIndex: number): number | undefined {
  for (const line of lines.slice(startIndex + 1, startIndex + 1 + CODE_FRAME_LOOKAHEAD)) {
    const match = CODE_FRAME_LINE.exec(line)
    if (match) {
      return Number(match[1])
    }
  }
  return undefined
}

export function parseMetroErrors(log: string, repoRoot: string, projectDir: string): MetroError[] {
  const lines = log.replace(ANSI_ESCAPE, '').split('\n')
  // Expo prints relative paths from the server root (the monorepo root); fall back to the app directory.
  const toRepoPath = (file: string) => {
    if (isAbsolute(file)) {
      return relative(repoRoot, file)
    }
    return existsSync(resolve(repoRoot, file)) || file.startsWith(`${projectDir}/`) ? file : join(projectDir, file)
  }
  const errors: MetroError[] = []
  lines.forEach((line, index) => {
    const babel = BABEL_ERROR.exec(line)
    const expoUnresolved = EXPO_UNRESOLVED.exec(line)
    const metroUnresolved = METRO_UNRESOLVED.exec(line)
    if (babel?.[2] && babel[3]) {
      errors.push({
        file: toRepoPath(babel[2]),
        line: babel[4] ? Number(babel[4]) : codeFrameLine(lines, index),
        message: `${babel[1]}: ${babel[3]}`,
      })
    } else if (expoUnresolved?.[1] && expoUnresolved[2]) {
      errors.push({
        file: toRepoPath(expoUnresolved[2]),
        line: codeFrameLine(lines, index),
        message: `Unable to resolve "${expoUnresolved[1]}"`,
      })
    } else if (metroUnresolved?.[1] && metroUnresolved[2]) {
      errors.push({
        file: toRepoPath(metroUnresolved[2]),
        line: codeFrameLine(lines, index),
        message: `Unable to resolve module ${metroUnresolved[1]}`,
      })
    }
  })
  // Expo and Metro each print the same error; keep one per location.
  return errors.filter(
    (error, index) => errors.findIndex(other => other.file === error.file && other.line === error.line) === index,
  )
}

function escapeData(value: string): string {
  return value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}

function escapeProperty(value: string): string {
  return escapeData(value).replaceAll(':', '%3A').replaceAll(',', '%2C')
}

export function annotation(error: MetroError): string {
  const location = `file=${escapeProperty(error.file)}${error.line ? `,line=${error.line}` : ''}`
  return `::error ${location},title=bundle::${escapeData(error.message)}`
}

if (import.meta.main) {
  const [logFile, repoRoot, projectDir, causeFile] = process.argv.slice(2)
  if (!logFile || !repoRoot || !projectDir) {
    throw new Error('Usage: metro-error-annotations.ts <log-file> <repo-root> <project-dir> [cause-file]')
  }
  const errors = parseMetroErrors(readFileSync(logFile, 'utf8'), repoRoot, projectDir)
  for (const error of errors) {
    process.stdout.write(`${annotation(error)}\n`)
  }
  if (causeFile && errors[0]) {
    writeFileSync(causeFile, `${errors[0].message} (${errors[0].file}${errors[0].line ? `:${errors[0].line}` : ''})`)
  }
}
