import assert from 'node:assert/strict'
import {test} from 'node:test'
import {evaluate, parse} from 'groq-js'
import {LABEL_MAX_LENGTH, SLUG_MAX_LENGTH} from '../schemaTypes/media/limits.ts'
import {
  deterministicEditorialId,
  generateRecurringServices,
  normalizeRecurringConfig,
  planRecurringServices,
  renderSlotTitle,
  upcomingSlotOccurrences,
  type MinimalSanityClient,
} from '../schemaTypes/media/recurringServices.ts'
import {createHarness, type Marker, type TestDocument} from './harness.ts'

const CONTENT_ID = /^mi_[0-9A-HJKMNP-TV-Z]{26}$/
const EVENT_ID = /^ev_[0-9A-HJKMNP-TV-Z]{26}$/

const errors = (markers: Marker[]) => markers.filter((marker) => marker.level === 'error')
const errorsAt = (markers: Marker[], path: string) =>
  markers.filter((marker) => marker.level === 'error' && marker.path === path)
const slug = (current: string) => ({_type: 'slug', current})
const history = (doc: TestDocument | undefined) =>
  ((doc?.slugHistory ?? []) as {current: string}[]).map(({current}) => current)

// Minimal in-memory SanityClient backed by groq-js so planRecurringServices and
// generateRecurringServices execute their real GROQ queries and transactions offline.
function makeMemoryClient(initial: TestDocument[]) {
  const docs = new Map<string, TestDocument>(
    initial.map((doc) => [doc._id, structuredClone(doc)]),
  )

  const makeClient = (perspective: 'raw' | 'published' = 'raw'): MinimalSanityClient => ({
    withConfig(cfg) {
      return makeClient(cfg.perspective === 'published' ? 'published' : 'raw')
    },
    async fetch<R = unknown>(query: string, params?: Record<string, unknown>): Promise<R> {
      const dataset = [...docs.values()].filter((doc) =>
        perspective === 'published'
          ? !doc._id.startsWith('drafts.') && !doc._id.startsWith('versions.')
          : true,
      )
      const result = await evaluate(parse(query), {dataset, params})
      return (await result.get()) as R
    },
    transaction() {
      const ops: Array<{type: 'createIfNotExists'; doc: TestDocument}> = []
      const tx = {
        createIfNotExists(doc: TestDocument) {
          ops.push({type: 'createIfNotExists', doc: structuredClone(doc)})
          return tx
        },
        async commit() {
          for (const op of ops) {
            if (!docs.has(op.doc._id)) docs.set(op.doc._id, op.doc)
          }
          return {}
        },
      }
      return tx
    },
  })

  return {
    client: makeClient('raw'),
    docs,
    all: () => [...docs.values()].map((d) => structuredClone(d)),
  }
}

test('editing a generated Sunday placeholder title flips publicationPolicy to auto once and syncs the slug cleanly', async () => {
  const placeholderTitle = 'Sunday Morning Service - Dec 13, 2026'
  const placeholderSlug = 'sunday-morning-2026-12-13'
  const published: TestDocument = {
    _id: 'mi_01K6Z8Y4N3QJ5W2X7R9T0V1B2C',
    _type: 'mediaItem',
    contentId: 'mi_01K6Z8Y4N3QJ5W2X7R9T0V1B2C',
    kind: 'service',
    title: placeholderTitle,
    slug: slug(placeholderSlug),
    serviceDate: '2026-12-13',
    serviceTimezone: 'America/New_York',
    publicationPolicy: 'manual',
    recurringPlaceholder: {
      title: placeholderTitle,
      originalSlug: placeholderSlug,
      syncedSlug: placeholderSlug,
      managedPolicy: 'manual',
    },
  }

  const studio = createHarness({documents: [published]})

  // Opening without editing leaves it published and manual.
  const opened = await studio.open(published._id)
  assert.equal(opened._id, published._id)
  assert.equal(opened.publicationPolicy, 'manual')

  // First keystroke / title edit flips manual -> auto, updates slug, and preserves old slug in slugHistory.
  const firstEdit = await studio.edit(published._id, {set: {title: 'Why'}})
  assert.equal(firstEdit.publicationPolicy, 'auto')
  assert.deepEqual(firstEdit.slug, slug('why'))
  assert.deepEqual(history(firstEdit), [placeholderSlug])
  assert.deepEqual(errors(await studio.validate(firstEdit._id)), [])

  // Further title typing keeps slug synced cleanly.
  const fullTitle = await studio.edit(published._id, {set: {title: 'Why Bethlehem?'}})
  assert.equal(fullTitle.publicationPolicy, 'auto')
  assert.deepEqual(fullTitle.slug, slug('why-bethlehem'))
  assert.deepEqual(history(fullTitle), [placeholderSlug])
  assert.deepEqual(errors(await studio.validate(fullTitle._id)), [])

  // Deliberately flipping publicationPolicy back to manual sticks across further title edits.
  const forcedManual = await studio.edit(published._id, {set: {publicationPolicy: 'manual'}})
  assert.equal(forcedManual.publicationPolicy, 'manual')
  const editedAgain = await studio.edit(published._id, {set: {title: 'Why Bethlehem Today?'}})
  assert.equal(editedAgain.publicationPolicy, 'manual')
  assert.deepEqual(editedAgain.slug, slug('why-bethlehem-today'))

  // Manually customizing the slug stops automatic slug syncing.
  const customSlug = await studio.edit(published._id, {set: {slug: slug('bethlehem-2026')}})
  assert.deepEqual(customSlug.slug, slug('bethlehem-2026'))
  const afterCustom = await studio.edit(published._id, {set: {title: 'Another Title'}})
  assert.deepEqual(afterCustom.slug, slug('bethlehem-2026'))

  // Publishing with a real title clears recurringPlaceholder immediately on the published doc.
  const publishedReal = await studio.publish(published._id)
  assert.equal(publishedReal.recurringPlaceholder, undefined)
  assert.equal(publishedReal.publicationPolicy, 'manual')
  assert.deepEqual(publishedReal.slug, slug('bethlehem-2026'))

  const postPublish = await studio.edit(published._id, {set: {title: 'Post Publish Edit'}})
  assert.equal(postPublish.recurringPlaceholder, undefined)
  assert.equal(postPublish.publicationPolicy, 'manual')
  assert.deepEqual(postPublish.slug, slug('bethlehem-2026'))
})

test('restoring a generated Sunday placeholder title reverts managed policy and slug while keeping deliberate overrides', async () => {
  const placeholderTitle = 'Sunday Morning Service - Dec 13, 2026'
  const placeholderSlug = 'sunday-morning-2026-12-13'
  const baseDoc: TestDocument = {
    _id: 'mi_01K6Z8Y4N3QJ5W2X7R9T0V1B2C',
    _type: 'mediaItem',
    contentId: 'mi_01K6Z8Y4N3QJ5W2X7R9T0V1B2C',
    kind: 'service',
    title: placeholderTitle,
    slug: slug(placeholderSlug),
    serviceDate: '2026-12-13',
    serviceTimezone: 'America/New_York',
    publicationPolicy: 'manual',
    recurringPlaceholder: {
      title: placeholderTitle,
      originalSlug: placeholderSlug,
      syncedSlug: placeholderSlug,
      managedPolicy: 'manual',
    },
  }

  // Case 1: Edit title -> restore exact placeholder title -> policy reverts to manual, slug reverts cleanly.
  const studio = createHarness({documents: [baseDoc]})
  const edited = await studio.edit(baseDoc._id, {set: {title: 'Why Bethlehem'}})
  assert.equal(edited.publicationPolicy, 'auto')
  assert.deepEqual(edited.slug, slug('why-bethlehem'))

  const restored = await studio.edit(baseDoc._id, {set: {title: placeholderTitle}})
  assert.equal(restored.publicationPolicy, 'manual')
  assert.deepEqual(restored.slug, slug(placeholderSlug))
  assert.deepEqual(history(restored), [])

  // Publishing with the restored placeholder title keeps manual policy and keeps placeholder tracking.
  const republishedPlaceholder = await studio.publish(baseDoc._id)
  assert.equal(republishedPlaceholder.publicationPolicy, 'manual')
  assert.deepEqual(republishedPlaceholder.slug, slug(placeholderSlug))
  assert.ok(republishedPlaceholder.recurringPlaceholder)

  // Case 2: Deliberately setting publicationPolicy = 'auto' or customizing slug survives restoring the placeholder title.
  const studioOverride = createHarness({documents: [structuredClone(baseDoc)]})
  await studioOverride.edit(baseDoc._id, {set: {publicationPolicy: 'auto'}})
  await studioOverride.edit(baseDoc._id, {set: {title: 'Why Bethlehem'}})
  await studioOverride.edit(baseDoc._id, {set: {slug: slug('custom-christmas')}})
  const restoredWithOverrides = await studioOverride.edit(baseDoc._id, {
    set: {title: placeholderTitle},
  })
  assert.equal(restoredWithOverrides.publicationPolicy, 'auto')
  assert.deepEqual(restoredWithOverrides.slug, slug('custom-christmas'))

  // Case 3: Legacy marker shape ({title, syncedSlug, policyFlipped: false}) still auto-flips and restores cleanly.
  const legacyDoc: TestDocument = {
    ...structuredClone(baseDoc),
    recurringPlaceholder: {
      title: placeholderTitle,
      syncedSlug: placeholderSlug,
      policyFlipped: false,
    },
  }
  const studioLegacy = createHarness({documents: [legacyDoc]})
  const legacyEdited = await studioLegacy.edit(legacyDoc._id, {set: {title: 'Why Bethlehem'}})
  assert.equal(legacyEdited.publicationPolicy, 'auto')
  assert.deepEqual(legacyEdited.slug, slug('why-bethlehem'))
  const legacyRestored = await studioLegacy.edit(legacyDoc._id, {set: {title: placeholderTitle}})
  assert.equal(legacyRestored.publicationPolicy, 'manual')
  assert.deepEqual(legacyRestored.slug, slug(placeholderSlug))
})

test('a reserved title like "Series" never overwrites a placeholder slug with the reserved /media/series slug', async () => {
  const placeholderTitle = 'Sunday Morning Service - Dec 13, 2026'
  const placeholderSlug = 'sunday-morning-2026-12-13'
  const doc: TestDocument = {
    _id: 'mi_01K6Z8Y4N3QJ5W2X7R9T0V1B2C',
    _type: 'mediaItem',
    contentId: 'mi_01K6Z8Y4N3QJ5W2X7R9T0V1B2C',
    kind: 'service',
    title: placeholderTitle,
    slug: slug(placeholderSlug),
    serviceDate: '2026-12-13',
    serviceTimezone: 'America/New_York',
    publicationPolicy: 'manual',
    recurringPlaceholder: {
      title: placeholderTitle,
      originalSlug: placeholderSlug,
      syncedSlug: placeholderSlug,
      managedPolicy: 'manual',
    },
  }
  const studio = createHarness({documents: [doc]})
  const edited = await studio.edit(doc._id, {set: {title: 'Series'}})
  assert.equal(edited.publicationPolicy, 'auto')
  assert.deepEqual(edited.slug, slug(placeholderSlug))
  assert.deepEqual(errors(await studio.validate(edited._id)), [])
})

test('duplicating a generated Sunday placeholder drops recurringPlaceholder', async () => {
  const doc: TestDocument = {
    _id: 'mi_01K6Z8Y4N3QJ5W2X7R9T0V1B2C',
    _type: 'mediaItem',
    contentId: 'mi_01K6Z8Y4N3QJ5W2X7R9T0V1B2C',
    kind: 'service',
    title: 'Sunday Morning Service - Dec 13, 2026',
    slug: slug('sunday-morning-2026-12-13'),
    serviceDate: '2026-12-13',
    serviceTimezone: 'America/New_York',
    publicationPolicy: 'manual',
    recurringPlaceholder: {
      title: 'Sunday Morning Service - Dec 13, 2026',
      originalSlug: 'sunday-morning-2026-12-13',
      syncedSlug: 'sunday-morning-2026-12-13',
      managedPolicy: 'manual',
    },
  }
  const studio = createHarness({documents: [doc]})
  const copy = await studio.duplicate(doc._id)
  assert.equal(copy.recurringPlaceholder, undefined)
})

test('mediaSettings validates recurringServices weeksAhead and titlePattern placeholders', async () => {
  const studio = createHarness()
  const base = {
    _id: 'drafts.mediaSettings',
    _type: 'mediaSettings',
    socialTitleTemplate: '{title}, {series}',
  }

  const valid = await studio.validate({
    ...base,
    recurringServices: {
      enabled: true,
      weeksAhead: 4,
      sunday: {enabled: true, titlePattern: 'Sunday Morning Service - {date}'},
      wednesday: {enabled: true, titlePattern: 'Wednesday Bible Study'},
    },
  })
  assert.deepEqual(errors(valid), [])

  const badWeeks = await studio.validate({
    ...base,
    recurringServices: {weeksAhead: 20},
  })
  assert.equal(errorsAt(badWeeks, 'recurringServices.weeksAhead').length, 1)

  const badPlaceholder = await studio.validate({
    ...base,
    recurringServices: {sunday: {titlePattern: 'Sunday {speaker}'}},
  })
  assert.equal(errorsAt(badPlaceholder, 'recurringServices.sunday.titlePattern').length, 1)

  const strayBrace = await studio.validate({
    ...base,
    recurringServices: {wednesday: {titlePattern: 'Wednesday { Bible Study'}},
  })
  assert.equal(errorsAt(strayBrace, 'recurringServices.wednesday.titlePattern').length, 1)
})

test('upcomingSlotOccurrences handles DST transitions and deterministicEditorialId yields valid ULIDs', async () => {
  // March 2, 2026 (before spring-forward on March 8, 2026) -> 2 weeks spans EST (-05:00) and EDT (-04:00).
  const slots = upcomingSlotOccurrences(Date.parse('2026-03-02T15:00:00Z'), 2)
  assert.deepEqual(
    slots.map((s) => [s.slot, s.date, s.scheduledStart.offset, s.scheduledStart.utc]),
    [
      ['wednesday-night', '2026-03-04', '-05:00', '2026-03-04T23:30:00Z'],
      ['sunday-morning', '2026-03-08', '-04:00', '2026-03-08T13:00:00Z'],
      ['wednesday-night', '2026-03-11', '-04:00', '2026-03-11T22:30:00Z'],
      ['sunday-morning', '2026-03-15', '-04:00', '2026-03-15T13:00:00Z'],
    ],
  )

  const id1 = await deterministicEditorialId('content', 'sunday-morning', '2026-03-08', slots[1].startMs)
  const id2 = await deterministicEditorialId('content', 'sunday-morning', '2026-03-08', slots[1].startMs)
  const evId = await deterministicEditorialId('event', 'sunday-morning', '2026-03-08', slots[1].startMs)
  assert.equal(id1, id2)
  assert.match(id1, CONTENT_ID)
  assert.match(evId, EVENT_ID)
  // Golden IDs must match new-crbc-website's weekly Vercel Cron bit-for-bit.
  const sunMs = Date.parse('2026-12-13T14:00:00Z')
  const wedMs = Date.parse('2026-12-16T23:30:00Z')
  assert.equal(
    await deterministicEditorialId('content', 'sunday-morning', '2026-12-13', sunMs),
    'mi_01M9QV82R0AFXH712MG412XJV3',
  )
  assert.equal(
    await deterministicEditorialId('event', 'sunday-morning', '2026-12-13', sunMs),
    'ev_01M9QV82R0PSQC9AKM85411S8B',
  )
  assert.equal(
    await deterministicEditorialId('content', 'wednesday-night', '2026-12-16', wedMs),
    'mi_01MA0K1Y6084C7WWRMJF25SZF7',
  )
  assert.equal(
    await deterministicEditorialId('event', 'wednesday-night', '2026-12-16', wedMs),
    'ev_01MA0K1Y60Z9A4VB9B9M5DCXK8',
  )
  assert.equal(renderSlotTitle('Sunday Morning Service - {date}', '2026-12-13'), 'Sunday Morning Service - Dec 13, 2026')
  assert.equal(normalizeRecurringConfig(null).weeksAhead, 4)
})

test('generateRecurringServices creates valid pairs, skips covered/moved/draft/cancelled slots, and is idempotent', async () => {
  const seriesWed: TestDocument = {
    _id: 'se_4VHZN6N7XP4TR9V6H0NWCD0ED0',
    _type: 'series',
    seriesId: 'se_4VHZN6N7XP4TR9V6H0NWCD0ED0',
    title: 'Wednesday Night Services',
    slug: slug('wednesday-night-services'),
  }
  const seriesSermons: TestDocument = {
    _id: 'se_3CC6J1MYABTMTSC3MTGPVH3MH6',
    _type: 'series',
    seriesId: 'se_3CC6J1MYABTMTSC3MTGPVH3MH6',
    title: 'Sermons',
    slug: slug('sermons'),
  }
  const speakerJohn: TestDocument = {
    _id: 'sp_2967F3HT5BAVX8NHHA6V7Q0RQ0',
    _type: 'speaker',
    speakerId: 'sp_2967F3HT5BAVX8NHHA6V7Q0RQ0',
    name: 'Senior Pastor John Swanger III',
  }
  const mediaSettings: TestDocument = {
    _id: 'mediaSettings',
    _type: 'mediaSettings',
    socialTitleTemplate: '{title}, {series}',
    recurringServices: {
      enabled: true,
      weeksAhead: 2,
      sunday: {
        enabled: true,
        titlePattern: 'Sunday Morning Service - {date}',
        defaultSeries: [{_type: 'reference', _key: 's1', _ref: seriesSermons._id}],
        defaultSpeakers: [{_type: 'reference', _key: 'p1', _ref: speakerJohn._id}],
      },
      wednesday: {
        enabled: true,
        titlePattern: 'Wednesday Bible Study',
        defaultSeries: [
          {_type: 'reference', _key: 'w1', _ref: seriesWed._id},
          {_type: 'reference', _key: 'w2', _ref: seriesSermons._id},
        ],
        defaultSpeakers: [{_type: 'reference', _key: 'p1', _ref: speakerJohn._id}],
      },
    },
  }
  // An existing cancelled Wednesday event (e.g. holiday) must NEVER be resurrected.
  const cancelledWed: TestDocument = {
    _id: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B2C',
    _type: 'serviceEvent',
    eventId: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B2C',
    scheduledStart: {
      local: '2026-12-23T18:30',
      timeZone: 'America/New_York',
      offset: '-05:00',
      utc: '2026-12-23T23:30:00Z',
    },
    cancelled: true,
    expectedDurationMinutes: 50,
    resourceId: 'lr_main',
  }
  // A draft Sunday moved to 10:30 AM (within +-4h of 9:00 AM) must count as covering Dec 20.
  const movedDraftSun: TestDocument = {
    _id: 'drafts.ev_01K6Z9A7H2MXW4Q8C5R3T6V0BD',
    _type: 'serviceEvent',
    eventId: 'ev_01K6Z9A7H2MXW4Q8C5R3T6V0BD',
    scheduledStart: {
      local: '2026-12-20T10:30',
      timeZone: 'America/New_York',
      offset: '-05:00',
      utc: '2026-12-20T15:30:00Z',
    },
    cancelled: false,
    expectedDurationMinutes: 80,
    resourceId: 'lr_main',
  }
  // An existing item already holding wednesday-bible-study-2026-12-16 forces a unique -2 slug.
  const takenSlugItem: TestDocument = {
    _id: 'mi_01K6Z9A7H2MXW4Q8C5R3T6V099',
    _type: 'mediaItem',
    contentId: 'mi_01K6Z9A7H2MXW4Q8C5R3T6V099',
    kind: 'service',
    title: 'Old Item',
    slug: slug('wednesday-bible-study-2026-12-16'),
    serviceDate: '2026-12-16',
    serviceTimezone: 'America/New_York',
    publicationPolicy: 'manual',
  }

  const now = Date.parse('2026-12-10T17:00:00Z')
  const mem = makeMemoryClient([
    seriesWed,
    seriesSermons,
    speakerJohn,
    mediaSettings,
    cancelledWed,
    movedDraftSun,
    takenSlugItem,
  ])

  const planOnly = await planRecurringServices(mem.client, {now})
  assert.deepEqual(
    planOnly.plan.map((p) => [p.occurrence.slot, p.occurrence.date, p.status, p.hasDefaultSeries]),
    [
      ['sunday-morning', '2026-12-13', 'missing', true],
      ['wednesday-night', '2026-12-16', 'missing', true],
      ['sunday-morning', '2026-12-20', 'draft', true],
      ['wednesday-night', '2026-12-23', 'cancelled', true],
    ],
  )

  const run1 = await generateRecurringServices(mem.client, {now})
  assert.equal(run1.created.length, 2)
  assert.deepEqual(
    run1.created.map((c) => [c.slot, c.date, c.publicationPolicy, c.slug]),
    [
      ['sunday-morning', '2026-12-13', 'manual', 'sunday-morning-2026-12-13'],
      ['wednesday-night', '2026-12-16', 'auto', 'wednesday-bible-study-2026-12-16-2'],
    ],
  )

  // Every created document passes full Sanity Studio schema validation with zero errors or warnings.
  const studio = createHarness({documents: mem.all()})
  for (const pair of run1.created) {
    assert.deepEqual(await studio.validate(pair.contentId), [], `mediaItem ${pair.contentId}`)
    assert.deepEqual(await studio.validate(pair.eventId), [], `serviceEvent ${pair.eventId}`)
  }

  // Second run is 100% idempotent (creates nothing).
  const run2 = await generateRecurringServices(mem.client, {now})
  assert.equal(run2.created.length, 0)

  // Moving a generated event outside the +-4h window (e.g. Sunday 9:00 AM -> 5:00 PM) still
  // counts as covering that slot by its deterministic eventId and never creates a duplicate.
  const sundayPair = run1.created[0]
  const movedDoc = mem.docs.get(sundayPair.eventId)!
  movedDoc.scheduledStart = {
    local: '2026-12-13T17:00',
    timeZone: 'America/New_York',
    offset: '-05:00',
    utc: '2026-12-13T22:00:00Z',
  }
  const afterMove = await generateRecurringServices(mem.client, {now})
  assert.equal(afterMove.created.length, 0)
  assert.equal(afterMove.plan[0].status, 'covered')
  assert.equal(afterMove.plan[0].existing?._id, sundayPair.eventId)
})

test('planRecurringServices matches events at the exact +-4h inclusive boundary without milliseconds', async () => {
  const boundaryLowerSun: TestDocument = {
    _id: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B01',
    _type: 'serviceEvent',
    eventId: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B01',
    // Exactly 4h before Sun Dec 13, 2026 09:00 EST (14:00Z) -> 10:00:00Z (no .000).
    scheduledStart: {
      local: '2026-12-13T05:00',
      timeZone: 'America/New_York',
      offset: '-05:00',
      utc: '2026-12-13T10:00:00Z',
    },
    cancelled: false,
  }
  const boundaryUpperWed: TestDocument = {
    _id: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B02',
    _type: 'serviceEvent',
    eventId: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B02',
    // Exactly 4h after Wed Dec 16, 2026 18:30 EST (23:30Z) -> Dec 17 03:30:00Z (no .000).
    scheduledStart: {
      local: '2026-12-16T22:30',
      timeZone: 'America/New_York',
      offset: '-05:00',
      utc: '2026-12-17T03:30:00Z',
    },
    cancelled: true,
  }
  const mem = makeMemoryClient([
    {
      _id: 'mediaSettings',
      _type: 'mediaSettings',
      socialTitleTemplate: '{title}, {series}',
      recurringServices: {enabled: true, weeksAhead: 1},
    },
    boundaryLowerSun,
    boundaryUpperWed,
  ])
  const now = Date.parse('2026-12-10T17:00:00Z')
  const planned = await planRecurringServices(mem.client, {now})
  assert.deepEqual(
    planned.plan.map((p) => [p.occurrence.slot, p.occurrence.date, p.status]),
    [
      ['sunday-morning', '2026-12-13', 'covered'],
      ['wednesday-night', '2026-12-16', 'cancelled'],
    ],
  )
  const generated = await generateRecurringServices(mem.client, {now})
  assert.equal(generated.created.length, 0)
})

test('planRecurringServices picks the active published event for both status and link even when a nearer draft exists', async () => {
  const publishedNineThirty: TestDocument = {
    _id: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B10',
    _type: 'serviceEvent',
    eventId: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B10',
    scheduledStart: {
      local: '2026-12-13T09:30',
      timeZone: 'America/New_York',
      offset: '-05:00',
      utc: '2026-12-13T14:30:00Z',
    },
    cancelled: false,
  }
  const nearerCancelledDraft: TestDocument = {
    _id: 'drafts.ev_01K6Z8Y4N3QJ5W2X7R9T0V1B11',
    _type: 'serviceEvent',
    eventId: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B11',
    scheduledStart: {
      local: '2026-12-13T09:00',
      timeZone: 'America/New_York',
      offset: '-05:00',
      utc: '2026-12-13T14:00:00Z',
    },
    cancelled: true,
  }
  const nearerActiveDraft: TestDocument = {
    _id: 'drafts.ev_01K6Z8Y4N3QJ5W2X7R9T0V1B12',
    _type: 'serviceEvent',
    eventId: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B12',
    scheduledStart: {
      local: '2026-12-13T09:00',
      timeZone: 'America/New_York',
      offset: '-05:00',
      utc: '2026-12-13T14:00:00Z',
    },
    cancelled: false,
  }
  const settings: TestDocument = {
    _id: 'mediaSettings',
    _type: 'mediaSettings',
    socialTitleTemplate: '{title}, {series}',
    recurringServices: {enabled: true, weeksAhead: 1, wednesday: {enabled: false}},
  }
  const now = Date.parse('2026-12-10T17:00:00Z')

  for (const draft of [nearerCancelledDraft, nearerActiveDraft]) {
    const mem = makeMemoryClient([settings, publishedNineThirty, draft])
    const planned = await planRecurringServices(mem.client, {now})
    assert.equal(planned.plan[0].status, 'covered')
    assert.equal(planned.plan[0].existing?._id, publishedNineThirty._id)
  }

  // A Sanity versions.* release document stays in the unpublished draft tier rather than covered.
  const cancelledPublished: TestDocument = {
    _id: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B20',
    _type: 'serviceEvent',
    eventId: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B20',
    scheduledStart: {
      local: '2026-12-13T09:00',
      timeZone: 'America/New_York',
      offset: '-05:00',
      utc: '2026-12-13T14:00:00Z',
    },
    cancelled: true,
  }
  const activeReleaseVersion: TestDocument = {
    _id: 'versions.rChristmas.ev_01K6Z8Y4N3QJ5W2X7R9T0V1B21',
    _type: 'serviceEvent',
    eventId: 'ev_01K6Z8Y4N3QJ5W2X7R9T0V1B21',
    scheduledStart: {
      local: '2026-12-13T09:15',
      timeZone: 'America/New_York',
      offset: '-05:00',
      utc: '2026-12-13T14:15:00Z',
    },
    cancelled: false,
  }
  const memRelease = makeMemoryClient([settings, cancelledPublished, activeReleaseVersion])
  const plannedRelease = await planRecurringServices(memRelease.client, {now})
  assert.equal(plannedRelease.plan[0].status, 'draft')
  assert.equal(plannedRelease.plan[0].existing?._id, activeReleaseVersion._id)
})

test('long Wednesday title patterns stay within contract label and slug limits', async () => {
  const longPattern = `${'Wednesday Bible Study '.repeat(12)}{date}`
  const mem = makeMemoryClient([
    {
      _id: 'mediaSettings',
      _type: 'mediaSettings',
      socialTitleTemplate: '{title}, {series}',
      recurringServices: {
        enabled: true,
        weeksAhead: 1,
        sunday: {enabled: false},
        wednesday: {enabled: true, titlePattern: longPattern},
      },
    },
  ])
  const run = await generateRecurringServices(mem.client, {
    now: Date.parse('2026-12-14T15:00:00Z'),
  })
  assert.equal(run.created.length, 1)
  assert.ok([...run.created[0].title].length <= LABEL_MAX_LENGTH)
  assert.ok(run.created[0].slug.length <= SLUG_MAX_LENGTH)
  assert.match(run.created[0].slug, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
})

test('Media section includes the Recurring services backup pane', async () => {
  const studio = createHarness()
  const media = await studio.desk('media')
  const ids = (media.items ?? []).map((item) => item.id)
  assert.ok(ids.includes('recurringServices'), `expected recurringServices in ${ids.join(', ')}`)
})
