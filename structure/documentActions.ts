import {useToast} from '@sanity/ui/toast'
import {Copy, Eye} from 'lucide-react'
import {useState} from 'react'
import {
  getPublishedId,
  useClient,
  useDocumentStore,
  useWorkspace,
  validateDocument,
  type DocumentActionComponent,
  type EditStateFor,
  type OperationsAPI,
  type SanityDocument,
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

type Subscribable<T> = {
  subscribe: (observer: {next: (value: T) => void; error?: (err: unknown) => void}) => {
    unsubscribe: () => void
  }
}

function firstMatching<T>(
  observable: Subscribable<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let subscription: {unsubscribe: () => void} | undefined
    const timer = setTimeout(() => {
      finish(() => reject(new Error('Timed out waiting for Studio to sync before publishing.')))
    }, timeoutMs)

    const finish = (cb: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      subscription?.unsubscribe()
      cb()
    }

    subscription = observable.subscribe({
      next: (value) => {
        if (predicate(value)) finish(() => resolve(value))
      },
      error: (err) => finish(() => reject(err)),
    })
    if (settled) subscription.unsubscribe()
  })
}

export type ClearPlaceholderPublishDeps = {
  useClientHook?: typeof useClient
  useDocumentStoreHook?: typeof useDocumentStore
  useWorkspaceHook?: typeof useWorkspace
  useToastHook?: typeof useToast
  validate?: typeof validateDocument
}

// Wraps Sanity's Publish action on mediaItem so publishing a recurring Sunday placeholder after
// replacing its title validates the synced draft first and then unsets recurringPlaceholder +
// publishes in ONE atomic Sanity Actions transaction. If validation fails or Content Lake rejects
// publication, the draft is never mutated and retains recurringPlaceholder intact.
export function wrapPublishToClearPlaceholder(
  originalPublishAction: DocumentActionComponent,
  deps: ClearPlaceholderPublishDeps = {},
): DocumentActionComponent {
  const readClient = deps.useClientHook ?? useClient
  const readDocumentStore = deps.useDocumentStoreHook ?? useDocumentStore
  const readWorkspace = deps.useWorkspaceHook ?? useWorkspace
  const readToast = deps.useToastHook ?? useToast
  const runValidate = deps.validate ?? validateDocument

  const ClearPlaceholderPublishAction: DocumentActionComponent = (props) => {
    const client = readClient({apiVersion: '2025-02-19'})
    const documentStore = readDocumentStore()
    const workspace = readWorkspace()
    const toast = readToast()
    const [publishing, setPublishing] = useState(false)
    const original = originalPublishAction(props)
    if (!original) return null

    return {
      ...original,
      disabled: Boolean(original.disabled) || publishing,
      onHandle: async () => {
        if (original.disabled || publishing) return
        const candidate = props.version ?? props.draft ?? props.published
        if (!shouldClearRecurringPlaceholderOnPublish(candidate) || props.release) {
          original.onHandle?.()
          return
        }

        const publishedId = getPublishedId(props.id)
        setPublishing(true)
        try {
          // 1. Flush any buffered form edits to Content Lake and wait for consistency.
          const ops = await firstMatching<OperationsAPI>(
            documentStore.pair.editOperations(publishedId, props.type),
            (value) => value.commit.disabled !== 'NOT_READY',
          )
          if (!ops.commit.disabled) {
            ops.commit.execute()
          }
          await firstMatching<boolean>(
            documentStore.pair.consistencyStatus(publishedId, props.type),
            (consistent) => consistent === true,
          )

          // 2. Read the committed draft and published snapshots.
          const state = await firstMatching<EditStateFor>(
            documentStore.pair.editState(publishedId, props.type),
            (value) => value.ready === true,
          )
          const draft = state.draft as SanityDocument | null
          const published = state.published as SanityDocument | null
          if (!draft || !shouldClearRecurringPlaceholderOnPublish(draft)) {
            original.onHandle?.()
            return
          }

          // 3. Re-run Studio's full validation on the exact draft about to publish. Refuse without
          // mutating the draft if any error marker is present.
          const markers = await runValidate({
            document: draft,
            workspace,
            environment: 'studio',
            getDocumentExists: ({id}) =>
              client
                .withConfig({perspective: 'published'})
                .fetch<boolean>(`defined(*[_id == $id][0]._id)`, {id}),
          })
          if (markers.some((marker) => marker.level === 'error')) {
            toast.push({
              status: 'error',
              title: 'Validation issues',
              description: 'Fix validation errors before publishing.',
            })
            return
          }

          // 4. Unset recurringPlaceholder and publish in one atomic Sanity Actions transaction.
          await client.action([
            {
              actionType: 'sanity.action.document.edit',
              draftId: draft._id,
              publishedId,
              patch: {
                ...(typeof draft._rev === 'string' && draft._rev
                  ? {ifRevisionID: draft._rev}
                  : {}),
                unset: ['recurringPlaceholder'],
              },
            },
            {
              actionType: 'sanity.action.document.publish',
              draftId: draft._id,
              publishedId,
              ...(typeof published?._rev === 'string' && published._rev
                ? {ifPublishedRevisionId: published._rev}
                : {}),
            },
          ])
          props.onComplete()
        } catch (error) {
          toast.push({
            status: 'error',
            title: 'Could not publish',
            description: error instanceof Error ? error.message : undefined,
          })
        } finally {
          setPublishing(false)
        }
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
