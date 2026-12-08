import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import {
  buildConfig,
  createLocalReq,
  getPayload,
  handleEndpoints,
  type CollectionConfig,
  type Config,
  type Payload,
  type PayloadRequest,
  type SanitizedConfig,
} from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { castVote, mergeItems, recountVotes, requestItem, roadmapPlugin } from '../src/index.js'
import { childReq } from '../src/request.js'

// The plugin's own nested writes get a request of their own, so the flag that tells its hooks to stand
// aside never stays on the caller's request or reaches a sibling in a bulk edit.
// Real Payload on an in-memory MongoDB replica set. Made-up example.com people and items only.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const DB = 'roadmap-request'
const PASSWORD = 'a-made-up-test-password'
const HOLD_MS = 10_000

let mongo: MongoMemoryReplSet
let payload: Payload
let config: SanitizedConfig
let curator: Doc
let voters: Doc[]

/** What the test hooks saw, and the gate that holds one bulk sibling open. */
const probe = {
  held: '',
  sibling: '',
  heldMerged: undefined as undefined | (() => void),
  siblingDone: undefined as undefined | (() => void),
  heldMergedP: Promise.resolve(),
  siblingDoneP: Promise.resolve(),
  seen: [] as { id: string; hook: string; internal: unknown }[],
  reset(held: string, sibling: string) {
    this.held = held
    this.sibling = sibling
    this.seen = []
    this.heldMergedP = new Promise<void>((r) => (this.heldMerged = r))
    this.siblingDoneP = new Promise<void>((r) => (this.siblingDone = r))
  },
}

/** Waits for a gate, failing loudly instead of hanging if Payload ran the documents one after another. */
const wait = (p: Promise<void>, what: string) =>
  Promise.race([p, new Promise<void>((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), HOLD_MS))])

/**
 * Test hooks on items, after the plugin's own. They act only on the outer bulk edit (the item gaining
 * `mergedInto`), never on the plugin's nested writes to the same item.
 */
const addProbe = (config: Config): Config => ({
  ...config,
  collections: (config.collections ?? []).map((c): CollectionConfig =>
    c.slug !== 'roadmap-items'
      ? c
      : {
          ...c,
          hooks: {
            ...c.hooks,
            beforeChange: [
              ...(c.hooks?.beforeChange ?? []),
              async ({ data, originalDoc, context }) => {
                if (!context.probe || !data.mergedInto || originalDoc?.mergedInto) return data
                const id = String(originalDoc?.id)
                // The sibling starts only once the held item has finished its merge and is still open.
                if (id === probe.sibling) await wait(probe.heldMergedP, 'the held item')
                probe.seen.push({ id, hook: 'beforeChange', internal: context.roadmapInternal })
                return data
              },
            ],
            afterChange: [
              ...(c.hooks?.afterChange ?? []),
              async ({ doc, previousDoc, context }) => {
                if (!context.probe || !doc.mergedInto || previousDoc?.mergedInto) return doc
                const id = String(doc.id)
                probe.seen.push({ id, hook: 'afterChange', internal: context.roadmapInternal })
                if (id === probe.held) {
                  probe.heldMerged!()
                  await wait(probe.siblingDoneP, 'the sibling')
                }
                if (id === probe.sibling) probe.siblingDone!()
                return doc
              },
            ],
          },
        },
  ),
})

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  config = await buildConfig({
    secret: 'test-secret-not-for-production',
    telemetry: false,
    typescript: { autoGenerate: false },
    db: mongooseAdapter({ url: mongo.getUri(DB), ensureIndexes: true }),
    collections: [{ slug: 'users', auth: true, fields: [{ name: 'role', type: 'text' }] }],
    serverURL: 'http://localhost:3000',
    plugins: [roadmapPlugin({ access: { manage: ({ req }) => (req.user as Doc | null)?.role === 'curator' } }), addProbe],
  })
  payload = await getPayload({ key: DB, config })
  // Build every collection and index before the first transaction, as a site's start does.
  const models = (payload.db as unknown as { collections: Record<string, { ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.ensureIndexes()
  const user = (email: string, role = 'voter') =>
    payload.create({ collection: 'users', data: { email, password: PASSWORD, role } as never }) as Promise<Doc>
  curator = { ...(await user('curator@example.com', 'curator')), collection: 'users' }
  // One at a time: the first writes create the collections, which a transaction can't do in parallel.
  voters = []
  for (const v of ['r1', 'r2', 'r3', 'r4']) voters.push(await user(`${v}@example.com`))
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

const item = async (title: string) => String((await requestItem(payload, { board: 'features', title })).item.id)
const getItem = (id: string) => payload.findByID({ collection: 'roadmap-items' as never, id, depth: 0, overrideAccess: true }) as Promise<Doc>
const votesOn = async (id: string) =>
  (await payload.find({ collection: 'roadmap-votes' as never, where: { item: { equals: id } }, pagination: false, depth: 0, overrideAccess: true })).docs.length

describe('childReq', () => {
  it('shares the caller’s user and transaction but keeps context changes to itself', async () => {
    const req = await createLocalReq({ context: { caller: 'site' }, user: curator as never }, payload)
    req.transactionID = 'made-up-transaction'
    const child = childReq(req)
    child.context = { ...child.context, roadmapInternal: true }
    child.context.extra = 1
    expect(child.user).toBe(req.user)
    expect(child.transactionID).toBe('made-up-transaction')
    expect(child.payload).toBe(payload)
    expect(child.context).toEqual({ caller: 'site', roadmapInternal: true, extra: 1 })
    expect(req.context).toEqual({ caller: 'site' })
  })
})

describe('childReq over a REST request', () => {
  it('reads headers and calls methods on a real Request, and keeps context changes to itself', async () => {
    const request = new Request('http://localhost:3000/api/roadmap-votes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-made-up': 'yes' },
      body: JSON.stringify({ note: 'Made-up body' }),
    })
    const req = Object.assign(request, { context: { caller: 'rest' }, payload }) as unknown as PayloadRequest
    const child = childReq(req)
    expect(child.headers.get('x-made-up')).toBe('yes')
    expect(child.method).toBe('POST')
    expect(await (child as unknown as Request).clone().json()).toEqual({ note: 'Made-up body' })
    // Payload's own local request reads the headers of the request it is given.
    const local = await createLocalReq({ context: { roadmapInternal: true }, req: child }, payload)
    expect(local.headers.get('content-type')).toBe('application/json')
    expect(child.context).toEqual({ caller: 'rest', roadmapInternal: true })
    expect(req.context).toEqual({ caller: 'rest' })
  })
})

/** A REST call through Payload's own handler, so `req` is a real Request as on a site. */
const rest = async (method: string, path: string, body?: unknown, token?: string) => {
  const res = await handleEndpoints({
    config: Promise.resolve(config),
    payloadInstanceCacheKey: DB,
    request: new Request(`http://localhost:3000/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `JWT ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  } as never)
  return { status: res.status, body: (await res.json()) as Doc }
}
/** Signs in through the users collection's REST endpoint and returns the token. */
const USERS = 'users'
const login = async (email: string) => (await rest('POST', `/${USERS}/login`, { email, password: PASSWORD })).body.token as string

describe('REST calls that run the plugin’s nested writes', () => {
  it('a voter’s vote is counted and a curator’s merge completes', async () => {
    const [voted, from, into] = [await item('Made-up REST vote'), await item('Made-up REST from'), await item('Made-up REST into')]
    const vote = await rest('POST', '/roadmap-votes', { item: voted }, await login('r1@example.com'))
    expect(vote.status).toBe(201)
    expect(await getItem(voted)).toMatchObject({ voteCount: 1 })

    await castVote(payload, { item: from, user: String(voters[1]!.id) })
    const merge = await rest('PATCH', `/roadmap-items/${from}?depth=0`, { mergedInto: into }, await login('curator@example.com'))
    expect(merge.status).toBe(200)
    expect(await getItem(from)).toMatchObject({ hidden: true, voteCount: 0 })
    expect(await getItem(into)).toMatchObject({ voteCount: 1 })
  }, 60_000)
})

describe('the plugin’s nested writes on a caller’s request', () => {
  it('leave the caller’s context as it was after a merge and a recount', async () => {
    const [from, into] = [await item('Made-up request one'), await item('Made-up request two')]
    await castVote(payload, { item: from, user: String(voters[0]!.id) })
    const req = await createLocalReq({ context: { caller: 'site' } }, payload)
    await mergeItems(payload, { from, into, req: req as PayloadRequest })
    await recountVotes(payload, into, req as PayloadRequest)
    expect(req.context).toEqual({ caller: 'site' })
    expect(await votesOn(into)).toBe(1)
  })

  it('keep a held bulk sibling’s internal flag away from the other, and each item in a staff bulk edit runs its own hooks', async () => {
    const [held, sibling, target] = [await item('Made-up held item'), await item('Made-up sibling item'), await item('Made-up target item')]
    const [r1, r2, r3, r4] = voters.map((v) => String(v!.id)) as [string, string, string, string]
    for (const user of [r1, r2]) await castVote(payload, { item: held, user })
    for (const user of [r3, r4]) await castVote(payload, { item: sibling, user })
    probe.reset(held, sibling)

    // A curator merges both into the target in one bulk edit, on one shared request.
    const req = await createLocalReq({ context: { probe: true }, user: curator as never }, payload)
    const result = await payload.update({
      collection: 'roadmap-items' as never,
      where: { id: { in: [held, sibling] } },
      data: { mergedInto: target } as never,
      overrideAccess: false,
      req,
    })
    expect(result.errors).toEqual([])

    // The sibling ran while the held item was open, after the held item's nested writes, and never saw the flag.
    expect(probe.seen).toEqual([
      { id: held, hook: 'beforeChange', internal: undefined },
      { id: held, hook: 'afterChange', internal: undefined },
      { id: sibling, hook: 'beforeChange', internal: undefined },
      { id: sibling, hook: 'afterChange', internal: undefined },
    ])
    // Each item ran its own merge: votes moved, hidden, pointing at the target, and the target recounted.
    for (const id of [held, sibling]) {
      expect(await votesOn(id)).toBe(0)
      expect(await getItem(id)).toMatchObject({ hidden: true, voteCount: 0 })
    }
    expect(await votesOn(target)).toBe(4)
    expect(await getItem(target)).toMatchObject({ voteCount: 4, voterCount: 4 })
    // And the curator's request still carries only what the caller put on it.
    expect(req.context).toEqual({ probe: true })
  }, 60_000)
})
