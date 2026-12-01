import {
  MutationCache,
  QueryClient,
  type DefaultError,
  type DefaultedQueryObserverOptions,
  type Mutation,
  type MutationOptions,
  type MutationState,
  type QueryKey,
  type QueryObserverOptions
} from '@tanstack/react-query'
import { beginWork, endWork, hasDebugSink, withinWork } from './hooks'

/**
 * A QueryClient whose queries and mutations open a work span.
 *
 * TanStack has no global queryFn wrapper, and neither `defaultOptions` nor
 * `QueryCache.build` can supply one: a query-level `queryFn` replaces a default,
 * and `Query.fetch(observerOptions)` re-applies the original function over
 * whatever `build` stored. `defaultQueryOptions` is the one place every path
 * goes through (observers, `fetchQuery`, `prefetchQuery`, infinite queries) and
 * its result is what the fetch actually calls, so the wrapper goes there.
 *
 * A mutation has no equivalent overwrite: `Mutation.execute` runs the function
 * the cache stored, so `MutationCache.build` is enough and stays the seam.
 *
 * Nothing is wrapped until the debug sink exists, which is a dev build only.
 * Without it the options object comes back untouched: no closure, no key
 * formatting, not even a wrapper call.
 *
 * The parent is attached only during the synchronous prefix of the function,
 * which is where the RPC bridge opens its span. See `hooks.ts`.
 */

const TRACED = Symbol('debug.work')

function queryLabel(key: QueryKey): string {
  return key.length > 0 ? JSON.stringify(key) : 'query'
}

function mutationLabel(key: readonly unknown[] | undefined): string {
  return key && key.length > 0 ? `mutation ${JSON.stringify(key)}` : 'mutation'
}

async function traced<T>(name: () => string, input: () => unknown, run: () => Promise<T>): Promise<T> {
  const handle = beginWork(name, input)
  if (!handle) return run()
  try {
    const value = await withinWork(handle, run)
    endWork(handle, null)
    return value
  } catch (error) {
    endWork(handle, {
      message: error instanceof Error ? error.message : String(error)
    })
    throw error
  }
}

function isTraced(fn: unknown): boolean {
  return typeof fn === 'function' && TRACED in fn
}

function markTraced<F extends (...args: never[]) => unknown>(fn: F): F {
  Object.defineProperty(fn, TRACED, { value: true })
  return fn
}

export class TracedQueryClient extends QueryClient {
  override defaultQueryOptions<
    TQueryFnData = unknown,
    TError = DefaultError,
    TData = TQueryFnData,
    TQueryData = TQueryFnData,
    TQueryKey extends QueryKey = QueryKey,
    TPageParam = never
  >(
    options:
      | QueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey, TPageParam>
      | DefaultedQueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey>
  ): DefaultedQueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey> {
    const defaulted = super.defaultQueryOptions(options)
    if (!hasDebugSink()) return defaulted
    const queryFn = defaulted.queryFn
    if (typeof queryFn !== 'function' || isTraced(queryFn)) return defaulted

    const wrapped = markTraced((context: Parameters<typeof queryFn>[0]) =>
      traced(
        () => queryLabel(defaulted.queryKey),
        () => ({ queryKey: defaulted.queryKey }),
        () => Promise.resolve(queryFn(context))
      )
    ) as typeof queryFn
    return { ...defaulted, queryFn: wrapped }
  }
}

export class TracedMutationCache extends MutationCache {
  override build<TData, TError, TVariables, TOnMutateResult>(
    client: QueryClient,
    options: MutationOptions<TData, TError, TVariables, TOnMutateResult>,
    state?: MutationState<TData, TError, TVariables, TOnMutateResult>
  ): Mutation<TData, TError, TVariables, TOnMutateResult> {
    const mutationFn = options.mutationFn
    if (!hasDebugSink() || typeof mutationFn !== 'function' || isTraced(mutationFn)) {
      return super.build(client, options, state)
    }

    const wrapped = markTraced((...args: Parameters<typeof mutationFn>) =>
      traced(
        () => mutationLabel(options.mutationKey),
        () => ({ mutationKey: options.mutationKey ?? null, variables: args[0] }),
        () => Promise.resolve(mutationFn(...args))
      )
    )
    return super.build(client, { ...options, mutationFn: wrapped }, state)
  }
}
