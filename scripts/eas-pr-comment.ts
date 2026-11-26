import { appendFileSync, existsSync, readFileSync } from 'node:fs'

// Keeps one PR comment with every preview: dev-client update QR codes and
// native build status per app and platform, and any web previews (a web build,
// Storybook, docs). Each job calls this with its own entry; the comment's
// hidden JSON state holds everyone else's.
//
// Many jobs across the app workflows can write at once and GitHub has no
// compare-and-swap for comments, so every write is followed by a jittered wait
// and a re-read; if another writer's read-modify-write dropped our entry, we
// merge it back in and write again.
//
// Never fails the job: outside a PR, or without write access (fork PRs), it is
// a no-op, and errors only produce a warning.
//
// Usage: bun scripts/eas-pr-comment.ts (configured through EAS_COMMENT_* env, see entryFromEnvironment).
// EAS_COMMENT_MODE=ensure only makes sure the single comment exists (the prepare-comment job);
// EAS_COMMENT_MODE=status writes the entry's current status to $GITHUB_OUTPUT as `status`;
// EAS_COMMENT_MODE=write (the default) writes this job's entry.
// EAS_COMMENT_MARKER picks the comment (default <!-- eas-preview -->), so
// separate comments can coexist; EAS_COMMENT_APP_ORDER (comma-separated app
// keys) orders the sections, which otherwise follow first appearance.

export const DEFAULT_MARKER = '<!-- eas-preview -->'
const STATE_SUFFIX = '-->'
// The expo continuous-deploy-fingerprint action's comments, replaced as a whole
// by the dev-client entries: deleted whenever the comment is ensured or created.
const EXPO_LEGACY_COMMENT_PREFIX = '<!-- continuous-deploy-fingerprint-projectId:'
const MAX_WRITE_ATTEMPTS = 4
// Fan-out jobs normally find the comment their workflow's prepare-comment job
// created; they only create one themselves after waiting this long for it.
const CREATE_WAIT_ATTEMPTS = 5
const CREATE_WAIT_MILLISECONDS = 3_000
const VERIFY_WAIT_MIN_MILLISECONDS = 2_000
const VERIFY_WAIT_JITTER_MILLISECONDS = 3_000

/** Which comment to keep (its marker) and how to order its app sections. */
export interface CommentSettings {
  marker: string
  appOrder: string[]
  /** EAS project whose old continuous-deploy-fingerprint comments ours replaces (none deleted when unset). */
  projectId?: string
}

export const DEFAULT_SETTINGS: CommentSettings = { appOrder: [], marker: DEFAULT_MARKER }

/** "<!-- name -->" keeps its state on a "<!-- name-state: ... -->" line. */
function statePrefix(marker: string): string {
  const name = /^<!--\s*(\S+)\s*-->$/.exec(marker)?.[1]
  if (!name) {
    throw new Error(`The comment marker must look like <!-- name -->, got "${marker}"`)
  }
  return `<!-- ${name}-state:`
}

function log(message: string): void {
  process.stdout.write(`${message}\n`)
}

export type EntryKind = 'update' | 'build' | 'web'
export type EntryPlatform = 'ios' | 'android' | 'ios-simulator' | 'web'
export type EntryStatus =
  | 'publishing'
  | 'checking'
  | 'building'
  | 'deploying'
  | 'ready'
  | 'failed'
  | 'cancelled'
  | 'removed'

export interface PreviewEntry {
  app: string
  appName: string
  kind: EntryKind
  platform: EntryPlatform
  status: EntryStatus
  sha: string
  runId: number
  runAttempt: number
  runUrl: string
  updatedAt: string
  projectId?: string
  appSlug?: string
  expoAccount?: string
  branch?: string
  updateGroup?: string
  runtimeVersion?: string
  buildId?: string
  buildUrl?: string
  buildIsNew?: boolean
  /** The build had not finished when this job found or started it, so it is new for this PR and needs installing. */
  buildWasPending?: boolean
  buildStatus?: string
  /** False when the update published but its Sentry sourcemap upload failed. */
  sourcemapsUploaded?: boolean
  /** Web previews: this deploy's URL (empty when it failed). */
  url?: string
  /** Web previews: the last successful deploy's URL, which stays live when a later deploy fails, and its commit. */
  lastGoodUrl?: string
  lastGoodSha?: string
  /** Builds: when the build was created (shown while it runs) and when it finished. */
  buildCreatedAt?: string
  buildCompletedAt?: string
  /** Icon shown next to the app's heading (or the web preview line). */
  appIcon?: string
  /** Failed jobs: which stage failed and a one-line cause. */
  failureStage?: string
  failureCause?: string
  /** Web previews: short text for the row's last column (e.g. the API host it talks to). */
  summary?: string
  /** Title of the collapsed block holding `details`. */
  detailsTitle?: string
  /** Web previews: extra markdown shown collapsed below the web table. */
  details?: string
}

export interface PreviewState {
  version: 1
  entries: Record<string, PreviewEntry>
}

export interface IssueComment {
  id: number
  body?: string
  user?: { login: string } | null
}

export interface CommentClient {
  listComments(): Promise<IssueComment[]>
  createComment(body: string): Promise<IssueComment>
  updateComment(commentId: number, body: string): Promise<void>
  deleteComment(commentId: number): Promise<void>
  /** The log URL of the job running on this runner, if the token may read Actions. */
  findJobUrl?(runId: number, runAttempt: number, runnerName: string): Promise<string | undefined>
}

export class GitHubPermissionError extends Error {}

export class GitHubNotFoundError extends Error {}

/** A write that GitHub rate limited. It is not retried with its old body: the caller re-reads and re-merges first. */
export class GitHubRateLimitError extends Error {
  constructor(
    message: string,
    readonly waitMilliseconds: number,
  ) {
    super(message)
  }
}

export function entryKey(entry: Pick<PreviewEntry, 'app' | 'kind' | 'platform'>): string {
  return `${entry.app}:${entry.kind}:${entry.platform}`
}

export function emptyState(): PreviewState {
  return { entries: {}, version: 1 }
}

/** Whether `candidate` is at least as recent as `existing`: later run, later attempt, or a later write from the same job. */
function isAtLeastAsRecent(candidate: PreviewEntry, existing: PreviewEntry): boolean {
  if (candidate.runId !== existing.runId) {
    return candidate.runId > existing.runId
  }
  if (candidate.runAttempt !== existing.runAttempt) {
    return candidate.runAttempt > existing.runAttempt
  }
  return candidate.updatedAt >= existing.updatedAt
}

/** A web entry remembers the last successful URL from the entry it replaces. */
function withLastGoodUrl(entry: PreviewEntry, existing: PreviewEntry | undefined): PreviewEntry {
  if (entry.kind !== 'web') {
    return entry
  }
  if (entry.url) {
    return { ...entry, lastGoodSha: entry.sha, lastGoodUrl: entry.url }
  }
  return existing?.lastGoodUrl
    ? { ...entry, lastGoodSha: existing.lastGoodSha, lastGoodUrl: existing.lastGoodUrl }
    : entry
}

export function mergeEntry(state: PreviewState, entry: PreviewEntry): PreviewState {
  const key = entryKey(entry)
  const existing = state.entries[key]
  if (existing && !isAtLeastAsRecent(entry, existing)) {
    return state
  }
  return { ...state, entries: { ...state.entries, [key]: withLastGoodUrl(entry, existing) } }
}

export function mergeStates(base: PreviewState, other: PreviewState): PreviewState {
  return Object.values(other.entries).reduce(mergeEntry, base)
}

function encodeState(state: PreviewState): string {
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64')
}

export function parseState(body: string | undefined, marker: string = DEFAULT_MARKER): PreviewState {
  const prefix = statePrefix(marker)
  const stateLine = body?.split('\n').find(line => line.startsWith(prefix))
  if (!stateLine) {
    return emptyState()
  }
  try {
    const encoded = stateLine.slice(prefix.length, stateLine.length - STATE_SUFFIX.length).trim()
    const parsed = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as PreviewState
    return parsed?.version === 1 && parsed.entries ? parsed : emptyState()
  } catch {
    return emptyState()
  }
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function shortSha(sha: string): string {
  return sha.slice(0, 7)
}

const PLATFORM_LABELS: Record<EntryPlatform, string> = {
  android: '🤖 Android',
  ios: '🍎 iOS',
  'ios-simulator': '🍎 iOS simulator',
  web: '🌐 Web',
}

/** Same URL as upstream getUpdateGroupQr with the dev-build target: appScheme is the app slug, sanitized. */
export function updateQrUrl({
  projectId,
  updateGroup,
  appSlug,
}: {
  projectId: string
  updateGroup: string
  appSlug: string
}): string {
  const url = new URL('https://qr.expo.dev/eas-update')
  url.searchParams.append('appScheme', appSlug.replace(/[^A-Za-z0-9+\-.]/g, ''))
  url.searchParams.append('projectId', projectId)
  url.searchParams.append('groupId', updateGroup)
  return url.toString()
}

function updateUrl(entry: PreviewEntry): string {
  return `https://expo.dev/projects/${entry.projectId}/updates/${entry.updateGroup}`
}

function buildUrl(entry: PreviewEntry): string | undefined {
  if (entry.buildUrl) {
    return entry.buildUrl
  }
  if (entry.buildId && entry.appSlug && entry.expoAccount) {
    return `https://expo.dev/accounts/${entry.expoAccount}/projects/${entry.appSlug}/builds/${entry.buildId}`
  }
  return undefined
}

function link(text: string, url: string | undefined): string {
  return url ? `[${text}](${url})` : text
}

function formatTimestamp(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/**
 * GitHub renders <relative-time> in comments as "12 days ago" and keeps it
 * current; the absolute UTC text inside is the fallback for email and the API.
 */
function relativeTime(date: Date): string {
  return `<relative-time datetime="${escapeHtml(date.toISOString())}">${formatTimestamp(date)}</relative-time>`
}

function timeOf(timestamp: string | undefined): string | undefined {
  const time = timestamp ? Date.parse(timestamp) : Number.NaN
  return Number.isNaN(time) ? undefined : relativeTime(new Date(time))
}

function shortFingerprint(fingerprint: string): string {
  return fingerprint.slice(0, 8)
}

/**
 * The fingerprint sits in the column header. A build cell only names its own
 * when it differs from the header's (e.g. a build from an older commit), so a
 * mismatch is never hidden.
 */
function fingerprintMismatchNote(entry: PreviewEntry, headerFingerprint: string | undefined): string | undefined {
  return entry.runtimeVersion && headerFingerprint && entry.runtimeVersion !== headerFingerprint
    ? `⚠️ fingerprint \`${shortFingerprint(entry.runtimeVersion)}\` differs from the update's`
    : undefined
}

/** What a cell shows, independent of wording: tests and the callout key off `state`. */
export type CellState =
  | 'empty'
  | 'checking'
  | 'publishing'
  | 'deploying'
  | 'building'
  | 'new'
  | 'existing'
  | 'published'
  | 'warning'
  | 'failed'
  | 'cancelled'
  | 'removed'

export interface CellView {
  state: CellState
  markdown: string
  /** Set when the entry is from an older commit than the comment header. */
  olderSha?: string
}

export interface SectionView {
  app: string
  title: string
  icon?: string
  update?: { ios: CellView; android: CellView }
  devClient?: { ios: CellView; android: CellView; iosSimulator?: CellView }
  /** Short fingerprints for the mobile table's column headers. */
  fingerprints?: { ios?: string; android?: string }
  web?: CellView & { title: string; summary?: string; details?: string; detailsTitle: string; icon?: string }
}

export interface CommentView {
  headerSha?: string
  updatedAt: string
  newDevClients: Array<CellView & { label: string }>
  sections: SectionView[]
}

const EMPTY_CELL: CellView = { markdown: '—', state: 'empty' }

/** "❌ [publish failed](job log): cause", for any failed job. */
function failureMarkdown(entry: PreviewEntry, fallbackStage: string): string {
  const cause = entry.failureCause
    ? `: ${entry.failureCause.replaceAll('|', '\\|').replace(/\s+/g, ' ').slice(0, 160)}`
    : ''
  return `❌ ${link(`${entry.failureStage ?? fallbackStage} failed`, entry.runUrl)}${cause}`
}

function iconHtml(url: string | undefined): string {
  return url ? `<img src="${escapeHtml(url)}" width="20" height="20" align="top" alt="" /> ` : ''
}

function olderSha(entry: PreviewEntry, headerSha: string | undefined): string | undefined {
  return headerSha && entry.sha !== headerSha ? shortSha(entry.sha) : undefined
}

function withOlderNote(markdown: string, older: string | undefined): string {
  return older ? `${markdown}<br />from \`${older}\`` : markdown
}

function updateCell(entry: PreviewEntry | undefined, headerSha: string | undefined): CellView {
  if (!entry) {
    return EMPTY_CELL
  }
  const older = olderSha(entry, headerSha)
  const logs = `[logs](${entry.runUrl})`
  // Once an update group exists the update is published and usable, whatever
  // failed after it in the job.
  if (entry.updateGroup && entry.projectId && entry.appSlug) {
    const qrUrl = escapeHtml(
      updateQrUrl({ appSlug: entry.appSlug, projectId: entry.projectId, updateGroup: entry.updateGroup }),
    )
    const warnings = [
      ...(entry.sourcemapsUploaded === false ? [`⚠️ sourcemaps not uploaded (${logs})`] : []),
      ...(entry.status === 'failed' ? [`⚠️ ${failureMarkdown(entry, 'job').replace('❌ ', '')} after publishing`] : []),
    ]
    const markdown = [
      `<a href="${qrUrl}"><img src="${qrUrl}" width="200" height="200" alt="${PLATFORM_LABELS[entry.platform]} update QR code" /></a>`,
      link('Open update', updateUrl(entry)),
      ...warnings,
    ].join('<br />')
    return {
      markdown: withOlderNote(markdown, older),
      olderSha: older,
      state: warnings.length ? 'warning' : 'published',
    }
  }
  const states: Partial<Record<EntryStatus, [CellState, string]>> = {
    cancelled: ['cancelled', '⚪ Cancelled'],
    failed: ['failed', failureMarkdown(entry, 'update')],
    ready: ['published', '✅ Published'],
  }
  const [state, markdown] = states[entry.status] ?? ['publishing', `⏳ ${link('Publishing', entry.runUrl)}`]
  return { markdown: withOlderNote(markdown, older), olderSha: older, state }
}

/** A build this PR's testers must install: newly started, or reused but unfinished when found. */
function needsInstall(entry: PreviewEntry): boolean {
  return entry.buildIsNew === true || entry.buildWasPending === true
}

function buildState(entry: PreviewEntry): CellState {
  const states: Partial<Record<EntryStatus, CellState>> = {
    building: 'building',
    cancelled: 'cancelled',
    checking: 'checking',
    failed: 'failed',
    ready: needsInstall(entry) ? 'new' : 'existing',
  }
  return states[entry.status] ?? 'checking'
}

/** One short build summary: status link, then when it was built (or started) and its fingerprint. */
function buildCell(
  entry: PreviewEntry | undefined,
  headerSha: string | undefined,
  headerFingerprint?: string,
): CellView {
  if (!entry) {
    return EMPTY_CELL
  }
  const state = buildState(entry)
  const url = buildUrl(entry)
  const headlines: Record<CellState, string> = {
    ...({} as Record<CellState, string>),
    building: `🛠️ ${link(entry.buildIsNew ? 'Building' : 'Build in progress', url)}`,
    cancelled: '⚪ Cancelled',
    checking: `⏳ ${link('Checking fingerprint', entry.runUrl)}`,
    existing: `✔️ ${link('Existing build', url)}`,
    failed: failureMarkdown(entry, 'build'),
    new: `✅ **${link('New build', url)}**`,
  }
  const timing =
    state === 'building'
      ? timeOf(entry.buildCreatedAt)?.replace(/^/, 'started ')
      : timeOf(entry.buildCompletedAt)?.replace(/^/, 'built ')
  const details =
    state === 'checking' || state === 'failed'
      ? []
      : [timing, fingerprintMismatchNote(entry, headerFingerprint)].filter(Boolean)
  const markdown = [headlines[state], ...(details.length ? [details.join(' · ')] : [])].join('<br />')
  const older = olderSha(entry, headerSha)
  return { markdown: withOlderNote(markdown, older), olderSha: older, state }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function webCell(entry: PreviewEntry, headerSha: string | undefined): CellView {
  const lastGoodFrom =
    entry.lastGoodSha && entry.lastGoodSha !== headerSha ? ` from \`${shortSha(entry.lastGoodSha)}\`` : ''
  const lastGood = entry.lastGoodUrl
    ? `last good ${link(hostOf(entry.lastGoodUrl), entry.lastGoodUrl)}${lastGoodFrom}`
    : 'no earlier deploy'
  const liveUrl = entry.url ?? entry.lastGoodUrl
  const states: Partial<Record<EntryStatus, [CellState, string]>> = {
    cancelled: ['cancelled', `⚪ Cancelled · ${lastGood}`],
    failed: ['failed', `${failureMarkdown(entry, 'deploy')} · ${lastGood}`],
    ready: ['published', liveUrl ? `✅ ${link(hostOf(liveUrl), liveUrl)}` : '✅ Deployed'],
    removed: ['removed', '🗑️ removed'],
  }
  const [state, markdown] = states[entry.status] ?? ['deploying', `⏳ ${link('Deploying', entry.runUrl)}`]
  const older = entry.status === 'removed' ? undefined : olderSha(entry, headerSha)
  return { markdown: older ? `${markdown} · from \`${older}\`` : markdown, olderSha: older, state }
}

/** Apps named in appOrder first, in that order; the rest in order of first appearance in the state. */
function orderApps(entries: PreviewEntry[], appOrder: string[]): string[] {
  const appearance = [...new Set(entries.map(entry => entry.app))]
  const rank = (app: string) => {
    const index = appOrder.indexOf(app)
    return index === -1 ? appOrder.length + appearance.indexOf(app) : index
  }
  return appearance.sort((firstApp, secondApp) => rank(firstApp) - rank(secondApp))
}

export function buildCommentView(state: PreviewState, now: Date, appOrder: string[] = []): CommentView {
  const entries = Object.values(state.entries)
  const latestEntry = entries.reduce<PreviewEntry | undefined>(
    (latest, entry) => (!latest || isAtLeastAsRecent(entry, latest) ? entry : latest),
    undefined,
  )
  const headerSha = latestEntry?.sha
  const apps = orderApps(entries, appOrder)

  const sections = apps.map((app): SectionView => {
    const appEntries = entries.filter(entry => entry.app === app)
    const find = (kind: EntryKind, platform: EntryPlatform) =>
      appEntries.find(entry => entry.kind === kind && entry.platform === platform)
    const simulatorEntry = find('build', 'ios-simulator')
    const webEntry = find('web', 'web')
    const hasNativeEntries = appEntries.some(entry => entry.kind !== 'web')
    const nativeIcon = appEntries.find(entry => entry.kind !== 'web' && entry.appIcon)?.appIcon
    // The column header's fingerprint: the update's runtime version, else the build's.
    const fingerprintOf = (platform: 'ios' | 'android') =>
      find('update', platform)?.runtimeVersion ?? find('build', platform)?.runtimeVersion
    const fingerprints = { android: fingerprintOf('android'), ios: fingerprintOf('ios') }
    return {
      app,
      devClient: hasNativeEntries
        ? {
            android: buildCell(find('build', 'android'), headerSha, fingerprints.android),
            ios: buildCell(find('build', 'ios'), headerSha, fingerprints.ios),
            iosSimulator: simulatorEntry ? buildCell(simulatorEntry, headerSha, fingerprints.ios) : undefined,
          }
        : undefined,
      fingerprints: hasNativeEntries ? fingerprints : undefined,
      // The app's dev icon on the mobile heading; web rows carry their own icons.
      icon: nativeIcon,
      title: appEntries[0]?.appName ?? app,
      update: hasNativeEntries
        ? {
            android: updateCell(find('update', 'android'), headerSha),
            ios: updateCell(find('update', 'ios'), headerSha),
          }
        : undefined,
      web: webEntry
        ? {
            ...webCell(webEntry, headerSha),
            // A removed preview's old details no longer apply.
            details: webEntry.status === 'removed' ? undefined : webEntry.details,
            detailsTitle: webEntry.detailsTitle ?? `${webEntry.appName}: details`,
            icon: webEntry.appIcon,
            summary: webEntry.summary,
            title: webEntry.appName,
          }
        : undefined,
    }
  })

  const newDevClients = entries
    .filter(
      // Failed builds show in their cell; this lists only what testers can install (or soon can).
      entry => entry.kind === 'build' && needsInstall(entry) && ['building', 'ready'].includes(entry.status),
    )
    .sort(
      (first, second) =>
        apps.indexOf(first.app) - apps.indexOf(second.app) || first.platform.localeCompare(second.platform),
    )
    .map(entry => ({
      ...buildCell(entry, headerSha),
      label: `${entry.appName} · ${PLATFORM_LABELS[entry.platform]}`,
    }))

  return { headerSha, newDevClients, sections, updatedAt: relativeTime(now) }
}

function renderIosDevClientCell(devClient: NonNullable<SectionView['devClient']>): string {
  if (!devClient.iosSimulator) {
    return devClient.ios.markdown
  }
  return `${devClient.ios.markdown}<br />**Simulator:** ${devClient.iosSimulator.markdown}`
}

function columnHeader(platform: 'ios' | 'android', fingerprint: string | undefined): string {
  return fingerprint ? `${PLATFORM_LABELS[platform]} · \`${shortFingerprint(fingerprint)}\`` : PLATFORM_LABELS[platform]
}

// Mobile sections come first; every web preview is listed below them.
function renderMobileSection(section: SectionView): string[] {
  if (!section.update || !section.devClient) {
    return []
  }
  return [
    `### ${iconHtml(section.icon)}${section.title}`,
    '',
    `| | ${columnHeader('ios', section.fingerprints?.ios)} | ${columnHeader('android', section.fingerprints?.android)} |`,
    '| --- | --- | --- |',
    `| **Update** | ${section.update.ios.markdown} | ${section.update.android.markdown} |`,
    `| **Dev client** | ${renderIosDevClientCell(section.devClient)} | ${section.devClient.android.markdown} |`,
    '',
  ]
}

// One table for every web preview, with each preview's long content (details)
// collapsed below it.
function renderWebSection(sections: SectionView[]): string[] {
  const webPreviews = sections.flatMap(section => (section.web ? [section.web] : []))
  if (webPreviews.length === 0) {
    return []
  }
  const rows = webPreviews.map(
    web => `| ${iconHtml(web.icon)}**${web.title}** | ${web.markdown} | ${web.summary?.replaceAll('|', '\\|') ?? ''} |`,
  )
  const detailBlocks = webPreviews.flatMap(web =>
    web.details
      ? [`<details><summary>${escapeHtml(web.detailsTitle)}</summary>`, '', web.details, '', '</details>', '']
      : [],
  )
  return ['### 🌐 Web', '', '| | Preview | |', '| --- | --- | --- |', ...rows, '', ...detailBlocks]
}

/**
 * The comment for a state. With no entries yet (the placeholder `ensure`
 * creates) it says previews are starting for headSha instead of rendering an
 * empty table.
 */
export function renderComment(
  state: PreviewState,
  now: Date,
  settings: CommentSettings = DEFAULT_SETTINGS,
  headSha?: string,
): string {
  const view = buildCommentView(state, now, settings.appOrder)
  const header = [
    settings.marker,
    `${statePrefix(settings.marker)} ${encodeState(state)} ${STATE_SUFFIX}`,
    '## 📱 Previews',
    '',
  ]
  if (view.sections.length === 0) {
    const commit = headSha ? ` for commit \`${shortSha(headSha)}\`` : ''
    return [...header, `⏳ Previews are starting${commit}. This comment updates as each one finishes.`, ''].join('\n')
  }
  const callout = view.newDevClients.length
    ? [
        '> [!IMPORTANT]',
        '> **New dev client required.** Native code changed, so these updates only open in a dev client built for the new fingerprint. Install it before scanning the QR codes:',
        ...view.newDevClients.map(client => `> - **${client.label}**: ${client.markdown.replaceAll('<br />', ' · ')}`),
        '',
      ]
    : []

  return [
    ...header,
    `Commit \`${shortSha(view.headerSha ?? headSha ?? '')}\` · updated ${view.updatedAt}`,
    '',
    ...callout,
    ...view.sections.flatMap(renderMobileSection),
    ...renderWebSection(view.sections),
    '<sub>Scan a QR code with the device camera to open the update in the installed dev client. A dev client whose fingerprint matches the column header needs no reinstall.</sub>',
    '',
  ].join('\n')
}

// Only comments this workflow's token wrote are ours to edit or delete; a
// human quoting the marker must never be overwritten.
const ACTIONS_BOT_LOGIN = 'github-actions[bot]'

function isBotComment(comment: IssueComment, prefix: string): boolean {
  return comment.user?.login === ACTIONS_BOT_LOGIN && (comment.body?.startsWith(prefix) ?? false)
}

function sameEntry(first: PreviewEntry | undefined, second: PreviewEntry): boolean {
  return first !== undefined && JSON.stringify(first) === JSON.stringify(second)
}

async function deleteIgnoringMissing(client: CommentClient, commentId: number): Promise<void> {
  try {
    await client.deleteComment(commentId)
  } catch (error) {
    if (!(error instanceof GitHubNotFoundError)) {
      throw error
    }
  }
}

async function listMarkerComments(client: CommentClient, marker: string): Promise<IssueComment[]> {
  return (await client.listComments())
    .filter(comment => isBotComment(comment, marker))
    .sort((first, second) => first.id - second.id)
}

function mergeCommentStates(markerComments: IssueComment[], marker: string): PreviewState {
  return markerComments.reduce((state, comment) => mergeStates(state, parseState(comment.body, marker)), emptyState())
}

/**
 * Deletes the expo continuous-deploy-fingerprint action's comments for this
 * EAS project, which ours replaces. Other projects' comments are left alone,
 * and nothing is deleted without a project id.
 */
async function deleteLegacyComments(client: CommentClient, settings: CommentSettings): Promise<void> {
  if (!settings.projectId) {
    return
  }
  const prefix = `${EXPO_LEGACY_COMMENT_PREFIX}${settings.projectId} -->`
  const legacyComments = (await client.listComments()).filter(comment => isBotComment(comment, prefix))
  for (const legacyComment of legacyComments) {
    await deleteIgnoringMissing(client, legacyComment.id)
    log(`Deleted comment #${legacyComment.id}: an old continuous-deploy-fingerprint comment, now part of ours.`)
  }
}

async function deleteDuplicateComments(client: CommentClient, duplicateComments: IssueComment[], keptId: number) {
  for (const duplicateComment of duplicateComments) {
    await deleteIgnoringMissing(client, duplicateComment.id)
    log(`Deleted comment #${duplicateComment.id}: duplicate preview comment, its entries were merged into #${keptId}.`)
  }
}

/**
 * Writes `state` into the oldest marker comment and deletes duplicates. With
 * no marker comment it creates one, then keeps whichever marker comment is
 * oldest (a concurrent writer may have created one too), merging the others
 * into it, so racing creators end with one comment.
 */
async function writeComment(
  client: CommentClient,
  markerComments: IssueComment[],
  state: PreviewState,
  render: (state: PreviewState) => string,
  settings: CommentSettings,
): Promise<number> {
  const [canonicalComment, ...duplicateComments] = markerComments
  if (canonicalComment) {
    await client.updateComment(canonicalComment.id, render(state))
    log(`Updated comment #${canonicalComment.id}.`)
    await deleteDuplicateComments(client, duplicateComments, canonicalComment.id)
    return canonicalComment.id
  }
  const createdComment = await client.createComment(render(state))
  log(`Created comment #${createdComment.id}: no preview comment existed.`)
  await deleteLegacyComments(client, settings)
  return keepOldestComment(client, settings.marker, render)
}

interface WaitOptions {
  settings?: CommentSettings
  sleep?: (milliseconds: number) => Promise<void>
  createWaitAttempts?: number
  createWaitMilliseconds?: number
}

const defaultSleep = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds))

/** Lists the marker comments, re-listing for a while if there are none yet (prepare-comment may still be creating it). */
async function waitForMarkerComments(
  client: CommentClient,
  {
    settings = DEFAULT_SETTINGS,
    sleep = defaultSleep,
    createWaitAttempts = CREATE_WAIT_ATTEMPTS,
    createWaitMilliseconds = CREATE_WAIT_MILLISECONDS,
  }: WaitOptions,
): Promise<IssueComment[]> {
  for (let waitAttempt = 0; ; waitAttempt += 1) {
    const markerComments = await listMarkerComments(client, settings.marker)
    if (markerComments.length > 0 || waitAttempt >= createWaitAttempts) {
      return markerComments
    }
    log(`No preview comment yet; waiting for it (${waitAttempt + 1}/${createWaitAttempts}).`)
    await sleep(createWaitMilliseconds)
  }
}

/**
 * Run once per workflow before its jobs fan out: creates the comment if
 * missing, merges and deletes duplicates, and removes the old expo action
 * comments. It is the only place that normally creates the comment, so the PR
 * gets one comment and one notification.
 *
 * Several workflows may ensure at once and each create a comment. Instead of
 * serializing them, every ensure re-lists after creating and keeps the oldest
 * marker comment (lowest id), the one every writer picks too: the others are
 * merged into it and deleted.
 */
export async function ensureComment(
  client: CommentClient,
  now: () => Date = () => new Date(),
  settings: CommentSettings = DEFAULT_SETTINGS,
  headSha?: string,
): Promise<number> {
  const render = (state: PreviewState) => renderComment(state, now(), settings, headSha)
  const markerComments = await listMarkerComments(client, settings.marker)
  const [canonicalComment, ...duplicateComments] = markerComments
  if (canonicalComment && duplicateComments.length === 0) {
    log(`Preview comment #${canonicalComment.id} already exists; nothing to do.`)
    await deleteLegacyComments(client, settings)
    return canonicalComment.id
  }
  return writeComment(client, markerComments, mergeCommentStates(markerComments, settings.marker), render, settings)
}

/** After creating: keeps the oldest marker comment, merging any entries the others hold into it, and deletes the rest. */
async function keepOldestComment(
  client: CommentClient,
  marker: string,
  render: (state: PreviewState) => string,
): Promise<number> {
  const [oldestComment, ...newerComments] = await listMarkerComments(client, marker)
  if (!oldestComment) {
    throw new Error('The preview comment disappeared right after it was created')
  }
  const newerEntries = mergeCommentStates(newerComments, marker).entries
  if (Object.keys(newerEntries).length > 0) {
    await client.updateComment(oldestComment.id, render(mergeCommentStates([oldestComment, ...newerComments], marker)))
  }
  await deleteDuplicateComments(client, newerComments, oldestComment.id)
  return oldestComment.id
}

interface PublishOptions extends WaitOptions {
  /** false: write once and return without the verify wait (interim states). */
  verify?: boolean
  random?: () => number
  now?: () => Date
  maxWriteAttempts?: number
  verifyWaitMinMilliseconds?: number
  verifyWaitJitterMilliseconds?: number
}

export type PublishResult = 'confirmed' | 'superseded' | 'unconfirmed' | 'absent' | 'written'

/**
 * Merges `entry` into the PR comment and keeps rewriting until a re-read shows
 * it (or a newer write for the same key) survived concurrent writers.
 */
export async function publishEntry(
  client: CommentClient,
  entry: PreviewEntry,
  options: PublishOptions = {},
): Promise<PublishResult> {
  const {
    settings = DEFAULT_SETTINGS,
    sleep = defaultSleep,
    random = Math.random,
    now = () => new Date(),
    maxWriteAttempts = MAX_WRITE_ATTEMPTS,
    verifyWaitMinMilliseconds = VERIFY_WAIT_MIN_MILLISECONDS,
    verifyWaitJitterMilliseconds = VERIFY_WAIT_JITTER_MILLISECONDS,
  } = options
  const key = entryKey(entry)
  // Marking a preview removed only makes sense if the comment shows it; never create a comment for that.
  if (
    entry.status === 'removed' &&
    !mergeCommentStates(await listMarkerComments(client, settings.marker), settings.marker).entries[key]
  ) {
    log(`${key} is not in the preview comment; nothing to mark removed.`)
    return 'absent'
  }

  let writeAttempt = 0
  let rateLimitWaits = 0
  while (writeAttempt <= maxWriteAttempts) {
    const markerComments = await waitForMarkerComments(client, options)
    // If writers still raced into creating several comments, the oldest wins
    // and the others are merged into it and deleted.
    const mergedState = mergeCommentStates(markerComments, settings.marker)
    const currentEntry = mergedState.entries[key]
    const verdict = writeAttempt > 0 ? checkWrittenEntry(markerComments, currentEntry, entry) : undefined
    if (verdict) {
      return verdict
    }
    if (writeAttempt === maxWriteAttempts) {
      break
    }

    const rateLimitWait = await attemptWrite(
      client,
      markerComments,
      mergeEntry(mergedState, entry),
      state => renderComment(state, now(), settings),
      settings,
    )
    if (rateLimitWait !== undefined) {
      // Never resend the throttled body: other writers may have written since.
      // Wait, then go round again to re-read and re-merge onto the latest state.
      rateLimitWaits += 1
      if (rateLimitWaits > MAX_RATE_LIMIT_RETRIES) {
        throw new Error(`Writing the preview comment was still rate limited after ${MAX_RATE_LIMIT_RETRIES} waits`)
      }
      log(`Writing the preview comment was rate limited; re-reading in ${Math.round(rateLimitWait / 1_000)}s.`)
      await sleep(rateLimitWait + Math.floor(random() * 1_000))
      continue
    }
    if (options.verify === false) {
      log(`Wrote ${key} without verifying (interim state).`)
      return 'written'
    }
    writeAttempt += 1
    await sleep(verifyWaitMinMilliseconds + Math.floor(random() * verifyWaitJitterMilliseconds))
  }

  return 'unconfirmed'
}

/** After a write: whether the re-read comment kept our entry (or a newer one for its key). */
function checkWrittenEntry(
  markerComments: IssueComment[],
  currentEntry: PreviewEntry | undefined,
  entry: PreviewEntry,
): PublishResult | undefined {
  const key = entryKey(entry)
  const verdict = markerComments.length === 1 ? verifyEntry(currentEntry, entry) : undefined
  if (!verdict) {
    log(`${key} is missing or stale in the preview comment; merging it in again.`)
    return undefined
  }
  log(`Verified ${key} in comment #${markerComments[0]?.id}: ${verdict}.`)
  return verdict
}

/** Writes the comment; returns how long to wait if GitHub rate limited the write, undefined otherwise. */
async function attemptWrite(
  client: CommentClient,
  markerComments: IssueComment[],
  state: PreviewState,
  render: (state: PreviewState) => string,
  settings: CommentSettings,
): Promise<number | undefined> {
  try {
    await writeComment(client, markerComments, state, render, settings)
  } catch (error) {
    if (error instanceof GitHubRateLimitError) {
      return error.waitMilliseconds
    }
    // Another writer deleted the comment we were updating; the next round re-reads.
    if (!(error instanceof GitHubNotFoundError)) {
      throw error
    }
    log('The preview comment was deleted while writing it (merged into another); retrying.')
  }
  return undefined
}

function verifyEntry(currentEntry: PreviewEntry | undefined, entry: PreviewEntry): PublishResult | undefined {
  // The stored entry carries lastGoodUrl from what it replaced; compare like with like.
  if (sameEntry(currentEntry, withLastGoodUrl(entry, currentEntry))) {
    return 'confirmed'
  }
  if (currentEntry && !isAtLeastAsRecent(entry, currentEntry)) {
    return 'superseded'
  }
  return undefined
}

function environmentValue(environment: Record<string, string | undefined>, name: string): string {
  return environment[name]?.trim() ?? ''
}

const JOB_STATUS_TO_ENTRY_STATUS: Record<string, EntryStatus> = {
  cancelled: 'cancelled',
  failure: 'failed',
  success: 'ready',
}

const ENTRY_STATUSES: EntryStatus[] = [
  'publishing',
  'checking',
  'building',
  'deploying',
  'ready',
  'failed',
  'cancelled',
  'removed',
]
const ENTRY_KINDS: EntryKind[] = ['update', 'build', 'web']
const ENTRY_PLATFORMS: EntryPlatform[] = ['ios', 'android', 'ios-simulator', 'web']

/** EAS_COMMENT_DETAILS, or the contents of the file EAS_COMMENT_DETAILS_FILE names (empty if it does not exist). */
function readDetails(read: (name: string) => string): string | undefined {
  const detailsFile = read('EAS_COMMENT_DETAILS_FILE')
  const fileDetails = detailsFile && existsSync(detailsFile) ? readFileSync(detailsFile, 'utf8').trim() : ''
  return read('EAS_COMMENT_DETAILS') || fileDetails || undefined
}

/**
 * The last "stage<TAB>cause" line report_failure (scripts/ci-report.sh) wrote,
 * if any: EAS_COMMENT_FAILURE_FILE, else ci-report.sh's default $RUNNER_TEMP/eas-failure.
 */
function readFailure(read: (name: string) => string): { failureStage?: string; failureCause?: string } {
  const failureFile = read('EAS_COMMENT_FAILURE_FILE') || (read('RUNNER_TEMP') && `${read('RUNNER_TEMP')}/eas-failure`)
  if (!failureFile || !existsSync(failureFile)) {
    return {}
  }
  const lastLine = readFileSync(failureFile, 'utf8').trim().split('\n').at(-1) ?? ''
  const [failureStage, ...cause] = lastLine.split('\t')
  return failureStage ? { failureCause: cause.join(' ') || undefined, failureStage } : {}
}

/** Builds this job's entry from EAS_COMMENT_* and the default GitHub Actions variables. */
export function entryFromEnvironment(environment: Record<string, string | undefined>, now: Date): PreviewEntry {
  const read = (name: string) => environmentValue(environment, name)
  const kind = read('EAS_COMMENT_KIND')
  const platform = read('EAS_COMMENT_PLATFORM')
  const rawStatus = read('EAS_COMMENT_STATUS')
  const status = JOB_STATUS_TO_ENTRY_STATUS[rawStatus] ?? rawStatus
  if (!ENTRY_KINDS.includes(kind as EntryKind)) {
    throw new Error(`EAS_COMMENT_KIND must be one of ${ENTRY_KINDS.join(', ')}, got "${kind}"`)
  }
  if (!ENTRY_PLATFORMS.includes(platform as EntryPlatform)) {
    throw new Error(`EAS_COMMENT_PLATFORM must be one of ${ENTRY_PLATFORMS.join(', ')}, got "${platform}"`)
  }
  if (!ENTRY_STATUSES.includes(status as EntryStatus)) {
    throw new Error(`EAS_COMMENT_STATUS is not a known status: "${rawStatus}"`)
  }
  const app = read('EAS_COMMENT_APP')
  if (!app) {
    throw new Error('EAS_COMMENT_APP is required')
  }
  const optional = (name: string) => read(name) || undefined
  const optionalBoolean = (name: string) => (read(name) === '' ? undefined : read(name) === 'true')
  const runId = Number(read('GITHUB_RUN_ID') || '0')
  const runAttempt = Number(read('GITHUB_RUN_ATTEMPT') || '1')
  const runUrl = `${read('GITHUB_SERVER_URL') || 'https://github.com'}/${read('GITHUB_REPOSITORY')}/actions/runs/${runId}/attempts/${runAttempt}`

  return {
    ...(status === 'failed' ? readFailure(read) : {}),
    app,
    appIcon: optional('EAS_COMMENT_APP_ICON_URL'),
    appName: read('EAS_COMMENT_APP_NAME') || app,
    appSlug: optional('EAS_COMMENT_APP_SLUG'),
    branch: optional('EAS_COMMENT_BRANCH'),
    buildCompletedAt: optional('EAS_COMMENT_BUILD_COMPLETED_AT'),
    buildCreatedAt: optional('EAS_COMMENT_BUILD_CREATED_AT'),
    buildId: optional('EAS_COMMENT_BUILD_ID'),
    buildIsNew: optionalBoolean('EAS_COMMENT_BUILD_IS_NEW'),
    buildStatus: optional('EAS_COMMENT_BUILD_STATUS'),
    buildUrl: optional('EAS_COMMENT_BUILD_URL'),
    buildWasPending: optionalBoolean('EAS_COMMENT_BUILD_WAS_PENDING'),
    details: readDetails(read),
    detailsTitle: read('EAS_COMMENT_DETAILS_TITLE') || undefined,
    expoAccount: optional('EAS_COMMENT_EXPO_ACCOUNT'),
    kind: kind as EntryKind,
    platform: platform as EntryPlatform,
    projectId: optional('EAS_COMMENT_PROJECT_ID'),
    runAttempt,
    runId,
    runtimeVersion: optional('EAS_COMMENT_RUNTIME_VERSION'),
    runUrl,
    sha: read('EAS_COMMENT_SHA') || read('GITHUB_SHA'),
    sourcemapsUploaded: optionalBoolean('EAS_COMMENT_SOURCEMAPS_UPLOADED'),
    status: status as EntryStatus,
    summary: read('EAS_COMMENT_SUMMARY') || undefined,
    updatedAt: now.toISOString(),
    updateGroup: optional('EAS_COMMENT_UPDATE_GROUP'),
    url: optional('EAS_COMMENT_URL'),
  }
}

const MAX_RATE_LIMIT_RETRIES = 3
// GitHub asks clients to wait at least a minute after a secondary rate limit without retry-after.
const DEFAULT_RATE_LIMIT_WAIT_MILLISECONDS = 60_000
const MAX_RATE_LIMIT_WAIT_MILLISECONDS = 120_000

/**
 * How long to back off when a 403/429 is a (primary or secondary) rate limit
 * rather than a permission problem; undefined when it is not a rate limit.
 */
export function rateLimitWaitMilliseconds(
  status: number,
  headers: Headers,
  bodyText: string,
  nowMilliseconds: number,
): number | undefined {
  if (status !== 403 && status !== 429) {
    return undefined
  }
  const retryAfterSeconds = Number(headers.get('retry-after'))
  const resetEpochSeconds = Number(headers.get('x-ratelimit-reset'))
  const isRateLimited =
    status === 429 ||
    headers.get('retry-after') !== null ||
    headers.get('x-ratelimit-remaining') === '0' ||
    /rate limit/i.test(bodyText)
  if (!isRateLimited) {
    return undefined
  }
  let waitMilliseconds = DEFAULT_RATE_LIMIT_WAIT_MILLISECONDS
  if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    waitMilliseconds = retryAfterSeconds * 1_000
  } else if (
    headers.get('x-ratelimit-remaining') === '0' &&
    Number.isFinite(resetEpochSeconds) &&
    resetEpochSeconds > 0
  ) {
    waitMilliseconds = Math.max(1_000, resetEpochSeconds * 1_000 - nowMilliseconds)
  }
  return Math.min(waitMilliseconds, MAX_RATE_LIMIT_WAIT_MILLISECONDS)
}

function responseError(
  method: string,
  path: string,
  status: number,
  responseText: string,
  rateLimitWait: number | undefined,
): Error {
  if (rateLimitWait !== undefined) {
    return new GitHubRateLimitError(`GitHub ${method} ${path} was rate limited (${status})`, rateLimitWait)
  }
  if (status === 403 || status === 401) {
    return new GitHubPermissionError(`GitHub ${method} ${path} was refused (${status}): ${responseText}`)
  }
  if (status === 404) {
    return new GitHubNotFoundError(`GitHub ${method} ${path} returned 404`)
  }
  return new Error(`GitHub ${method} ${path} failed (${status}): ${responseText}`)
}

export function gitHubCommentClient({
  repository,
  pullRequestNumber,
  token,
  fetchImplementation = fetch,
  sleep = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds)),
}: {
  repository: string
  pullRequestNumber: string
  token: string
  fetchImplementation?: (url: string, init: RequestInit) => Promise<Response>
  sleep?: (milliseconds: number) => Promise<void>
}): CommentClient {
  const apiBaseUrl = `https://api.github.com/repos/${repository}`
  const request = async (method: string, path: string, body?: unknown): Promise<Response> => {
    for (let retry = 0; ; retry += 1) {
      const response = await fetchImplementation(`${apiBaseUrl}/${path}`, {
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'eas-preview-actions',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        method,
      })
      if (response.ok) {
        return response
      }
      const responseText = await response.text()
      const waitMilliseconds = rateLimitWaitMilliseconds(response.status, response.headers, responseText, Date.now())
      // Only reads are retried as they are; a write's body may be stale after the wait.
      if (waitMilliseconds === undefined || retry >= MAX_RATE_LIMIT_RETRIES || method !== 'GET') {
        throw responseError(method, path, response.status, responseText, waitMilliseconds)
      }
      log(`GitHub ${method} ${path} was rate limited; retrying in ${Math.round(waitMilliseconds / 1_000)}s.`)
      await sleep(waitMilliseconds + Math.floor(Math.random() * 1_000))
    }
  }

  return {
    async createComment(body) {
      return (await (await request('POST', `issues/${pullRequestNumber}/comments`, { body })).json()) as IssueComment
    },
    async deleteComment(commentId) {
      await request('DELETE', `issues/comments/${commentId}`)
    },
    async findJobUrl(runId, runAttempt, runnerName) {
      // Needs actions: read; without it the comment links the run instead.
      try {
        const { jobs } = (await (
          await request('GET', `actions/runs/${runId}/attempts/${runAttempt}/jobs?per_page=100`)
        ).json()) as { jobs: Array<{ html_url: string; runner_name: string | null; status: string }> }
        return jobs.find(job => job.runner_name === runnerName && job.status !== 'completed')?.html_url
      } catch (error) {
        log(
          `Could not look up this job's log URL (${error instanceof Error ? error.message : String(error)}); linking the run.`,
        )
        return undefined
      }
    },
    async listComments() {
      const comments: IssueComment[] = []
      for (let page = 1; ; page += 1) {
        const pageComments = (await (
          await request('GET', `issues/${pullRequestNumber}/comments?per_page=100&page=${page}`)
        ).json()) as IssueComment[]
        comments.push(...pageComments)
        if (pageComments.length < 100) {
          return comments
        }
      }
    },
    async updateComment(commentId, body) {
      await request('PATCH', `issues/comments/${commentId}`, { body })
    },
  }
}

/** ensureComment re-reads on every call, so a rate-limited attempt is simply run again after the wait. */
async function ensureWithRateLimitRetries(
  client: CommentClient,
  settings: CommentSettings,
  headSha: string | undefined,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await ensureComment(client, undefined, settings, headSha)
      return
    } catch (error) {
      if (!(error instanceof GitHubRateLimitError) || attempt >= MAX_RATE_LIMIT_RETRIES) {
        throw error
      }
      log(`Ensuring the preview comment was rate limited; retrying in ${Math.round(error.waitMilliseconds / 1_000)}s.`)
      await defaultSleep(error.waitMilliseconds)
    }
  }
}

/** The current status of the entry EAS_COMMENT_APP/KIND/PLATFORM names, or '' when the comment has none. */
export async function entryStatus(
  client: CommentClient,
  environment: Record<string, string | undefined>,
  marker: string = DEFAULT_MARKER,
): Promise<string> {
  const key = entryKey({
    app: environmentValue(environment, 'EAS_COMMENT_APP'),
    kind: environmentValue(environment, 'EAS_COMMENT_KIND') as EntryKind,
    platform: environmentValue(environment, 'EAS_COMMENT_PLATFORM') as EntryPlatform,
  })
  const status = mergeCommentStates(await listMarkerComments(client, marker), marker).entries[key]?.status ?? ''
  log(`${key} status in the preview comment: ${status || 'none'}.`)
  return status
}

export type MainResult = 'skipped' | 'no-permission' | 'error' | 'ensured' | 'status' | PublishResult

/**
 * The pr-comment action passes its inputs as EAS_COMMENT_IN_<NAME>; a
 * non-empty one wins over EAS_COMMENT_<NAME>, so a job can set the shared
 * fields once in its env and each step only what changes.
 */
export function withActionInputs(environment: Record<string, string | undefined>): Record<string, string | undefined> {
  const inputs = Object.entries(environment).flatMap(([name, value]) =>
    name.startsWith('EAS_COMMENT_IN_') && value?.trim()
      ? [[`EAS_COMMENT_${name.slice('EAS_COMMENT_IN_'.length)}`, value]]
      : [],
  )
  return { ...environment, ...Object.fromEntries(inputs) }
}

export function settingsFromEnvironment(environment: Record<string, string | undefined>): CommentSettings {
  const marker = environmentValue(environment, 'EAS_COMMENT_MARKER') || DEFAULT_MARKER
  statePrefix(marker)
  const appOrder = environmentValue(environment, 'EAS_COMMENT_APP_ORDER')
    .split(',')
    .map(app => app.trim())
    .filter(Boolean)
  return { appOrder, marker, projectId: environmentValue(environment, 'EAS_COMMENT_PROJECT_ID') || undefined }
}

function writeOutput(environment: Record<string, string | undefined>, name: string, value: string): void {
  const outputFile = environmentValue(environment, 'GITHUB_OUTPUT')
  if (outputFile) {
    appendFileSync(outputFile, `${name}=${value}\n`)
  }
}

export async function main(
  processEnvironment: Record<string, string | undefined> = process.env,
  createClient: typeof gitHubCommentClient = gitHubCommentClient,
  publishOptions: PublishOptions = {},
): Promise<MainResult> {
  const environment = withActionInputs(processEnvironment)
  const result = await run(environment, createClient, publishOptions)
  writeOutput(environment, 'result', result)
  return result
}

async function run(
  environment: Record<string, string | undefined>,
  createClient: typeof gitHubCommentClient,
  publishOptions: PublishOptions,
): Promise<MainResult> {
  const pullRequestNumber = environmentValue(environment, 'PR_NUMBER')
  const token = environmentValue(environment, 'GITHUB_TOKEN')
  const repository = environmentValue(environment, 'GITHUB_REPOSITORY')
  if (!pullRequestNumber || !token || !repository) {
    log('::notice::Not a pull request run (or no token); skipping the EAS preview comment.')
    return 'skipped'
  }

  try {
    const settings = settingsFromEnvironment(environment)
    const client = createClient({ pullRequestNumber, repository, token })
    const mode = environmentValue(environment, 'EAS_COMMENT_MODE') || 'write'
    if (mode === 'ensure') {
      await ensureWithRateLimitRetries(client, settings, environmentValue(environment, 'EAS_COMMENT_SHA') || undefined)
      return 'ensured'
    }
    if (mode === 'status') {
      writeOutput(environment, 'status', await entryStatus(client, environment, settings.marker))
      return 'status'
    }
    if (mode !== 'write') {
      throw new Error(`EAS_COMMENT_MODE must be ensure, write or status, got "${mode}"`)
    }
    const entry = entryFromEnvironment(environment, new Date())
    const runnerName = environmentValue(environment, 'RUNNER_NAME')
    if (entry.status === 'failed' && runnerName && client.findJobUrl) {
      entry.runUrl = (await client.findJobUrl(entry.runId, entry.runAttempt, runnerName)) ?? entry.runUrl
    }
    // Interim states write once: the job's final write verifies, and nothing
    // should wait on the comment in the middle of a build or update.
    const verify = environmentValue(environment, 'EAS_COMMENT_VERIFY') !== 'false'
    log(`Writing ${entryKey(entry)} (${entry.status}, commit ${shortSha(entry.sha)}) to the preview comment.`)
    const result = await publishEntry(client, entry, { settings, verify, ...publishOptions })
    if (result === 'unconfirmed') {
      log(`::warning::Could not confirm the EAS preview comment kept the ${entryKey(entry)} entry.`)
    } else {
      log(`EAS preview comment ${result} for ${entryKey(entry)} (${entry.status}).`)
    }
    return result
  } catch (error) {
    if (error instanceof GitHubPermissionError) {
      log('::notice::The token cannot write PR comments (fork PR?); skipping the EAS preview comment.')
      return 'no-permission'
    }
    log(`::warning::Updating the EAS preview comment failed: ${error instanceof Error ? error.message : String(error)}`)
    return 'error'
  }
}

if (import.meta.main) {
  await main()
}
