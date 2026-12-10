import {useToast} from '@sanity/ui/toast'
import {Copy, Eye} from 'lucide-react'
import {useEffect, useRef, useState} from 'react'
import {
  getPublishedId,
  useClient,
  useDocumentStore,
  type DocumentActionComponent,
  type OperationsAPI,
} from 'sanity'
import {useRouter} from 'sanity/router'
import {duplicateWithFreshIds} from '../schemaTypes/media/duplicate'
import {shouldClearRecurringPlaceholderOnPublish} from '../schemaTypes/media/recurringPlaceholder'
import {createDocumentPreviewUrl, documentSlug, previewableTypes} from './preview'

// Stands in for Sanity's Duplicate on the editorial types. duplicateWithFreshIds makes the copy,
// and the harness tests it there. This shell only picks the source and opens the copy. The copy
// is a draft even with a release pinned, so it opens outside that release.
export const FreshIdDuplicateAction: DocumentActionComponent = (props) => {
  const client = useClient({apiVersion: '2025-02-19'})
  const {navigateIntent} = useRouter()
  const toast = useToast()
  const [duplicating, setDuplicating] = useState(false)
  // As Sanity's Duplicate does: the open release version, else the draft, else the published one.
  const source = props.version ?? props.draft ?? props.published
  return {
    label: duplicating ? 'Duplicating…' : 'Duplicate',
    icon: Copy,
    disabled: duplicating || !props.ready || !source,
    title:
      props.ready && !source
        ? "This document hasn't been saved yet, so there's nothing to copy."
        : undefined,
    onHandle: async () => {
      if (!source) return
      setDuplicating(true)
      try {
        const copy = await duplicateWithFreshIds(client, source)
        navigateIntent('edit', {id: getPublishedId(copy._id), type: copy._type})
      } catch (error) {
        toast.push({
          status: 'error',
          title: "The copy couldn't be made",
          description: error instanceof Error ? error.message : undefined,
        })
      } finally {
        setDuplicating(false)
      }
    },
  }
}
// Sanity's name for Duplicate. Sanity copies it into the action's state, and its Canvas guard
// disables any action without a name it knows on a document linked to Canvas.
FreshIdDuplicateAction.action = 'duplicate'
FreshIdDuplicateAction.displayName = 'FreshIdDuplicateAction'

// Wraps Sanity's Publish action on mediaItem so publishing a recurring Sunday placeholder after
// replacing its title unsets recurringPlaceholder as part of the same publish flow. Sanity's
// documentStore serializes pair operations per publishedId and flushes draft patches before
// calling the publish action, so the published document never retains the placeholder marker.
export function wrapPublishToClearPlaceholder(
  originalPublishAction: DocumentActionComponent,
  readDocumentStore: typeof useDocumentStore = useDocumentStore,
): DocumentActionComponent {
  const ClearPlaceholderPublishAction: DocumentActionComponent = (props) => {
    const documentStore = readDocumentStore()
    const opsRef = useRef<OperationsAPI | null>(null)
    useEffect(() => {
      const subscription = documentStore.pair
        .editOperations(props.id, props.type, props.release)
        .subscribe({
          next: (ops) => {
            opsRef.current = ops
          },
        })
      return () => {
        subscription.unsubscribe()
        opsRef.current = null
      }
    }, [documentStore, props.id, props.release, props.type])

    const original = originalPublishAction(props)
    if (!original) return null
    return {
      ...original,
      onHandle: () => {
        const candidate = props.version ?? props.draft ?? props.published
        if (shouldClearRecurringPlaceholderOnPublish(candidate)) {
          const ops = opsRef.current
          if (ops && !ops.patch.disabled) {
            ops.patch.execute([{unset: ['recurringPlaceholder']}])
          }
        }
        original.onHandle?.()
      },
    }
  }
  ClearPlaceholderPublishAction.action = 'publish'
  ClearPlaceholderPublishAction.displayName = 'ClearPlaceholderPublishAction'
  return ClearPlaceholderPublishAction
}

export const PreviewAction: DocumentActionComponent = (props) => {
  const client = useClient({apiVersion: '2025-02-19'})
  if (!previewableTypes.has(props.type)) return null

  const document = props.draft || props.published
  return {
    label: 'Preview',
    icon: Eye,
    disabled: !documentSlug(document),
    onHandle: async () => {
      if (!document) return
      // Open while handling the click so browsers allow the new tab.
      const tab = window.open('about:blank', '_blank')
      if (tab) tab.opener = null
      try {
        const url = await createDocumentPreviewUrl(client, document)
        if (tab) tab.location.replace(url)
        else window.location.assign(url)
      } catch {
        tab?.close()
        window.alert('Preview could not be opened. Check your Sanity connection and permissions.')
      } finally {
        props.onComplete()
      }
    },
  }
}
