// Subscribes to a document's stored draft and published versions via Sanity's public
// useDocumentStore hook, returning {draft: null, published: null, ready: false} until loaded.
import {useEffect, useState} from 'react'
import {useDocumentStore, type SanityDocumentLike} from 'sanity'

export type UseStoredVersions = (
  publishedId: string,
  typeName: string,
) => {draft: SanityDocumentLike | null; published: SanityDocumentLike | null; ready: boolean}

type StoredVersions = ReturnType<UseStoredVersions>

const EMPTY: StoredVersions = {draft: null, published: null, ready: false}

export function useStoredVersions(publishedId: string, typeName: string): StoredVersions {
  const documentStore = useDocumentStore()
  const key = `${typeName}:${publishedId}`
  const [state, setState] = useState<{key: string; value: StoredVersions; error?: unknown}>({
    key: '',
    value: EMPTY,
  })

  useEffect(() => {
    if (!publishedId) return
    const subscription = documentStore.pair.editState(publishedId, typeName).subscribe({
      next: (next) => {
        setState((prev) =>
          prev.key === key &&
          prev.error === undefined &&
          prev.value.draft === next.draft &&
          prev.value.published === next.published &&
          prev.value.ready === next.ready
            ? prev
            : {
                key,
                value: {
                  draft: next.draft,
                  published: next.published,
                  ready: next.ready,
                },
              },
        )
      },
      error: (error: unknown) => {
        setState({key, value: EMPTY, error})
      },
    })
    return () => subscription.unsubscribe()
  }, [documentStore, key, publishedId, typeName])

  if (state.key === key && state.error !== undefined) throw state.error
  return state.key === key ? state.value : EMPTY
}
