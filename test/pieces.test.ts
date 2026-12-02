import { expect, test } from 'vitest'
import { PIECE_MAX, fitsPieces, joiner, splitter } from '../src/shared/pieces'

const packet = (n: number, first = 0x90) => Buffer.from(Array.from({ length: n }, (_, i) => (i ? i & 0xff : first)))

test('a big packet is cut into datagrams that fit, and rebuilt in any order', () => {
  const p = packet(2500)
  const parts = splitter()(p)
  expect(parts.length).toBe(3)
  expect(parts.every((x) => x.byteLength <= PIECE_MAX)).toBe(true)
  const join = joiner()
  expect(join(parts[2])).toBeNull()
  expect(join(parts[0])).toBeNull()
  expect(join(parts[1])).toEqual(p)
})

test('a packet that is not a piece passes as it is; a lost piece loses only its own packet', () => {
  const split = splitter()
  const join = joiner()
  const small = packet(200)
  expect(join(small)).toBe(small)
  const [a, b] = [packet(1500), packet(1800, 0x80)]
  const pa = split(a)
  const pb = split(b)
  join(pa[0]) // pa[1] never comes
  expect(join(pb[0])).toBeNull()
  expect(join(pb[1])).toEqual(b)
  expect(join(pa[0])).toBeNull() // a repeat is not counted twice
})

test('junk pieces and too many unfinished packets are bounded', () => {
  const join = joiner(4)
  expect(join(Buffer.from([0xff, 0, 1, 0]))).toBeNull()
  expect(join(Buffer.from([0xff, 0, 1, 5, 2, 9]))).toBeNull() // index past count
  expect(join(Buffer.from([0xff, 0, 1, 0, 200, 9]))).toBeNull() // too many pieces
  const split = splitter()
  const first = split(packet(1500))
  join(first[0])
  for (let i = 0; i < 6; i++) join(split(packet(1500))[0])
  expect(join(first[1])).toBeNull() // forgotten after four newer ones
  expect(fitsPieces(16 * 995)).toBe(true)
  expect(fitsPieces(16 * 995 + 1)).toBe(false)
})
