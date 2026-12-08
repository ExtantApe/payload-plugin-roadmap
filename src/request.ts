import { isolateObjectProperty, type PayloadRequest } from 'payload'

/**
 * A request for one of the plugin's own nested writes. It shares the caller's user, headers, locale,
 * transaction and data loader, and has its own `context`: a copy of the caller's, so whatever the
 * nested call adds stays on the copy.
 *
 * Payload merges a nested call's `context` into the request it is given and leaves it there, and it
 * runs the documents of a bulk update in parallel on one request. Without a child request,
 * `roadmapInternal: true` set for one item's nested write would stay on the caller's request, so a
 * sibling item in the same bulk edit, or a later hook on that request, would skip the plugin's merge,
 * re-ask and adoption hooks.
 */
export function childReq(req: PayloadRequest): PayloadRequest {
  const child = isolateObjectProperty(req, ['context'])
  child.context = { ...req.context }
  return child
}

/** Options for one of the plugin's own writes: its hooks stand aside, on a request of its own. */
export const internalCall = (req?: PayloadRequest) => ({
  context: { roadmapInternal: true },
  ...(req ? { req: childReq(req) } : {}),
})
