// Backup Sanity Studio pane for inspecting and generating upcoming Sunday morning and Wednesday
// night serviceEvent + mediaItem pairs. Weekly generation runs automatically on Vercel Cron;
// editors can also open this pane to check upcoming coverage or generate extra weeks ahead.
import {Badge, Box, Button, Card, Flex, Heading, Select, Stack, Text} from '@sanity/ui'
import {useToast} from '@sanity/ui/toast'
import {CalendarPlus, RefreshCw} from 'lucide-react'
import {useCallback, useEffect, useRef, useState} from 'react'
import {getPublishedId, getVersionFromId, isDraftId, useClient} from 'sanity'
import {useRouter} from 'sanity/router'
import {
  generateRecurringServices,
  planRecurringServices,
  type MinimalSanityClient,
  type PlannedSlot,
  type ResolvedRecurringConfig,
} from '../schemaTypes/media/recurringServices'

const API_VERSION = '2025-02-19'

function formatLocalStart(local: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(`${local}:00Z`))
}

const STATUS_BADGE: Record<
  PlannedSlot['status'],
  {tone: 'positive' | 'caution' | 'default' | 'primary'; label: string}
> = {
  covered: {tone: 'positive', label: 'Scheduled'},
  draft: {tone: 'caution', label: 'Draft · publish to schedule'},
  cancelled: {tone: 'default', label: 'Cancelled'},
  disabled: {tone: 'default', label: 'Paused'},
  missing: {tone: 'caution', label: 'Missing'},
}

export function perspectiveForDocumentId(docId: string): string {
  if (isDraftId(docId)) return 'drafts'
  const version = getVersionFromId(docId)
  if (version) return version
  return 'published'
}

export type RecurringServicesViewProps = {
  client: MinimalSanityClient
  onOpenEvent: (docId: string) => void
  onToast: (params: {status: 'success' | 'error'; title: string; description?: string}) => void
  now?: () => number
}

export function RecurringServicesView({
  client,
  onOpenEvent,
  onToast,
  now,
}: RecurringServicesViewProps) {
  const [weeksOverride, setWeeksOverride] = useState<number | undefined>(undefined)
  const [config, setConfig] = useState<ResolvedRecurringConfig | null>(null)
  const [plan, setPlan] = useState<PlannedSlot[]>([])
  const [loadedHorizon, setLoadedHorizon] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [generating, setGenerating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    const seq = ++requestSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const result = await planRecurringServices(client, {
        now: now?.(),
        weeksAheadOverride: weeksOverride,
      })
      if (!mountedRef.current || seq !== requestSeqRef.current) return
      setConfig(result.config)
      setPlan(result.plan)
      setLoadedHorizon(result.config.weeksAhead)
    } catch (err) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return
      setLoadedHorizon(null)
      setError(err instanceof Error ? err.message : 'Could not load upcoming services.')
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setLoading(false)
      }
    }
  }, [client, now, weeksOverride])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const configuredWeeks = config?.configuredWeeksAhead ?? 4
  const selectedWeeks = weeksOverride ?? configuredWeeks
  const weekOptions = [...new Set([configuredWeeks, selectedWeeks, 4, 8, 12])].sort((a, b) => a - b)

  const planMatchesHorizon = loadedHorizon !== null && loadedHorizon === selectedWeeks && !error
  const missingCount = planMatchesHorizon
    ? plan.filter((item) => item.status === 'missing').length
    : 0
  const canGenerate = !loading && !generating && planMatchesHorizon && missingCount > 0

  const missingSeriesAutoSlots = planMatchesHorizon
    ? plan.some(
        (item) =>
          item.status === 'missing' && item.plannedPolicy === 'auto' && !item.hasDefaultSeries,
      )
    : false

  const handleGenerate = async () => {
    if (!canGenerate || loadedHorizon === null) return
    setGenerating(true)
    setError(null)
    try {
      const result = await generateRecurringServices(client, {
        now: now?.(),
        weeksAheadOverride: loadedHorizon,
      })
      onToast({
        status: 'success',
        title:
          result.created.length === 1
            ? 'Created 1 upcoming service'
            : `Created ${result.created.length} upcoming services`,
        description:
          result.created.length > 0
            ? 'Each service includes YouTube and Facebook destinations. Edit Sunday titles when ready.'
            : 'All upcoming slots were already scheduled.',
      })
      if (mountedRef.current) await refresh()
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not create recurring services.'
      if (mountedRef.current) setError(message)
      onToast({status: 'error', title: 'Generation failed', description: message})
    } finally {
      if (mountedRef.current) setGenerating(false)
    }
  }

  const generateLabel = generating
    ? 'Generating...'
    : !planMatchesHorizon
      ? loading
        ? 'Checking...'
        : 'Refresh to check'
      : missingCount > 0
        ? `Generate ${missingCount} missing`
        : 'All scheduled'

  return (
    <Box padding={4}>
      <Stack gap={4}>
        <Flex align="center" justify="space-between" wrap="wrap" gap={3}>
          <Stack gap={2}>
            <Heading size={2}>Recurring services</Heading>
            <Text size={1} muted>
              Weekly automation keeps Sunday 9:00 AM and Wednesday 6:30 PM services scheduled. Use
              this backup tool to inspect coverage or generate extra weeks on demand. Edit and
              publish defaults in Media settings.
            </Text>
          </Stack>
          <Flex gap={2} align="center">
            <Select
              aria-label="Weeks ahead"
              value={String(selectedWeeks)}
              onChange={(event) => setWeeksOverride(Number(event.currentTarget.value))}
              disabled={loading || generating}
            >
              {weekOptions.map((weeks) => (
                <option key={weeks} value={String(weeks)}>
                  {weeks === 1 ? 'Next 1 week' : `Next ${weeks} weeks`}
                </option>
              ))}
            </Select>
            <Button
              mode="ghost"
              icon={RefreshCw}
              text="Refresh"
              onClick={() => void refresh()}
              disabled={loading || generating}
            />
            <Button
              tone="primary"
              icon={CalendarPlus}
              text={generateLabel}
              onClick={() => void handleGenerate()}
              disabled={!canGenerate}
            />
          </Flex>
        </Flex>

        {config && !config.enabled && (
          <Card padding={3} radius={2} tone="caution" border>
            <Text size={1}>
              Automatic recurring scheduling is turned off in Media settings. Re-enable it there to
              generate missing services.
            </Text>
          </Card>
        )}

        {missingSeriesAutoSlots && (
          <Card padding={3} radius={2} tone="caution" border>
            <Text size={1}>
              Add at least one default series in Media settings (and publish) so generated
              auto-publish services pass the publishing gate without a hold.
            </Text>
          </Card>
        )}

        {error && (
          <Card padding={3} radius={2} tone="critical" border>
            <Text size={1}>{error}</Text>
          </Card>
        )}

        {loading && plan.length === 0 ? (
          <Card padding={4} radius={2} border>
            <Text size={1} muted>
              Checking upcoming Sundays and Wednesdays...
            </Text>
          </Card>
        ) : (
          <Stack gap={2}>
            {plan.map((item) => {
              const badge = STATUS_BADGE[item.status]
              const {occurrence} = item
              return (
                <Card
                  key={`${occurrence.slot}:${occurrence.date}`}
                  padding={3}
                  radius={2}
                  border
                  tone={item.status === 'missing' || item.status === 'draft' ? 'caution' : 'default'}
                >
                  <Flex align="center" justify="space-between" gap={3} wrap="wrap">
                    <Stack gap={2}>
                      <Flex align="center" gap={2} wrap="wrap">
                        <Text size={1} weight="semibold">
                          {formatLocalStart(occurrence.scheduledStart.local)}
                        </Text>
                        <Badge tone={badge.tone}>{badge.label}</Badge>
                        {item.status === 'missing' && (
                          <Badge
                            tone={
                              item.plannedPolicy === 'auto' && !item.hasDefaultSeries
                                ? 'caution'
                                : 'primary'
                            }
                          >
                            {item.plannedPolicy === 'manual'
                              ? 'Manual until title edited'
                              : item.hasDefaultSeries
                                ? 'Auto-publish'
                                : 'Auto-publish (needs default series)'}
                          </Badge>
                        )}
                      </Flex>
                      <Text size={1} muted>
                        {item.existing
                          ? item.status === 'draft'
                            ? `${item.existing.mediaItemTitle || 'Draft service event'} · unpublished draft`
                            : item.existing.mediaItemTitle || 'Linked service event'
                          : `${item.plannedTitle} · YouTube + Facebook`}
                      </Text>
                    </Stack>
                    {item.existing && (
                      <Button
                        mode="ghost"
                        text="Open event"
                        onClick={() => onOpenEvent(item.existing!._id)}
                      />
                    )}
                  </Flex>
                </Card>
              )
            })}
          </Stack>
        )}
      </Stack>
    </Box>
  )
}

export function RecurringServicesPane() {
  const client = useClient({apiVersion: API_VERSION})
  const router = useRouter()
  const toast = useToast()

  const handleOpenEvent = useCallback(
    (docId: string) => {
      const path = router.resolveIntentLink(
        'edit',
        {id: getPublishedId(docId), type: 'serviceEvent'},
        [['perspective', perspectiveForDocumentId(docId)]],
      )
      router.navigateUrl({path})
    },
    [router],
  )

  return (
    <RecurringServicesView
      client={client}
      onOpenEvent={handleOpenEvent}
      onToast={(params) => toast.push(params)}
    />
  )
}
