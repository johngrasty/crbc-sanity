// Placeholder tracking for auto-generated Sunday morning media items.
//
// Recurring Sunday morning services are created published with publicationPolicy = 'manual' so
// the live stream and YouTube/Facebook simulcasts still arm and run even if nobody edits the
// placeholder ahead of time, while the publishing gate holds the replay so a generic title never
// publishes to /watch. As soon as an editor changes the title in Studio:
//   1. Publication policy flips from 'manual' to 'auto' (and stays at whatever the editor chose
//      if they deliberately override publicationPolicy).
//   2. While the slug is still the generated placeholder slug (or a previous auto-synced slug),
//      the slug refreshes from the new title and slugHistory stays valid in the same patch.
//   3. If the editor restores the exact placeholder title (or clears the title), any auto-managed
//      policy and slug revert back to 'manual' and the placeholder slug, while deliberate editor
//      overrides stay untouched.
//   4. When published with a non-placeholder title, ClearPlaceholderPublishAction validates the
//      draft first and then removes recurringPlaceholder + publishes in a single atomic Sanity
//      Actions transaction so a refused publish never drops the marker from the draft.
import {defineField, type SanityDocumentLike} from 'sanity'
import type {DocumentPatch, FormFollowUp} from '../../structure/documentConfig'
import {slugify} from './slug'

export type ManagedPolicy = 'manual' | 'auto'

export type RecurringPlaceholder = {
  title: string
  originalSlug?: string
  syncedSlug?: string
  managedPolicy?: ManagedPolicy
  legacyPolicyFlipped?: boolean
}

function readPlaceholder(value: unknown): RecurringPlaceholder | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const {title, originalSlug, syncedSlug, managedPolicy, policyFlipped} = value as Record<
    string,
    unknown
  >
  if (typeof title !== 'string' || !title.trim()) return null
  return {
    title,
    originalSlug:
      typeof originalSlug === 'string' && originalSlug.trim() ? originalSlug : undefined,
    syncedSlug: typeof syncedSlug === 'string' && syncedSlug.trim() ? syncedSlug : undefined,
    managedPolicy:
      managedPolicy === 'manual' || managedPolicy === 'auto' ? managedPolicy : undefined,
    legacyPolicyFlipped: typeof policyFlipped === 'boolean' ? policyFlipped : undefined,
  }
}

function currentSlugText(value: unknown): string | undefined {
  const current =
    typeof value === 'string' ? value : (value as {current?: unknown} | undefined)?.current
  return typeof current === 'string' && current.trim() ? current : undefined
}

export function shouldClearRecurringPlaceholderOnPublish(
  document: SanityDocumentLike | null | undefined,
): boolean {
  const placeholder = readPlaceholder(document?.recurringPlaceholder)
  if (!placeholder) return false
  const title = typeof document?.title === 'string' ? document.title.trim() : ''
  return title.length > 0 && title !== placeholder.title
}

export const recurringPlaceholderField = defineField({
  name: 'recurringPlaceholder',
  title: 'Recurring placeholder state',
  type: 'object',
  hidden: true,
  readOnly: true,
  fields: [
    defineField({name: 'title', title: 'Generated title', type: 'string'}),
    defineField({name: 'originalSlug', title: 'Original generated slug', type: 'string'}),
    defineField({name: 'syncedSlug', title: 'Synced slug', type: 'string'}),
    defineField({name: 'managedPolicy', title: 'Managed publication policy', type: 'string'}),
  ],
})

export const recurringPlaceholderPatch: FormFollowUp = ({version, published}) => {
  const placeholder = readPlaceholder(version.recurringPlaceholder)
  if (!placeholder) return null

  // Defense-in-depth: if a real title was already published outside Studio's Publish action,
  // clear placeholder tracking on the next draft edit without altering policy or slug.
  const publishedTitle = typeof published?.title === 'string' ? published.title.trim() : undefined
  if (published && publishedTitle && publishedTitle !== placeholder.title) {
    return {unset: ['recurringPlaceholder']}
  }

  const setValues: Record<string, unknown> = {}
  const unsetPaths: string[] = []

  const currentTitle = typeof version.title === 'string' ? version.title.trim() : ''
  const currentSlug = currentSlugText(version.slug)
  const titleEdited = currentTitle.length > 0 && currentTitle !== placeholder.title

  // Support legacy markers ({title, syncedSlug, policyFlipped}) gracefully by inferring
  // originalSlug from the published placeholder slug and managedPolicy from policyFlipped.
  const publishedSlug =
    published && publishedTitle === placeholder.title ? currentSlugText(published.slug) : undefined
  let originalSlug = placeholder.originalSlug
  if (!originalSlug && publishedSlug) {
    originalSlug = publishedSlug
    setValues['recurringPlaceholder.originalSlug'] = originalSlug
  }

  let managedPolicy = placeholder.managedPolicy
  if (!managedPolicy && placeholder.legacyPolicyFlipped !== undefined) {
    unsetPaths.push('recurringPlaceholder.policyFlipped')
    if (!placeholder.legacyPolicyFlipped) {
      managedPolicy = 'manual'
      setValues['recurringPlaceholder.managedPolicy'] = 'manual'
    } else if (version.publicationPolicy === 'auto') {
      managedPolicy = 'auto'
      setValues['recurringPlaceholder.managedPolicy'] = 'auto'
    }
  }

  // If the editor deliberately changed publicationPolicy away from what we last set, stop managing
  // publicationPolicy so their explicit choice always wins.
  if (managedPolicy && version.publicationPolicy !== managedPolicy) {
    delete setValues['recurringPlaceholder.managedPolicy']
    unsetPaths.push('recurringPlaceholder.managedPolicy')
    managedPolicy = undefined
  }

  // If the editor manually changed the slug away from the last auto-synced slug, stop syncing it.
  let syncedSlug = placeholder.syncedSlug
  if (syncedSlug && currentSlug !== syncedSlug) {
    unsetPaths.push('recurringPlaceholder.syncedSlug')
    syncedSlug = undefined
  }

  if (titleEdited) {
    if (managedPolicy === 'manual' && version.publicationPolicy === 'manual') {
      setValues.publicationPolicy = 'auto'
      setValues['recurringPlaceholder.managedPolicy'] = 'auto'
    }

    if (syncedSlug && currentSlug === syncedSlug) {
      const candidate = slugify(currentTitle)
      if (candidate && candidate !== 'series' && candidate !== currentSlug) {
        setValues.slug = {_type: 'slug', current: candidate}
        setValues['recurringPlaceholder.syncedSlug'] = candidate
      }
    }
  } else {
    // The placeholder title was restored (or cleared). Revert any auto-managed policy/slug so a
    // placeholder title cannot accidentally publish with Automatic policy or an unrelated slug.
    if (managedPolicy === 'auto' && version.publicationPolicy === 'auto') {
      setValues.publicationPolicy = 'manual'
      setValues['recurringPlaceholder.managedPolicy'] = 'manual'
    }

    if (syncedSlug && currentSlug === syncedSlug && originalSlug && originalSlug !== currentSlug) {
      setValues.slug = {_type: 'slug', current: originalSlug}
      setValues['recurringPlaceholder.syncedSlug'] = originalSlug
    }
  }

  const patch: DocumentPatch = {}
  if (Object.keys(setValues).length) patch.set = setValues
  if (unsetPaths.length) patch.unset = unsetPaths
  return patch.set || patch.unset ? patch : null
}
