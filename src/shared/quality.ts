// How a call's connection is doing, from periodic samples. No DOM imports, so it can be unit tested.
// Samples live in memory only, a few per link, and are dropped when the call ends.

// Round trip in ms, the fraction of our voice they lost (loss, from their reports) and of theirs we lost (inLoss), 0-1,
// and jitter in ms
export type Sample = { rtt: number; loss?: number; inLoss?: number; jitter?: number }
export type Grade = 'good' | 'fair' | 'poor'

export const SAMPLE_EVERY = 2000
// About 10 s of history: one slow packet does not flip the colour, a lasting change shows within seconds.
export const WINDOW = 5

export const remember = (list: Sample[] = [], s: Sample) => [...list, s].slice(-WINDOW)

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]

// Loss and jitter are what people hear: Opus hides a couple of percent of loss, and from about 8 % words drop out.
// Round trip alone is distance, which nothing can fix: a call between continents (250 ms and more) is still a good
// call, so only from 300 ms does it count against the link, and from 450 ms people talk over each other.
export function grade(samples: Sample[]): Grade | null {
  if (!samples.length) return null
  const rtt = median(samples.map((s) => s.rtt))
  const loss = median(samples.map((s) => s.loss ?? 0))
  const jitter = median(samples.map((s) => s.jitter ?? 0))
  if (rtt >= 450 || loss >= 0.08 || jitter >= 60) return 'poor'
  if (rtt >= 300 || loss >= 0.02 || jitter >= 30) return 'fair'
  return 'good'
}

// How much audio a voice's player should keep in hand, in ms, from the jitter of what arrives: none (Chromium's own
// choice) on an even link, otherwise twice the jitter, between 40 and 150 ms. A little delay beats stretched and
// clipped words on an uneven link. Once holding, it lets go only below 10 ms: a link hovering at 15 ms flipped the
// player every few seconds, and each flip is an audible stretch or squeeze.
export const jitterTarget = (jitterMs: number, current: number | null = null) =>
  settle(jitterMs < (current ? 10 : 15) ? null : Math.min(150, Math.max(40, Math.ceil((jitterMs * 2) / 10) * 10)), current, 20)

// A hold rises at once but comes down only by a clear step, so it does not follow every wobble of the link (each
// change nudges the player): voice went 40, 50, 40, 50 ms every few seconds on a long route.
export const settle = (want: number | null, current: number | null, gap: number) =>
  want !== null && current ? (want >= current || current - want >= gap ? want : current) : want

// How long a screen or camera's player waits for late pieces, in ms. On a long route that loses packets, a lost piece
// is resent and arrives a round trip later; without the wait it misses its frame and the picture freezes (about 10 %
// of the time at 340 ms and 3 % loss). A camera waits for one resend, as it should stay near the voice. A screen waits
// for two: a resend lost as well let everything behind it into the decoder at once, which dropped frames and froze until
// a new key frame. The hold stays HOLD_CALM after the last loss seen, since 2 % loss often shows none for 10 s, and 50 ms
// steps keep it from following every wobble of the round trip. Short or clean links: none (Chromium's own choice).
export const HOLD_CALM = 60_000
export const lossy = (s: Sample) => Math.max(s.loss ?? 0, s.inLoss ?? 0) >= 0.005
export function videoHold(samples: Sample[] = [], current: number | null = null, sinceLoss = Infinity, screen = false): number | null {
  if (!samples.length) return null
  const rtt = median(samples.map((s) => s.rtt))
  const [trips, max] = screen ? [2.2, 800] : [1.2, 500]
  return settle(sinceLoss < HOLD_CALM && rtt >= 100 && Number.isFinite(rtt) ? Math.min(max, Math.ceil((rtt * trips) / 50) * 50) : null, current, 100)
}

// What drags a link below good, for the diagnostics: the loss and jitter grade() counts, so a report says why.
export function trouble(samples: Sample[] = []): string {
  if (!samples.length) return ''
  const loss = median(samples.map((s) => s.loss ?? 0))
  const jitter = median(samples.map((s) => s.jitter ?? 0))
  return [loss >= 0.02 && `${Math.round(loss * 100)} % lost`, jitter >= 30 && `jitter ${Math.round(jitter)} ms`].filter(Boolean).join(', ')
}

// Whether the loss is on our side of the call: our own network loses what we send to every one of our links, or what
// they send us on every one, at OWN_LOSS or more over the last ~10 s. With one link it cannot be told whose side it
// is, so it says nothing. A tester losing 3 to 10 % on every link both ways had no idea it was them (28 Nov).
export const OWN_LOSS = 0.03
export function ownLoss(links: Sample[][]): { sent: number; received: number } | null {
  const seen = links.filter((l) => l.length)
  if (seen.length < 2) return null
  const each = (f: (s: Sample) => number) => seen.map((l) => median(l.map(f)))
  const sent = each((s) => s.loss ?? 0)
  const received = each((s) => s.inLoss ?? 0)
  const all = (xs: number[]) => xs.every((x) => x >= OWN_LOSS)
  const typical = (xs: number[]) => (all(xs) ? median(xs) : 0)
  const out = { sent: typical(sent), received: typical(received) }
  return out.sent || out.received ? out : null
}

// The call panel's words for it, rounded to whole percents
export function ownLossWords(o: { sent: number; received: number }) {
  const pc = (x: number) => `${Math.round(x * 100)} %`
  const where =
    o.sent && o.received
      ? `about ${pc(Math.max(o.sent, o.received))} of what you send and receive, so you may break up for others and they for you`
      : o.sent
        ? `about ${pc(o.sent)} of what you send, so others may hear you break up`
        : `about ${pc(o.received)} of what you receive, so others may break up for you`
  return `Your own connection is losing ${where}. On Wi-Fi, a cable or a spot nearer the router usually helps.`
}

// How much of a voice the player had to make up for lost or late packets, 0-1, between two readings of its counters.
export const patched = (was: { concealed: number; total: number } | undefined, now: { concealed: number; total: number }) =>
  was && now.total > was.total ? Math.max(0, now.concealed - was.concealed) / (now.total - was.total) : 0

// Windows's name for a Bluetooth headset's microphone: using it switches the headset to its phone-call mode, which
// makes both the voice it sends and everything it plays sound like a phone line.
export const handsFree = (label: string) => /hands-free/i.test(label)

const ORDER: Grade[] = ['good', 'fair', 'poor']
// A call is only as good as its weakest link.
export const worst = (grades: (Grade | null)[]) =>
  grades.reduce<Grade | null>((w, g) => (g && (!w || ORDER.indexOf(g) > ORDER.indexOf(w)) ? g : w), null)

// The ping shown to the user: steady over the last minute rather than the latest reading, plus how much it moves.
// Only fresh measurements are kept (a stat that did not update since the last sample is not a new reading), so a
// silent stretch cannot repeat one stale value, and one late reply cannot make the number jump.
export type PingReading = { ms: number; at: number }
export type Steadiness = 'steady' | 'varies' | 'unstable'
export const PING_WINDOW = 60000

export const rememberPing = (list: PingReading[] = [], r: PingReading) => [...list, r].filter((p) => r.at - p.at < PING_WINDOW).slice(-30)

const at = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]

// ms: the typical ping (median). spread: how far it usually strays from that (half the middle half's range), so a
// single odd reading does not count. Steadiness compares that range with the ping itself: ±15 ms is nothing on a
// 250 ms intercontinental link but a lot on a 20 ms local one.
export function pingSummary(list: PingReading[]): { ms: number; spread: number; steadiness: Steadiness } | null {
  if (!list.length) return null
  const ok = list.map((p) => p.ms).filter(Number.isFinite).sort((a, b) => a - b)
  if (ok.length * 2 < list.length) return { ms: Infinity, spread: 0, steadiness: 'unstable' } // mostly no reply
  const ms = Math.round(at(ok, 0.5))
  const range = at(ok, 0.75) - at(ok, 0.25)
  const lost = ok.length < list.length
  const steadiness = !lost && range <= Math.max(10, ms * 0.08) ? 'steady' : range <= Math.max(30, ms * 0.25) ? 'varies' : 'unstable'
  return { ms, spread: Math.round(range / 2), steadiness }
}
