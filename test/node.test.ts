import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DHT from 'hyperdht'
import createTestnet from 'hyperdht/testnet'
import { afterAll, beforeAll, expect, onTestFailed, test } from 'vitest'
import { createHub } from '../src/forwarder/hub'
import { createNode } from '../src/main/node'
import { type RelayLimits, HOSTED_LIMITS, createNet, relayKeyPair, startBlindRelay } from '../src/main/network'
import { CALL_VERSION, type Event, type Group, type Msg, cleanProfile, dmId, isHandle, keyTail, mutedNow, normHandle, stack, versionOf } from '../src/shared/protocol'
import { inviteKeyPair, joinProof, signOp } from '../src/shared/server'
import { makeInvite, parseInvite } from '../src/shared/invite'
import { EDIT_WINDOW, signChange } from '../src/shared/edits'
import { heldFrom, mergeGroup, missing, noteNat, signAdd, signLeft, signMsg, signPresence, validGroup, verifyAdd, verifyMsg, verifyPresence, withNat } from '../src/shared/sync'

test('a tampered or re-attributed message fails verification', () => {
  const a = DHT.keyPair()
  const b = DHT.keyPair()
  const m = signMsg({ conv: 'c', author: a.publicKey.toString('hex'), seq: 1, ts: 1, text: 'hi' }, a.secretKey)
  expect(verifyMsg(m)).toBe(true)
  expect(verifyMsg({ ...m, text: 'bye' })).toBe(false)
  expect(verifyMsg({ ...m, author: b.publicKey.toString('hex') })).toBe(false)
})

test('a presence note verifies only as signed, by its author, and not dated far ahead', () => {
  const kp = DHT.keyPair()
  const gid = 'ab'.repeat(16)
  const p = signPresence(1000, gid, 'ab12ab12ab12ab12', kp)
  expect(verifyPresence(p, 1000)).toBe(true)
  expect(verifyPresence({ ...p, call: null }, 1000)).toBe(false) // the call is signed too
  expect(verifyPresence({ ...p, v: 'cd12ab12ab12ab12' }, 1000)).toBe(false) // and the profile version
  expect(verifyPresence({ ...p, key: DHT.keyPair().publicKey.toString('hex') }, 1000)).toBe(false)
  expect(verifyPresence(signPresence(1000 + 61000, null, 'ab12ab12ab12ab12', kp), 1000)).toBe(false)
  expect(verifyPresence(signPresence(1000, 'not a group', 'ab12ab12ab12ab12', kp), 1000)).toBe(false)
  const vc = 'ab'.repeat(16) + '.' + 'cd'.repeat(16) // a server voice channel's call
  expect(verifyPresence(signPresence(1000, vc, 'ab12ab12ab12ab12', kp), 1000)).toBe(true)
  for (const bad of [vc + '.', vc.toUpperCase(), 'ab'.repeat(16) + '.', vc.replace('.', '_')]) expect(verifyPresence(signPresence(1000, bad, 'ab12ab12ab12ab12', kp), 1000)).toBe(false)
})

test('a presence note carries nat under its own signature, taken only when that checks out, and older copies still take the note', () => {
  const kp = DHT.keyPair()
  const plain = signPresence(1000, null, 'ab12ab12ab12ab12', kp)
  const p = withNat(plain, 'strict', kp.secretKey)
  expect(verifyPresence(p, 1000)).toBe(true) // the note's own signature is untouched, which is all an older copy checks
  expect(noteNat(p)).toBe('strict')
  expect(noteNat(plain)).toBeNull()
  expect(noteNat({ ...p, nsig: undefined })).toBeNull()
  expect(noteNat({ ...p, nat: 'ok' })).toBeNull()
  expect(noteNat({ ...p, nsig: 'ab'.repeat(64) })).toBeNull()
  expect(noteNat({ ...p, at: 1001 })).toBeNull() // bound to the note's time, so an old nat cannot ride a newer note
  expect(noteNat(withNat(plain, 'strict', DHT.keyPair().secretKey))).toBeNull() // signed by someone else
  expect(noteNat({ ...p, nat: 'odd' as any })).toBeNull()
})

test('a message must carry a time a date can show', () => {
  const kp = DHT.keyPair()
  const at = (ts: number) => signMsg({ conv: 'c', author: kp.publicKey.toString('hex'), seq: 1, ts, text: 'x' }, kp.secretKey)
  expect(verifyMsg(at(Date.now()))).toBe(true)
  for (const ts of [1e300, 8.64e15, -1, 0, 1.5]) expect(verifyMsg(at(ts))).toBe(false)
})

test('missing returns only what the peer lacks', () => {
  const log = [1, 2, 3].map((seq) => ({ conv: 'c', author: 'x', seq, ts: 0, text: '', sig: '' }))
  expect(missing(log, { x: 2 }).map((m) => m.seq)).toEqual([3])
  expect(missing(log, {}).length).toBe(3)
})

test('a peer may only say we already had its own messages or ours, never those of anyone else', () => {
  const [me, peer, other] = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]
  const ours = { [peer]: 2, [other]: 1 }
  const theirs = { [peer]: 9 }
  expect(heldFrom({ [peer]: 5, [me]: 4, [other]: 900 }, peer, me, theirs, ours, 4)).toEqual([[peer, 5], [me, 4]])
  expect(heldFrom({ [peer]: 10 }, peer, me, theirs, ours, 4)).toEqual([]) // more than they say they hold
  expect(heldFrom({ [peer]: 1 }, peer, me, theirs, ours, 4)).toEqual([]) // we already have that much
  expect(heldFrom({ [me]: 5 }, peer, me, theirs, ours, 4)).toEqual([]) // more of ours than any peer ever confirmed
  expect(heldFrom('nonsense', peer, me, theirs, ours, 4)).toEqual([])
})

test('group merge converges whichever side merges first', () => {
  const a: Group = { id: 'g', name: 'old', members: ['a', 'b'], updatedAt: 1 }
  const b: Group = { id: 'g', name: 'new', members: ['a', 'c'], updatedAt: 2 }
  expect(mergeGroup(a, b)).toEqual(mergeGroup(b, a))
  expect(mergeGroup(a, b)).toEqual({ id: 'g', name: 'new', members: ['a', 'b', 'c'], updatedAt: 2, adds: {}, left: {} })
})

test('a group invite only verifies for the member and group it was signed for', () => {
  const kp = DHT.keyPair()
  const add = signAdd('g1', 'bob', kp)
  expect(verifyAdd('g1', 'bob', add)).toBe(true)
  expect(verifyAdd('g1', 'eve', add)).toBe(false)
  expect(verifyAdd('g2', 'bob', add)).toBe(false)
  expect(verifyAdd('g1', 'bob', { ...add, by: DHT.keyPair().publicKey.toString('hex') })).toBe(false)
})

test('profiles from peers are capped and unsafe pictures dropped', () => {
  const png = 'data:image/png;base64,AAAA'
  expect(cleanProfile({ name: ' Ann ', about: 5, avatar: png })).toEqual({ handle: '', name: 'Ann', about: '', avatar: png })
  expect(cleanProfile({ name: 'x'.repeat(99), avatar: 'data:image/svg+xml;base64,AAAA' })).toEqual({ handle: '', name: 'x'.repeat(40), about: '', avatar: '' })
  expect(cleanProfile({ name: 'a', avatar: 'https://example.com/a.png' }).avatar).toBe('')
  expect(cleanProfile(null)).toEqual({ handle: '', name: '', about: '', avatar: '' })
  expect(cleanProfile({ handle: 'ann#0042' }).handle).toBe('ann#0042')
  expect(cleanProfile({ handle: '<b>ann</b>#1' }).handle).toBe('')
})

test('friend IDs are username#1234 and forgiving to type', () => {
  expect(isHandle('ann_b.1#0042')).toBe(true)
  expect(isHandle('ann#42')).toBe(false)
  expect(isHandle('a#1234')).toBe(false)
  expect(isHandle('Ann#1234')).toBe(false)
  expect(normHandle(' Ann #1234 ')).toBe('ann#1234')
})

test('a conversation is muted for good or until its end time', () => {
  const st = { muted: { a: true, b: 2000, c: 1000 } } as any
  expect(mutedNow(st, 'a', 1500)).toBe(true)
  expect(mutedNow(st, 'b', 1500)).toBe(true)
  expect(mutedNow(st, 'c', 1500)).toBe(false)
  expect(mutedNow(st, 'd', 1500)).toBe(false)
})

test('a key tail is the last six characters, upper case', () => {
  expect(keyTail('ab'.repeat(29) + 'a3f9c2')).toBe('A3F9C2')
})

// Three real nodes on a local DHT: friends, direct chat, offline delivery, groups.
let testnet: any
const nodes: { node: ReturnType<typeof createNode> }[] = []
// Each node's diagnostics, printed when its test fails: some failures only happen on the slower GitHub runner, and this
// is the only way to see why there.
function start(dir = mkdtempSync(join(tmpdir(), 'eleusinia-')), keyPair = DHT.keyPair(), opts: Partial<Parameters<typeof createNode>[0]> = {}) {
  const key = keyPair.publicKey.toString('hex') as string
  const t0 = Date.now()
  const events: string[] = []
  const diag = (_area: string, text: string) => events.push(`${((Date.now() - t0) / 1000).toFixed(1)} ${text}`)
  onTestFailed(() => console.log([`--- …${key.slice(-6)}`, ...events.slice(-40)].join(String.fromCharCode(10))))
  const node = createNode({ dir, keyPair, emit: () => {}, dht: { bootstrap: testnet.bootstrap }, redialMs: 300, diag, ...opts })
  const n = { node, dir, keyPair, key }
  nodes.push(n)
  return n
}
const until = (ok: () => boolean) => expect.poll(ok, { timeout: 20000, interval: 100 }).toBe(true)
const texts = (n: { node: any }, conv: string) => n.node.history(conv).msgs.map((m: any) => m.text)

beforeAll(async () => {
  testnet = await createTestnet(10)
})
afterAll(async () => {
  await Promise.all(nodes.map((n) => n.node.destroy()))
  await testnet.destroy()
})

test('friends, chat, offline delivery and groups end to end', async () => {
  const a = start()
  let b = start()
  const c = start()
  await a.node.setProfile({ username: 'ann', name: 'Ann', about: 'hi there', avatar: '' })
  await Promise.all([named(b), named(c)])

  // A stranger cannot message before being accepted
  a.node.addFriend(b.key)
  await until(() => b.node.state().friends[a.key] === 'incoming')
  expect(b.node.state().profiles[a.key]).toEqual({ handle: a.node.state().profile.handle, name: 'Ann', about: 'hi there', avatar: '' })
  expect(() => a.node.send(dmId(a.key, b.key), 'too early')).toThrow()

  b.node.addFriend(a.key) // accept
  await until(() => a.node.state().friends[b.key] === 'friend' && a.node.state().online.includes(b.key))

  const dm = dmId(a.key, b.key)
  a.node.send(dm, 'hello')
  await until(() => texts(b, dm).includes('hello'))
  await until(() => a.node.history(dm).acked === 1)

  // Recipient offline: message stays pending, then arrives when they return
  await b.node.destroy()
  await until(() => !a.node.state().online.includes(b.key))
  a.node.send(dm, 'while you were out')
  expect(a.node.history(dm).acked).toBe(1)
  b = start(b.dir, b.keyPair)
  await until(() => texts(b, dm).includes('while you were out'))
  await until(() => a.node.history(dm).acked === 2)

  // Group: B and C are not friends with each other but can talk in A's group
  a.node.addFriend(c.key)
  await until(() => c.node.state().friends[a.key] === 'incoming')
  c.node.addFriend(a.key)
  await until(() => a.node.state().friends[c.key] === 'friend')
  const gid = a.node.createGroup('trio', [b.key, c.key])
  await until(() => !!b.node.state().groups[gid] && !!c.node.state().groups[gid])
  c.node.send(gid, 'from c')
  await until(() => texts(b, gid).includes('from c') && texts(a, gid).includes('from c'))
  expect(b.node.state().friends[c.key]).not.toBe('friend')

  // Author goes offline; a member who was away catches up from another member
  await b.node.destroy()
  await until(() => !c.node.state().online.includes(b.key))
  c.node.send(gid, 'b missed this')
  await until(() => texts(a, gid).includes('b missed this'))
  await c.node.destroy()
  b = start(b.dir, b.keyPair)
  await until(() => texts(b, gid).includes('b missed this'))
}, 120000)

type N = { node: ReturnType<typeof createNode>; dir: string; keyPair: any; key: string }
// Strangers cannot link, so a request travels through the DHT, which needs a profile, as every real user has.
const named = async (n: N) => {
  if (!n.node.state().profile.handle) await n.node.setProfile({ username: 'u' + n.key.slice(0, 6), name: 'U' })
}
async function befriend(x: N, y: N) {
  await Promise.all([named(x), named(y)])
  x.node.addFriend(y.key)
  await until(() => y.node.state().friends[x.key] === 'incoming')
  y.node.addFriend(x.key)
  await until(() => x.node.state().friends[y.key] === 'friend' && x.node.state().online.includes(y.key))
}
const restart = (n: N) => start(n.dir, n.keyPair)

test('a direct message survives the sender restarting before the recipient returns', async () => {
  let a = start()
  let b = start()
  await befriend(a, b)
  const dm = dmId(a.key, b.key)
  await b.node.destroy()
  a.node.send(dm, 'one')
  a.node.send(dm, 'two')
  await a.node.destroy()
  a = restart(a)
  expect(a.node.history(dm).acked).toBe(0)
  b = restart(b)
  await until(() => texts(b, dm).join() === 'one,two')
  await until(() => a.node.history(dm).acked === 2)
  b.node.send(dm, 'got them')
  await until(() => texts(a, dm).includes('got them'))
}, 120000)

test('a member offline since before the group existed gets it from a friend, then its messages from a member who is not', async () => {
  let a = start()
  let b = start()
  const c = start()
  await befriend(a, b)
  await befriend(a, c)
  await b.node.destroy()

  const gid = a.node.createGroup('late', [b.key, c.key])
  a.node.send(gid, 'welcome')
  await until(() => texts(c, gid).includes('welcome'))
  await a.node.destroy()
  c.node.send(gid, 'c here')

  // Only C is online, and B has never met C: C cannot link to B (strangers are turned away) until B knows the group
  b = restart(b)
  await new Promise((r) => setTimeout(r, 2000))
  expect(b.node.state().groups[gid]).toBeUndefined()
  a = restart(a) // B's friend hands it over, with proof that A added B
  await until(() => !!b.node.state().groups[gid])
  await a.node.destroy()
  await until(() => texts(b, gid).sort().join() === 'c here,welcome') // 'c here' only C has; arrival order varies
  expect(b.node.state().friends[c.key]).toBeUndefined()

  // And back the other way: B writes while the group's creator is away
  b.node.send(gid, 'thanks')
  await until(() => texts(c, gid).includes('thanks'))
  await c.node.destroy()
  a = restart(a)
  await until(() => texts(a, gid).sort().join() === 'c here,thanks,welcome')
}, 120000)

// Nothing is passed on (forwardTo 0) and A and C never link, so C gets A's message only by seeing B's receipt and asking.
test('a group member that passing on missed asks for the message once a receipt shows it exists', async () => {
  const [ka, kc] = [DHT.keyPair(), DHT.keyPair()]
  const hex = (k: typeof ka) => k.publicKey.toString('hex')
  const a = start(undefined, ka, { forwardTo: 0, links: (k) => k !== hex(kc) })
  const b = start(undefined, undefined, { forwardTo: 0 })
  const c = start(undefined, kc, { forwardTo: 0, links: (k) => k !== hex(ka) })
  await befriend(a, b)
  await befriend(b, c)
  const gid = a.node.createGroup('relay', [b.key])
  await until(() => !!b.node.state().groups[gid])
  b.node.addToGroup(gid, c.key)
  await until(() => !!c.node.state().groups[gid] && a.node.state().groups[gid]?.members.includes(c.key))
  a.node.send(gid, 'from a')
  await until(() => texts(c, gid).includes('from a'))
  expect(c.node.state().online).not.toContain(a.key)
}, 120000)

// B and D never link (as with most pairs in a big group, where each member dials only a few others), yet B sees D
// online and in the group's call, from D's signed presence note passed along by A.
test('a group member not linked with us shows online and in a call through presence notes passed between members', async () => {
  const [kb, kd] = [DHT.keyPair(), DHT.keyPair()]
  const hex = (k: typeof kb) => k.publicKey.toString('hex')
  const heard: any[] = []
  const a = start()
  const b = start(undefined, kb, { links: (k) => k !== hex(kd), emit: (e: any) => e.type === 'call' && heard.push(e) })
  const d = start(undefined, kd, { links: (k) => k !== hex(kb) })
  await befriend(a, b)
  await befriend(a, d)
  const gid = a.node.createGroup('presence', [b.key, d.key])
  await until(() => !!b.node.state().groups[gid] && !!d.node.state().groups[gid])
  d.node.signal(gid, null, { k: 'join' })
  await until(() => b.node.state().present.includes(d.key))
  await until(() => heard.some((e) => e.from === d.key && e.conv === gid && e.data.k === 'join'))
  expect(b.node.state().online).not.toContain(d.key)
  await new Promise((r) => setTimeout(r, 1100)) // call changes count at most once a second
  d.node.signal(gid, null, { k: 'leave' })
  await until(() => heard.some((e) => e.from === d.key && e.conv === gid && e.data.k === 'leave'))
  expect(heard.filter((e) => e.data.k === 'join').length).toBe(1)
  // D renames: B, still not linked with D, sees the new name from D's card, fetched because the note's version changed
  await new Promise((r) => setTimeout(r, 10100)) // a profile change counts at most every 10 s after the last note
  await d.node.setProfile({ name: 'Dee' })
  await until(() => b.node.state().profiles[d.key]?.name === 'Dee')
  expect(b.node.state().online).not.toContain(d.key)
}, 120000)

test('pictures stay out of state.json and state pushes, and come back after a restart', async () => {
  const a = start()
  let b = start()
  await befriend(a, b)
  const png = 'data:image/png;base64,' + 'A'.repeat(2000)
  await a.node.setProfile({ username: a.node.state().profile.handle.split('#')[0], name: 'Ann', about: '', avatar: png })
  await until(() => b.node.state().profiles[a.key]?.avatar.startsWith('eleusinia-pic://'))
  const id = b.node.state().profiles[a.key].avatar.slice('eleusinia-pic://'.length)
  expect(b.node.picture(id)).toBe(png)
  await b.node.destroy()
  expect(readFileSync(join(b.dir, 'state.json'), 'utf8')).not.toContain('A'.repeat(2000))
  b = restart(b)
  expect(b.node.picture(id)).toBe(png)
  expect(b.node.state().profiles[a.key].avatar).toBe('eleusinia-pic://' + id)
  expect(b.node.picture('../state.json')).toBeNull()
}, 120000)

// 450 is past both a catch-up page (200) and the flood bucket's burst (400): it still all arrives, a page at a time,
// with whatever was turned away sent again when asked.
test('a long backlog arrives whole, in pages; group history from before joining is not unread', async () => {
  const a = start()
  let b = start()
  const c = start()
  await befriend(a, b)
  await befriend(a, c)
  const dm = dmId(a.key, b.key)
  await b.node.destroy()
  for (let i = 0; i < 450; i++) a.node.send(dm, 'm' + i)
  b = restart(b)
  await expect.poll(() => texts(b, dm).length, { timeout: 90000, interval: 200 }).toBe(450)
  expect(b.node.state().chats[dm].unread).toBe(450) // sent to us while we were away: unread
  const gid = a.node.createGroup('history', [c.key])
  for (let i = 0; i < 5; i++) a.node.send(gid, 'old ' + i)
  await until(() => texts(c, gid).length === 5)
  a.node.addToGroup(gid, b.key)
  await until(() => texts(b, gid).length === 5)
  expect(b.node.state().chats[gid]?.unread ?? 0).toBe(0)
  a.node.send(gid, 'new')
  await until(() => b.node.state().chats[gid]?.unread === 1)
}, 150000)

test('profiles and confirmations of people we no longer share anything with are dropped', async () => {
  const a = start()
  const b = start()
  const c = start()
  const d = start()
  await befriend(a, b)
  await befriend(b, c)
  await befriend(b, d)
  const gid = b.node.createGroup('passing', [a.key, c.key])
  const other = b.node.createGroup('brief', [a.key, d.key])
  await until(() => !!a.node.state().groups[gid] && !!c.node.state().groups[gid] && !!a.node.state().groups[other])
  a.node.send(gid, 'hi all')
  await until(() => texts(c, gid).includes('hi all') && !!a.node.state().profiles[c.key]?.name && !!a.node.state().profiles[d.key]?.name)
  await new Promise((r) => setTimeout(r, 6000)) // receipts go round every 5 s, so A holds what C confirmed
  // The owner removes C: A still shares the group, so C's name stays for their old messages, but what C confirmed goes
  b.node.removeFromGroup(gid, c.key)
  await until(() => !a.node.state().groups[gid].members.includes(c.key))
  // A leaves the other group: D, a stranger otherwise, is forgotten
  a.node.leaveGroup(other)
  await until(() => !a.node.state().profiles[d.key])
  expect(a.node.state().profiles[c.key]).toBeDefined()
  expect(a.node.state().profiles[b.key]).toBeDefined() // still a friend
  await a.node.destroy()
  // Kept apart from state.json, one line per raise; after the prune, compacted without C
  expect(JSON.parse(readFileSync(join(a.dir, 'state.json'), 'utf8')).confirmed).toBeUndefined()
  const lines = readFileSync(join(a.dir, 'confirmed', gid + '.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  expect(lines.some((l) => l.k === c.key)).toBe(false)
  expect(lines.some((l) => l.k === b.key)).toBe(true)
  expect(existsSync(join(a.dir, 'confirmed', other + '.jsonl'))).toBe(false) // left: forgotten with its messages
  // Read back and compacted at the next start: still there
  await restart(a).node.destroy()
  expect(readFileSync(join(a.dir, 'confirmed', gid + '.jsonl'), 'utf8')).toContain(b.key)
}, 120000)

test('a new member syncs the newest 100 of each author, and older history a page at a time on request', async () => {
  const a = start()
  const b = start()
  const c = start()
  await befriend(a, b)
  await befriend(a, c)
  const gid = a.node.createGroup('history', [b.key])
  await until(() => !!b.node.state().groups[gid])
  for (let i = 1; i <= 150; i++) a.node.send(gid, 'a' + i)
  for (let i = 1; i <= 5; i++) b.node.send(gid, 'b' + i)
  await until(() => texts(b, gid).length === 155)
  a.node.addToGroup(gid, c.key)
  await until(() => texts(c, gid).length === 105)
  await new Promise((r) => setTimeout(r, 1500)) // nothing more comes by itself
  expect(texts(c, gid).length).toBe(105)
  expect(texts(c, gid)).toContain('a51')
  expect(texts(c, gid)).not.toContain('a50')
  expect(c.node.history(gid).earlier).toBe(true)
  expect(c.node.state().chats[gid]?.unread ?? 0).toBe(0)
  expect(c.node.older(gid)).toBe(true)
  await until(() => texts(c, gid).length === 155)
  expect(c.node.history(gid).earlier).toBe(false)
  // Still in order, and new messages carry on as usual
  a.node.send(gid, 'a151')
  await until(() => texts(c, gid).includes('a151'))
  expect(c.node.history(gid, 3).msgs.map((m: any) => m.text)).toEqual(['b4', 'b5', 'a151'])
}, 150000)

// With no picks of their own (groupLinks 0), B and D are not linked; a call signal B addresses to D, as call.ts does
// for someone in its call it has no link with, makes B dial D.
test('a call signal to a group member we are not linked with links us up with them', async () => {
  const a = start()
  const b = start(undefined, undefined, { groupLinks: 0 })
  const d = start(undefined, undefined, { groupLinks: 0 })
  await befriend(a, b)
  await befriend(a, d)
  const gid = a.node.createGroup('call', [b.key, d.key])
  await until(() => !!b.node.state().groups[gid] && !!d.node.state().groups[gid])
  await new Promise((r) => setTimeout(r, 1500))
  expect(b.node.state().online).not.toContain(d.key)
  b.node.signal(gid, d.key, { k: 'join' })
  await until(() => b.node.state().online.includes(d.key))
}, 120000)

test('activity reaches friends only while shared, with only the details chosen, and never someone hidden', async () => {
  const a = start()
  const b = start()
  await befriend(a, b)
  const game = { name: 'Deadlock', since: Date.now() - 60000, source: 'steam' as const, app: 1422450, played: 41 }
  const seen = () => b.node.state().activity[a.key]?.game
  await a.node.setSettings({ activity: { games: false } })
  a.node.setActivity(game)
  await new Promise((r) => setTimeout(r, 3000))
  expect(seen()).toBeUndefined() // found, but sharing is off
  await a.node.setSettings({ activity: { games: true } })
  await until(() => seen()?.name === 'Deadlock')
  expect(seen()!.played).toBe(41)
  expect(Math.abs(seen()!.since - game.since)).toBeLessThan(2000)
  expect(a.node.state().activity[a.key].game!.name).toBe('Deadlock') // the preview: ours as friends see it
  await a.node.setSettings({ activity: { games: true, playtime: false } })
  await until(() => !!seen() && seen()!.played === undefined)
  await a.node.setSettings({ activity: { games: true, hidden: [b.key] } })
  await until(() => !seen())
  await a.node.setSettings({ activity: { games: true } })
  await until(() => !!seen())
  a.node.setActivity(null)
  await until(() => !seen())
}, 120000)

const PNG = 'data:image/png;base64,AAAA'

test('setup assigns username#1234; search shows a stranger from their published card and adds only the one picked', async () => {
  const a = start()
  const b = start()
  await expect(b.node.setProfile({ username: 'no spaces!', name: 'Bob' })).rejects.toThrow(/Usernames/)
  await b.node.setProfile({ username: 'Bob', name: 'Bobby', about: 'hello', avatar: PNG })
  await a.node.setProfile({ username: 'ann', name: 'Ann' })
  const id = b.node.state().profile.handle
  expect(id).toMatch(/^bob#\d{4}$/)

  // Editing the profile later keeps the same ID, whatever the form sends
  await b.node.setProfile({ username: 'other', handle: 'evil#0000', name: 'Bob', about: 'hello', avatar: PNG })
  expect(b.node.state().profile).toMatchObject({ handle: id, name: 'Bob' })

  // Strangers cannot link, so the card comes from the DHT record: no picture until they are friends. Polled, since the
  // edited card may not have spread yet.
  const search = () => a.node.findFriend(' ' + id.toUpperCase() + ' ')
  await expect.poll(search, { timeout: 20000, interval: 200 }).toEqual([{ key: b.key, linked: false, profile: { handle: id, name: 'Bob', about: 'hello', avatar: '' } }])
  const found = await search()
  // Searching alone asks nothing of the other person
  expect(a.node.state().friends).toEqual({})
  expect(b.node.state().friends).toEqual({})

  a.node.addFriend(found[0].key, found[0].profile)
  expect(a.node.state().friends[b.key]).toBe('outgoing')
  expect(a.node.state().profiles[b.key].name).toBe('Bob')
  await until(() => b.node.state().friends[a.key] === 'incoming')
  b.node.addFriend(a.key)
  await until(() => a.node.state().friends[b.key] === 'friend')

  expect(await a.node.findFriend('nobody#0000')).toEqual([])
  expect(await a.node.findFriend('nope')).toEqual([])
  expect(await a.node.findFriend(a.node.state().profile.handle)).toEqual([])
  expect(() => a.node.addFriend(a.key)).toThrow()
  expect(() => a.node.addFriend('bob#1234')).toThrow()
}, 120000)

test('two people with the same ID are both listed and only the chosen one gets the request', async () => {
  const a = start()
  const b = start()
  await b.node.setProfile({ username: 'twin', name: 'B' })
  // Force the clash a 1-in-10000 roll (or an impostor) would produce: C takes B's exact ID.
  const id = b.node.state().profile.handle
  const { writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'eleusinia-'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ profile: { handle: id, name: 'C', about: '', avatar: '' } }))
  const c = start(dir)
  await c.node.ready

  const found = await a.node.findFriend(id)
  expect(found.map((f) => f.key).sort()).toEqual([b.key, c.key].sort())
  expect(found.find((f) => f.key === c.key)!.profile.name).toBe('C')
  expect(keyTail(b.key)).not.toBe(keyTail(c.key))

  a.node.addFriend(c.key, found.find((f) => f.key === c.key)!.profile)
  await until(() => c.node.state().friends[a.key] === 'incoming')
  expect(b.node.state().friends).toEqual({})
}, 120000)

test('a request rings at once and accepting is immediate, with the real 30 s checks, while a stranger still cannot link', async () => {
  const real = () => {
    const dir = mkdtempSync(join(tmpdir(), 'eleusinia-'))
    const keyPair = DHT.keyPair()
    const node = createNode({ dir, keyPair, emit: () => {}, dht: { bootstrap: testnet.bootstrap }, redialMs: 15000 })
    const n = { node, dir, keyPair, key: keyPair.publicKey.toString('hex') as string }
    nodes.push(n)
    return n
  }
  const a = real()
  const b = real()
  await Promise.all([named(a), named(b)])
  await new Promise((r) => setTimeout(r, 1000)) // past the startup check, so only the knock can find it in time
  let t = Date.now()
  a.node.addFriend(b.key)
  await expect.poll(() => b.node.state().friends[a.key], { timeout: 8000, interval: 50 }).toBe('incoming')
  const rang = Date.now() - t
  expect(b.node.state().online).not.toContain(a.key) // the knock was turned away
  t = Date.now()
  b.node.addFriend(a.key)
  await expect.poll(() => a.node.state().friends[b.key] === 'friend' && a.node.state().online.includes(b.key), { timeout: 8000, interval: 50 }).toBe(true)
  const accepted = Date.now() - t
  console.log(`request arrived in ${rang} ms, acceptance in ${accepted} ms`)
}, 60000)

test('a stranger sees our picture in search and requests, as a small thumbnail, without linking', async () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]) // stands in for nativeImage's JPEG
  const dir = mkdtempSync(join(tmpdir(), 'eleusinia-'))
  const keyPair = DHT.keyPair()
  const node = createNode({ dir, keyPair, emit: () => {}, dht: { bootstrap: testnet.bootstrap }, redialMs: 300, thumbnail: () => jpeg })
  const b = { node, dir, keyPair, key: keyPair.publicKey.toString('hex') as string }
  nodes.push(b)
  const a = start()
  await named(a)
  await b.node.setProfile({ username: 'pictured', name: 'Pic', about: 'x'.repeat(200), avatar: PNG })
  const found = await a.node.findFriend(b.node.state().profile.handle)
  expect(found).toHaveLength(1)
  expect(found[0].linked).toBe(false)
  expect(found[0].profile.avatar).toBe('data:image/jpeg;base64,' + jpeg.toString('base64'))
  b.node.addFriend(a.key)
  await until(() => a.node.state().friends[b.key] === 'incoming')
  // The state carries a link to the picture, not the picture
  const link = a.node.state().profiles[b.key].avatar
  expect(a.node.picture(link.slice('eleusinia-pic://'.length))).toBe('data:image/jpeg;base64,' + jpeg.toString('base64'))
}, 120000)

test('someone watching the request topic of a person sees one-off keys, never who is asking', async () => {
  const a = start()
  const b = start()
  await Promise.all([named(a), named(b)])
  a.node.addFriend(b.key)
  await until(() => b.node.state().friends[a.key] === 'incoming')
  const watcher = createNet(DHT.keyPair(), { open() {}, close() {}, msg() {} }, { bootstrap: testnet.bootstrap })
  const { createHash } = await import('node:crypto')
  const seen = await watcher.lookup(createHash('sha256').update('eleusinia-request:' + b.key).digest())
  expect(seen.length).toBeGreaterThan(0)
  expect(seen).not.toContain(a.key)
  await watcher.destroy()
}, 120000)

// A copy that restarts (or whose network changes) dials in while the other side still holds its old stream, which is
// only half alive. Whichever key is smaller, the new stream must win at once, not after the old one times out.
test('a peer that comes back while its old stream is still open here links again at once', async () => {
  for (const flip of [false, true]) {
    const [k1, k2] = [DHT.keyPair(), DHT.keyPair()].sort((x, y) => Buffer.compare(x.publicKey, y.publicKey))
    const [aKp, bKp] = flip ? [k2, k1] : [k1, k2]
    const quiet = { open() {}, close() {}, msg() {} }
    const got: string[] = []
    const a = createNet(aKp, { ...quiet, msg: (_k, w: any) => got.push(w.t) }, { bootstrap: testnet.bootstrap }, () => true, false, 500)
    const b1 = createNet(bKp, quiet, { bootstrap: testnet.bootstrap })
    await Promise.all([a.listening, b1.listening])
    const aKey = aKp.publicKey.toString('hex')
    const bKey = bKp.publicKey.toString('hex')
    a.dial(bKey) // the side that stays up made the first link (the case the old rule got wrong when its key is smaller)
    await until(() => a.linked(bKey) && b1.linked(aKey))
    await new Promise((r) => setTimeout(r, 600)) // past the window where both dialing at once is assumed
    // The second copy of B dials while the first still holds its stream open
    const b2 = createNet(bKp, quiet, { bootstrap: testnet.bootstrap })
    await b2.listening
    const start = Date.now()
    b2.dial(aKey)
    await until(() => b2.linked(aKey))
    b2.send(aKey, { t: 'ping-from-new' } as any)
    await until(() => got.includes('ping-from-new'))
    expect(Date.now() - start).toBeLessThan(15000)
    await Promise.all([a.destroy(), b1.destroy(), b2.destroy()])
  }
}, 120000)

test('a stranger cannot link at all, so cannot learn our address, ask for our card or push one on us', async () => {
  const a = start()
  await a.node.setProfile({ username: 'ann', name: 'Ann' })
  let opened = false
  const raw = createNet(
    DHT.keyPair(),
    {
      open(k) {
        opened = true
        // What older copies used to answer and take; nothing at all reaches us now.
        raw.send(k, { t: 'card', handle: 'evil#0000', name: 'Evil', about: '', avatar: '' } as any)
        raw.send(k, { t: 'who' } as any)
      },
      close() {},
      msg() {},
    },
    { bootstrap: testnet.bootstrap },
  )
  raw.dial(a.key)
  await new Promise((r) => setTimeout(r, 5000))
  expect(opened).toBe(false)
  expect(a.node.state().friends).toEqual({})
  expect(a.node.state().profiles).toEqual({})
  await raw.destroy()
}, 120000)

test('a friend request between people already in a group together arrives as a request, not as a friendship', async () => {
  // Giri and Enane share a group (made by rkZ) but are not friends: their apps are already linked and greet each other.
  const rkz = start()
  const giri = start()
  const enane = start()
  await befriend(rkz, giri)
  await befriend(rkz, enane)
  const gid = rkz.node.createGroup('Meh', [giri.key, enane.key])
  await until(() => !!giri.node.state().groups[gid] && !!enane.node.state().groups[gid])
  await until(() => giri.node.state().online.includes(enane.key) && enane.node.state().online.includes(giri.key))

  giri.node.addFriend(enane.key)
  await until(() => enane.node.state().friends[giri.key] === 'incoming') // Enane sees the request
  await new Promise((r) => setTimeout(r, 1000))
  expect(giri.node.state().friends[enane.key]).toBe('outgoing') // a group hello is not an acceptance
  expect(() => giri.node.send(dmId(giri.key, enane.key), 'too early')).toThrow()

  enane.node.addFriend(giri.key) // accept
  await until(() => giri.node.state().friends[enane.key] === 'friend')
  const dm = dmId(giri.key, enane.key)
  giri.node.send(dm, 'hello Enane')
  enane.node.send(dm, 'hello Giri')
  await until(() => texts(enane, dm).includes('hello Enane') && texts(giri, dm).includes('hello Giri'))
  await until(() => giri.node.history(dm).acked === 1 && enane.node.history(dm).acked === 1) // delivered, not pending
}, 120000)

test('when both send a request at once they become friends, and both can message straight away', async () => {
  const a = start()
  const b = start()
  a.node.addFriend(b.key)
  b.node.addFriend(a.key)
  await until(() => a.node.state().friends[b.key] === 'friend' && b.node.state().friends[a.key] === 'friend')
  const dm = dmId(a.key, b.key)
  a.node.send(dm, 'hi')
  await until(() => texts(b, dm).includes('hi') && a.node.history(dm).acked === 1)
}, 120000)

test('removing a friend who shares a group puts them back to a request, so neither side sends into a void', async () => {
  const c = start()
  const a = start()
  const b = start()
  await befriend(c, a)
  await befriend(c, b)
  await befriend(a, b)
  const gid = c.node.createGroup('G', [a.key, b.key])
  await until(() => !!a.node.state().groups[gid] && !!b.node.state().groups[gid])
  b.node.removeFriend(a.key)
  await until(() => a.node.state().friends[b.key] === 'outgoing')
  expect(b.node.state().friends[a.key]).toBeUndefined()
  // B's acceptance from earlier is still announced on the DHT; it must not make B a friend again on A's side
  await new Promise((r) => setTimeout(r, 5000))
  expect(a.node.state().friends[b.key]).toBe('outgoing')
}, 120000)

test('one person in several groups: each group keeps its own members and messages', async () => {
  const a = start()
  const b = start()
  const c = start()
  await befriend(a, b)
  await befriend(a, c)
  const g1 = a.node.createGroup('with b', [b.key])
  const g2 = a.node.createGroup('with c', [c.key])
  await until(() => !!b.node.state().groups[g1] && !!c.node.state().groups[g2])
  a.node.send(g1, 'for b')
  a.node.send(g2, 'for c')
  await until(() => texts(b, g1).includes('for b') && texts(c, g2).includes('for c'))
  expect(Object.keys(a.node.state().groups).sort()).toEqual([g1, g2].sort())
  expect(Object.keys(a.node.state().friends)).toHaveLength(2)
  expect(b.node.state().groups[g2]).toBeUndefined()
  expect(c.node.state().groups[g1]).toBeUndefined()
  expect(texts(b, g2)).toEqual([])
}, 120000)

test('suggestions, for those who turn them on, start at 4 letters of a username and narrow as more is typed', async () => {
  const a = start()
  const b = start()
  const c = start()
  const d = start()
  for (const n of [b, c]) await n.node.setSettings({ suggest: true })
  await d.node.setProfile({ username: 'bobbin', name: 'Hidden' }) // suggestions off: found only by exact ID
  await b.node.setProfile({ username: 'bobby', name: 'Bob', about: '', avatar: PNG })
  await c.node.setProfile({ username: 'bobcat', name: 'Cat' })
  await a.node.setProfile({ username: 'ann_x', name: 'Ann' })
  const keys = async (q: string) => (await a.node.findFriend(q)).map((f) => f.key).sort()

  expect(await keys('bob')).toEqual([]) // under 4 letters: no search at all
  expect(await keys('Bobb')).toEqual([b.key])
  const both = await a.node.findFriend('bobc')
  expect(both.map((f) => f.key)).toEqual([c.key])
  expect(both[0].profile).toMatchObject({ name: 'Cat', handle: c.node.state().profile.handle })
  expect(await keys('bobby#')).toEqual([b.key])
  expect(await keys(b.node.state().profile.handle.slice(0, 8))).toEqual([b.key])
  expect(await keys('zzzz')).toEqual([])
  expect(await keys('bobbi')).toEqual([])
  expect(await keys(d.node.state().profile.handle)).toEqual([d.key])
  // Searching sends no friend request
  expect(b.node.state().friends).toEqual({})
}, 120000)

test('messages are shown in time order, stacked per person while each follows the last within 5 minutes', () => {
  const at = (author: string, ts: number, seq: number): Msg => ({ conv: 'c', author, seq, ts, text: author + seq, sig: '' })
  const min = 60000
  // Arrival order differs from time order; equal times keep arrival order
  const shown = stack([at('b', 3 * min, 1), at('a', 0, 1), at('a', min, 2), at('b', 3 * min, 2), at('b', 9 * min, 3), at('a', 9 * min, 3)])
  expect(shown.map(({ m, first }) => (first ? '+' : '') + m.text)).toEqual(['+a1', 'a2', '+b1', 'b2', '+b3', '+a3'])
})

test('upload is measured by sending filler to a call member, who answers only within a sane amount', async () => {
  const a = start()
  const b = start()
  await befriend(a, b)
  const kbps = await a.node.probe(b.key)
  expect(kbps).toBeGreaterThan(1000) // a local test network is fast
  expect(await a.node.probe('ff'.repeat(32))).toBe(null) // not someone we know
  for (let i = 0; i < 3; i++) expect(await a.node.probe(b.key)).toBeGreaterThan(0) // 4 measurements a minute are fine
  expect(await a.node.probe(b.key)).toBe(null) // past 4 MB a minute they stop answering
}, 120000)

test('the network ping gives a round trip in ms', async () => {
  const ms = await start().node.ping()
  expect(ms).toBeGreaterThanOrEqual(0)
  expect(ms).toBeLessThan(5000)
}, 60000)

test('call packets cross the peer link through the relay, both small and large', async () => {
  const dgram = await import('node:dgram')
  const a = start()
  const b = start()
  const stranger = start()
  await befriend(a, b)
  expect(await stranger.node.relayOpen(a.key)).toBeNull() // only for people we know
  const ra = (await a.node.relayOpen(b.key))!
  const rb = (await b.node.relayOpen(a.key))!
  // Stand-ins for each side's WebRTC stack
  const udp = async (ip: string) => {
    const s = dgram.createSocket('udp4')
    await new Promise<void>((r) => s.bind(0, ip, r))
    return s
  }
  const [pa, pb] = await Promise.all([udp(ra.ip), udp(rb.ip)])
  const got: { text: string; from: number }[] = []
  pb.on('message', (m, r) => got.push({ text: m.toString(), from: r.port }))
  pb.send('register', rb.port, rb.ip) // B's relay learns where B's stack is from its first packet
  const big = 'x'.repeat(1500) // over the datagram size: goes over the reliable stream
  await until(() => {
    pa.send('ping', ra.port, ra.ip)
    pa.send(big, ra.port, ra.ip)
    return got.some((g) => g.text === 'ping') && got.some((g) => g.text === big)
  })
  expect(got.every((g) => g.from === rb.port)).toBe(true) // seen as coming from the relay port, like a relay candidate
  // The chat link blips: once it is back, the same ports carry the call again, with no new candidate needed
  a.node.dropLink(b.key)
  await until(() => !a.node.state().online.includes(b.key))
  await until(() => a.node.state().online.includes(b.key))
  got.length = 0
  await until(() => (pa.send('after', ra.port, ra.ip), got.some((g) => g.text === 'after')))
  pa.close()
  pb.close()
  a.node.relayClose(b.key)
  b.node.relayClose(a.key)
}, 120000)

test('only the member themselves can sign their leaving, and a merge drops them for good', () => {
  const [a, b] = [DHT.keyPair(), DHT.keyPair()]
  const [ka, kb] = [a.publicKey.toString('hex'), b.publicKey.toString('hex')]
  const id = 'ab'.repeat(16)
  const g: Group = { id, name: 'g', members: [ka, kb].sort(), updatedAt: 1, adds: {} }
  const left = { ...g, left: { [ka]: signLeft(id, a) } }
  expect(validGroup(left)).toBe(true)
  expect(validGroup({ ...g, left: { [ka]: signLeft(id, b) } })).toBe(false) // B cannot remove A
  expect(validGroup({ ...g, left: { [ka]: signLeft('cd'.repeat(16), a) } })).toBe(false) // nor reuse another group's notice
  // Whichever order the copies meet in, A is gone, even from a copy that still lists A
  expect(mergeGroup(g, left).members).toEqual([kb])
  expect(mergeGroup(left, g).members).toEqual([kb])
  expect(mergeGroup(mergeGroup(left, g), { ...g, updatedAt: 9 }).members).toEqual([kb])
})

test('leaving a group: others learn it, even one who was offline, and the leaver keeps none of it', async () => {
  const a = start()
  const b = start()
  let c = start()
  await befriend(a, b)
  await befriend(a, c)
  const gid = a.node.createGroup('club', [b.key, c.key])
  await until(() => !!b.node.state().groups[gid] && !!c.node.state().groups[gid])
  a.node.send(gid, 'hello all')
  await until(() => texts(b, gid).includes('hello all') && texts(c, gid).includes('hello all'))
  await c.node.destroy()

  b.node.leaveGroup(gid)
  expect(b.node.state().groups[gid]).toBeUndefined()
  expect(b.node.history(gid).msgs).toEqual([])
  expect(() => b.node.send(gid, 'still here?')).toThrow()
  await until(() => a.node.state().groups[gid]?.members.length === 2 && !a.node.state().groups[gid].members.includes(b.key))

  // C was offline when B left; A tells C when C returns
  c = start(c.dir, c.keyPair)
  await until(() => !!c.node.state().groups[gid] && !c.node.state().groups[gid].members.includes(b.key))
  // Messages to the group no longer reach B, and B cannot be added back
  a.node.send(gid, 'after b left')
  await until(() => texts(c, gid).includes('after b left'))
  expect(b.node.history(gid).msgs).toEqual([])
  a.node.addToGroup(gid, b.key)
  await new Promise((r) => setTimeout(r, 1000))
  expect(a.node.state().groups[gid].members).not.toContain(b.key)
  expect(b.node.state().groups[gid]).toBeUndefined()
}, 120000)

test('a message written after a torn last line (power lost mid-write) is kept', async () => {
  let a = start()
  const b = start()
  await befriend(a, b)
  const dm = dmId(a.key, b.key)
  a.node.send(dm, 'one')
  await a.node.destroy()
  writeFileSync(join(a.dir, 'msgs', dm + '.jsonl'), readFileSync(join(a.dir, 'msgs', dm + '.jsonl'), 'utf8') + '{"conv":"' + dm)
  a = restart(a)
  a.node.send(dm, 'two')
  await a.node.destroy()
  a = restart(a)
  expect(texts(a, dm)).toEqual(['one', 'two'])
  expect(a.node.history(dm).msgs.map((m) => m.seq)).toEqual([1, 2])
}, 60000)

test('a stolen key gets no old history: what a peer confirmed is never sent to it again', async () => {
  const a = start()
  let b = start()
  const c = start()
  await befriend(a, b)
  await befriend(a, c)
  await befriend(b, c)
  const dm = dmId(a.key, b.key)
  const gid = a.node.createGroup('trio', [b.key, c.key])
  await until(() => !!b.node.state().groups[gid] && !!c.node.state().groups[gid])
  a.node.send(dm, 'old secret')
  a.node.send(gid, 'old group secret')
  b.node.send(dm, 'from b before')
  await until(() => texts(b, dm).includes('old secret') && texts(b, gid).includes('old group secret') && texts(a, dm).includes('from b before'))
  await new Promise((r) => setTimeout(r, 6000)) // B's receipts reach A and C
  // Someone with B's key and B's friends and groups (state.json), but none of B's messages
  const keyPair = b.keyPair
  await b.node.destroy()
  const stolen = mkdtempSync(join(tmpdir(), 'eleusinia-'))
  writeFileSync(join(stolen, 'state.json'), readFileSync(join(b.dir, 'state.json')))
  b = start(stolen, keyPair)
  b.node.send(dm, 'written before anyone answered') // would be numbered 1 again, which A already holds from B
  await until(() => b.node.state().online.includes(a.key) && b.node.state().online.includes(c.key))
  await new Promise((r) => setTimeout(r, 3000))
  expect(texts(b, dm)).toEqual(['written before anyone answered'])
  expect(b.node.history(dm).msgs[0].seq).toBe(2) // after the 1 A confirmed (state.json still says so)
  await until(() => texts(a, dm).includes('written before anyone answered'))
  expect(texts(b, gid)).toEqual([])
  // Messages sent from now on still arrive: only what was already confirmed is held back
  a.node.send(dm, 'new')
  c.node.send(gid, 'new in group')
  await until(() => texts(b, dm).includes('new') && texts(b, gid).includes('new in group'))
  expect(texts(b, dm)).toEqual(['written before anyone answered', 'new'])
  // Its own numbering carries on where A has it, so what it sends now is not taken for the message A already holds
  b.node.send(dm, 'from b after')
  await until(() => texts(a, dm).includes('from b after'))
}, 120000)

test('a member claiming we already sent a billion messages cannot push our numbering past what others hold', async () => {
  const a = start()
  const v = start()
  const m = start()
  await befriend(a, v)
  await befriend(a, m)
  const gid = a.node.createGroup('trio', [v.key, m.key])
  await until(() => !!v.node.state().groups[gid]?.members.includes(m.key) && !!m.node.state().groups[gid])
  await m.node.destroy()
  // M's key, speaking raw: tells V it already confirmed holding a billion of V's messages
  const quiet = { open() {}, close() {}, msg() {} }
  const raw = createNet(m.keyPair, { ...quiet, open: (k) => raw.send(k, { t: 'have', conv: gid, have: {}, re: true, held: { [v.key]: 1e9 } }) }, { bootstrap: testnet.bootstrap })
  raw.dial(v.key)
  await until(() => raw.linked(v.key))
  await wait(1000)
  await raw.destroy()
  v.node.send(gid, 'still heard')
  expect(v.node.history(gid).msgs[0].seq).toBe(1)
  await until(() => texts(a, gid).includes('still heard'))
}, 120000)

test('catching up on a long backlog sends each message about once, though a receipt follows every one', async () => {
  const a = start()
  const b = start()
  await befriend(a, b)
  await b.node.destroy()
  const dm = dmId(a.key, b.key)
  for (let i = 0; i < 200; i++) a.node.send(dm, 'm' + i)
  // B's key, speaking raw: asks once, then sends a receipt for each message as a real node does
  let got = 0
  const seqs = new Set<number>()
  const raw = createNet(
    b.keyPair,
    {
      open: (k) => raw.send(k, { t: 'have', conv: dm, have: {} }),
      close() {},
      msg(k, w: any) {
        if (w.t !== 'msg') return
        got++
        seqs.add(w.m.seq)
        raw.send(k, { t: 'have', conv: dm, have: { [a.key]: Math.max(...seqs) }, re: true })
      },
    },
    { bootstrap: testnet.bootstrap },
  )
  raw.dial(a.key)
  await until(() => seqs.size === 200)
  await wait(1000)
  await raw.destroy()
  expect(got).toBeLessThanOrEqual(240)
}, 120000)

test('the owner removes a member: everyone learns it, the removed member loses the group and is heard no more', async () => {
  const a = start()
  const b = start()
  const c = start()
  await befriend(a, b)
  await befriend(a, c)
  const gid = a.node.createGroup('club', [b.key, c.key])
  await until(() => !!b.node.state().groups[gid] && !!c.node.state().groups[gid])
  expect(b.node.state().groups[gid].owner).toBe(a.key)
  b.node.removeFromGroup(gid, c.key) // not the owner: nothing happens
  await new Promise((r) => setTimeout(r, 500))
  expect(a.node.state().groups[gid].members).toContain(c.key)

  a.node.removeFromGroup(gid, c.key)
  await until(() => !b.node.state().groups[gid].members.includes(c.key) && !c.node.state().groups[gid])
  expect(() => c.node.send(gid, 'still here?')).toThrow()
  a.node.send(gid, 'without c')
  await until(() => texts(b, gid).includes('without c'))
  expect(texts(c, gid)).not.toContain('without c')
  a.node.addToGroup(gid, c.key) // removal is for good
  await new Promise((r) => setTimeout(r, 500))
  expect(a.node.state().groups[gid].members).not.toContain(c.key)
}, 120000)

test('deleting an account erases it from this computer, leaves its groups and tells online friends', async () => {
  const a = start()
  const b = start()
  await befriend(a, b)
  const gid = a.node.createGroup('pair', [b.key])
  await until(() => !!b.node.state().groups[gid])
  a.node.send(dmId(a.key, b.key), 'bye soon')
  await until(() => texts(b, dmId(a.key, b.key)).includes('bye soon'))
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(a.dir, 'identity.json'), '{}') // stands in for the identity file Electron's main process writes

  await a.node.deleteAccount()
  for (const f of ['state.json', 'identity.json', 'msgs', 'pictures', 'confirmed']) expect(existsSync(join(a.dir, f))).toBe(false)
  await until(() => !b.node.state().friends[a.key] && !b.node.state().groups[gid]?.members.includes(a.key))
}, 120000)

test('only a few conversations stay in memory; the rest are read back from disk, and history can be limited', async () => {
  const a = start(undefined, undefined, { keepMsgs: 5 })
  let b = start()
  await befriend(a, b)
  const dm = dmId(a.key, b.key)
  for (const t of ['one', 'two', 'three']) a.node.send(dm, t)
  await until(() => texts(b, dm).length === 3)

  // Four other conversations push the DM out of A's memory.
  for (const name of ['g1', 'g2', 'g3', 'g4']) {
    a.node.createGroup(name, [b.key])
    const id = Object.values(a.node.state().groups).find((g: any) => g.name === name)!.id
    a.node.send(id, 'in ' + name)
  }
  // Sent while evicted and while B is away; synced from disk when B is back.
  await b.node.destroy()
  await until(() => !a.node.state().online.includes(b.key))
  a.node.send(dm, 'four')
  b = start(b.dir, b.keyPair)
  await until(() => texts(b, dm).includes('four') && a.node.history(dm).acked === 4)
  expect(a.node.history(dm, 2)).toMatchObject({ total: 4 })
  expect(a.node.history(dm, 2).msgs.map((m: any) => m.text)).toEqual(['three', 'four'])
  expect(texts(a, dm)).toEqual(['one', 'two', 'three', 'four'])
}, 120000)

test('peers tell each other their version; a hello without one counts as 0.0.1, and nonsense is not believed', async () => {
  const mk = (version: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'eleusinia-'))
    const keyPair = DHT.keyPair()
    const node = createNode({ dir, keyPair, emit: () => {}, dht: { bootstrap: testnet.bootstrap }, redialMs: 300, version })
    const n = { node, dir, keyPair, key: keyPair.publicKey.toString('hex') as string }
    nodes.push(n)
    return n
  }
  const a = mk('0.0.2')
  const b = mk('0.0.7')
  await befriend(a, b)
  await until(() => a.node.state().versions[b.key]?.app === '0.0.7' && b.node.state().versions[a.key]?.app === '0.0.2')
  expect(a.node.state().versions[b.key]).toEqual({ app: '0.0.7', call: CALL_VERSION })
  expect(versionOf({})).toEqual({ app: '0.0.1 or older', call: 1 })
  expect(versionOf({ app: '<script>', call: -3 })).toEqual({ app: '0.0.1 or older', call: 1 })
  expect(versionOf({ app: '1.2.3', call: 2 })).toEqual({ app: '1.2.3', call: 2 })
})

test('friend requests arrive and are accepted even when no direct link can ever be made, and a declined one stays gone', async () => {
  const blocked = new Set<string>()
  const mk = (name: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'eleusinia-'))
    const keyPair = DHT.keyPair()
    const key = keyPair.publicKey.toString('hex')
    // Two strict routers: these peers refuse every direct link with each other.
    const node = createNode({ dir, keyPair, emit: () => {}, dht: { bootstrap: testnet.bootstrap }, redialMs: 300, links: (k) => !blocked.has([k, key].sort().join()) })
    const n = { node, dir, keyPair, key }
    nodes.push(n)
    return n
  }
  const a = mk('a')
  const b = mk('b')
  const c = mk('c')
  blocked.add([a.key, b.key].sort().join())
  blocked.add([c.key, b.key].sort().join())
  await a.node.setProfile({ username: 'ada', name: 'Ada', about: 'hello', avatar: '' })
  await b.node.setProfile({ username: 'bea', name: 'Bea', about: '', avatar: '' })
  await c.node.setProfile({ username: 'cal', name: 'Cal', about: '', avatar: '' })

  a.node.addFriend(b.key)
  await until(() => b.node.state().friends[a.key] === 'incoming')
  await until(() => b.node.state().profiles[a.key]?.name === 'Ada') // from Ada's published card, no link needed
  expect(b.node.state().profiles[a.key].handle).toBe(a.node.state().profile.handle)
  b.node.addFriend(a.key) // accept
  await until(() => a.node.state().friends[b.key] === 'friend')
  expect(b.node.state().friends[a.key]).toBe('friend')
  expect(a.node.state().online).not.toContain(b.key) // friends now, yet never linked: it all went through the DHT

  c.node.addFriend(b.key)
  await until(() => b.node.state().friends[c.key] === 'incoming')
  b.node.removeFriend(c.key) // decline, while Cal keeps announcing
  await new Promise((r) => setTimeout(r, 3000)) // several checks of the request topic, where Cal is still announced
  expect(b.node.state().friends[c.key]).toBeUndefined()
}, 120000)

// Peers behind strict routers (`strict`: their direct connections fail for real on the test DHT), linked through a
// mutual friend's blind relay. Every copy that is not strict relays; `noRelay` stands in for one that cannot.
function peer(opts: { strict?: boolean; relayLimits?: RelayLimits; noRelay?: boolean; hostedRelays?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eleusinia-'))
  const keyPair = DHT.keyPair()
  const node = createNode({ dir, keyPair, emit: () => {}, dht: { bootstrap: testnet.bootstrap }, redialMs: 300, ...opts })
  const n = { node, dir, keyPair, key: keyPair.publicKey.toString('hex') as string }
  nodes.push(n)
  return n
}
let names = 0
async function setUp(ns: N[]) {
  await Promise.all(ns.map((n) => n.node.setProfile({ username: 'relay' + names++, name: 'R', about: '', avatar: '' })))
}
// Friends through the request topics, as two strict peers can only become.
async function befriendUnlinked(x: N, y: N) {
  x.node.addFriend(y.key)
  await until(() => y.node.state().friends[x.key] === 'incoming')
  y.node.addFriend(x.key)
  await until(() => x.node.state().friends[y.key] === 'friend')
}
const linked = (x: N, y: N) => x.node.state().online.includes(y.key)
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
// Opens a plain connection to a node's relay as `keyPair`; resolves to the open DHT or null when refused.
function toRelay(of: N, keyPair: any) {
  const d = new DHT({ bootstrap: testnet.bootstrap, keyPair })
  const sock = d.connect(relayKeyPair(of.keyPair.secretKey).publicKey)
  return new Promise<any>((resolve) => {
    sock.on('open', () => resolve(d))
    sock.on('error', () => (d.destroy(), resolve(null)))
  })
}

test('two peers that can never link directly chat, sync a group and carry a call through a mutual friend who sees none of it', async () => {
  const dgram = await import('node:dgram')
  const a = peer({ strict: true })
  const b = peer({ strict: true })
  const r = peer()
  await setUp([a, b, r]) // only the friend in the middle relays: a and b are strict
  await befriendUnlinked(a, b)
  const dm = dmId(a.key, b.key)
  a.node.send(dm, 'queued')
  await wait(6000) // direct dials keep failing and nobody can relay yet
  expect(linked(a, b)).toBe(false)

  await befriend(a, r)
  await befriend(b, r)
  await until(() => texts(b, dm).includes('queued'))
  await until(() => a.node.state().relayed.includes(b.key) && b.node.state().relayed.includes(a.key))
  b.node.send(dm, 'reply')
  await until(() => texts(a, dm).includes('reply'))
  expect(existsSync(join(r.dir, 'msgs', dm + '.jsonl'))).toBe(false)
  expect(await a.node.probe(b.key)).toBeNull() // the upload burst is never sent through a relay

  const gid = a.node.createGroup('pair', [b.key]) // the relay is not in it
  await until(() => !!b.node.state().groups[gid])
  b.node.send(gid, 'in the group')
  await until(() => texts(a, gid).includes('in the group'))
  expect(r.node.state().groups[gid]).toBeUndefined()

  const ra = (await a.node.relayOpen(b.key))!
  const rb = (await b.node.relayOpen(a.key))!
  const udp = async (ip: string) => {
    const s = dgram.createSocket('udp4')
    await new Promise<void>((done) => s.bind(0, ip, done))
    return s
  }
  const [pa, pb] = await Promise.all([udp(ra.ip), udp(rb.ip)])
  const got: string[] = []
  pb.on('message', (m) => got.push(m.toString()))
  pb.send('register', rb.port, rb.ip)
  await until(() => (pa.send('voice', ra.port, ra.ip), got.includes('voice')))
  pa.close()
  pb.close()
}, 180000)

test('a group member we can never link with is named from their published card, not shown as a key', async () => {
  const a = peer({ strict: true })
  const b = peer({ strict: true })
  const owner = peer({ noRelay: true })
  await setUp([a, b, owner]) // nobody relays, so a and b never link
  await befriend(a, owner)
  await befriend(b, owner)
  const gid = owner.node.createGroup('strangers', [a.key, b.key])
  await until(() => !!a.node.state().groups[gid]?.members.includes(b.key))
  const handle = b.node.state().profile.handle
  await until(() => a.node.state().profiles[b.key]?.handle === handle)
  expect(linked(a, b)).toBe(false)
}, 180000)

test('when the relaying friend leaves, the pair moves to another mutual friend', async () => {
  const a = peer({ strict: true })
  const b = peer({ strict: true })
  const r1 = peer()
  const r2 = peer()
  await setUp([a, b, r1, r2])
  await befriendUnlinked(a, b)
  await befriend(a, r1)
  await befriend(b, r1)
  const dm = dmId(a.key, b.key)
  a.node.send(dm, 'first')
  await until(() => texts(b, dm).includes('first'))
  await befriend(a, r2)
  await befriend(b, r2)
  await r1.node.destroy()
  a.node.send(dm, 'after the move')
  await until(() => texts(b, dm).includes('after the move'))
  expect(a.node.state().relayed).toContain(b.key)
}, 180000)

test('nobody relays for strangers', async () => {
  const a = peer({ strict: true })
  const b = peer({ strict: true })
  const half = peer() // relaying, but only friends with a
  const stranger = DHT.keyPair()
  await setUp([a, b, half])
  await befriendUnlinked(a, b)
  await befriend(a, half)
  a.node.send(dmId(a.key, b.key), 'nobody can carry this')
  await wait(8000)
  expect(linked(a, b)).toBe(false)
  const ok = await toRelay(half, a.keyPair)
  expect(ok).not.toBeNull() // a friend may use the relay
  await ok.destroy()
  expect(await toRelay(half, stranger)).toBeNull()
  expect(await toRelay(half, b.keyPair)).toBeNull() // b is not half's contact
}, 180000)

test('a group member who is not a friend is not sought out through relays', async () => {
  const asks: string[] = []
  const a = start(undefined, undefined, { strict: true, diag: (_area, text) => asks.push(text) })
  const b = peer({ strict: true })
  const owner = peer()
  await setUp([a, b, owner])
  await befriend(a, owner)
  await befriend(b, owner)
  const gid = owner.node.createGroup('strangers', [a.key, b.key])
  await until(() => !!a.node.state().groups[gid]?.members.includes(b.key))
  a.node.send(gid, 'hi')
  a.node.history(gid)
  await wait(6000)
  expect(asks.filter((t) => t.includes('relay for …' + b.key.slice(-6)))).toEqual([])
}, 180000)

test('a relay holds to its caps: pairs, per contact, and bytes', async () => {
  const a = peer({ strict: true })
  const b = peer({ strict: true })
  const c = peer()
  const r = peer({ relayLimits: { pairs: 1, perContact: 1, bytesPerSec: 1024 } })
  await setUp([a, b, c, r])
  await befriend(a, r)
  await befriend(b, r)
  await befriend(c, r)
  // Two connections make one pair; a third, or a second from the same contact, is refused.
  const one = await toRelay(r, a.keyPair)
  expect(one).not.toBeNull()
  expect(await toRelay(r, a.keyPair)).toBeNull()
  const two = await toRelay(r, b.keyPair)
  expect(two).not.toBeNull()
  expect(await toRelay(r, c.keyPair)).toBeNull()
  await Promise.all([one.destroy(), two.destroy()])

  await befriendUnlinked(a, b)
  const dm = dmId(a.key, b.key)
  a.node.send(dm, 'hi')
  await until(() => texts(b, dm).includes('hi'))
  for (let i = 0; i < 20; i++) a.node.send(dm, 'x'.repeat(3000)) // ~60 KB, over the 20 s budget of 20 KB
  await until(() => !linked(a, b))
  await wait(3000)
  expect(linked(a, b)).toBe(false) // and the sender is refused for a while
}, 180000)

test('a full request list drops its oldest instead of refusing new ones, and Decline all clears it for good', async () => {
  const b = (() => {
    const dir = mkdtempSync(join(tmpdir(), 'eleusinia-'))
    const keyPair = DHT.keyPair()
    const node = createNode({ dir, keyPair, emit: () => {}, dht: { bootstrap: testnet.bootstrap }, redialMs: 300, maxRequests: 2 })
    const n = { node, dir, keyPair, key: keyPair.publicKey.toString('hex') as string }
    nodes.push(n)
    return n
  })()
  await b.node.setProfile({ username: 'full', name: 'Full', about: '', avatar: '' })
  const askers = [start(), start(), start()]
  for (const x of askers) {
    x.node.addFriend(b.key)
    await until(() => b.node.state().friends[x.key] === 'incoming')
  }
  // The list stays at its cap and never refuses someone new (the one pushed out was not declined, so it may come back)
  expect(Object.keys(b.node.state().friends)).toHaveLength(2)
  expect(Object.keys(b.node.state().friends)).toContain(askers[2].key)
  const declined = Object.keys(b.node.state().friends)
  b.node.declineAll()
  expect(b.node.state().friends).toEqual({})
  await new Promise((r) => setTimeout(r, 2000)) // their requests are still announced and they still dial
  // Whoever was declined stays gone; one the full list had pushed out was never declined, so it may come back.
  const back = Object.keys(b.node.state().friends)
  for (const k of declined) expect(back).not.toContain(k)
  expect(back.length).toBeLessThanOrEqual(1)
}, 60000)

test('a message with files is signed with them, and changing a file in it breaks the signature', () => {
  const a = DHT.keyPair()
  const files = [{ h: 'ab'.repeat(32), n: 'cat.png', s: 10, t: 'image/png' }]
  const m = signMsg({ conv: 'c', author: a.publicKey.toString('hex'), seq: 1, ts: 1, text: '', files }, a.secretKey)
  expect(verifyMsg(m)).toBe(true)
  expect(verifyMsg({ ...m, files: [{ ...files[0], s: 11 }] })).toBe(false)
  expect(verifyMsg({ ...m, files: undefined })).toBe(false)
  expect(verifyMsg({ ...m, files: [{ ...files[0], n: '../x' }] })).toBe(false)
})

test('shared files: a picture arrives by itself, a big file on request, and a group member serves it once the sender is gone', async () => {
  const a = start()
  const b = start()
  let c = start()
  await befriend(a, b)
  await befriend(a, c)
  const dm = dmId(a.key, b.key)
  const pic = a.node.addBytes('cat.png', 'image/png', randomBytes(100000))
  const src = join(mkdtempSync(join(tmpdir(), 'eleusinia-src-')), 'big.bin')
  writeFileSync(src, randomBytes(3 * 2 ** 20))
  const big = await a.node.addFile(src)
  expect(() => a.node.send(dm, '', [{ ...big, h: 'cd'.repeat(32) }])).toThrow() // not a file we hold
  a.node.send(dm, 'look', [pic, big])
  const state = (n: N, h: string) => n.node.fileStatus([h])[0].state
  await until(() => state(b, pic.h) === 'done')
  expect(state(b, big.h)).toBe('none')
  const to = join(mkdtempSync(join(tmpdir(), 'eleusinia-dl-')), 'big.bin')
  b.node.download(big.h, to)
  await until(() => state(b, big.h) === 'done')
  expect(readFileSync(to).equals(readFileSync(src))).toBe(true)

  // C is offline when A shares a picture in the group, and A is gone by the time C returns: B hands it over.
  const gid = a.node.createGroup('trio', [b.key, c.key])
  await until(() => !!b.node.state().groups[gid] && !!c.node.state().groups[gid])
  await c.node.destroy()
  const pic2 = a.node.addBytes('dog.png', 'image/png', randomBytes(50000))
  a.node.send(gid, '', [pic2])
  await until(() => state(b, pic2.h) === 'done')
  await a.node.destroy()
  c = restart(c)
  await until(() => state(c, pic2.h) === 'done')
  expect(readFileSync(c.node.filePath(pic2.h)!.path).equals(readFileSync(b.node.filePath(pic2.h)!.path))).toBe(true)
  // Leaving the group deletes its pictures from this computer.
  const cached = c.node.filePath(pic2.h)!.path
  c.node.leaveGroup(gid)
  expect(existsSync(cached)).toBe(false)
}, 120000)

test('someone offline is still found by their exact friend ID, and their request is waiting when they come back', async () => {
  let a = start()
  const b = start()
  await a.node.setProfile({ username: 'offlineann', name: 'Ann', about: '', avatar: '' })
  const handle = a.node.state().profile.handle
  await a.node.destroy()
  // Only the ID card can answer now: nothing announces Ann's ID while she is away.
  await expect.poll(() => b.node.idOwners(handle), { timeout: 20000, interval: 300 }).toContain(a.key)
  expect(await b.node.idOwners('offlineann#9999')).not.toContain(a.key)
  const found = await b.node.findFriend(handle)
  const ann = found.find((f) => f.key === a.key)
  expect(ann?.linked).toBe(false)
  b.node.addFriend(a.key, ann!.profile)
  a = restart(a)
  await until(() => a.node.state().friends[b.key] === 'incoming')
}, 120000)

test('a group picture follows the latest change, is checked like a profile picture, and can be removed', () => {
  const g: Group = { id: 'ab'.repeat(16), name: 'Trio', members: [], updatedAt: 1 }
  const pic = 'data:image/jpeg;base64,AAAA'
  expect(mergeGroup(g, { ...g, avatar: pic, updatedAt: 2 }).avatar).toBe(pic)
  expect(mergeGroup({ ...g, avatar: pic, updatedAt: 2 }, g).avatar).toBe(pic) // an older copy does not undo it
  expect(mergeGroup({ ...g, avatar: pic, updatedAt: 2 }, { ...g, updatedAt: 3 }).avatar).toBeUndefined() // removed later
  expect(mergeGroup(g, { ...g, avatar: pic })).toEqual(mergeGroup({ ...g, avatar: pic }, g)) // same result either way
  expect(validGroup({ ...g, avatar: pic })).toBe(true)
  expect(validGroup({ ...g, avatar: 'data:image/svg+xml;base64,AAAA' })).toBe(false)
  expect(validGroup({ ...g, avatar: 'https://example.com/a.png' })).toBe(false)
})

test('a member changes the group picture and the others get it', async () => {
  const a = start()
  const b = start()
  await befriend(a, b)
  const gid = a.node.createGroup('pics', [b.key])
  await until(() => !!b.node.state().groups[gid])
  const pic = 'data:image/png;base64,AAAA'
  b.node.setGroupPicture(gid, pic)
  await until(() => a.node.state().groups[gid]?.avatar === pic)
  expect(() => a.node.setGroupPicture(gid, 'data:image/svg+xml;base64,AAAA')).toThrow()
  a.node.setGroupPicture(gid, '')
  await until(() => b.node.state().groups[gid]?.avatar === undefined)
}, 60000)

test('a member renames the group, the picture stays, and a name changed without a signature is ignored', async () => {
  const a = start()
  const b = start()
  await befriend(a, b)
  const gid = a.node.createGroup('old name', [b.key])
  await until(() => !!b.node.state().groups[gid])
  const pic = 'data:image/png;base64,AAAA'
  a.node.setGroupPicture(gid, pic)
  await until(() => b.node.state().groups[gid]?.avatar === pic) // name and picture are one signed look: the newest whole look wins
  b.node.renameGroup(gid, '  new name  ')
  await until(() => a.node.state().groups[gid]?.name === 'new name')
  expect(a.node.state().groups[gid].avatar).toBe(pic) // renaming keeps the picture
  expect(() => b.node.renameGroup(gid, '   ')).toThrow()
  // A copy whose name was changed after signing loses to the signed one
  const g = a.node.state().groups[gid]
  expect(mergeGroup(g, { ...g, name: 'forged', updatedAt: g.updatedAt + 1 }).name).toBe('new name')
}, 60000)

test('unread counts messages from others and missed calls until read; blocking stops requests and counting', async () => {
  const a = start()
  const b = start()
  await befriend(a, b)
  const dm = dmId(a.key, b.key)
  a.node.send(dm, 'one')
  a.node.send(dm, 'two')
  await until(() => b.node.state().chats[dm]?.unread === 2)
  expect(a.node.state().chats[dm]).toMatchObject({ unread: 0 }) // our own messages are never unread, but date the chat
  b.node.missedCall(dm)
  expect(b.node.state().chats[dm].unread).toBe(3)
  b.node.markRead(dm)
  expect(b.node.state().chats[dm].unread).toBe(0)
  b.node.missedCall('not a conversation') // ignored
  expect(Object.keys(b.node.state().chats)).toEqual([dm])
  // Blocked: no longer friends, the DM leaves the list, and a new request from them is not taken
  b.node.block(a.key)
  expect(b.node.state().blocked).toEqual([a.key])
  expect(b.node.state().friends[a.key]).toBeUndefined()
  expect(b.node.state().chats[dm]).toBeUndefined()
  a.node.removeFriend(b.key)
  a.node.addFriend(b.key)
  await wait(4000)
  expect(b.node.state().friends[a.key]).toBeUndefined()
  b.node.unblock(a.key)
  expect(b.node.state().blocked).toEqual([])
}, 60000)

test('a group can have at most 100 members, whether made with them or added one by one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eleusinia-'))
  const friends = Array.from({ length: 101 }, () => randomBytes(32).toString('hex'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ friends: Object.fromEntries(friends.map((k) => [k, 'friend'])) }))
  const a = start(dir)
  expect(() => a.node.createGroup('crowd', friends.slice(0, 100))).toThrow('A group can have at most 100 members')
  const gid = a.node.createGroup('crowd', friends.slice(0, 99))
  expect(a.node.state().groups[gid].members).toHaveLength(100)
  expect(() => a.node.addToGroup(gid, friends[100])).toThrow('A group can have at most 100 members')
})

// Servers (main/servers.ts): the owner writes the joiner's join with their proof from an invite, as invite links will.
async function letIn(owner: N, joiner: N, id: string) {
  const secret = randomBytes(32)
  const invite = randomBytes(16).toString('hex')
  owner.node.serverAct(id, 'invite.add', { id: invite, pub: inviteKeyPair(secret).publicKey.toString('hex') })
  owner.node.serverAct(id, 'join', { invite, key: joiner.key, proof: joinProof(id, invite, joiner.key, secret) })
  // The join is already written, so the owner answers the link's ask with ok and the log follows
  await joiner.node.joinServer(makeInvite({ server: id, invite, secret, contacts: [owner.key] }))
  await until(() => !!joiner.node.state().servers[id])
}
const chan = () => randomBytes(16).toString('hex')
const lines = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).length : 0)

test('a server: the owner makes a text channel, a member let in gets the whole log, messages cross the channel and count as unread', async () => {
  const a = start()
  const b = start()
  const id = a.node.createServer('Hall')
  const general = chan()
  a.node.serverAct(id, 'channel.add', { id: general, kind: 'text', name: 'general' })
  expect(() => a.node.serverAct(id, 'kick', { key: a.key })).toThrow() // the replay refuses it, so it is never written
  const conv = `${id}.${general}`
  a.node.send(conv, 'before you came')
  await letIn(a, b, id)
  await until(() => JSON.stringify(b.node.servers()) === JSON.stringify(a.node.servers()))
  expect(b.node.state().servers[id]).toMatchObject({ name: 'Hall', owner: a.key, channels: [{ id: general, name: 'general', kind: 'text' }] })
  expect(Object.keys(b.node.state().servers[id].members).sort()).toEqual([a.key, b.key].sort())
  a.node.send(conv, 'welcome')
  await until(() => texts(b, conv).includes('welcome') && texts(b, conv).includes('before you came'))
  expect(b.node.state().chats[conv].unread).toBe(1) // history from before the join is not unread
  b.node.markRead(conv)
  expect(b.node.state().chats[conv].unread).toBe(0)
  b.node.send(conv, 'thanks')
  await until(() => texts(a, conv).includes('thanks'))
  expect(() => a.node.send(`${id}.${chan()}`, 'nowhere')).toThrow()
}, 60000)

test('a member denied a channel never gets its messages, and a kicked member gets no new ops or messages', async () => {
  const a = start()
  const b = start()
  const id = a.node.createServer('Keep')
  const [general, secret] = [chan(), chan()]
  a.node.serverAct(id, 'channel.add', { id: general, kind: 'text', name: 'general' })
  const [hide, show] = [chan(), chan()] // a category holding only the denied channel, and an empty one we may view
  a.node.serverAct(id, 'channel.add', { id: hide, kind: 'category', name: 'staff', overrides: { [id]: { allow: [], deny: ['viewChannel'] } } })
  a.node.serverAct(id, 'channel.add', { id: show, kind: 'category', name: 'lobby' })
  a.node.serverAct(id, 'channel.add', { id: secret, kind: 'text', name: 'secret', parent: hide, overrides: { [id]: { allow: [], deny: ['viewChannel'] } } })
  await letIn(a, b, id)
  await until(() => b.node.state().servers[id].channels.length === 2)
  // What the window gets: every channel and all rights for the owner; the member only what they may view, and @everyone's rights
  const [va, vb] = [a.node.state().servers[id], b.node.state().servers[id]]
  expect(va.channels.map((c) => c.id)).toEqual([general, hide, show, secret])
  expect(va.mine.rank).toBe(1e9)
  expect(va.mine.perms).toContain('administrator')
  expect(va.mine.channels[secret]).toContain('viewChannel')
  expect(vb.channels.map((c) => c.id)).toEqual([general, show])
  expect(vb.mine).toEqual({ rank: 0, perms: ['createInvites', 'changeNickname', 'viewChannel', 'sendMessages', 'connect', 'speak'], channels: { [general]: expect.any(Array), [show]: expect.any(Array) } })
  expect(vb.mine.channels[general]).toContain('sendMessages')
  expect(vb.roles).toEqual([{ id, name: '@everyone', color: 0, hoist: false, perms: vb.mine.perms }])
  expect(Object.values(vb.invites)[0]).not.toHaveProperty('pub')
  expect(b.node.serverAudit(id)).toEqual([]) // no viewAuditLog
  expect(a.node.serverAudit(id)[0]).toMatchObject({ author: a.key, kind: 'join' }) // newest first
  a.node.send(`${id}.${secret}`, 'hidden')
  a.node.send(`${id}.${general}`, 'open')
  await until(() => texts(b, `${id}.${general}`).includes('open'))
  await wait(1000)
  expect(existsSync(join(b.dir, 'msgs', `${id}.${secret}.jsonl`))).toBe(false)
  expect(() => b.node.send(`${id}.${secret}`, 'let me in')).toThrow()

  a.node.serverAct(id, 'kick', { key: b.key })
  await until(() => !b.node.state().servers[id]) // the kick reaches them, then nothing more does
  const log = join(b.dir, 'servers', id + '.jsonl')
  const held = lines(log)
  a.node.serverAct(id, 'channel.add', { id: chan(), kind: 'text', name: 'later' })
  a.node.send(`${id}.${general}`, 'after the kick')
  await wait(3000)
  expect(lines(log)).toBe(held)
  expect(readFileSync(join(b.dir, 'msgs', `${id}.${general}.jsonl`), 'utf8')).not.toContain('after the kick')
  expect(Object.keys(a.node.state().servers[id].members)).toEqual([a.key])
}, 60000)

test('a channel message written just before its author lost the right to write is stepped over, and later ones still arrive', async () => {
  const a = start()
  let b = start()
  const id = a.node.createServer('Quiet')
  const general = chan()
  const conv = `${id}.${general}`
  a.node.serverAct(id, 'channel.add', { id: general, kind: 'text', name: 'general' })
  await letIn(a, b, id)
  await until(() => b.node.state().servers[id]?.channels.length === 1)
  // While B is away, A takes writing away; B, not yet told, writes one message on coming back
  await b.node.destroy()
  a.node.serverAct(id, 'channel.edit', { id: general, overrides: { [id]: { allow: [], deny: ['sendMessages'] } } })
  b = restart(b)
  b.node.send(conv, 'written before I knew')
  await until(() => a.node.state().online.includes(b.key))
  await wait(3000)
  expect(texts(a, conv)).not.toContain('written before I knew')
  // Writing allowed again: B's next message is not held behind the refused one
  a.node.serverAct(id, 'channel.edit', { id: general, overrides: {} })
  await until(() => { try { b.node.send(conv, 'allowed again'); return true } catch { return false } })
  await until(() => texts(a, conv).includes('allowed again'))
}, 90000)

test('server ops that arrive out of order or past a gap are asked for again and end up complete', async () => {
  const a = start()
  const x = DHT.keyPair()
  const xk = x.publicKey.toString('hex')
  const id = a.node.createServer('Order')
  await letIn(a, { node: { joinServer() {}, state: () => ({ servers: { [id]: 1 } }) } as any, key: xk, dir: '', keyPair: x }, id)
  const ops = [1, 2, 3].map((seq) => signOp({ server: id, seq, n: 100 + seq, ts: Date.now(), kind: 'nickname', body: { key: xk, nick: 'x' + seq } }, x))
  let armed = false
  let greeted = false
  let asks = 0
  const raw = createNet(
    x,
    {
      open() {},
      close() {},
      msg(k, w: any) {
        if (w.t !== 'sops' || w.server !== id || w.re) return
        if (!armed) return void (greeted = true) // the greeting's ask, which would hand over everything without a gap
        asks++
        for (const o of ops) if (o.seq > (w.have[xk] ?? 0)) raw.send(k, { t: 'sop', op: o })
      },
    },
    { bootstrap: testnet.bootstrap },
  )
  raw.dial(a.key)
  await until(() => greeted)
  raw.send(a.key, { t: 'sop', op: ops[2] })
  raw.send(a.key, { t: 'sop', op: ops[0] })
  armed = true
  await until(() => a.node.servers().find((s: any) => s.id === id)?.members[xk]?.nick === 'x3')
  expect(asks).toBeGreaterThan(0)
  expect(lines(join(a.dir, 'servers', id + '.jsonl'))).toBe(6) // create, invite, join and x's three, each once
  await raw.destroy()
}, 60000)

test('a stranger joins with an invite link while only one member is online, and gets the log', async () => {
  const a = start()
  const b = start()
  const id = a.node.createServer('Door')
  const general = chan()
  a.node.serverAct(id, 'channel.add', { id: general, kind: 'text', name: 'general' })
  const link = a.node.createInvite(id, { maxUses: 5 })
  expect(link.startsWith('eleusinia://invite/')).toBe(true)
  await expect(b.node.joinServer('not a link')).rejects.toThrow('That is not an invite link')
  expect(await b.node.joinServer(link.slice(0, 40) + '\n' + link.slice(40))).toEqual({ server: id }) // pasted across two lines
  expect(b.node.state().servers[id]).toMatchObject({ name: 'Door' })
  expect(Object.keys(b.node.state().servers[id].members)).toHaveLength(2)
  await until(() => b.node.state().servers[id].channels.length === 1)
  expect(a.node.servers()[0].invites[Object.keys(a.node.servers()[0].invites)[0]].uses).toBe(1)
  a.node.send(`${id}.${general}`, 'hi stranger')
  await until(() => texts(b, `${id}.${general}`).includes('hi stranger'))
  expect(await b.node.joinServer(link)).toEqual({ server: id }) // already in: nothing to do
}, 60000)

test('with the link\'s contact offline, a joiner finds another member on the server topic', async () => {
  const a = start()
  const [c, b] = [start(), start()]
  const id = a.node.createServer('Topic')
  await letIn(a, c, id)
  const link = parseInvite(a.node.createInvite(id))!
  await a.node.destroy()
  await b.node.joinServer(makeInvite({ ...link, contacts: [a.key] }))
  expect(Object.keys(b.node.state().servers[id].members)).toHaveLength(3)
}, 90000)

test('an expired or revoked invite, and a banned key, are refused with their reason', async () => {
  const a = start()
  const [b, c] = [start(), start()]
  const id = a.node.createServer('Shut')
  const old = a.node.createInvite(id, { expires: Date.now() + 1500 })
  const gone = a.node.createInvite(id)
  const servers = () => a.node.servers().find((s: any) => s.id === id)!
  const goneId = Object.keys(servers().invites).find((k) => servers().invites[k].expires === undefined)!
  a.node.serverAct(id, 'invite.revoke', { id: goneId })
  a.node.serverAct(id, 'ban', { key: c.key })
  const fine = a.node.createInvite(id)
  await wait(1600)
  await expect(b.node.joinServer(old)).rejects.toThrow('That invite has expired')
  await expect(b.node.joinServer(gone)).rejects.toThrow('That invite was revoked')
  await expect(c.node.joinServer(fine)).rejects.toThrow('You are banned from that server')
  expect(servers().members[b.key]).toBeUndefined()
  expect(servers().members[c.key]).toBeUndefined()
}, 90000)

test('a voice channel has its own text chat, and a call signal from a member who may not connect is refused', async () => {
  const heard: any[] = []
  const a = start(undefined, undefined, { emit: (e: any) => e.type === 'call' && heard.push(e) })
  const b = start()
  const id = a.node.createServer('Voices')
  const [open, shut] = [chan(), chan()]
  a.node.serverAct(id, 'channel.add', { id: open, kind: 'voice', name: 'open' })
  a.node.serverAct(id, 'channel.add', { id: shut, kind: 'voice', name: 'shut', overrides: { [id]: { allow: [], deny: ['connect'] } } })
  await letIn(a, b, id)
  await until(() => b.node.state().servers[id]?.channels.length === 2)
  expect(b.node.state().servers[id].mine.channels[shut]).not.toContain('connect')
  a.node.send(`${id}.${shut}`, 'chat beside the call')
  await until(() => texts(b, `${id}.${shut}`).includes('chat beside the call'))
  b.node.send(`${id}.${shut}`, 'heard you')
  await until(() => texts(a, `${id}.${shut}`).includes('heard you'))

  // A raw member skips its own node's check: A takes its join into the open channel's call, never the shut one's
  const x = DHT.keyPair()
  const xk = x.publicKey.toString('hex')
  await letIn(a, { node: { joinServer() {}, state: () => ({ servers: { [id]: 1 } }) } as any, key: xk, dir: '', keyPair: x }, id)
  let linked = false
  const raw = createNet(x, { open: () => void (linked = true), close() {}, msg() {} }, { bootstrap: testnet.bootstrap })
  raw.dial(a.key)
  await until(() => linked)
  raw.send(a.key, { t: 'call', conv: `${id}.${shut}`, data: { k: 'join' } })
  raw.send(a.key, { t: 'call', conv: `${id}.${open}`, data: { k: 'join' } })
  await until(() => heard.some((e) => e.from === xk && e.conv === `${id}.${open}`))
  expect(heard.some((e) => e.conv === `${id}.${shut}`)).toBe(false)
  await raw.destroy()
}, 90000)

test('a poke into a voice channel reaches a fellow member; from a non-member, into a text channel or past the limit it is dropped', async () => {
  const pokes: any[] = []
  const a = start(undefined, undefined, { emit: (e: any) => e.type === 'poke' && pokes.push(e) })
  const b = start()
  const id = a.node.createServer('Pokes')
  const other = a.node.createServer('Elsewhere')
  const [lounge, text, far, farText] = [chan(), chan(), chan(), chan()]
  a.node.serverAct(id, 'channel.add', { id: lounge, kind: 'voice', name: 'Lounge' })
  a.node.serverAct(id, 'channel.add', { id: text, kind: 'text', name: 'general' })
  a.node.serverAct(other, 'channel.add', { id: far, kind: 'voice', name: 'Far' })
  a.node.serverAct(other, 'channel.add', { id: farText, kind: 'text', name: 'chat' })
  await letIn(a, b, id)
  await until(() => b.node.state().servers[id]?.channels.length === 2)
  expect(() => b.node.poke(id, text, a.key)).toThrow()
  expect(await b.node.poke(id, lounge, a.key)).toBe(true)
  await until(() => pokes.length === 1)
  expect(pokes[0]).toEqual({ type: 'poke', from: b.key, server: id, channel: lounge })

  // A raw member of the other server skips its own node's checks
  const x = DHT.keyPair()
  const xk = x.publicKey.toString('hex')
  await letIn(a, { node: { joinServer() {}, state: () => ({ servers: { [other]: 1 } }) } as any, key: xk, dir: '', keyPair: x }, other)
  let linked = false
  const raw = createNet(x, { open: () => void (linked = true), close() {}, msg() {} }, { bootstrap: testnet.bootstrap })
  raw.dial(a.key)
  await until(() => linked)
  raw.send(a.key, { t: 'poke', server: id, channel: lounge }) // not a member of that server
  raw.send(a.key, { t: 'poke', server: other, channel: farText })
  raw.send(a.key, { t: 'poke', server: other, channel: far })
  raw.send(a.key, { t: 'poke', server: other, channel: far }) // within 30 s of the last
  await until(() => pokes.length === 2)
  await wait(500)
  expect(pokes.slice(1)).toEqual([{ type: 'poke', from: xk, server: other, channel: far }])
  await raw.destroy()
}, 90000)

test('voice orders reach the member moved or disconnected, never from old history at start; server mute shows; key list settings are checked', async () => {
  const orders: any[] = []
  const a = start()
  let b = start(undefined, undefined, { emit: (e: any) => e.type === 'voiceOrder' && orders.push(e) })
  const id = a.node.createServer('Voice')
  const lounge = chan()
  a.node.serverAct(id, 'channel.add', { id: lounge, kind: 'voice', name: 'Lounge' })
  await letIn(a, b, id)
  await until(() => b.node.state().servers[id]?.channels.length === 1)
  a.node.serverAct(id, 'voice.mute', { key: b.key, on: true })
  a.node.serverAct(id, 'voice.move', { key: b.key, channel: lounge })
  a.node.serverAct(id, 'voice.disconnect', { key: b.key })
  await until(() => orders.length === 2)
  expect(orders).toEqual([
    { type: 'voiceOrder', server: id, kind: 'move', channel: lounge, by: a.key },
    { type: 'voiceOrder', server: id, kind: 'disconnect', by: a.key },
  ])
  await until(() => !!b.node.state().servers[id].voice[b.key]?.mute)

  // The same log replayed at the next start gives no orders
  await b.node.destroy()
  b = start(b.dir, b.keyPair, { emit: (e: any) => e.type === 'voiceOrder' && orders.push(e) })
  expect(b.node.state().servers[id].voice).toEqual({ [b.key]: { mute: true } })
  await wait(500)
  expect(orders).toHaveLength(2)

  await b.node.setSettings({ ignored: [a.key], localMuted: [], noVideo: [a.key] })
  expect(b.node.state().settings).toMatchObject({ ignored: [a.key], noVideo: [a.key] })
  for (const bad of [{ ignored: ['x'] }, { localMuted: [a.key, a.key] }, { noVideo: a.key }, { ignored: Array(5001).fill(a.key) }] as any[])
    await expect(b.node.setSettings(bad)).rejects.toThrow()
}, 60000)

test('an invite card: from our own replay as a member, from a linked contact in the link otherwise, else null', async () => {
  const a = start()
  const b = start()
  const c = start()
  await befriend(a, c)
  const id = a.node.createServer('Cards')
  const link = a.node.createInvite(id, { maxUses: 3 })
  expect(await a.node.invitePreview(link)).toEqual({ server: id, name: 'Cards', avatar: '', members: 1, online: 1, member: true })
  expect(await c.node.invitePreview(link)).toEqual({ server: id, name: 'Cards', avatar: '', members: 1, online: 1, member: false })
  expect(await b.node.invitePreview(link)).toBeNull() // not linked with the link's contact: nobody is dialed for a card
  expect(await b.node.invitePreview('junk')).toBeNull()
}, 60000)

// Without the snapshot B would wait for C's and D's next note, up to a minute.
test('a node that starts while two members it is not linked with are in a group call learns both within seconds of its first link', async () => {
  const [kb, kc, kd] = [DHT.keyPair(), DHT.keyPair(), DHT.keyPair()]
  const hex = (k: typeof kb) => k.publicKey.toString('hex')
  const apart = (k: string) => k !== hex(kc) && k !== hex(kd)
  const toA: any[] = []
  const a = start(undefined, undefined, { emit: (e: any) => e.type === 'call' && toA.push(e) })
  let b = start(undefined, kb, { links: apart })
  const c = start(undefined, kc, { links: (k) => k !== hex(kb) })
  const d = start(undefined, kd, { links: (k) => k !== hex(kb) })
  for (const x of [b, c, d]) await befriend(a, x)
  const gid = a.node.createGroup('snapshot', [b.key, c.key, d.key])
  await until(() => [b, c, d].every((x) => !!x.node.state().groups[gid]))
  await b.node.destroy()
  c.node.signal(gid, null, { k: 'join' })
  d.node.signal(gid, null, { k: 'join' })
  await until(() => a.node.state().online.includes(c.key) && a.node.state().online.includes(d.key))
  // Their join, and the notes sent with it, have reached A (polled, not a fixed wait: the full run can be slow)
  await until(() => [c.key, d.key].every((k) => toA.some((e) => e.from === k && e.data?.k === 'join')))
  await wait(200)

  const heard: any[] = []
  b = start(b.dir, kb, { links: apart, emit: (e: any) => e.type === 'call' && heard.push(e) })
  await expect.poll(() => b.node.state().online.includes(a.key), { timeout: 20000, interval: 5 }).toBe(true)
  const linked = Date.now()
  const joined = (k: string) => heard.some((e) => e.from === k && e.conv === gid && e.data.k === 'join')
  // Delivery only: the notes come in A's greeting, right behind the link opening. Seconds, not one: on a busy runner, and
  // late in the full run, the greeting can take over a second to be handled (the release run failed at 1 s)
  await expect.poll(() => [c.key, d.key].every((k) => b.node.state().present.includes(k) && joined(k)), { timeout: 5000, interval: 5 }).toBe(true).catch((e) => {
    const t = (k: string) => k.slice(-6)
    console.log('what B had when the check gave up', JSON.stringify({ c: t(c.key), d: t(d.key), present: b.node.state().present.map(t), online: b.node.state().online.map(t), heard: heard.map((e) => [t(e.from), e.data?.k]), aOnline: a.node.state().online.map(t), aPresent: a.node.state().present.map(t) }))
    throw e
  })
  console.log(`snapshot: both present and in the call ${Date.now() - linked} ms after the first link opened`)
}, 120000)

test('startup checks: a restarted node with two friends online gets ready, and one never reached is named when it gives up', async () => {
  let a = start()
  const b = start()
  const c = start()
  await c.node.setProfile({ username: 'cy' + c.key.slice(0, 6), name: 'Cy' })
  await befriend(a, b)
  await befriend(a, c)
  const gid = a.node.createGroup('splash', [b.key, c.key])
  const left = a.node.createGroup('left', [b.key, c.key]) // A leaves it: still held, but nobody answers A there
  await until(() => !!b.node.state().groups[gid] && !!c.node.state().groups[gid] && !!c.node.state().groups[left])
  a.node.leaveGroup(left)
  await until(() => !b.node.state().groups[left]?.members.includes(a.key))
  await a.node.destroy()
  await until(() => !b.node.state().online.includes(a.key) && !c.node.state().online.includes(a.key))
  b.node.send(gid, 'while a was away')
  c.node.send(dmId(a.key, c.key), 'a dm too')

  const seen: Extract<Event, { type: 'startup' }>[] = []
  const t0 = Date.now()
  a = start(a.dir, a.keyPair, { emit: (e) => void (e.type === 'startup' && seen.push(e)) })
  await until(() => !!seen.at(-1)?.ready)
  const last = seen.at(-1)!
  expect(Date.now() - t0).toBeLessThan(10000)
  expect(last.steps.filter((s) => !s.done)).toEqual([])
  expect(last.steps.find((s) => s.id === 'links')!.detail).toBe('linked with 2 of 2 online')
  expect(last.steps.find((s) => s.id === 'catchup')!.detail).toBe('2 new messages')
  expect(texts(a, gid)).toContain('while a was away')
  await new Promise((r) => setTimeout(r, 600))
  expect(seen.at(-1)).toBe(last) // no more events once ready
  expect(a.node.startup()).toEqual(last)

  // Cy is online but A can never link with them: the checks give up and say so
  await a.node.destroy()
  const late: typeof seen = []
  a = start(a.dir, a.keyPair, { startupMs: 3000, links: (k) => k !== c.key, emit: (e) => void (e.type === 'startup' && late.push(e)) })
  await until(() => !!late.at(-1)?.gaveUp)
  expect(late.at(-1)!.ready).toBe(false)
  expect(late.at(-1)!.pending).toContain('Still connecting to Cy')

  // An update installing behind the splash holds it past the usual limit; then the checks finish as normal
  await a.node.destroy()
  const held: typeof seen = []
  a = start(a.dir, a.keyPair, { startupMs: 1000, emit: (e) => void (e.type === 'startup' && held.push(e)) })
  a.node.updateStep({ done: false, holding: true, label: 'Updating Eleusinia', detail: 'Downloading Eleusinia 9.9.9, 40%' })
  await new Promise((r) => setTimeout(r, 2500))
  expect(held.at(-1)!.gaveUp).toBe(false)
  expect(a.node.starting()).toBe(true)
  expect(held.at(-1)!.steps.find((s) => s.id === 'updates')!.label).toBe('Updating Eleusinia')
  a.node.updateStep({ done: true, detail: 'Could not download Eleusinia 9.9.9; it is tried again later' })
  await until(() => !!held.at(-1)?.ready)
  expect(a.node.starting()).toBe(false)
}, 120000)

// With b's note (through o's group) already at r, r says yes at once, since the target dials r's relay itself; without
// one it links with them first. Which comes first is a race, so either answer counts here
test('a relay asked to reach someone it is not linked with says yes at once or links to them first, then relays', async () => {
  const a = start(undefined, undefined, { strict: true, groupLinks: 0 })
  const b = start(undefined, undefined, { strict: true, groupLinks: 0 })
  let open = false // r refuses links with b until a asks, so r is not linked with them when asked
  const said: string[] = []
  const r = start(undefined, undefined, { groupLinks: 0, links: (k) => k !== b.key || open, diag: (_area, text) => said.push(text) })
  onTestFailed(() => console.log(['--- r', ...said].join(String.fromCharCode(10))))
  const o = start(undefined, undefined, { groupLinks: 0, noRelay: true }) // friends with everyone, not relaying
  await setUp([a, b, r, o])
  await befriend(o, a)
  await befriend(o, b)
  await befriend(o, r)
  await befriend(a, r)
  // r knows b only as a member of o's group, and nothing makes them link (groupLinks 0, not friends)
  const gid = o.node.createGroup('four', [a.key, b.key, r.key])
  await until(() => !!r.node.state().groups[gid]?.members.includes(b.key) && !!b.node.state().groups[gid]?.members.includes(r.key))
  expect(linked(r, b)).toBe(false)
  open = true

  await befriendUnlinked(a, b)
  const dm = dmId(a.key, b.key)
  a.node.send(dm, 'through r')
  await until(() => texts(b, dm).includes('through r'))
  expect(a.node.state().relayed).toContain(b.key)
  expect(said.some((t) => t.includes(`to …${b.key.slice(-6)}: online by their note, yes at once`) || t.includes(`to …${b.key.slice(-6)}: linking with them first`))).toBe(true)
}, 180000)

test('a contact whose dial reaches us unlinked is dialed back once, after their hole punch has had its chance', async () => {
  const said: string[] = []
  let calls = 0 // b turns away a's first two links (each dial reaches b's firewall first); b's own dial back is let through
  const a = start(undefined, undefined, { groupLinks: 0, redialMs: 60000 }) // a's redial would link them itself: not within this test
  const b = start(undefined, undefined, { groupLinks: 0, noRelay: true, links: (k) => k !== a.key || ++calls > 2, diag: (_area, text) => said.push(text) })
  onTestFailed(() => console.log(['--- b', ...said].join(String.fromCharCode(10))))
  const o = start(undefined, undefined, { groupLinks: 0, noRelay: true })
  await setUp([o, b, a]) // relaying: a's first retries skip the backoff (due), so its second dial happens even if the first failed
  await befriend(o, a)
  await befriend(o, b)
  // a and b know each other only as members of o's group, and nothing makes b dial a (groupLinks 0, not friends)
  const gid = o.node.createGroup('pair', [a.key, b.key])
  await until(() => !!a.node.state().groups[gid]?.members.includes(b.key) && !!b.node.state().groups[gid]?.members.includes(a.key))
  expect(linked(a, b)).toBe(false)
  const back = () => said.filter((t) => t.includes(`…${a.key.slice(-6)} dialed us while unlinked`)).length
  a.node.signal(gid, b.key, { k: 'join' }) // a call signal makes a dial b
  await until(() => calls === 1)
  await wait(1000)
  a.node.signal(gid, b.key, { k: 'join' }) // and again, within 10 s
  await until(() => calls === 2)
  expect(linked(a, b)).toBe(false)
  await until(() => linked(a, b) && linked(b, a))
  expect(back()).toBe(1)
}, 180000)

test('startup checks: a friend with something pending whose direct dial failed does not hold the splash for the relay attempt', async () => {
  let a = start(undefined, undefined, { strict: true })
  const b = start(undefined, undefined, { strict: true })
  const r = start(undefined, undefined, { links: (k) => k !== b.key }) // relays, but cannot link with b: answers no after 10 s
  await setUp([a, b, r])
  await befriend(a, r)
  await befriendUnlinked(a, b)
  await befriendUnlinked(r, b)
  await a.node.destroy()
  const seen: Extract<Event, { type: 'startup' }>[] = []
  const t0 = Date.now()
  a = start(a.dir, a.keyPair, { strict: true, emit: (e) => void (e.type === 'startup' && seen.push(e)) })
  a.node.send(dmId(a.key, b.key), 'waiting for b') // something pending: b is sought through r once the direct dial fails
  await until(() => !!seen.at(-1)?.ready || !!seen.at(-1)?.gaveUp)
  console.log(`startup with a failed dial: ready in ${Date.now() - t0} ms`)
  expect(seen.at(-1)!.ready).toBe(true)
  expect(seen.at(-1)!.steps.find((s) => s.id === 'links')!.detail).toBe('linked with 1 of 1 online')
  expect(Date.now() - t0).toBeLessThan(9000) // r's no takes 10 s
}, 180000)

test('a friend seen online through presence notes whom neither a direct dial nor a relay reaches is listed as unreachable, not offline', async () => {
  const a = peer({ strict: true })
  const b = peer({ strict: true })
  const o = peer({ noRelay: true })
  await setUp([a, b, o]) // nobody relays
  await befriend(a, o)
  await befriend(b, o)
  await befriendUnlinked(a, b)
  o.node.createGroup('three', [a.key, b.key]) // b's presence notes reach a through o
  await until(() => a.node.state().present.includes(b.key))
  a.node.send(dmId(a.key, b.key), 'waiting for a way through')
  await until(() => a.node.state().unreachable.includes(b.key))
  expect(linked(a, b)).toBe(false)
  expect(a.node.state().unreachable).not.toContain(o.key) // linked people never are
}, 180000)

// The project's hosted relay (src/relay/main.ts) on the test DHT, stopped with the nodes
async function hostedRelay(keyPair = DHT.keyPair(), accept: () => boolean = () => true) {
  const dht = new DHT({ bootstrap: testnet.bootstrap })
  const relay = startBlindRelay(dht, keyPair, accept, HOSTED_LIMITS)
  await relay.listening
  nodes.push({ node: { destroy: () => relay.stop().then(() => dht.destroy()) } } as any)
  return keyPair.publicKey.toString('hex') as string
}

test('two strict friends with nobody to relay link through a hosted relay soon after start, with nothing pending', async () => {
  const hk = await hostedRelay()
  let a = start(undefined, undefined, { strict: true, hostedRelays: [hk] })
  const b = start(undefined, undefined, { strict: true, hostedRelays: [hk] })
  await setUp([a, b])
  await befriendUnlinked(a, b)
  await until(() => linked(a, b)) // the sweep after startup found b online and unlinked
  await a.node.destroy()
  await until(() => !linked(b, a))
  const t0 = Date.now()
  a = start(a.dir, a.keyPair, { strict: true, hostedRelays: [hk] })
  await until(() => linked(a, b) && a.node.state().hostedRelayed.includes(b.key))
  console.log(`hosted relay: linked ${Date.now() - t0} ms after start`)
  expect(Date.now() - t0).toBeLessThan(15000)
  expect(a.node.state().relayed).not.toContain(b.key) // relayed is friend relays only: call.ts holds video back on those
  await until(() => b.node.state().hostedRelayed.includes(a.key))
  const dm = dmId(a.key, b.key)
  a.node.send(dm, 'over the hosted relay')
  await until(() => texts(b, dm).includes('over the hosted relay'))
}, 180000)

test('a hosted relay that turned two strict friends away does not keep them apart for 10 minutes: they link soon after it accepts', async () => {
  let open = true
  const hk = await hostedRelay(DHT.keyPair(), () => open)
  const said: string[] = []
  const a = start(undefined, undefined, { strict: true, hostedRelays: [hk], diag: (_area, text) => said.push(text) })
  const b = start(undefined, undefined, { strict: true, hostedRelays: [hk] })
  await setUp([a, b])
  await until(() => said.includes('hosted relays answering: 1 of 1'))
  open = false // answering, then turning them away, as at its per-contact cap
  await befriendUnlinked(a, b)
  const dm = dmId(a.key, b.key)
  a.node.send(dm, 'through at last')
  await until(() => said.some((t) => t.includes(`relayed link with …${b.key.slice(-6)} through`) && t.includes('failed')))
  open = true
  const t0 = Date.now()
  await until(() => texts(b, dm).includes('through at last'))
  console.log(`hosted relay accepting again: delivered ${Date.now() - t0} ms later`)
  expect(Date.now() - t0).toBeLessThan(15000) // before: the relay was avoided for this friend for 10 minutes
}, 180000)

test('two strict friends link through the hosted relay, which carries video and files, even with a friend who could relay', async () => {
  const hk = await hostedRelay()
  const a = start(undefined, undefined, { strict: true, hostedRelays: [hk] })
  const b = start(undefined, undefined, { strict: true, hostedRelays: [hk] })
  const o = start(undefined, undefined, { hostedRelays: [hk] }) // relays for its friends
  await setUp([a, b, o])
  await befriend(a, o)
  await befriend(b, o)
  await befriendUnlinked(a, b)
  await until(() => linked(a, b))
  // a friend's relay carries voice only: a link through o would leave their calls without video
  // the dialed side learns the hop from the dialer's `relayed` message, just after the link opens
  await until(() => a.node.state().hostedRelayed.includes(b.key))
  expect(a.node.state().relayed).not.toContain(b.key)
}, 180000)

test('two strict friends who know it of each other never dial directly', async () => {
  let dials = 0
  const said: string[] = []
  const b = peer({ strict: true })
  const a = start(undefined, undefined, { strict: true, links: (k) => (k === b.key && dials++, true), diag: (_area, text) => said.push(text) })
  const o = peer({ noRelay: true })
  await setUp([a, b, o])
  await befriend(a, o)
  await befriend(b, o)
  await befriendUnlinked(a, b)
  o.node.createGroup('nat', [a.key, b.key]) // b's notes, with its nat, reach a through o
  await until(() => said.some((t) => t.includes(`…${b.key.slice(-6)} and we are both behind strict routers`)))
  await wait(1000) // a dial already in flight
  const before = dials
  await wait(8000) // longer than the longest redial backoff here (20 × 300 ms)
  expect(dials).toBe(before)
  expect(linked(a, b)).toBe(false)
}, 180000)

test('a strict contact is never asked to relay and runs no relay', async () => {
  const said: string[] = []
  const cSaid: string[] = []
  const a = start(undefined, undefined, { diag: (_area, text) => said.push(text) })
  const b = start()
  const c = start(undefined, undefined, { strict: true, diag: (_area, text) => cSaid.push(text) })
  await setUp([a, b, c])
  await befriend(a, c)
  await befriend(a, b)
  await b.node.destroy() // a's dials to b now fail: it looks for a relay
  a.node.send(dmId(a.key, b.key), 'for later')
  await until(() => said.some((t) => t.includes(`no contact could relay for …${b.key.slice(-6)}`)))
  expect(said.filter((t) => t.includes(`to relay for …${b.key.slice(-6)}`))).toEqual([]) // nobody was asked
  expect(cSaid.filter((t) => t.includes('relay for'))).toEqual([])
  expect(await toRelay(c, a.keyPair)).toBeNull()
}, 180000)

test('with no relay anywhere a strict friend is unreachable, and a message waiting for them arrives once a hosted relay answers', async () => {
  const hosted = DHT.keyPair() // listed, but not running yet
  const hk = hosted.publicKey.toString('hex')
  const a = peer({ strict: true, hostedRelays: [hk] })
  const b = peer({ strict: true, hostedRelays: [hk] })
  await setUp([a, b])
  await befriendUnlinked(a, b)
  const dm = dmId(a.key, b.key)
  a.node.send(dm, 'waiting for a relay')
  await until(() => a.node.state().unreachable.includes(b.key))
  expect(linked(a, b)).toBe(false)
  await hostedRelay(hosted)
  await until(() => texts(b, dm).includes('waiting for a relay'))
  await until(() => a.node.state().hostedRelayed.includes(b.key))
}, 180000)

test('forwarding: a forwarder takes a stream only from a call mate, serves only listed viewers in the call, and says so in hello', async () => {
  const calls: string[] = []
  const fake = {
    addStream: (id: string) => (calls.push(`stream ${id}`), { answer: async () => 'v=0 answer', addIce: async () => {} }),
    addViewer: async (_s: string, v: string) => (calls.push(`viewer ${v}`), { offer: 'v=0 offer', accept: async (sdp: string) => void calls.push(`accept ${v} ${sdp}`), addIce: async () => {} }),
    setLayer: (_s: string, v: string, l: string) => calls.push(`layer ${v} ${l}`),
    removeViewer: (_s: string, v: string) => calls.push(`remove ${v}`),
    removeStream: (s: string) => calls.push(`unstream ${s}`),
    stats: () => [],
    close() {},
  }
  const toA: any[] = []
  const toC: any[] = []
  const a = start(undefined, undefined, { emit: (e: any) => e.type === 'fwd' && toA.push(e) })
  const b = start(undefined, undefined, { forwarder: fake as any })
  const c = start(undefined, undefined, { emit: (e: any) => e.type === 'fwd' && toC.push(e) })
  const d = start()
  for (const x of [a, c, d]) await befriend(b, x)
  const gid = b.node.createGroup('fwd', [a.key, c.key, d.key])
  await until(() => [a, c, d].every((x) => !!x.node.state().groups[gid]))
  await until(() => a.node.state().canForward.includes(b.key) && !b.node.state().canForward.includes(a.key)) // hello.fwd
  for (const x of [a, b, c]) x.node.signal(gid, null, { k: 'join' }) // d stays out of the call
  const open = { k: 'open', sdp: 'v=0 offer', viewers: { [c.key]: 'full', [d.key]: 'full' } }
  await until(() => (a.node.fwd(b.key, open), calls.includes(`stream ${a.key}`)))
  await until(() => toA.some((e) => e.from === b.key && e.data.k === 'answer') && toC.some((e) => e.from === b.key && e.data.k === 'offer' && e.data.s === a.key))
  expect(calls).toContain(`viewer ${c.key}`)
  expect(calls).not.toContain(`viewer ${d.key}`) // listed, but not in the call
  await until(() => b.node.state().forwarding[a.key] === 1)
  c.node.fwd(b.key, { k: 'accept', s: a.key, sdp: 'v=0 answer' })
  await until(() => calls.includes(`accept ${c.key} v=0 answer`))
  // Someone outside the call is never served, even bypassing its own node's check
  await d.node.destroy()
  const raw = createNet(d.keyPair, { open() {}, close() {}, msg() {} }, { bootstrap: testnet.bootstrap })
  raw.dial(b.key)
  await until(() => b.node.state().online.includes(d.key))
  raw.send(b.key, { t: 'fwd', ...open, viewers: { [c.key]: 'full' } })
  await new Promise((r) => setTimeout(r, 1000))
  expect(calls).not.toContain(`stream ${d.key}`)
  // The streamer leaving stops its stream
  a.node.signal(gid, null, { k: 'leave' })
  await until(() => calls.includes(`unstream ${a.key}`) && !b.node.state().forwarding[a.key])
  await raw.destroy()
}, 120000)

test('forwarding: lists apply in the order sent, even one sent while the open is still being answered', async () => {
  // A slow answer and slow peers, as werift's are: the streamer's next list arrives before the open's list is applied
  const calls: string[] = []
  const later = <T,>(v: T, ms: number) => new Promise<T>((r) => setTimeout(() => r(v), ms))
  const fake = {
    addStream: (id: string) => (calls.push(`stream ${id}`), { answer: () => later('v=0 answer', 400), addIce: async () => {} }),
    addViewer: async (_s: string, v: string) => (calls.push(`viewer ${v}`), later({ offer: 'v=0 offer', accept: async () => {}, addIce: async () => {} }, 200)),
    setLayer: () => {},
    removeViewer: (_s: string, v: string) => calls.push(`remove ${v}`),
    removeStream: (s: string) => calls.push(`unstream ${s}`),
    stats: () => [],
    close() {},
  }
  const a = start()
  const b = start(undefined, undefined, { forwarder: fake as any })
  const c = start()
  const d = start()
  for (const x of [a, c, d]) await befriend(b, x)
  const gid = b.node.createGroup('fwd order', [a.key, c.key, d.key])
  await until(() => [a, c, d].every((x) => !!x.node.state().groups[gid]))
  await until(() => a.node.state().canForward.includes(b.key))
  for (const x of [a, b, c, d]) x.node.signal(gid, null, { k: 'join' })
  await new Promise((r) => setTimeout(r, 1000)) // the joins reach b
  a.node.fwd(b.key, { k: 'open', sdp: 'v=0 offer', viewers: { [c.key]: 'full' } })
  a.node.fwd(b.key, { k: 'viewers', viewers: { [c.key]: 'full', [d.key]: 'full' } })
  await until(() => b.node.state().forwarding[a.key] === 2)
  await new Promise((r) => setTimeout(r, 1000)) // a stale list applied last would remove d now
  expect(b.node.state().forwarding[a.key]).toBe(2)
  expect(calls).not.toContain(`remove ${d.key}`)
}, 120000)

test('a server forwarder: the streamer and its viewers dial it, it serves only listed viewers, and its rtt reaches the window', async () => {
  const calls: string[] = []
  const fake = {
    addStream: (id: string) => (calls.push(`stream ${id}`), { answer: async () => 'v=0 answer', addIce: async () => {} }),
    addViewer: async (_s: string, v: string) => (calls.push(`viewer ${v}`), { offer: 'v=0 offer', accept: async (sdp: string) => void calls.push(`accept ${v} ${sdp}`), addIce: async () => {} }),
    setLayer() {},
    removeViewer() {},
    removeStream: (s: string) => calls.push(`unstream ${s}`),
    stats: () => [],
  }
  const skp = DHT.keyPair()
  const sk = skp.publicKey.toString('hex')
  const server = createNet(skp, { open: (k) => hub.opened(k), close: (k) => hub.closed(k), msg: (k, w) => w.t === 'fwd' && hub.msg(k, w) }, { bootstrap: testnet.bootstrap })
  const hub = createHub({ forwarder: fake as any, used: () => 0, link: { send: server.send, linked: server.linked, ip: (k) => server.path(k) } })
  await server.listening
  const toA: any[] = []
  const toC: any[] = []
  const a = start(undefined, undefined, { hostedForwarders: [sk], emit: (e: any) => e.type === 'fwd' && toA.push(e) })
  const c = start(undefined, undefined, { hostedForwarders: [sk], emit: (e: any) => e.type === 'fwd' && toC.push(e) })
  await until(() => Number.isFinite(a.node.state().fwdServers[sk]))
  a.node.fwd(sk, { k: 'open', sdp: 'v=0 offer', viewers: { [c.key]: 'full' } }) // no call mate, not linked yet: it waits for the link
  await until(() => toA.some((e) => e.from === sk && e.data.k === 'answer'))
  expect(calls).toEqual([`stream ${a.key}`, `viewer ${c.key}`])
  c.node.fwdLink(sk)
  await until(() => toC.some((e) => e.from === sk && e.data.k === 'offer' && e.data.s === a.key)) // held until c linked
  c.node.fwd(sk, { k: 'accept', s: a.key, sdp: 'v=0 answer' })
  await until(() => calls.includes(`accept ${c.key} v=0 answer`))
  // A key the streamer did not list is never served
  const raw = createNet(DHT.keyPair(), { open() {}, close() {}, msg() {} }, { bootstrap: testnet.bootstrap })
  raw.dial(sk)
  await until(() => raw.linked(sk) && server.keys().length === 3)
  raw.send(sk, { t: 'fwd', k: 'accept', s: a.key, sdp: 'v=0 sneaky' })
  await new Promise((r) => setTimeout(r, 500))
  expect(calls.some((x) => x.includes('sneaky'))).toBe(false)
  // The streamer's link closing stops its stream
  await a.node.destroy()
  await until(() => calls.includes(`unstream ${a.key}`))
  await raw.destroy()
  await server.destroy()
}, 120000)

// Edits, deletes and reactions (shared/edits.ts): ordinary messages in the author's sequence carrying the change.
const shown = (n: N, conv: string, text: string) => n.node.history(conv).msgs.find((m) => m.text === text)

test('edits, deletes and reactions cross a DM, raise nothing unread, and what is not allowed is refused', async () => {
  const a = start()
  const got: Event[] = []
  const b = start(undefined, undefined, { emit: (e) => got.push(e) })
  await befriend(a, b)
  const dm = dmId(a.key, b.key)
  a.node.send(dm, 'helo')
  a.node.send(dm, 'second')
  await until(() => texts(b, dm).includes('second'))
  b.node.markRead(dm)
  const before = b.node.state().chats[dm]
  expect(b.node.history(dm).total).toBe(2)

  expect(a.node.editMessage(dm, 1, 'hello')).toBe(true)
  await until(() => texts(b, dm).includes('hello'))
  expect(shown(b, dm, 'hello')).toMatchObject({ seq: 1, edited: expect.any(Number) })
  expect(got).toContainEqual({ type: 'changed', conv: dm, a: a.key, n: 1, m: expect.objectContaining({ text: 'hello', edited: expect.any(Number) }) })
  expect(got.some((e) => e.type === 'msg' && e.m.x)).toBe(false) // a change is never a plain msg event
  expect(a.node.editMessage(dm, 1, 'hello')).toBe(false) // nothing to change

  expect(b.node.react(dm, a.key, 2, '👍', true)).toBe(true)
  await until(() => shown(a, dm, 'second')?.reactions?.['👍']?.[0] === b.key)
  expect(b.node.react(dm, a.key, 2, '👍', true)).toBe(false)
  expect(b.node.react(dm, a.key, 2, '👍', false)).toBe(true)
  await until(() => !!shown(a, dm, 'second') && !shown(a, dm, 'second')!.reactions)
  expect(b.node.react(dm, a.key, 2, '👍', false)).toBe(false)

  expect(a.node.deleteMessage(dm, a.key, 2)).toBe(true)
  await until(() => !texts(b, dm).includes('second'))
  expect(b.node.history(dm).total).toBe(1)
  expect(got).toContainEqual({ type: 'changed', conv: dm, a: a.key, n: 2, m: null })
  expect(b.node.state().chats[dm]).toEqual(before) // nothing unread, the DM not moved up

  // Refused: someone else's message, a deleted one, a non-emoji, junk from the page
  expect(() => b.node.editMessage(dm, 1, 'mine now')).toThrow() // Bob has no message 1: only our own can be edited
  expect(() => b.node.deleteMessage(dm, a.key, 1)).toThrow()
  expect(() => a.node.editMessage(dm, 2, 'back')).toThrow()
  expect(() => a.node.react(dm, a.key, 2, '👍', true)).toThrow()
  for (const e of ['ok', '👍👍', '', 5 as any]) expect(() => b.node.react(dm, a.key, 1, e, true)).toThrow()
  expect(() => b.node.react(dm, 'nope', 1, '👍', true)).toThrow()
  expect(() => a.node.editMessage(dm, 1, 'x'.repeat(5000))).toThrow()
  expect(() => a.node.editMessage(dm, 1, '')).toThrow()
}, 120000)

// Nothing is passed on (forwardTo 0) and A and C never link: C gets A's changes only by asking after B's receipts.
test('changes reach a group member by asking, and a reaction lands on a message older than the page shown', async () => {
  const [ka, kc] = [DHT.keyPair(), DHT.keyPair()]
  const hex = (k: typeof ka) => k.publicKey.toString('hex')
  const a = start(undefined, ka, { forwardTo: 0, links: (k) => k !== hex(kc) })
  const b = start(undefined, undefined, { forwardTo: 0 })
  const c = start(undefined, kc, { forwardTo: 0, links: (k) => k !== hex(ka) })
  await befriend(a, b)
  await befriend(b, c)
  const gid = a.node.createGroup('changes', [b.key])
  await until(() => !!b.node.state().groups[gid])
  b.node.addToGroup(gid, c.key)
  await until(() => !!c.node.state().groups[gid] && a.node.state().groups[gid]?.members.includes(c.key))
  for (let i = 1; i <= 8; i++) a.node.send(gid, 'm' + i)
  await until(() => texts(c, gid).includes('m8'))
  a.node.editMessage(gid, 8, 'm8 edited')
  await until(() => texts(c, gid).includes('m8 edited'))
  b.node.react(gid, a.key, 1, '🎉', true)
  await until(() => !!shown(c, gid, 'm1')?.reactions)
  expect(c.node.history(gid, 5).msgs.map((m) => m.text)).not.toContain('m1')
  expect(shown(c, gid, 'm1')!.reactions).toEqual({ '🎉': [b.key] })
  expect(c.node.state().online).not.toContain(a.key)
}, 120000)

test('the file of a deleted message is no longer served to anyone in that conversation', async () => {
  const a = start()
  let b = start()
  await befriend(a, b)
  const dm = dmId(a.key, b.key)
  const f = a.node.addBytes('notes.bin', 'application/octet-stream', randomBytes(1000))
  a.node.send(dm, 'notes', [f])
  await until(() => texts(b, dm).includes('notes'))
  // Bob's key, speaking raw, asks for the file before and after Ann deletes the message
  await b.node.destroy()
  const seen: string[] = []
  const raw = createNet(b.keyPair, { open() {}, close() {}, msg: (_k, w: any) => w.h === f.h && seen.push(w.t) }, { bootstrap: testnet.bootstrap })
  raw.dial(a.key)
  await until(() => raw.linked(a.key))
  raw.send(a.key, { t: 'get', h: f.h, off: 0 } as any)
  await until(() => seen.includes('part'))
  a.node.deleteMessage(dm, a.key, 1)
  raw.send(a.key, { t: 'get', h: f.h, off: 0 } as any)
  await until(() => seen.includes('nope'))
  await raw.destroy()
  b = restart(b)
  await until(() => !texts(b, dm).includes('notes') && b.node.fileStatus([f.h])[0].state === 'none')
}, 120000)

test('a change of a kind from a newer copy shows as plain text and holds nothing up; an edit past 24 hours is refused', async () => {
  let a = start()
  const b = start()
  await befriend(a, b)
  const dm = dmId(a.key, b.key)
  a.node.send(dm, 'one')
  await until(() => texts(b, dm).includes('one'))
  // What a newer copy of Ann wrote: a pin (a kind this copy does not know), then a message from over a day ago
  await a.node.destroy()
  const sk = a.keyPair.secretKey
  const pin = signChange(signMsg({ conv: dm, author: a.key, seq: 2, ts: Date.now(), text: 'pinned a message' }, sk), { k: 'pin' as any, a: a.key, n: 1 }, sk)
  const old = signMsg({ conv: dm, author: a.key, seq: 3, ts: Date.now() - EDIT_WINDOW - 60000, text: 'old' }, sk)
  writeFileSync(join(a.dir, 'msgs', dm + '.jsonl'), [pin, old].map((m) => JSON.stringify(m) + '\n').join(''), { flag: 'a' })
  a = restart(a)
  a.node.send(dm, 'after')
  await until(() => texts(b, dm).includes('after'))
  expect(texts(b, dm)).toEqual(expect.arrayContaining(['one', 'pinned a message', 'old', 'after']))
  expect(() => a.node.editMessage(dm, 3, 'too late')).toThrow()
  expect(a.node.editMessage(dm, 1, 'uno')).toBe(true)
  await until(() => texts(b, dm).includes('uno'))
}, 120000)

test('on a server, a member with manageMessages who outranks the author deletes their message, even where they may not write; others cannot', async () => {
  const a = start()
  const b = start()
  const c = start()
  const id = a.node.createServer('Mods')
  const [mod, general] = [chan(), chan()]
  a.node.serverAct(id, 'role.add', { id: mod, name: 'mod', perms: ['manageMessages'] })
  a.node.serverAct(id, 'channel.add', { id: general, kind: 'text', name: 'general', overrides: { [mod]: { allow: [], deny: ['sendMessages'] } } })
  const conv = `${id}.${general}`
  await letIn(a, b, id)
  await letIn(a, c, id)
  a.node.serverAct(id, 'member.roles', { key: b.key, roles: [mod] })
  await until(() => [b, c].every((n) => n.node.state().servers[id]?.members[b.key]?.roles.includes(mod)))
  a.node.send(conv, 'from the owner')
  c.node.send(conv, 'spam')
  await until(() => [a, b].every((n) => texts(n, conv).includes('spam')) && texts(c, conv).includes('from the owner'))
  expect(() => b.node.send(conv, 'hi')).toThrow() // the mod may not write here
  expect(() => c.node.deleteMessage(conv, a.key, 1)).toThrow() // no permission
  expect(() => b.node.deleteMessage(conv, a.key, 1)).toThrow() // nobody outranks the owner
  expect(b.node.deleteMessage(conv, c.key, 1)).toBe(true)
  await until(() => [a, b, c].every((n) => !texts(n, conv).includes('spam')))
  expect(texts(c, conv)).toContain('from the owner')
  // Taking the role away later does not bring the message back: the delete was judged when it arrived
  a.node.serverAct(id, 'member.roles', { key: b.key, roles: [] })
  await until(() => [a, c].every((n) => !n.node.state().servers[id]?.members[b.key]?.roles.includes(mod)))
  expect([a, c].map((n) => texts(n, conv).includes('spam'))).toEqual([false, false])
}, 120000)
