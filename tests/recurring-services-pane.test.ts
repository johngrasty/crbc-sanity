import assert from 'node:assert/strict'
import {test} from 'node:test'
import {act, createElement} from 'react'
import {evaluate, parse} from 'groq-js'
import {noop, render} from './dom.ts'
import type {MinimalSanityClient, MinimalSanityDocument} from '../schemaTypes/media/recurringServices'

// Load Sanity UI + pane/action components after tests/dom.ts sets up jsdom cleanly.
const [{RecurringServicesView}, {shouldClearRecurringPlaceholderOnPublish}, {wrapPublishToClearPlaceholder}] =
  await Promise.all([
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

test('wrapPublishToClearPlaceholder unsets recurringPlaceholder before original publish when title changed', async () => {
  const events: string[] = []
  const fakeStore = {
    pair: {
      editOperations: () => ({
        subscribe: ({next}: {next: (ops: unknown) => void}) => {
          next({
            patch: {
              disabled: false,
              execute: (patches: unknown[]) => events.push(`patch:${JSON.stringify(patches)}`),
            },
          })
          return {unsubscribe: noop}
        },
      }),
    },
  }
  const baseAction = () => ({
    label: 'Publish',
    onHandle: () => events.push('publish'),
  })
  const Wrapped = wrapPublishToClearPlaceholder(baseAction as never, (() => fakeStore) as never)
  assert.equal(Wrapped.action, 'publish')

  let latestAction: {onHandle?: () => void} | null = null
  function Harness({draft}: {draft: Record<string, unknown>}) {
    latestAction = Wrapped({
      id: 'mi_1',
      type: 'mediaItem',
      draft,
      published: null,
    } as never)
    return null
  }

  // Publishing while title is still the placeholder must NOT unset recurringPlaceholder.
  const view = await render(
    createElement(Harness, {
      draft: {
        _id: 'drafts.mi_1',
        _type: 'mediaItem',
        title: 'Sunday Morning Service - Dec 13, 2026',
        recurringPlaceholder: {
          title: 'Sunday Morning Service - Dec 13, 2026',
          originalSlug: 'sunday-morning-2026-12-13',
          syncedSlug: 'sunday-morning-2026-12-13',
          managedPolicy: 'manual',
        },
      },
    }),
  )
  await flush()
  ;(latestAction as {onHandle?: () => void} | null)?.onHandle?.()
  assert.deepEqual(events, ['publish'])

  // Publishing with a real title unsets recurringPlaceholder BEFORE original publish runs.
  events.length = 0
  await view.rerender(
    createElement(Harness, {
      draft: {
        _id: 'drafts.mi_1',
        _type: 'mediaItem',
        title: 'Why Bethlehem',
        recurringPlaceholder: {
          title: 'Sunday Morning Service - Dec 13, 2026',
          originalSlug: 'sunday-morning-2026-12-13',
          syncedSlug: 'why-bethlehem',
          managedPolicy: 'auto',
        },
      },
    }),
  )
  await flush()
  ;(latestAction as {onHandle?: () => void} | null)?.onHandle?.()
  assert.deepEqual(events, ['patch:[{"unset":["recurringPlaceholder"]}]', 'publish'])

  await view.unmount()
})
