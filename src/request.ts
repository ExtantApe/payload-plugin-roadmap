import type { PayloadRequest } from 'payload'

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
 *
 * Built here rather than with Payload's `isolateObjectProperty`, which before Payload 3.71 read
 * through the proxy. A REST request is a real `Request`, whose `headers` and methods only work when
 * read and called on the `Request` itself, so every property is read with the request as receiver
 * and inherited methods are bound to it.
 */
export function childReq(req: PayloadRequest): PayloadRequest {
  let context: PayloadRequest['context'] = { ...req.context }
  return new Proxy(req, {
    get(target, p) {
      if (p === 'context') return context
      const value = Reflect.get(target, p, target)
      return typeof value === 'function' && !Object.prototype.hasOwnProperty.call(target, p) ? value.bind(target) : value
    },
    set(target, p, value) {
      if (p === 'context') {
        context = value
        return true
      }
      return Reflect.set(target, p, value, target)
    },
    has(target, p) {
      return p === 'context' || Reflect.has(target, p)
    },
    deleteProperty(target, p) {
      if (p === 'context') {
        context = {}
        return true
      }
      return Reflect.deleteProperty(target, p)
    },
  })
}

/** Options for one of the plugin's own writes: its hooks stand aside, on a request of its own. */
export const internalCall = (req?: PayloadRequest) => ({
  context: { roadmapInternal: true },
  ...(req ? { req: childReq(req) } : {}),
})
