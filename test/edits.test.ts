import crypto from 'hypercore-crypto'
import { expect, test } from 'vitest'
import { EDIT_WINDOW, fold, foldOne, isEmoji, signChange, validChange } from '../src/shared/edits'
import type { Change, Msg } from '../src/shared/protocol'
import { signMsg, verifyMsg } from '../src/shared/sync'

const ann = crypto.keyPair()
const bob = crypto.keyPair()
const cy = crypto.keyPair()
const A = ann.publicKey.toString('hex')
const B = bob.publicKey.toString('hex')
const C = cy.publicKey.toString('hex')
const keys: Record<string, typeof ann> = { [A]: ann, [B]: bob, [C]: cy }

const msg = (author: string, seq: number, text: string, x?: Change): Msg => {
  const m = signMsg({ conv: 'c', author, seq, ts: 1000 + seq, text }, keys[author].secretKey)
  return x ? signChange(m, x, keys[author].secretKey) : m
}
const edit = (author: string, seq: number, text: string, n: number, a = A) => msg(author, seq, text, { k: 'edit', a, n })
const del = (author: string, seq: number, n: number, a = A) => msg(author, seq, '', { k: 'del', a, n })
const react = (author: string, seq: number, e: string, n = 1, on?: false) => msg(author, seq, e, { k: 'react', a: A, n, e, ...(on === false && { on: false as const }) })

test('a change is signed apart, so the base signature still verifies on its own', () => {
  const m = edit(A, 2, 'new', 1)
  expect(verifyMsg(m)).toBe(true)
  const { x, xsig, ...old } = m // what an older copy checks
  expect(verifyMsg(old as Msg)).toBe(true)
  expect(verifyMsg({ ...m, xsig: m.sig })).toBe(false)
  expect(verifyMsg({ ...m, x: { ...m.x!, n: 0 } })).toBe(false)
})

test('a change cannot be grafted onto another message', () => {
  const a = edit(A, 2, 'new', 1)
  const b = msg(A, 3, 'plain')
  expect(verifyMsg({ ...b, x: a.x, xsig: a.xsig })).toBe(false)
})

test('own targets must come earlier, kinds carry only their fields', () => {
  expect(verifyMsg(edit(A, 2, 'x', 2))).toBe(false)
  expect(verifyMsg(edit(A, 2, 'x', 5))).toBe(false)
  expect(verifyMsg(edit(B, 2, 'x', 5))).toBe(true) // someone else's numbering
  expect(verifyMsg(react(B, 1, '1'))).toBe(false)
  expect(verifyMsg(react(B, 1, '👍👍'))).toBe(false)
  expect(verifyMsg(msg(A, 2, '', { k: 'del', a: A, n: 1, e: '👍' }))).toBe(false)
  expect(verifyMsg(msg(A, 2, '', { k: 'react', a: A, n: 1, e: '👍', on: true as any }))).toBe(false)
  expect(verifyMsg(msg(A, 2, '', { k: 'del', a: 'nope', n: 1 }))).toBe(false)
  expect(validChange({ ...msg(A, 2, ''), x: [] as any })).toBe(false)
})

test('a kind from a newer copy is kept and shown as plain text', () => {
  const m = msg(A, 2, 'pinned a message', { k: 'pin' as any, a: A, n: 1 })
  expect(verifyMsg(m)).toBe(true)
  expect(fold([msg(A, 1, 'hi'), m]).map((s) => s.text)).toEqual(['hi', 'pinned a message'])
})

test('the newest edit by the author wins in any order, others are ignored', () => {
  const log = [msg(A, 1, 'hi'), edit(A, 3, 'third', 1), edit(A, 2, 'second', 1), edit(B, 9, 'bob', 1)]
  for (const l of [log, [...log].reverse()]) {
    const [s, ...rest] = fold(l)
    expect(rest).toEqual([])
    expect(s.text).toBe('third')
    expect(s.edited).toBe(1003)
  }
})

test('an edit counts only within a day of the message', () => {
  const late = (dt: number) => signChange(signMsg({ conv: 'c', author: A, seq: 2, ts: 1001 + dt, text: 'late' }, ann.secretKey), { k: 'edit', a: A, n: 1 }, ann.secretKey)
  expect(fold([msg(A, 1, 'first'), late(EDIT_WINDOW)])[0].text).toBe('late')
  expect(fold([msg(A, 1, 'first'), late(EDIT_WINDOW + 1)])[0].text).toBe('first')
})

test('a delete is final, and only the author or an allowed person may', () => {
  const t = msg(A, 1, 'hi')
  for (const l of [[t, edit(A, 2, 'e', 1), del(A, 3, 1), edit(A, 4, 'later', 1), react(B, 1, '👍')]]) {
    expect(fold(l)).toEqual([{ ...t, text: '', deleted: true }])
  }
  expect(fold([t, del(B, 1, 1)])[0].deleted).toBeUndefined()
  expect(fold([t, del(B, 1, 1)], (d) => d.author === B)[0].deleted).toBe(true)
})

test('reactions toggle, the newest per person and emoji wins', () => {
  const t = msg(A, 1, 'hi')
  expect(fold([t, react(B, 1, '👍'), react(A, 2, '👍')])[0].reactions).toEqual({ '👍': [B, A] })
  expect(fold([t, react(B, 2, '👍', 1, false), react(B, 1, '👍')])[0].reactions).toBeUndefined()
  expect(fold([t, react(B, 1, '👍', 1, false), react(B, 2, '👍')])[0].reactions).toEqual({ '👍': [B] })
})

test('reaction caps: 10 per person, 20 emoji per message', () => {
  const t = msg(A, 1, 'hi')
  const faces = [...'😀😁😂😃😄😅😆😇😈😉😊😋😌😍😎😏😐😑😒😓😔'.matchAll(/\p{Extended_Pictographic}/gu)].map((m) => m[0])
  expect(faces).toHaveLength(21)
  const mine = faces.slice(0, 11).map((e, i) => react(B, i + 1, e))
  expect(Object.keys(fold([t, ...mine])[0].reactions!)).toEqual(faces.slice(0, 10))
  // 21 emoji between three people: the newest, the 21st, is left out
  const many = [...faces.slice(0, 10).map((e, i) => react(B, i + 1, e)), ...faces.slice(10, 20).map((e, i) => react(C, i + 1, e)), react(A, 12, faces[20])]
  const r = fold([t, ...many])[0].reactions!
  expect(Object.keys(r)).toHaveLength(20)
  expect(r[faces[20]]).toBeUndefined()
})

test('changes to absent, deleted or change messages wait or are ignored', () => {
  const t = msg(A, 1, 'hi')
  const e = edit(A, 2, 'new', 1)
  expect(fold([e])).toEqual([])
  expect(fold([e, t])[0].text).toBe('new') // the target arrived later
  expect(fold([t, e, react(B, 1, '👍', 2)])[0].reactions).toBeUndefined() // a reaction to the edit itself
  expect(foldOne([t, e], A, 1)?.text).toBe('new')
  expect(foldOne([t, e], A, 2)).toBeNull()
  expect(foldOne([t, del(A, 2, 1)], A, 1)?.deleted).toBe(true)
})

test('only single emoji count', () => {
  for (const s of ['👍', '👨‍👩‍👧‍👦', '🇺🇸', '❤️']) expect(isEmoji(s)).toBe(true)
  for (const s of ['1', 'a', '👍👍', '', '👍 ', 'x'.repeat(40), 5]) expect(isEmoji(s)).toBe(false)
})
