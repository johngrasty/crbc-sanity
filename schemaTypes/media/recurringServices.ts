// Recurring Sunday morning and Wednesday night service scheduler, shared by the Sanity Studio
// backup tool and offline tests. Uses Web Crypto (no node:* imports) so Sanity Studio bundles it
// cleanly for the browser while running identically in Node.
import {ID_PREFIXES} from '../../media-contract/src/ids'
import {LABEL_MAX_LENGTH, SLUG_MAX_LENGTH} from './limits'
import {standingSlots, type StandingSlot} from './standingSchedule'
import {slugify} from './slug'
import {resolveWallTime, type ZonedStart} from './zonedStart'

export const DEFAULT_WEEKS_AHEAD = 4
export const MIN_WEEKS_AHEAD = 1
export const MAX_WEEKS_AHEAD = 12
export const DEFAULT_SUNDAY_TITLE_PATTERN = 'Sunday Morning Service - {date}'
export const DEFAULT_WEDNESDAY_TITLE_PATTERN = 'Wednesday Bible Study'

// Same +-4-hour standing window media-ops uses in arming/slots.ts.
export const STANDING_WINDOW_MS = 4 * 60 * 60 * 1000

const DAY_MS = 86_400_000
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export type RecurringSlotId = 'sunday-morning' | 'wednesday-night'

export type ReferenceInput = {_ref?: string}

export type RecurringSlotConfigInput = {
  enabled?: boolean
  titlePattern?: string
  defaultSeries?: ReferenceInput[]
  defaultSpeakers?: ReferenceInput[]
}

export type RecurringServicesConfigInput = {
  enabled?: boolean
  weeksAhead?: number
  sunday?: RecurringSlotConfigInput
  wednesday?: RecurringSlotConfigInput
}

export type ResolvedSlotConfig = {
  enabled: boolean
  titlePattern: string
  seriesIds: string[]
  speakerIds: string[]
}

export type ResolvedRecurringConfig = {
  enabled: boolean
  configuredWeeksAhead: number
  weeksAhead: number
  slots: Record<RecurringSlotId, ResolvedSlotConfig>
}

export type SlotOccurrence = {
  slot: RecurringSlotId
  label: string
  date: string
  scheduledStart: Required<ZonedStart>
  startMs: number
  expectedDurationMinutes: number
}

export type ExistingEventSummary = {
  _id: string
  eventId?: string
  scheduledStart?: ZonedStart
  cancelled?: boolean
  mediaItemTitle?: string
}

export type PlannedSlot = {
  occurrence: SlotOccurrence
  status: 'missing' | 'covered' | 'draft' | 'cancelled' | 'disabled'
  existing?: ExistingEventSummary
  plannedTitle: string
  plannedPolicy: 'auto' | 'manual'
  hasDefaultSeries: boolean
}

export type GeneratedPair = {
  slot: RecurringSlotId
  date: string
  eventId: string
  contentId: string
  title: string
  slug: string
  publicationPolicy: 'auto' | 'manual'
}

export type GenerateRecurringResult = {
  enabled: boolean
  weeksAhead: number
  plan: PlannedSlot[]
  created: GeneratedPair[]
}

function uniqueRefIds(refs: ReferenceInput[] | undefined): string[] {
  if (!Array.isArray(refs)) return []
  const seen = new Set<string>()
  const ids: string[] = []
  for (const item of refs) {
    const id = typeof item?._ref === 'string' ? item._ref.trim() : ''
    if (id && !seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  return ids
}

function parseWeeksAhead(rawWeeks: unknown): number {
  return typeof rawWeeks === 'number' &&
    Number.isInteger(rawWeeks) &&
    rawWeeks >= MIN_WEEKS_AHEAD &&
    rawWeeks <= MAX_WEEKS_AHEAD
    ? rawWeeks
    : DEFAULT_WEEKS_AHEAD
}

export function normalizeRecurringConfig(
  raw: RecurringServicesConfigInput | null | undefined,
  weeksAheadOverride?: number,
): ResolvedRecurringConfig {
  const configuredWeeksAhead = parseWeeksAhead(raw?.weeksAhead)
  const weeksAhead =
    weeksAheadOverride !== undefined ? parseWeeksAhead(weeksAheadOverride) : configuredWeeksAhead

  const slotConfig = (
    input: RecurringSlotConfigInput | undefined,
    fallbackTitle: string,
  ): ResolvedSlotConfig => ({
    enabled: input?.enabled !== false,
    titlePattern:
      typeof input?.titlePattern === 'string' && input.titlePattern.trim()
        ? input.titlePattern.trim()
        : fallbackTitle,
    seriesIds: uniqueRefIds(input?.defaultSeries),
    speakerIds: uniqueRefIds(input?.defaultSpeakers),
  })

  return {
    enabled: raw?.enabled !== false,
    configuredWeeksAhead,
    weeksAhead,
    slots: {
      'sunday-morning': slotConfig(raw?.sunday, DEFAULT_SUNDAY_TITLE_PATTERN),
      'wednesday-night': slotConfig(raw?.wednesday, DEFAULT_WEDNESDAY_TITLE_PATTERN),
    },
  }
}

function zoneDayNumber(instant: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {timeZone, year: 'numeric', month: 'numeric', day: 'numeric'})
      .formatToParts(instant)
      .map(({type, value}) => [type, Number(value)]),
  )
  return Date.UTC(parts.year, parts.month - 1, parts.day) / DAY_MS
}

function calendarDateOf(dayNumber: number): {date: string; weekday: string} {
  const d = new Date(dayNumber * DAY_MS)
  return {date: d.toISOString().slice(0, 10), weekday: WEEKDAYS[d.getUTCDay()]}
}

// Formats YYYY-MM-DD in UTC so the printed calendar date never shifts by host timezone.
export function formatCalendarDate(date: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${date}T00:00:00Z`))
}

export function renderSlotTitle(pattern: string, date: string): string {
  const rendered = pattern.replaceAll('{date}', formatCalendarDate(date)).trim()
  return [...rendered].slice(0, LABEL_MAX_LENGTH).join('').trim()
}

export function upcomingSlotOccurrences(
  nowMs: number,
  weeksAhead: number,
  slots: StandingSlot[] = standingSlots,
): SlotOccurrence[] {
  const horizonMs = nowMs + weeksAhead * 7 * DAY_MS
  const found: SlotOccurrence[] = []
  for (const slot of slots) {
    if (slot.slot !== 'sunday-morning' && slot.slot !== 'wednesday-night') continue
    const startDay = zoneDayNumber(nowMs, slot.timeZone)
    const maxDays = weeksAhead * 7 + 3
    for (let offset = 0; offset <= maxDays; offset++) {
      const {date, weekday} = calendarDateOf(startDay + offset)
      if (weekday !== slot.weekday) continue
      const local = `${date}T${slot.localStart}`
      const instant = resolveWallTime(local, slot.timeZone).find(({utc}) => {
        const ms = Date.parse(utc)
        return ms > nowMs && ms <= horizonMs
      })
      if (!instant) continue
      found.push({
        slot: slot.slot,
        label: slot.label,
        date,
        scheduledStart: {local, timeZone: slot.timeZone, ...instant},
        startMs: Date.parse(instant.utc),
        expectedDurationMinutes: slot.expectedDurationMinutes,
      })
    }
  }
  return found.sort((a, b) => a.startMs - b.startMs || a.slot.localeCompare(b.slot))
}

// Deterministic, contract-valid ULID: 48-bit timestamp from the slot's scheduled UTC instant,
// followed by 80 bits from SHA-256 of the canonical slot/date/kind seed. Both Sanity Studio and
// the weekly Vercel Cron derive the exact same IDs, so concurrent runs are 100% idempotent.
export async function deterministicEditorialId(
  kind: 'content' | 'event',
  slot: RecurringSlotId,
  date: string,
  startMs: number,
): Promise<string> {
  let time = ''
  for (let rest = Math.trunc(startMs), i = 0; i < 10; i++, rest = Math.floor(rest / 32)) {
    time = CROCKFORD[rest % 32] + time
  }
  const seed = new TextEncoder().encode(`crbc:recurring:v1:${slot}:${date}:${kind}`)
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', seed))
  let random = ''
  let bits = 0
  let buffer = 0
  for (let i = 0; i < 10; i++) {
    buffer = (buffer << 8) | digest[i]
    bits += 8
    while (bits >= 5) {
      bits -= 5
      random += CROCKFORD[(buffer >> bits) & 31]
    }
    buffer &= (1 << bits) - 1
  }
  return `${ID_PREFIXES[kind]}${time}${random}`
}

function clampSlugBase(prefix: string, suffix: string): string {
  const maxPrefix = Math.max(1, SLUG_MAX_LENGTH - suffix.length)
  const trimmed = prefix.slice(0, maxPrefix).replace(/-+$/g, '')
  return trimmed ? `${trimmed}${suffix}` : suffix.replace(/^-+/g, '')
}

function baseSlugFor(slot: RecurringSlotId, title: string, date: string): string {
  if (slot === 'sunday-morning') return `sunday-morning-${date}`
  const titlePart = slugify(title)
  if (!titlePart || titlePart === 'series') return `${slot}-${date}`
  if (titlePart.endsWith(date) && titlePart.length <= SLUG_MAX_LENGTH) return titlePart
  return clampSlugBase(titlePart, `-${date}`)
}

function slugCandidate(base: string, attempt: number): string {
  return attempt === 1 ? base : clampSlugBase(base, `-${attempt}`)
}

async function fetchTakenSlugs(
  rawClient: MinimalSanityClient,
  candidates: string[],
  usedSlugs: Set<string>,
): Promise<void> {
  const unique = [...new Set(candidates)]
  if (unique.length === 0) return
  const takenRows = await rawClient.fetch<Array<{current?: string; history?: string[]}>>(
    TAKEN_SLUGS_QUERY,
    {candidates: unique},
  )
  for (const row of takenRows) {
    if (typeof row.current === 'string' && row.current) usedSlugs.add(row.current)
    for (const old of row.history ?? []) {
      if (typeof old === 'string' && old) usedSlugs.add(old)
    }
  }
}

async function chooseAvailableSlug(
  base: string,
  usedSlugs: Set<string>,
  checkedSlugs: Set<string>,
  rawClient: MinimalSanityClient,
): Promise<string> {
  const batchSize = 8
  for (let attempt = 1; ; attempt++) {
    const candidate = slugCandidate(base, attempt)
    if (!checkedSlugs.has(candidate)) {
      const batch: string[] = []
      for (let i = 0; i < batchSize; i++) {
        const next = slugCandidate(base, attempt + i)
        if (!checkedSlugs.has(next)) {
          checkedSlugs.add(next)
          batch.push(next)
        }
      }
      await fetchTakenSlugs(rawClient, batch, usedSlugs)
    }
    if (!usedSlugs.has(candidate)) {
      usedSlugs.add(candidate)
      return candidate
    }
  }
}

function isUnpublishedDoc(event: ExistingEventSummary): boolean {
  return event._id.startsWith('drafts.') || event._id.startsWith('versions.')
}

function selectCoverage(
  candidates: Array<{event: ExistingEventSummary; distance: number}>,
): {event: ExistingEventSummary; status: 'covered' | 'draft' | 'cancelled'} | undefined {
  if (candidates.length === 0) return undefined
  const byDistance = (
    a: {event: ExistingEventSummary; distance: number},
    b: {event: ExistingEventSummary; distance: number},
  ) => {
    if (a.distance !== b.distance) return a.distance - b.distance
    if (isUnpublishedDoc(a.event) !== isUnpublishedDoc(b.event)) {
      return isUnpublishedDoc(a.event) ? 1 : -1
    }
    return a.event._id.localeCompare(b.event._id)
  }

  // Prefer active published events first so status and Open event always point to the published
  // event that media-ops will actually arm, even if an unrelated draft sits closer to the slot.
  const activePublished = candidates
    .filter(({event}) => !isUnpublishedDoc(event) && event.cancelled !== true)
    .sort(byDistance)
  if (activePublished.length > 0) {
    return {event: activePublished[0].event, status: 'covered'}
  }

  const activeDrafts = candidates
    .filter(({event}) => isUnpublishedDoc(event) && event.cancelled !== true)
    .sort(byDistance)
  if (activeDrafts.length > 0) {
    return {event: activeDrafts[0].event, status: 'draft'}
  }

  const cancelled = candidates.filter(({event}) => event.cancelled === true).sort(byDistance)
  if (cancelled.length > 0) {
    return {event: cancelled[0].event, status: 'cancelled'}
  }
  return undefined
}

function matchingEventFor(
  occurrence: SlotOccurrence,
  deterministicEventId: string,
  existingEvents: ExistingEventSummary[],
): {event: ExistingEventSummary; status: 'covered' | 'draft' | 'cancelled'} | undefined {
  const inWindow: Array<{event: ExistingEventSummary; distance: number}> = []
  for (const event of existingEvents) {
    const utc = event.scheduledStart?.utc
    if (typeof utc !== 'string') continue
    const ms = Date.parse(utc)
    if (Number.isNaN(ms)) continue
    const distance = Math.abs(ms - occurrence.startMs)
    if (distance > STANDING_WINDOW_MS) continue
    inWindow.push({event, distance})
  }
  const windowMatch = selectCoverage(inWindow)
  if (windowMatch) return windowMatch

  // If a previously generated event for this slot was rescheduled outside the +-4h window, keep
  // recognizing it by its deterministic eventId so we never create a duplicate for the same slot.
  const sameId = existingEvents
    .filter(
      (event) =>
        event.eventId === deterministicEventId ||
        event._id === deterministicEventId ||
        event._id === `drafts.${deterministicEventId}`,
    )
    .map((event) => ({event, distance: 0}))
  return selectCoverage(sameId)
}

const SETTINGS_QUERY = `*[_id == "mediaSettings"][0].recurringServices`

const EVENTS_IN_RANGE_QUERY = `*[
  _type == "serviceEvent" && (
    (defined(scheduledStart.utc) && dateTime(scheduledStart.utc) >= dateTime($from) && dateTime(scheduledStart.utc) <= dateTime($to)) ||
    eventId in $eventIds ||
    _id in $docIds
  )
]{
  _id,
  eventId,
  scheduledStart,
  cancelled,
  "mediaItemTitle": mediaItem->title
}`

const TAKEN_SLUGS_QUERY = `*[
  _type == "mediaItem" &&
  (slug.current in $candidates || count(slugHistory[current in $candidates]) > 0)
]{
  "current": slug.current,
  "history": slugHistory[].current
}`

export type MinimalSanityDocument = {_id: string; _type: string; [key: string]: unknown}

export type MinimalTransaction = {
  createIfNotExists(document: MinimalSanityDocument): MinimalTransaction
  commit(): Promise<unknown>
}

export type MinimalSanityClient = {
  withConfig(config: {perspective?: 'raw' | 'published'; useCdn?: boolean}): MinimalSanityClient
  fetch<R = unknown>(query: string, params?: Record<string, unknown>): Promise<R>
  transaction(): MinimalTransaction
}

export async function planRecurringServices(
  client: MinimalSanityClient,
  options: {now?: number; weeksAheadOverride?: number; ignoreMasterDisabled?: boolean} = {},
): Promise<{config: ResolvedRecurringConfig; plan: PlannedSlot[]}> {
  const nowMs = options.now ?? Date.now()
  const rawClient = client.withConfig({perspective: 'raw', useCdn: false})
  const publishedClient = client.withConfig({perspective: 'published', useCdn: false})

  const rawSettings = await publishedClient.fetch<RecurringServicesConfigInput | null>(
    SETTINGS_QUERY,
  )
  const config = normalizeRecurringConfig(rawSettings, options.weeksAheadOverride)
  const occurrences = upcomingSlotOccurrences(nowMs, config.weeksAhead)

  if (occurrences.length === 0) {
    return {config, plan: []}
  }

  const eventIds = await Promise.all(
    occurrences.map((occurrence) =>
      deterministicEditorialId('event', occurrence.slot, occurrence.date, occurrence.startMs),
    ),
  )
  const docIds = eventIds.flatMap((id) => [id, `drafts.${id}`])
  const from = new Date(occurrences[0].startMs - STANDING_WINDOW_MS).toISOString()
  const to = new Date(
    occurrences[occurrences.length - 1].startMs + STANDING_WINDOW_MS,
  ).toISOString()
  const existing = await rawClient.fetch<ExistingEventSummary[]>(EVENTS_IN_RANGE_QUERY, {
    from,
    to,
    eventIds,
    docIds,
  })

  const plan: PlannedSlot[] = occurrences.map((occurrence, index) => {
    const slotCfg = config.slots[occurrence.slot]
    const plannedTitle = renderSlotTitle(slotCfg.titlePattern, occurrence.date)
    const plannedPolicy: 'auto' | 'manual' =
      occurrence.slot === 'sunday-morning' ? 'manual' : 'auto'
    const hasDefaultSeries = slotCfg.seriesIds.length > 0
    const matched = matchingEventFor(occurrence, eventIds[index], existing)
    if (matched) {
      return {
        occurrence,
        status: matched.status,
        existing: matched.event,
        plannedTitle,
        plannedPolicy,
        hasDefaultSeries,
      }
    }
    const enabled = (options.ignoreMasterDisabled ? true : config.enabled) && slotCfg.enabled
    return {
      occurrence,
      status: enabled ? 'missing' : 'disabled',
      plannedTitle,
      plannedPolicy,
      hasDefaultSeries,
    }
  })

  return {config, plan}
}

export async function generateRecurringServices(
  client: MinimalSanityClient,
  options: {
    now?: number
    weeksAheadOverride?: number
    dryRun?: boolean
    ignoreMasterDisabled?: boolean
  } = {},
): Promise<GenerateRecurringResult> {
  const {config, plan} = await planRecurringServices(client, options)
  const missing = plan.filter((entry) => entry.status === 'missing')

  if (missing.length === 0 || options.dryRun) {
    return {enabled: config.enabled, weeksAhead: config.weeksAhead, plan, created: []}
  }

  // Pre-fetch any existing slugs colliding with our base candidates (or small numbered suffixes).
  const baseSlugs = missing.map((entry) =>
    baseSlugFor(entry.occurrence.slot, entry.plannedTitle, entry.occurrence.date),
  )
  const candidatePool = baseSlugs.flatMap((base) =>
    [1, 2, 3, 4, 5].map((attempt) => slugCandidate(base, attempt)),
  )
  const rawClient = client.withConfig({perspective: 'raw', useCdn: false})
  const checkedSlugs = new Set<string>(candidatePool)
  const usedSlugs = new Set<string>()
  await fetchTakenSlugs(rawClient, candidatePool, usedSlugs)

  const created: GeneratedPair[] = []
  for (const entry of missing) {
    const {occurrence, plannedTitle, plannedPolicy} = entry
    const slotCfg = config.slots[occurrence.slot]
    const contentId = await deterministicEditorialId(
      'content',
      occurrence.slot,
      occurrence.date,
      occurrence.startMs,
    )
    const eventId = await deterministicEditorialId(
      'event',
      occurrence.slot,
      occurrence.date,
      occurrence.startMs,
    )
    const slug = await chooseAvailableSlug(
      baseSlugFor(occurrence.slot, plannedTitle, occurrence.date),
      usedSlugs,
      checkedSlugs,
      rawClient,
    )

    const mediaItemDoc: MinimalSanityDocument = {
      _id: contentId,
      _type: 'mediaItem',
      contentId,
      kind: 'service',
      title: plannedTitle,
      slug: {_type: 'slug', current: slug},
      serviceDate: occurrence.date,
      serviceTimezone: occurrence.scheduledStart.timeZone,
      publicationPolicy: plannedPolicy,
      ...(slotCfg.seriesIds.length > 0
        ? {
            series: slotCfg.seriesIds.map((id, i) => ({
              _type: 'reference',
              _key: `series_${i + 1}`,
              _ref: id,
            })),
          }
        : {}),
      ...(slotCfg.speakerIds.length > 0
        ? {
            speakers: slotCfg.speakerIds.map((id, i) => ({
              _type: 'reference',
              _key: `speaker_${i + 1}`,
              _ref: id,
            })),
          }
        : {}),
      ...(occurrence.slot === 'sunday-morning'
        ? {
            recurringPlaceholder: {
              title: plannedTitle,
              originalSlug: slug,
              syncedSlug: slug,
              managedPolicy: 'manual',
            },
          }
        : {}),
    }

    const serviceEventDoc: MinimalSanityDocument = {
      _id: eventId,
      _type: 'serviceEvent',
      eventId,
      mediaItem: {_type: 'reference', _ref: contentId},
      scheduledStart: occurrence.scheduledStart,
      expectedDurationMinutes: occurrence.expectedDurationMinutes,
      cancelled: false,
      requestedDestinations: [
        {
          _type: 'requestedDestination',
          _key: 'main_youtube',
          platform: 'youtube',
          accountLabel: 'main-youtube',
          visibility: 'public',
        },
        {
          _type: 'requestedDestination',
          _key: 'main_facebook',
          platform: 'facebook',
          accountLabel: 'main-facebook',
          visibility: 'public',
        },
      ],
      socialGoLiveLeadMinutes: 5,
      resourceId: 'lr_main',
    }

    const commitResult = (await client
      .transaction()
      .createIfNotExists(mediaItemDoc)
      .createIfNotExists(serviceEventDoc)
      .commit()) as {results?: Array<{id?: string; operation?: string}>} | undefined

    const mutationResults = Array.isArray(commitResult?.results) ? commitResult.results : null
    const eventCreated = mutationResults
      ? mutationResults.some((item) => item.id === eventId && item.operation === 'create')
      : true
    if (eventCreated) {
      created.push({
        slot: occurrence.slot,
        date: occurrence.date,
        eventId,
        contentId,
        title: plannedTitle,
        slug,
        publicationPolicy: plannedPolicy,
      })
    }
  }

  return {enabled: config.enabled, weeksAhead: config.weeksAhead, plan, created}
}
