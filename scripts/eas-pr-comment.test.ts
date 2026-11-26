import { describe, expect, it } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildCommentView,
  type CommentClient,
  DEFAULT_SETTINGS,
  emptyState,
  ensureComment,
  entryFromEnvironment,
  GitHubNotFoundError,
  GitHubPermissionError,
  GitHubRateLimitError,
  gitHubCommentClient,
  type IssueComment,
  main,
  mergeEntry,
  type PreviewEntry,
  parseState,
  publishEntry,
  rateLimitWaitMilliseconds,
  renderComment,
  settingsFromEnvironment,
  withActionInputs,
} from './eas-pr-comment'

const now = new Date('2026-11-26T10:15:00Z')

function previewEntry(overrides: Partial<PreviewEntry> = {}): PreviewEntry {
  return {
    app: 'my-app',
    appName: 'My app',
    appSlug: 'my-app',
    expoAccount: 'my-account',
    kind: 'update',
    platform: 'ios',
    projectId: 'project-my-app',
    runAttempt: 1,
    runId: 100,
    runtimeVersion: 'fingerprint-ios-1234567890',
    runUrl: 'https://github.com/org/repo/actions/runs/100/attempts/1',
    sha: 'aaaaaaa1111111',
    status: 'ready',
    updatedAt: '2026-11-26T10:00:00.000Z',
    updateGroup: 'group-ios',
    ...overrides,
  }
}

/** In-memory PR comments; every call yields so concurrent writers interleave like real HTTP calls. */
const BOT_USER = { login: 'github-actions[bot]' }

/** Initial comments default to the actions bot as author; new ones are always the bot's. */
function fakeCommentClient(initialComments: IssueComment[] = []) {
  const comments = new Map<number, string>(initialComments.map(comment => [comment.id, comment.body ?? '']))
  const authors = new Map<number, string>(
    initialComments.map(comment => [comment.id, comment.user?.login ?? BOT_USER.login]),
  )
  let nextCommentId = Math.max(0, ...initialComments.map(comment => comment.id)) + 1
  const createCount = { count: 0 }
  const tick = () => new Promise(resolve => setTimeout(resolve, Math.random() * 2))
  const client: CommentClient = {
    async createComment(body) {
      createCount.count += 1
      await tick()
      const id = nextCommentId
      nextCommentId += 1
      comments.set(id, body)
      authors.set(id, BOT_USER.login)
      return { body, id, user: BOT_USER }
    },
    async deleteComment(commentId) {
      await tick()
      if (!comments.delete(commentId)) {
        throw new GitHubNotFoundError('gone')
      }
    },
    async listComments() {
      await tick()
      return [...comments.entries()].map(([id, body]) => ({ body, id, user: { login: authors.get(id) ?? '' } }))
    },
    async updateComment(commentId, body) {
      await tick()
      if (!comments.has(commentId)) {
        throw new GitHubNotFoundError('gone')
      }
      comments.set(commentId, body)
    },
  }
  return { client, comments, createCount }
}

const fastOptions = {
  createWaitAttempts: 3,
  createWaitMilliseconds: 10,
  sleep: (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds)),
  verifyWaitJitterMilliseconds: 30,
  verifyWaitMinMilliseconds: 30,
}

describe('mergeEntry', () => {
  it('replaces an entry from an older push and ignores a late write from an older run', () => {
    const olderPush = previewEntry({ runId: 100, sha: 'old0000' })
    const newerPush = previewEntry({ runId: 200, sha: 'new0000', updateGroup: 'group-new' })

    const afterNewerPush = mergeEntry(mergeEntry(emptyState(), olderPush), newerPush)
    expect(afterNewerPush.entries['my-app:update:ios']?.sha).toBe('new0000')

    // A cancelled older run's final "always()" write arrives after the new push.
    const lateOlderWrite = previewEntry({
      runId: 100,
      sha: 'old0000',
      status: 'cancelled',
      updatedAt: '2026-11-26T11:00:00.000Z',
    })
    expect(mergeEntry(afterNewerPush, lateOlderWrite).entries['my-app:update:ios']?.sha).toBe('new0000')
  })

  it('takes the latest write from the same job', () => {
    const checking = previewEntry({ kind: 'build', status: 'checking', updatedAt: '2026-11-26T10:00:00.000Z' })
    const building = previewEntry({ kind: 'build', status: 'building', updatedAt: '2026-11-26T10:01:00.000Z' })
    expect(mergeEntry(mergeEntry(emptyState(), checking), building).entries['my-app:build:ios']?.status).toBe(
      'building',
    )
  })
})

function sectionView(state: ReturnType<typeof emptyState>, app: string) {
  return buildCommentView(state, now).sections.find(section => section.app === app)
}

describe('comment view', () => {
  it('lists new dev clients in the callout and marks an app not rebuilt on this push as older', () => {
    let state = emptyState()
    state = mergeEntry(state, previewEntry())
    state = mergeEntry(state, previewEntry({ buildId: 'build-ios', buildIsNew: true, kind: 'build', status: 'ready' }))
    state = mergeEntry(
      state,
      previewEntry({
        buildId: 'build-sim',
        buildIsNew: true,
        kind: 'build',
        platform: 'ios-simulator',
        status: 'building',
      }),
    )
    // The other app was not rebuilt on this push.
    state = mergeEntry(
      state,
      previewEntry({
        app: 'other-app',
        appName: 'Other app',
        appSlug: 'other-app',
        projectId: 'project-other-app',
        runId: 50,
        sha: 'ccccccc9999999',
        updateGroup: 'group-other-app',
      }),
    )

    const view = buildCommentView(state, now)

    expect(view.headerSha).toBe('aaaaaaa1111111')
    expect(view.newDevClients.map(client => client.state).sort()).toEqual(['building', 'new'])
    expect(view.sections.map(section => section.app)).toEqual(['my-app', 'other-app'])
    expect(sectionView(state, 'other-app')?.update?.ios.olderSha).toBe('ccccccc')
    const section = sectionView(state, 'my-app')
    expect(section?.update?.ios.state).toBe('published')
    expect(section?.update?.ios.olderSha).toBeUndefined()
    expect(section?.devClient?.ios.state).toBe('new')
    expect(section?.devClient?.iosSimulator?.state).toBe('building')

    const body = renderComment(state, now)
    expect(body).toContain('> [!IMPORTANT]')
    expect(body).toContain(
      'https://qr.expo.dev/eas-update?appScheme=my-app&amp;projectId=project-my-app&amp;groupId=group-ios',
    )
    expect(body).toContain('https://expo.dev/accounts/my-account/projects/my-app/builds/build-sim')
    // The simulator shares the iOS dev client cell; there is no row of its own.
    expect(body.match(/^\| \*\*/gm)).toHaveLength(4)
    expect(parseState(body)).toEqual(state)
  })

  it('leaves failed builds out of the callout and shows them in their cell', () => {
    const state = mergeEntry(
      emptyState(),
      previewEntry({ buildId: 'failed-build', buildIsNew: true, kind: 'build', status: 'failed' }),
    )
    expect(buildCommentView(state, now).newDevClients).toEqual([])
    expect(sectionView(state, 'my-app')?.devClient?.ios.state).toBe('failed')
    expect(renderComment(state, now)).not.toContain('[!IMPORTANT]')
  })

  it('has no callout when every dev client already existed', () => {
    const state = mergeEntry(
      mergeEntry(emptyState(), previewEntry()),
      previewEntry({ buildId: 'build-ios', buildIsNew: false, buildStatus: 'FINISHED', kind: 'build' }),
    )
    expect(buildCommentView(state, now).newDevClients).toEqual([])
    expect(sectionView(state, 'my-app')?.devClient?.ios.state).toBe('existing')
    expect(renderComment(state, now)).not.toContain('[!IMPORTANT]')
  })

  it('treats a reused build that was still building when found as new for this PR', () => {
    const state = mergeEntry(
      emptyState(),
      previewEntry({ buildId: 'build-earlier', buildIsNew: false, buildWasPending: true, kind: 'build' }),
    )
    expect(buildCommentView(state, now).newDevClients.map(client => client.state)).toEqual(['new'])
  })

  it('keeps the QR code when the update published but a later step failed', () => {
    for (const overrides of [{ sourcemapsUploaded: false }, { status: 'failed' as const }]) {
      const state = mergeEntry(emptyState(), previewEntry(overrides))
      expect(sectionView(state, 'my-app')?.update?.ios.state).toBe('warning')
      expect(renderComment(state, now)).toContain('https://qr.expo.dev/eas-update?')
    }
    const failedBeforePublishing = mergeEntry(emptyState(), previewEntry({ status: 'failed', updateGroup: undefined }))
    expect(sectionView(failedBeforePublishing, 'my-app')?.update?.ios.state).toBe('failed')
    expect(renderComment(failedBeforePublishing, now)).not.toContain('https://qr.expo.dev')
  })

  it('shows build times as relative times and tolerates missing ones', () => {
    const oldBuild = previewEntry({ buildCompletedAt: '2026-11-20T14:03:00.000Z', buildIsNew: false, kind: 'build' })
    const runningSimulatorBuild = previewEntry({
      buildCreatedAt: '2026-11-26T09:00:00.000Z',
      buildIsNew: true,
      kind: 'build',
      platform: 'ios-simulator',
      status: 'building',
    })
    const noTimes = previewEntry({ app: 'other-app', appName: 'Other app', buildIsNew: false, kind: 'build' })
    const state = [oldBuild, runningSimulatorBuild, noTimes].reduce(mergeEntry, emptyState())

    const section = sectionView(state, 'my-app')
    expect(section?.devClient?.ios.markdown).toContain('<relative-time datetime="2026-11-20T14:03:00.000Z">')
    expect(section?.devClient?.iosSimulator?.markdown).toContain('<relative-time datetime="2026-11-26T09:00:00.000Z">')
    expect(sectionView(state, 'other-app')?.devClient?.ios.markdown).not.toContain('<relative-time')
    const body = renderComment(state, now)
    expect(body).toContain(`<relative-time datetime="${now.toISOString()}">`)
    expect(body).not.toContain('old at comment update')
  })

  it('puts the fingerprint in the column headers, and in a build cell only when it differs', () => {
    const state = [
      previewEntry({ platform: 'ios', runtimeVersion: 'aaaaaaaa1111' }),
      previewEntry({ kind: 'build', platform: 'ios', runtimeVersion: 'aaaaaaaa1111' }),
      previewEntry({ platform: 'android', runtimeVersion: 'bbbbbbbb2222', updateGroup: 'group-android' }),
      previewEntry({ kind: 'build', platform: 'android', runtimeVersion: 'cccccccc3333' }),
    ].reduce(mergeEntry, emptyState())

    const section = sectionView(state, 'my-app')
    expect(section?.fingerprints).toEqual({ android: 'bbbbbbbb2222', ios: 'aaaaaaaa1111' })
    const header = renderComment(state, now)
      .split('\n')
      .find(line => line.startsWith('| | '))
    expect(header).toContain('aaaaaaaa')
    expect(header).toContain('bbbbbbbb')
    expect(section?.update?.ios.markdown).not.toContain('aaaaaaaa')
    expect(section?.devClient?.ios.markdown).not.toContain('aaaaaaaa')
    expect(section?.devClient?.android.markdown).toContain('cccccccc')
  })
})

describe('entries from the job environment', () => {
  const jobEnvironment = {
    EAS_COMMENT_APP: 'my-app',
    EAS_COMMENT_APP_NAME: 'My app',
    EAS_COMMENT_KIND: 'update',
    EAS_COMMENT_PLATFORM: 'ios',
    EAS_COMMENT_SHA: 'aaaaaaa1111111',
    GITHUB_REPOSITORY: 'org/repo',
    GITHUB_RUN_ID: '100',
  }

  it("puts the app's icon before the section heading and web previews below every mobile section", () => {
    const iconUrl = 'https://icons.example.test/my-app.png'
    const entry = entryFromEnvironment(
      { ...jobEnvironment, EAS_COMMENT_APP_ICON_URL: iconUrl, EAS_COMMENT_STATUS: 'publishing' },
      now,
    )
    expect(entry.appIcon).toBe(iconUrl)

    const docs = entryFromEnvironment(
      {
        ...jobEnvironment,
        EAS_COMMENT_APP: 'docs',
        EAS_COMMENT_APP_ICON_URL: 'https://icons.example.test/docs.svg',
        EAS_COMMENT_KIND: 'web',
        EAS_COMMENT_PLATFORM: 'web',
        EAS_COMMENT_STATUS: 'success',
      },
      now,
    )
    const state = [entry, docs].reduce(mergeEntry, emptyState())
    const sections = buildCommentView(state, now).sections
    expect(sections[0]?.icon).toBe(iconUrl)
    expect(sections[1]?.web?.icon).toBe('https://icons.example.test/docs.svg')
    const lines = renderComment(state, now).split('\n')
    const headings = lines.filter(line => line.startsWith('### '))
    expect(headings[0]).toContain(`<img src="${iconUrl}"`)
    // Web previews (docs included) are listed after every mobile section.
    expect(headings.length).toBe(2)
    const docsLine = lines.findIndex(line => line.includes('<img src="https://icons.example.test/docs.svg"'))
    expect(docsLine).toBeGreaterThan(lines.indexOf(headings[1]))
  })

  it('shows the failed stage and its cause on a failed job', () => {
    const failureFile = join(mkdtempSync(join(tmpdir(), 'eas-comment-')), 'failure')
    writeFileSync(failureFile, 'fingerprint\tfirst\nbundle\tUnable to resolve module ./missing\n')
    const entry = entryFromEnvironment(
      { ...jobEnvironment, EAS_COMMENT_FAILURE_FILE: failureFile, EAS_COMMENT_STATUS: 'failure' },
      now,
    )
    expect(entry.failureStage).toBe('bundle')

    const cell = sectionView(mergeEntry(emptyState(), entry), 'my-app')?.update?.ios
    expect(cell?.state).toBe('failed')
    expect(cell?.markdown).toContain('bundle')
    expect(cell?.markdown).toContain('./missing')
    expect(cell?.markdown).toContain(entry.runUrl)
  })
})

describe('web previews', () => {
  function webEntry(overrides: Partial<PreviewEntry> = {}): PreviewEntry {
    return previewEntry({
      app: 'my-app',
      appName: 'My app',
      details: 'API https://api.example.test',
      kind: 'web',
      platform: 'web',
      runtimeVersion: undefined,
      status: 'ready',
      updateGroup: undefined,
      url: 'https://pr-12.web.example.test',
      ...overrides,
    })
  }

  it('lists every web preview in one table, with long content collapsed below it', () => {
    let state = mergeEntry(emptyState(), webEntry({ details: undefined, summary: 'API `api.example.test`' }))
    state = mergeEntry(state, previewEntry())
    state = mergeEntry(
      state,
      webEntry({
        app: 'docs',
        appName: 'Docs',
        details: '**Changed pages**\n\n- [Getting started](https://pr-12.docs.example.test/getting-started)',
        summary: '[1 changed page](https://pr-12.docs.example.test/?changed)',
        url: 'https://pr-12.docs.example.test',
      }),
    )

    const body = renderComment(state, now)
    const webSection = body.slice(body.indexOf('### 🌐 Web'))
    const tableRows = webSection.split('\n').filter(line => line.startsWith('| ') && !line.startsWith('| ---'))

    expect(body.indexOf('### 🌐 Web')).toBeGreaterThan(body.indexOf('| **Dev client** |'))
    expect(tableRows).toHaveLength(3)
    expect(tableRows[1]).toContain('[pr-12.web.example.test](https://pr-12.web.example.test)')
    expect(tableRows[1]).toContain('api.example.test')
    expect(tableRows[2]).toContain('[pr-12.docs.example.test](https://pr-12.docs.example.test)')
    expect(tableRows[2]).toContain('?changed')
    expect(webSection.match(/<details>/g)).toHaveLength(1)
    expect(webSection).toContain('/getting-started')
  })

  it('keeps showing the last successful URL after a failed deploy', () => {
    const afterSuccess = mergeEntry(emptyState(), webEntry({ runId: 100, sha: 'old0000aaa' }))
    const afterFailure = mergeEntry(
      afterSuccess,
      webEntry({ runId: 200, sha: 'new0000bbb', status: 'failed', url: undefined }),
    )

    const web = sectionView(afterFailure, 'my-app')?.web
    expect(web?.state).toBe('failed')
    expect(web?.markdown).toContain('(https://pr-12.web.example.test)')
    expect(web?.markdown).toContain('old0000')
  })

  it('marks a preview removed but never creates a comment just to say so', async () => {
    const empty = fakeCommentClient()
    expect(await publishEntry(empty.client, webEntry({ status: 'removed', url: undefined }), fastOptions)).toBe(
      'absent',
    )
    expect(empty.createCount.count).toBe(0)

    const withPreview = fakeCommentClient([{ body: renderComment(mergeEntry(emptyState(), webEntry()), now), id: 5 }])
    expect(
      await publishEntry(withPreview.client, webEntry({ runId: 300, status: 'removed', url: undefined }), fastOptions),
    ).toBe('confirmed')
    expect(sectionView(parseState(withPreview.comments.get(5)), 'my-app')?.web?.state).toBe('removed')
  })

  it("ensuring the comment removes only this project's old expo comments", async () => {
    const { client, comments } = fakeCommentClient([
      { body: renderComment(emptyState(), now), id: 1 },
      { body: '<!-- some-other-bot-comment -->\nother', id: 2 },
      { body: '<!-- continuous-deploy-fingerprint-projectId:abc -->\nold expo', id: 3 },
      { body: '<!-- continuous-deploy-fingerprint-projectId:other-project -->\nnot ours', id: 4 },
      { body: '<!-- continuous-deploy-fingerprint-projectId:abcdef -->\nnot ours either', id: 5 },
    ])
    await ensureComment(client, () => now, { ...DEFAULT_SETTINGS, projectId: 'abc' })
    expect([...comments.keys()].sort()).toEqual([1, 2, 4, 5])
  })

  it('deletes no old expo comments without a project id', async () => {
    const { client, comments } = fakeCommentClient([
      { body: renderComment(emptyState(), now), id: 1 },
      { body: '<!-- continuous-deploy-fingerprint-projectId:abc -->\nold expo', id: 2 },
    ])
    await ensureComment(client, () => now)
    expect([...comments.keys()].sort()).toEqual([1, 2])
  })
})

describe('ensureComment', () => {
  it('ends with one comment, the oldest, when two ensures both find none and both create one', async () => {
    const { client, comments, createCount } = fakeCommentClient()
    // Both ensures list before either creates: hold each first list until both have listed.
    let listsWaiting = 0
    let releaseLists: () => void = () => {}
    const bothListed = new Promise<void>(resolve => {
      releaseLists = resolve
    })
    const racingClient: CommentClient = {
      ...client,
      async listComments() {
        const result = await client.listComments()
        if (listsWaiting < 2) {
          listsWaiting += 1
          if (listsWaiting === 2) {
            releaseLists()
          }
          await bothListed
        }
        return result
      },
    }

    const keptIds = await Promise.all([
      ensureComment(racingClient, () => now, undefined, 'aaaaaaa1111111'),
      ensureComment(racingClient, () => now, undefined, 'aaaaaaa1111111'),
    ])

    expect(createCount.count).toBe(2)
    expect([...comments.keys()]).toEqual([1])
    expect(keptIds).toEqual([1, 1])
  })

  it('says previews are starting for the head commit instead of rendering an empty comment', async () => {
    const { client, comments } = fakeCommentClient()
    await ensureComment(client, () => now, undefined, 'abcdef0123456')
    const body = [...comments.values()][0] ?? ''
    expect(body).toContain('Previews are starting for commit `abcdef0`')
    expect(body).not.toContain('n/a')
    expect(body).not.toContain('| --- |')
    expect(parseState(body)).toEqual(emptyState())
  })

  it('creates the comment once, however often the app workflows run it', async () => {
    const { client, comments, createCount } = fakeCommentClient([
      { body: '<!-- continuous-deploy-fingerprint-projectId:abc -->\nold', id: 1 },
    ])

    const settings = { ...DEFAULT_SETTINGS, projectId: 'abc' }
    const firstCommentId = await ensureComment(client, () => now, settings)
    const secondCommentId = await ensureComment(client, () => now, settings)

    expect(createCount.count).toBe(1)
    expect(secondCommentId).toBe(firstCommentId)
    expect([...comments.keys()]).toEqual([firstCommentId])
  })

  it('merges duplicate comments into the oldest one', async () => {
    const iosState = mergeEntry(emptyState(), previewEntry({ platform: 'ios' }))
    const androidState = mergeEntry(emptyState(), previewEntry({ platform: 'android', updateGroup: 'group-android' }))
    const { client, comments } = fakeCommentClient([
      { body: renderComment(iosState, now), id: 3 },
      { body: renderComment(androidState, now), id: 4 },
    ])

    expect(await ensureComment(client, () => now)).toBe(3)

    expect([...comments.keys()]).toEqual([3])
    expect(Object.keys(parseState(comments.get(3)).entries).sort()).toEqual([
      'my-app:update:android',
      'my-app:update:ios',
    ])
  })
})

describe('publishEntry', () => {
  it('waits for the prepared comment instead of creating its own', async () => {
    const { client, comments, createCount } = fakeCommentClient()
    let waits = 0
    const result = await publishEntry(client, previewEntry(), {
      ...fastOptions,
      sleep: async milliseconds => {
        waits += 1
        // prepare-comment creates the comment while this writer is waiting.
        if (waits === 2) {
          await ensureComment(client, () => now)
        }
        await fastOptions.sleep(milliseconds)
      },
    })

    expect(result).toBe('confirmed')
    expect(createCount.count).toBe(1)
    expect(comments.size).toBe(1)
  })

  it('writes interim states once, without waiting to verify', async () => {
    const { client, comments } = fakeCommentClient()
    await ensureComment(client, () => now)
    let sleeps = 0
    const result = await publishEntry(client, previewEntry({ status: 'publishing' }), {
      ...fastOptions,
      sleep: async () => {
        sleeps += 1
      },
      verify: false,
    })
    expect(result).toBe('written')
    expect(sleeps).toBe(0)
    expect(Object.keys(parseState([...comments.values()][0]).entries)).toEqual(['my-app:update:ios'])
  })

  it('creates the comment itself as a last resort when none appears', async () => {
    const { client, comments, createCount } = fakeCommentClient()

    expect(await publishEntry(client, previewEntry(), fastOptions)).toBe('confirmed')

    expect(createCount.count).toBe(1)
    expect(Object.keys(parseState([...comments.values()][0]).entries)).toEqual(['my-app:update:ios'])
  })

  it('replaces the old expo action comments when it creates the comment', async () => {
    const { client, comments } = fakeCommentClient([
      { body: '<!-- continuous-deploy-fingerprint-projectId:abc -->\nold', id: 1 },
      { body: 'a human comment', id: 2 },
    ])

    const settings = { ...DEFAULT_SETTINGS, projectId: 'abc' }
    expect(await publishEntry(client, previewEntry(), { ...fastOptions, settings })).toBe('confirmed')

    const bodies = [...comments.values()]
    expect(bodies).toHaveLength(2)
    expect(bodies).toContain('a human comment')
    expect(bodies.some(body => body.startsWith('<!-- eas-preview -->'))).toBe(true)
  })

  it('ends with one comment when two writers time out waiting and both create one', async () => {
    const { client, comments, createCount } = fakeCommentClient()
    let listsWaiting = 0
    let releaseLists: () => void = () => {}
    const bothListed = new Promise<void>(resolve => {
      releaseLists = resolve
    })
    // Both writers see no comment until both have listed, so both create one.
    const racingClient: CommentClient = {
      ...client,
      async listComments() {
        const result = await client.listComments()
        if (listsWaiting < 2) {
          listsWaiting += 1
          if (listsWaiting === 2) {
            releaseLists()
          }
          await bothListed
        }
        return result
      },
    }
    // Interim writes (no verify loop to repair duplicates later).
    const noWaitOptions = { ...fastOptions, createWaitAttempts: 0, verify: false }
    const results = await Promise.all([
      publishEntry(racingClient, previewEntry({ platform: 'ios' }), noWaitOptions),
      publishEntry(racingClient, previewEntry({ platform: 'android', updateGroup: 'group-android' }), noWaitOptions),
    ])

    expect(createCount.count).toBe(2)
    expect(results).toEqual(['written', 'written'])
    expect([...comments.keys()]).toEqual([1])
    expect(Object.keys(parseState(comments.get(1)).entries).sort()).toEqual([
      'my-app:update:android',
      'my-app:update:ios',
    ])
  })

  it('never edits or deletes comments a person wrote, even with our markers', async () => {
    const humanMarkerBody = '<!-- eas-preview -->\nquoted by a reviewer'
    const humanLegacyBody = '<!-- continuous-deploy-fingerprint-projectId:abc -->\nquoted too'
    const { client, comments } = fakeCommentClient([
      { body: humanMarkerBody, id: 1, user: { login: 'reviewer' } },
      { body: humanLegacyBody, id: 2, user: { login: 'reviewer' } },
    ])

    expect(await publishEntry(client, previewEntry(), fastOptions)).toBe('confirmed')

    expect(comments.get(1)).toBe(humanMarkerBody)
    expect(comments.get(2)).toBe(humanLegacyBody)
    expect(comments.size).toBe(3)
  })

  it('keeps every entry and creates one comment when ten jobs write right after prepare-comment', async () => {
    const { client, comments, createCount } = fakeCommentClient()
    await ensureComment(client, () => now)
    const entries = (['my-app', 'other-app'] as const).flatMap(app => [
      previewEntry({ app, kind: 'update', platform: 'ios' }),
      previewEntry({ app, kind: 'update', platform: 'android' }),
      previewEntry({ app, buildIsNew: true, kind: 'build', platform: 'ios', status: 'building' }),
      previewEntry({ app, kind: 'build', platform: 'android', status: 'checking' }),
      previewEntry({ app, buildIsNew: false, kind: 'build', platform: 'ios-simulator', status: 'ready' }),
    ])

    // Verify waits well above the fake's per-call latency, as in CI (seconds vs. a few hundred ms),
    // and spare write attempts, so the test does not depend on machine load.
    const contendedOptions = {
      ...fastOptions,
      maxWriteAttempts: 8,
      verifyWaitJitterMilliseconds: 100,
      verifyWaitMinMilliseconds: 100,
    }
    const results = await Promise.all(entries.map(entry => publishEntry(client, entry, contendedOptions)))

    expect(results).toEqual(results.map(() => 'confirmed'))
    const markerBodies = [...comments.values()].filter(body => body.startsWith('<!-- eas-preview -->'))
    expect(markerBodies).toHaveLength(1)
    expect(createCount.count).toBe(1)
    expect(Object.keys(parseState(markerBodies[0]).entries).sort()).toEqual(
      entries.map(entry => `${entry.app}:${entry.kind}:${entry.platform}`).sort(),
    )
  })

  it('stops when a newer push already wrote the same entry', async () => {
    const newerState = mergeEntry(emptyState(), previewEntry({ runId: 300, sha: 'newer00' }))
    const { client, comments } = fakeCommentClient([{ body: renderComment(newerState, now), id: 7 }])

    const result = await publishEntry(client, previewEntry({ runId: 100, sha: 'older00' }), fastOptions)

    expect(result).toBe('superseded')
    expect(parseState(comments.get(7)).entries['my-app:update:ios']?.sha).toBe('newer00')
  })
})

describe('main', () => {
  const jobEnvironment = {
    EAS_COMMENT_APP: 'my-app',
    EAS_COMMENT_KIND: 'update',
    EAS_COMMENT_PLATFORM: 'ios',
    EAS_COMMENT_STATUS: 'success',
    GITHUB_REPOSITORY: 'org/repo',
    GITHUB_RUN_ID: '100',
    GITHUB_TOKEN: 'token',
  }

  it('does nothing outside a pull request', async () => {
    let clientCreated = false
    const result = await main({ ...jobEnvironment, PR_NUMBER: '' }, () => {
      clientCreated = true
      return fakeCommentClient().client
    })
    expect(result).toBe('skipped')
    expect(clientCreated).toBe(false)
  })

  it('does not fail when the token cannot write comments', async () => {
    const readOnlyClient: CommentClient = {
      ...fakeCommentClient().client,
      async createComment() {
        throw new GitHubPermissionError('Resource not accessible by integration')
      },
    }
    expect(await main({ ...jobEnvironment, PR_NUMBER: '12' }, () => readOnlyClient, fastOptions)).toBe('no-permission')
  })
})

describe('GitHub rate limits', () => {
  const noWait = () => Promise.resolve()

  it('tells a secondary rate limit 403 apart from a permission 403', () => {
    const nowMilliseconds = 1_000_000
    expect(
      rateLimitWaitMilliseconds(403, new Headers(), 'Resource not accessible by integration', nowMilliseconds),
    ).toBe(undefined)
    expect(
      rateLimitWaitMilliseconds(403, new Headers(), 'You have exceeded a secondary rate limit', nowMilliseconds),
    ).toBe(60_000)
    expect(rateLimitWaitMilliseconds(403, new Headers({ 'retry-after': '5' }), '', nowMilliseconds)).toBe(5_000)
    expect(
      rateLimitWaitMilliseconds(
        403,
        new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1010' }),
        '',
        nowMilliseconds,
      ),
    ).toBe(10_000)
    expect(rateLimitWaitMilliseconds(429, new Headers(), '', nowMilliseconds)).toBe(60_000)
  })

  it('backs off and retries a rate limited request', async () => {
    const responses = [
      new Response('You have exceeded a secondary rate limit', { status: 403 }),
      new Response('', { headers: { 'retry-after': '1' }, status: 429 }),
      new Response('[]', { status: 200 }),
    ]
    const waits: number[] = []
    const client = gitHubCommentClient({
      fetchImplementation: async () => responses.shift() as Response,
      pullRequestNumber: '12',
      repository: 'org/repo',
      sleep: async milliseconds => {
        waits.push(milliseconds)
      },
      token: 'token',
    })

    expect(await client.listComments()).toEqual([])
    expect(waits).toHaveLength(2)
    expect(waits[0]).toBeGreaterThanOrEqual(60_000)
  })

  it('does not resend a throttled write; the writer re-reads and re-merges instead', async () => {
    const { client, comments } = fakeCommentClient()
    await ensureComment(client, () => now)
    const throttleWaitMilliseconds = 12_345
    let throttled = false
    // Writer A's first PATCH is rate limited.
    const throttledClient: CommentClient = {
      ...client,
      async updateComment(commentId, body) {
        if (!throttled) {
          throttled = true
          throw new GitHubRateLimitError('secondary rate limit', throttleWaitMilliseconds)
        }
        await client.updateComment(commentId, body)
      },
    }
    const iosEntry = previewEntry({ platform: 'ios', updateGroup: 'group-ios' })
    const androidEntry = previewEntry({ platform: 'android', updateGroup: 'group-android' })

    const result = await publishEntry(throttledClient, iosEntry, {
      ...fastOptions,
      sleep: async milliseconds => {
        // While A waits out the rate limit, writer B writes and verifies its entry.
        if (milliseconds >= throttleWaitMilliseconds) {
          expect(await publishEntry(client, androidEntry, fastOptions)).toBe('confirmed')
          return
        }
        await fastOptions.sleep(milliseconds)
      },
    })

    expect(result).toBe('confirmed')
    const finalBody = [...comments.values()][0]
    expect(Object.keys(parseState(finalBody).entries).sort()).toEqual(['my-app:update:android', 'my-app:update:ios'])
    expect(finalBody).toContain('groupId=group-ios')
    expect(finalBody).toContain('groupId=group-android')
  })

  it('hands a throttled write back to the caller instead of retrying it', async () => {
    let calls = 0
    const client = gitHubCommentClient({
      fetchImplementation: async () => {
        calls += 1
        return new Response('You have exceeded a secondary rate limit', { status: 403 })
      },
      pullRequestNumber: '12',
      repository: 'org/repo',
      sleep: noWait,
      token: 'token',
    })
    await expect(client.updateComment(1, 'body')).rejects.toBeInstanceOf(GitHubRateLimitError)
    expect(calls).toBe(1)
  })

  it('reports a plain 403 as missing permission', async () => {
    const client = gitHubCommentClient({
      fetchImplementation: async () => new Response('Resource not accessible by integration', { status: 403 }),
      pullRequestNumber: '12',
      repository: 'org/repo',
      sleep: noWait,
      token: 'token',
    })
    await expect(client.createComment('body')).rejects.toBeInstanceOf(GitHubPermissionError)
  })
})

describe('settings', () => {
  const appsIn = (state: ReturnType<typeof emptyState>, appOrder: string[] = []) =>
    buildCommentView(state, now, appOrder).sections.map(section => section.app)

  it('orders app sections by first appearance, or by the app order first', () => {
    const state = ['zeta', 'alpha', 'mid'].reduce(
      (current, app) => mergeEntry(current, previewEntry({ app, appName: app })),
      emptyState(),
    )
    expect(appsIn(state)).toEqual(['zeta', 'alpha', 'mid'])
    expect(appsIn(state, ['mid', 'alpha'])).toEqual(['mid', 'alpha', 'zeta'])
    // The order survives a round trip through the comment.
    expect(appsIn(parseState(renderComment(state, now)))).toEqual(['zeta', 'alpha', 'mid'])
  })

  it('keeps separate comments for separate markers', async () => {
    const { client, comments } = fakeCommentClient()
    const otherSettings = { appOrder: [], marker: '<!-- other-preview -->' }
    await ensureComment(client, () => now)
    await ensureComment(client, () => now, otherSettings)
    expect(await publishEntry(client, previewEntry(), { ...fastOptions, settings: otherSettings })).toBe('confirmed')

    const bodies = [...comments.values()]
    expect(bodies).toHaveLength(2)
    const otherBody = bodies.find(body => body.startsWith('<!-- other-preview -->'))
    expect(Object.keys(parseState(otherBody, '<!-- other-preview -->').entries)).toEqual(['my-app:update:ios'])
    const defaultBody = bodies.find(body => body.startsWith('<!-- eas-preview -->'))
    expect(parseState(defaultBody).entries).toEqual({})
  })

  it('reads the marker and app order from the environment and rejects a malformed marker', () => {
    expect(settingsFromEnvironment({ EAS_COMMENT_APP_ORDER: ' b, a ,', EAS_COMMENT_PROJECT_ID: 'abc' })).toEqual({
      appOrder: ['b', 'a'],
      marker: '<!-- eas-preview -->',
      projectId: 'abc',
    })
    expect(() => settingsFromEnvironment({ EAS_COMMENT_MARKER: 'not a comment' })).toThrow('<!-- name -->')
  })

  it("lets the action's non-empty inputs win over the job's EAS_COMMENT_ variables", () => {
    const environment = withActionInputs({
      EAS_COMMENT_APP: 'from-job',
      EAS_COMMENT_IN_APP: '',
      EAS_COMMENT_IN_STATUS: 'building',
      EAS_COMMENT_STATUS: 'checking',
    })
    expect(environment.EAS_COMMENT_APP).toBe('from-job')
    expect(environment.EAS_COMMENT_STATUS).toBe('building')
  })
})
