// Placeholder tracking for auto-generated Sunday morning media items.
//
// Recurring Sunday morning services are created published with publicationPolicy = 'manual' so
// the live stream and YouTube/Facebook simulcasts still arm and run even if nobody edits the
// placeholder ahead of time, while the publishing gate holds the replay so a generic title never
// publishes to /watch. As soon as an editor changes the title in Studio:
//   1. Publication policy flips once from 'manual' to 'auto' (and stays 'manual' if the editor
//      deliberately switches it back).
//   2. While the slug is still the generated placeholder slug (or a previous auto-synced slug),
//      the slug refreshes from the new title and slugHistory stays valid in the same patch.
//   3. Once published with a non-placeholder title, recurringPlaceholder is cleared and never
//      touches publicationPolicy or slug again.
import {defineField} from 'sanity'
import type {DocumentPatch, FormFollowUp} from '../../structure/documentConfig'
import {slugify} from './slug'

export type RecurringPlaceholder = {
  title?: string
  syncedSlug?: string
  policyFlipped?: boolean
}

function readPlaceholder(value: unknown): RecurringPlaceholder | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const {title, syncedSlug, policyFlipped} = value as Record<string, unknown>
  if (typeof title !== 'string' || !title.trim()) return null
  return {
    title,
    syncedSlug: typeof syncedSlug === 'string' && syncedSlug.trim() ? syncedSlug : undefined,
    policyFlipped: policyFlipped === true,
  }
}

function currentSlugText(value: unknown): string | undefined {
  const current =
    typeof value === 'string' ? value : (value as {current?: unknown} | undefined)?.current
  return typeof current === 'string' && current.trim() ? current : undefined
}

export const recurringPlaceholderField = defineField({
  name: 'recurringPlaceholder',
  title: 'Recurring placeholder state',
  type: 'object',
  hidden: true,
  readOnly: true,
  fields: [
    defineField({name: 'title', title: 'Generated title', type: 'string'}),
    defineField({name: 'syncedSlug', title: 'Synced slug', type: 'string'}),
    defineField({name: 'policyFlipped', title: 'Policy flipped', type: 'boolean'}),
  ],
})

export const recurringPlaceholderPatch: FormFollowUp = ({version, published}) => {
  const placeholder = readPlaceholder(version.recurringPlaceholder)
  if (!placeholder) return null

  // Once published with a real title (different from the generated placeholder title), clear
  // placeholder tracking so later edits never alter publicationPolicy or slug automatically.
  const publishedTitle = typeof published?.title === 'string' ? published.title.trim() : undefined
  if (published && publishedTitle !== placeholder.title) {
    return {unset: ['recurringPlaceholder']}
  }

  const setValues: Record<string, unknown> = {}
  const unsetPaths: string[] = []

  const currentTitle = typeof version.title === 'string' ? version.title.trim() : ''
  const currentSlug = currentSlugText(version.slug)
  const titleEdited = currentTitle.length > 0 && currentTitle !== placeholder.title

  // If the editor manually changed the slug away from the last auto-synced slug, stop tracking.
  let syncedSlug = placeholder.syncedSlug
  if (syncedSlug && currentSlug !== syncedSlug) {
    unsetPaths.push('recurringPlaceholder.syncedSlug')
    syncedSlug = undefined
  }

  if (titleEdited) {
    if (!placeholder.policyFlipped) {
      if (version.publicationPolicy === 'manual') {
        setValues.publicationPolicy = 'auto'
      }
      setValues['recurringPlaceholder.policyFlipped'] = true
    }

    if (syncedSlug && currentSlug === syncedSlug) {
      const candidate = slugify(currentTitle)
      if (candidate && candidate !== 'series' && candidate !== currentSlug) {
        setValues.slug = {_type: 'slug', current: candidate}
        setValues['recurringPlaceholder.syncedSlug'] = candidate
      }
    }
  }

  const patch: DocumentPatch = {}
  if (Object.keys(setValues).length) patch.set = setValues
  if (unsetPaths.length) patch.unset = unsetPaths
  return patch.set || patch.unset ? patch : null
}
