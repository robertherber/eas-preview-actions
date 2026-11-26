// Resolves the environment an EAS update is bundled with, once per job, so
// the iOS and Android update jobs cannot pick up different values.
//
// `eas update --environment <env>` loads the project's shared EAS environment
// over the local process env at bundle time. Other runs (other PRs, main) may
// write values such as EXPO_PUBLIC_API_BASE_URL into that shared environment,
// so two publishes of one PR could each snapshot a different value. Instead the
// update jobs read the EAS environment once, apply the job's own values last,
// and bundle themselves with that result (eas update then runs with
// --skip-bundler).
//
// The job's own values: EAS_API_BASE_URL (as EXPO_PUBLIC_API_BASE_URL), then
// every NAME=value line of EAS_ENV_OVERRIDES. Empty values are ignored.
//
// Usage:
//   bun eas-effective-env.ts resolve <local-env-dump> <eas-env-dump> <overlay.json> [overrides.json]
//     Dumps are `env -0` output; the EAS one taken inside `eas env:exec`.
//     Writes the overlay (variables to set on top of the local env), and the
//     job's overrides alone to overrides.json, and appends metro-env-hash and
//     api-base-url to $GITHUB_OUTPUT.
//   bun eas-effective-env.ts exec <overlay.json> -- <command> [args...]
//     Runs the command with the overlay applied.

import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

// Shell bookkeeping that differs between the two dumps without coming from EAS.
const IGNORED_VARIABLES = new Set([
  '_',
  'OLDPWD',
  'PWD',
  'SHLVL',
  'EAS_ENV_DUMP',
  'EAS_API_BASE_URL',
  'EAS_ENV_OVERRIDES',
])

export type Environment = Record<string, string>

export function parseEnvironmentDump(dump: string): Environment {
  const environment: Environment = {}
  for (const line of dump.split('\0')) {
    const separatorIndex = line.indexOf('=')
    if (separatorIndex > 0) {
      environment[line.slice(0, separatorIndex)] = line.slice(separatorIndex + 1)
    }
  }
  return environment
}

/**
 * The job's own values, which win over the shared EAS environment: the API
 * base URL, then each NAME=value line of the overrides (dotenv style; blank
 * lines and # comments are skipped, surrounding quotes removed). An empty
 * value means "use the environment's".
 */
export function jobOverrides(apiBaseUrl: string | undefined, overrides: string | undefined): Environment {
  const result: Environment = {}
  if (apiBaseUrl) {
    rejectLineBreaks('api-base-url', apiBaseUrl)
    result.EXPO_PUBLIC_API_BASE_URL = apiBaseUrl
  }
  for (const rawLine of (overrides ?? '').split('\n')) {
    const line = rawLine.trim().replace(/^export\s+/, '')
    const separatorIndex = line.indexOf('=')
    if (line.startsWith('#') || separatorIndex <= 0) {
      continue
    }
    const name = line.slice(0, separatorIndex).trim()
    const value = line
      .slice(separatorIndex + 1)
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2')
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`Invalid variable name in the env overrides: "${name}"`)
    }
    rejectLineBreaks(`env-overrides ${name}`, value)
    if (value) {
      result[name] = value
    }
  }
  return result
}

/** Values end up in workflow outputs and logs; a CR or LF in one could forge extra lines there. */
function rejectLineBreaks(label: string, value: string): void {
  if (/[\r\n]/.test(value)) {
    throw new Error(`${label} must not contain a carriage return or line feed`)
  }
}

/** "name<<delimiter" output syntax with a random delimiter, so no value can end it early. */
export function githubOutput(outputs: Record<string, string>): string {
  return Object.entries(outputs)
    .map(([name, value]) => {
      const delimiter = `EOF_${randomBytes(8).toString('hex')}`
      return `${name}<<${delimiter}\n${value}\n${delimiter}\n`
    })
    .join('')
}

/**
 * What `eas update --environment` would have set on top of the local env
 * (the variables EAS changed, plus EXPO_NO_DOTENV like eas-cli sets), with the
 * job's own values applied last.
 */
export function resolveOverlay(
  localEnvironment: Environment,
  easEnvironment: Environment,
  overrides: Environment,
): Environment {
  const easVariables = Object.fromEntries(
    Object.entries(easEnvironment).filter(
      ([name, value]) => !IGNORED_VARIABLES.has(name) && localEnvironment[name] !== value,
    ),
  )
  return { ...easVariables, EXPO_NO_DOTENV: '1', ...overrides }
}

/** Hash of the EXPO_PUBLIC_* values the bundle inlines, for the Metro cache key. */
export function publicEnvironmentHash(environment: Record<string, string | undefined>): string {
  const publicVariables = Object.entries(environment)
    .filter(([name]) => name.startsWith('EXPO_PUBLIC_'))
    .map(([name, value]) => `${name}=${value ?? ''}`)
    .sort()
  return createHash('sha256').update(publicVariables.join('\n')).digest('hex').slice(0, 12)
}

function log(message: string): void {
  process.stdout.write(`${message}\n`)
}

function resolveCommand([localDumpPath, easDumpPath, overlayPath, overridesPath]: string[]): void {
  if (!localDumpPath || !easDumpPath || !overlayPath) {
    throw new Error('Usage: resolve <local-env-dump> <eas-env-dump> <overlay.json> [overrides.json]')
  }
  const localEnvironment = parseEnvironmentDump(readFileSync(localDumpPath, 'utf8'))
  const overrides = jobOverrides(process.env.EAS_API_BASE_URL, process.env.EAS_ENV_OVERRIDES)
  const overlay = resolveOverlay(localEnvironment, parseEnvironmentDump(readFileSync(easDumpPath, 'utf8')), overrides)
  writeFileSync(overlayPath, JSON.stringify(overlay), { mode: 0o600 })
  if (overridesPath) {
    writeFileSync(overridesPath, JSON.stringify(overrides), { mode: 0o600 })
  }
  log(`Job overrides: ${Object.keys(overrides).join(', ') || '(none)'}`)
  const effectiveEnvironment = { ...localEnvironment, ...overlay }
  const apiBaseUrl = effectiveEnvironment.EXPO_PUBLIC_API_BASE_URL ?? ''
  log(`Effective EXPO_PUBLIC_API_BASE_URL: ${apiBaseUrl || '(unset)'}`)
  const outputPath = process.env.GITHUB_OUTPUT
  if (outputPath) {
    appendFileSync(
      outputPath,
      githubOutput({ 'api-base-url': apiBaseUrl, 'metro-env-hash': publicEnvironmentHash(effectiveEnvironment) }),
    )
  }
}

function execCommand([overlayPath, separator, ...command]: string[]): void {
  if (!overlayPath || separator !== '--' || command.length === 0) {
    throw new Error('Usage: exec <overlay.json> -- <command> [args...]')
  }
  const overlay = JSON.parse(readFileSync(overlayPath, 'utf8')) as Environment
  const environment = { ...process.env, ...overlay }
  // stderr: callers may capture the command's stdout (e.g. `eas update --json`).
  process.stderr.write(`Running with EXPO_PUBLIC_API_BASE_URL: ${environment.EXPO_PUBLIC_API_BASE_URL || '(unset)'}\n`)
  const result = Bun.spawnSync(command, { env: environment, stdio: ['inherit', 'inherit', 'inherit'] })
  process.exit(result.exitCode ?? 1)
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2)
  if (mode === 'resolve') {
    resolveCommand(rest)
  } else if (mode === 'exec') {
    execCommand(rest)
  } else {
    throw new Error(`Unknown mode "${mode}"; expected resolve or exec`)
  }
}
