// Call packets on a relayed link go as unreliable datagrams, which carry at most PIECE_MAX bytes. A bigger one (most
// video) is cut into pieces and rebuilt on arrival; a lost piece loses the whole packet, as a lost packet would on a
// direct line, instead of holding up everything behind it on the reliable stream.
export const PIECE_MAX = 1000
const HEAD = 5 // MARK, id (2 bytes), index, count
const MARK = 0xff // never the first byte of a call packet (RFC 7983: STUN, DTLS and RTP all start below 0xc0)
const MAX_PIECES = 16
export const fitsPieces = (n: number) => n <= MAX_PIECES * (PIECE_MAX - HEAD)

export function splitter() {
  let id = 0
  return (b: Buffer): Buffer[] => {
    const size = PIECE_MAX - HEAD
    const count = Math.ceil(b.byteLength / size)
    id = (id + 1) & 0xffff
    return Array.from({ length: count }, (_, i) => Buffer.concat([Buffer.from([MARK, id >> 8, id & 0xff, i, count]), b.subarray(i * size, (i + 1) * size)]))
  }
}

// Returns a datagram that is not a piece as it is, a packet once its last piece is in, and null otherwise. Only the
// newest `keep` unfinished packets are held: a piece that never comes is forgotten, not waited for.
export function joiner(keep = 32) {
  const open = new Map<number, { count: number; got: number; parts: (Buffer | undefined)[] }>()
  return (d: Buffer): Buffer | null => {
    if (d[0] !== MARK) return d
    if (d.byteLength <= HEAD) return null
    const id = (d[1] << 8) | d[2]
    const [i, count] = [d[3], d[4]]
    if (count < 2 || count > MAX_PIECES || i >= count) return null
    let p = open.get(id)
    if (p && p.count !== count) open.delete(id), (p = undefined) // an id used again for a new packet
    if (!p) {
      p = { count, got: 0, parts: [] }
      open.set(id, p)
      if (open.size > keep) open.delete(open.keys().next().value!)
    }
    if (p.parts[i]) return null
    p.parts[i] = d.subarray(HEAD)
    if (++p.got < count) return null
    open.delete(id)
    return Buffer.concat(p.parts as Buffer[])
  }
}
