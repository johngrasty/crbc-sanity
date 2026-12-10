import assert from 'node:assert/strict'
import {test} from 'node:test'
import {act, createElement} from 'react'
import {evaluate, parse} from 'groq-js'
import {noop, render} from './dom.ts'
import type {MinimalSanityClient, MinimalSanityDocument} from '../schemaTypes/media/recurringServices'

// Load Sanity UI + pane/action components after tests/dom.ts sets up jsdom cleanly.
const [
  {RecurringServicesView, perspectiveForDocumentId},
  {shouldClearRecurringPlaceholderOnPublish},
  {wrapPublishToClearPlaceholder},
] = await Promise.all([
  import('../structure/RecurringServicesPane'),
  import('../schemaTypes/media/recurringPlaceholder'),
  import('../structure/documentActions'),
])

function makeClient(
  initial: MinimalSanityDocument[],
  options: {failOnNextFetch?: () => boolean} = {},
): MinimalSanityClient {
  const docs = new Map(initial.map((doc) => [doc._id, structuredClone(doc)]))
  const build = (perspective: 'raw' | 'published' = 'raw'): MinimalSanityClient => ({
    withConfig(cfg) {
      return build(cfg.perspective === 'published' ? 'published' : 'raw')
    },
    async fetch<R = unknown>(query: string, params?: Record<string, unknown>): Promise<R> {
      if (options.failOnNextFetch?.()) throw new Error('Simulated Sanity read failure')
      const dataset = [...docs.values()].filter((doc) =>
        perspective === 'published' ? !doc._id.startsWith('drafts.') : true,
      )
      const result = await evaluate(parse(query), {dataset, params})
      return (await result.get()) as R
    },
    transaction() {
      const ops: MinimalSanityDocument[] = []
      const tx = {
        createIfNotExists(doc: MinimalSanityDocument) {
          ops.push(structuredClone(doc))
          return tx
        },
        async commit() {
          for (const doc of ops) {
            if (!docs.has(doc._id)) docs.set(doc._id, doc)
          }
          return {}
        },
      }
      return tx
    },
  })
  return build('raw')
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

test('RecurringServicesView distinguishes draft-only coverage, warns when default series is missing, keeps custom configured horizon, and disables Generate after a failed horizon switch', async () => {
  let shouldFail = false
  const nowMs = Date.parse('2026-12-10T17:00:00Z')
  const client = makeClient(
    [
      {
        _id: 'mediaSettings',
        _type: 'mediaSettings',
        recurringServices: {
          enabled: true,
          weeksAhead: 6,
          sunday: {enabled: true},
          wednesday: {enabled: true},
        },
      },
      {
        _id: 'drafts.ev_01K6Z8Y4N3QJ5W2X7R9T0V1B2C',
        _type: 'serviceEvent',
        eventId: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B2C',
        scheduledStart: {
          local: '2026-12-13T09:00',
          timeZone: 'America/New_York',
          offset: '-05:00',
          utc: '2026-12-13T14:00:00Z',
        },
        cancelled: false,
      },
    ],
    {failOnNextFetch: () => shouldFail},
  )

  const opened: string[] = []
  const toasts: unknown[] = []
  const view = await render(
    createElement(RecurringServicesView, {
      client,
      now: () => nowMs,
      onOpenEvent: (id) => opened.push(id),
      onToast: (t) => toasts.push(t),
    }),
  )
  await flush()

  const text = view.document.body.textContent ?? ''
  // Draft-only event is labeled clearly as a draft, not Scheduled.
  assert.match(text, /Draft · publish to schedule/)
  // Clicking Open event carries the exact document ID (preserving draft/published/version perspective).
  const openBtn = [...view.document.body.querySelectorAll('button')].find((btn) =>
    /Open event/.test(btn.textContent ?? ''),
  ) as HTMLButtonElement | undefined
  assert.ok(openBtn)
  await act(async () => {
    openBtn.click()
  })
  assert.deepEqual(opened, ['drafts.ev_01K6Z8Y4N3QJ5W2X7R9T0V1B2C'])
  assert.equal(perspectiveForDocumentId('ev_01K6Z8Y4N3QJ5W2X7R9T0V1B2C'), 'published')
  assert.equal(perspectiveForDocumentId('drafts.ev_01K6Z8Y4N3QJ5W2X7R9T0V1B2C'), 'drafts')
  assert.equal(
    perspectiveForDocumentId('versions.rChristmas.ev_01K6Z8Y4N3QJ5W2X7R9T0V1B2C'),
    'rChristmas',
  )
  // Wednesday without default series qualifies Auto-publish and shows a caution note.
  assert.match(text, /Auto-publish \(needs default series\)/)
  assert.match(text, /Add at least one default series in Media settings/)

  // Custom configured horizon (6 weeks) is listed alongside presets 4, 8, 12.
  const select = view.document.body.querySelector(
    'select[aria-label="Weeks ahead"]',
  ) as HTMLSelectElement
  assert.ok(select)
  const optionValues = () => [...select.options].map((opt) => opt.value)
  assert.deepEqual(optionValues(), ['4', '6', '8', '12'])
  assert.equal(select.value, '6')

  // Switching to 8 keeps the configured 6-week option in the dropdown.
  await act(async () => {
    select.value = '8'
    select.dispatchEvent(new window.Event('change', {bubbles: true}))
  })
  await flush()
  assert.equal(select.value, '8')
  assert.deepEqual(optionValues(), ['4', '6', '8', '12'])

  // Switching to 12 while the read fails disables Generate so the stale 8-week plan is never actionable.
  shouldFail = true
  await act(async () => {
    select.value = '12'
    select.dispatchEvent(new window.Event('change', {bubbles: true}))
  })
  await flush()

  assert.match(view.document.body.textContent ?? '', /Simulated Sanity read failure/)
  const buttons = [...view.document.body.querySelectorAll('button')]
  const generateBtn = buttons.find((btn) =>
    /Generate|All scheduled|Refresh to check|Checking/.test(btn.textContent ?? ''),
  ) as HTMLButtonElement | undefined
  assert.ok(generateBtn)
  assert.equal(generateBtn.disabled, true)
  assert.match(generateBtn.textContent ?? '', /Refresh to check/)

  await view.unmount()
})

test('shouldClearRecurringPlaceholderOnPublish clears only for a non-empty real title', () => {
  const placeholder = {
    title: 'Sunday Morning Service - Dec 13, 2026',
    originalSlug: 'sunday-morning-2026-12-13',
    syncedSlug: 'sunday-morning-2026-12-13',
    managedPolicy: 'manual',
  }
  assert.equal(
    shouldClearRecurringPlaceholderOnPublish({
      _id: 'drafts.mi_1',
      _type: 'mediaItem',
      title: 'Sunday Morning Service - Dec 13, 2026',
      recurringPlaceholder: placeholder,
    }),
    false,
  )
  assert.equal(
    shouldClearRecurringPlaceholderOnPublish({
      _id: 'drafts.mi_1',
      _type: 'mediaItem',
      title: '   ',
      recurringPlaceholder: placeholder,
    }),
    false,
  )
  assert.equal(
    shouldClearRecurringPlaceholderOnPublish({
      _id: 'drafts.mi_1',
      _type: 'mediaItem',
      title: 'Why Bethlehem',
      recurringPlaceholder: placeholder,
    }),
    true,
  )
})

test('wrapPublishToClearPlaceholder validates first and removes recurringPlaceholder atomically with publish', async () => {
  const events: string[] = []
  const toasts: Array<{status: string; title: string}> = []
  let currentDraft: Record<string, unknown> | null = null
  const currentPublished: Record<string, unknown> = {_id: 'mi_1', _rev: 'pub_rev_1'}
  let validationMarkers: Array<{level: string; message: string}> = []
  let actionError: Error | null = null

  const fakeClient = {
    withConfig: () => fakeClient,
    fetch: async () => true,
    action: async (actions: unknown[]) => {
      events.push(`action:${JSON.stringify(actions)}`)
      if (actionError) throw actionError
      return {transactionId: 'tx_1'}
    },
  }
  const ofOnce = <T,>(value: T) => ({
    subscribe: ({next}: {next: (v: T) => void}) => {
      next(value)
      return {unsubscribe: noop}
    },
  })
  const fakeStore = {
    pair: {
      editOperations: () =>
        ofOnce({
          commit: {disabled: false, execute: () => events.push('commit')},
        }),
      consistencyStatus: () => ofOnce(true),
      editState: () => ofOnce({ready: true, draft: currentDraft, published: currentPublished}),
    },
  }
  const baseAction = () => ({
    label: 'Publish',
    onHandle: () => events.push('original-publish'),
  })
  const Wrapped = wrapPublishToClearPlaceholder(baseAction as never, {
    useClientHook: (() => fakeClient) as never,
    useDocumentStoreHook: (() => fakeStore) as never,
    useWorkspaceHook: (() => ({})) as never,
    useToastHook: (() => ({
      push: (t: {status: string; title: string}) => toasts.push(t),
    })) as never,
    validate: (async () => validationMarkers) as never,
  })
  assert.equal(Wrapped.action, 'publish')

  let latestAction: {onHandle?: () => void | Promise<void>} | null = null
  function Harness({draft}: {draft: Record<string, unknown>}) {
    currentDraft = draft
    latestAction = Wrapped({
      id: 'mi_1',
      type: 'mediaItem',
      draft,
      published: currentPublished,
      onComplete: () => events.push('complete'),
    } as never)
    return null
  }

  // 1. Publishing while title is still the placeholder delegates to original publish untouched.
  const placeholderDraft = {
    _id: 'drafts.mi_1',
    _rev: 'draft_rev_1',
    _type: 'mediaItem',
    title: 'Sunday Morning Service - Dec 13, 2026',
    recurringPlaceholder: {
      title: 'Sunday Morning Service - Dec 13, 2026',
      originalSlug: 'sunday-morning-2026-12-13',
      syncedSlug: 'sunday-morning-2026-12-13',
      managedPolicy: 'manual',
    },
  }
  const view = await render(createElement(Harness, {draft: placeholderDraft}))
  await flush()
  await act(async () => {
    await latestAction?.onHandle?.()
  })
  assert.deepEqual(events, ['original-publish'])

  // 2. When validation reports an error, Publish refuses without mutating the draft at all.
  const realTitleDraft = {
    _id: 'drafts.mi_1',
    _rev: 'draft_rev_2',
    _type: 'mediaItem',
    title: 'Why Bethlehem',
    recurringPlaceholder: {
      title: 'Sunday Morning Service - Dec 13, 2026',
      originalSlug: 'sunday-morning-2026-12-13',
      syncedSlug: 'why-bethlehem',
      managedPolicy: 'auto',
    },
  }
  events.length = 0
  toasts.length = 0
  validationMarkers = [{level: 'error', message: 'Missing series'}]
  await view.rerender(createElement(Harness, {draft: realTitleDraft}))
  await flush()
  await act(async () => {
    await latestAction?.onHandle?.()
  })
  assert.deepEqual(events, ['commit'])
  assert.equal(toasts[0]?.status, 'error')
  assert.equal(toasts[0]?.title, 'Validation issues')

  // 3. When validation passes, edit (unset recurringPlaceholder) and publish execute in ONE atomic action.
  events.length = 0
  toasts.length = 0
  validationMarkers = []
  await act(async () => {
    await latestAction?.onHandle?.()
  })
  assert.equal(events[0], 'commit')
  assert.equal(events[2], 'complete')
  const sentActions = JSON.parse(events[1].replace(/^action:/, '')) as Array<Record<string, unknown>>
  assert.deepEqual(sentActions, [
    {
      actionType: 'sanity.action.document.edit',
      draftId: 'drafts.mi_1',
      publishedId: 'mi_1',
      patch: {ifRevisionID: 'draft_rev_2', unset: ['recurringPlaceholder']},
    },
    {
      actionType: 'sanity.action.document.publish',
      draftId: 'drafts.mi_1',
      publishedId: 'mi_1',
      ifPublishedRevisionId: 'pub_rev_1',
    },
  ])

  // 4. If Content Lake rejects the atomic action, an error toast surfaces and onComplete is not called.
  events.length = 0
  toasts.length = 0
  actionError = new Error('Referenced document must be published')
  await act(async () => {
    await latestAction?.onHandle?.()
  })
  assert.equal(events.includes('complete'), false)
  assert.equal(toasts[0]?.status, 'error')
  assert.equal(toasts[0]?.title, 'Could not publish')

  await view.unmount()
})
