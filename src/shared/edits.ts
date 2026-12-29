import crypto from 'hypercore-crypto'
import { type Change, type Key, type Msg, isKey } from './protocol'

// Edits, deletes and reactions: each is an ordinary message in its author's numbered sequence, with the change (x)
// signed apart (xsig) like a link preview, so older copies verify and keep it and the sequence never stalls.

export type Shown = Msg & { edited?: number; deleted?: true; reactions?: Record<string, Key[]> }

const KINDS = new Set(['edit', 'del', 'react'])
const MAX_EMOJI = 20 // distinct emoji on one message
const MAX_MINE = 10 // emoji one person puts on one message
// How long after writing a message its author may still edit it (the owner's choice); judged by the times the author
// signed, so it holds for honest copies, not against an author who backdates an edit
export const EDIT_WINDOW = 24 * 3_600_000

const isSig = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{128}$/.test(s)
const changeBody = (m: Pick<Msg, 'conv' | 'author' | 'seq'>, x: Change) => Buffer.from(JSON.stringify(['x', m.conv, m.author, m.seq, x.k, x.a, x.n, x.e ?? '', x.on ?? true]))

// m is already signed (signMsg); the change is signed over its place in the author's sequence, so it cannot be moved.
export const signChange = (m: Msg, x: Change, secretKey: Buffer): Msg => ({ ...m, x, xsig: crypto.sign(changeBody(m, x), secretKey).toString('hex') })

// Built at runtime: the /v flag is past the ES2022 target tsc checks against.
const EMOJI = new RegExp('^\\p{RGI_Emoji}$', 'v')
export const isEmoji = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 32 && EMOJI.test(s)

export function validChange(m: Msg): boolean {
  const x: any = m.x
  if (x === undefined) return true
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false
  // A kind from a newer copy is never applied here, so nothing of it is checked: failing it would stall its author
  if (typeof x.k !== 'string' || !KINDS.has(x.k)) return true
  if (!isKey(x.a) || !Number.isSafeInteger(x.n) || x.n < 0) return false
  if (x.a === m.author && x.n >= m.seq) return false
  if (!(x.on === undefined || x.on === false)) return false
  if (x.k === 'react' ? !isEmoji(x.e) : x.e !== undefined || x.on !== undefined) return false
  return isSig(m.xsig) && crypto.verify(changeBody(m, x), Buffer.from(m.xsig, 'hex'), Buffer.from(m.author, 'hex'))
}

// A change of a kind this copy knows is not shown itself; one from a newer copy shows as its plain text.
export const isChange = (m: Msg) => !!m.x && KINDS.has(m.x.k)
const id = (a: Key, n: number) => `${a}:${n}`
const later = (a: Msg, b: Msg) => a.ts - b.ts || (a.author < b.author ? -1 : a.author > b.author ? 1 : a.seq - b.seq)

// The log as it should be shown: edits applied, deleted messages emptied (deleted: true), reactions gathered.
// A change whose target has not arrived waits; folding again once it has applies it. mayDelete(del, target): whether
// a delete by someone other than the author counts (a moderator's), nobody's by default.
export function fold(log: Msg[], mayDelete: (del: Msg, target: Msg) => boolean = () => false): Shown[] {
  const base = new Map<string, Msg>()
  for (const m of log) if (!isChange(m)) base.set(id(m.author, m.seq), m)
  const edits = new Map<string, Msg>()
  const dels = new Set<string>()
  const reacts = new Map<string, Map<string, Msg>>() // target -> `${reactor}\n${emoji}` -> newest
  for (const m of log) {
    if (!isChange(m)) continue
    const x = m.x!
    const t = id(x.a, x.n)
    const target = base.get(t)
    if (!target || target.conv !== m.conv) continue
    if (x.k === 'del') {
      if (m.author === target.author || mayDelete(m, target)) dels.add(t)
    } else if (x.k === 'edit') {
      if (m.author === target.author && m.ts - target.ts <= EDIT_WINDOW && m.seq > (edits.get(t)?.seq ?? 0)) edits.set(t, m)
    } else {
      const r = reacts.get(t) ?? reacts.set(t, new Map()).get(t)!
      const k = `${m.author}\n${x.e}`
      if (m.seq > (r.get(k)?.seq ?? 0)) r.set(k, m)
    }
  }
  return log.flatMap((m): Shown[] => {
    if (isChange(m)) return []
    const t = id(m.author, m.seq)
    if (dels.has(t)) {
      const { files, link, lsig, ...rest } = m
      return [{ ...rest, text: '', deleted: true }]
    }
    let shown: Shown = m
    const e = edits.get(t)
    if (e) {
      const { link, lsig, ...rest } = m
      shown = { ...rest, text: e.text, ...(e.link && { link: e.link, lsig: e.lsig }), edited: e.ts }
    }
    const reactions = gather(reacts.get(t))
    return [reactions ? { ...shown, reactions } : shown]
  })
}

// The reactions still on, oldest first, past the caps ignored in that same order, so every copy agrees.
function gather(r?: Map<string, Msg>) {
  if (!r) return undefined
  const out: Record<string, Key[]> = {}
  const mine = new Map<Key, number>()
  let distinct = 0
  for (const m of [...r.values()].filter((m) => m.x!.on !== false).sort(later)) {
    const e = m.x!.e!
    if ((mine.get(m.author) ?? 0) >= MAX_MINE || (!out[e] && distinct >= MAX_EMOJI)) continue
    mine.set(m.author, (mine.get(m.author) ?? 0) + 1)
    if (!out[e]) (out[e] = []), distinct++
    out[e].push(m.author)
  }
  return distinct ? out : undefined
}

// One message as shown, or null if it is not in the log. Only it and the changes aimed at it are folded: every rule
// (edits, deletes, the reaction caps) is per target, so the answer is the same as folding the whole log.
export const foldOne = (log: Msg[], a: Key, n: number, mayDelete?: (del: Msg, target: Msg) => boolean): Shown | null =>
  fold(log.filter((m) => (m.author === a && m.seq === n) || (m.x?.a === a && m.x.n === n)), mayDelete).find((m) => m.author === a && m.seq === n) ?? null
