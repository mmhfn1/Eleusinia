import { RnnoiseWorkletNode } from '@sapphi-red/web-noise-suppressor'
import rnnoiseWasm from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?inline'
import rnnoiseWorklet from '@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?raw'
import { createCandidates, createWatchdog, lightOpus, offers, quickVideo, rejoinFrom, relayCandidate, restartAfterFor, restarted, sessionOf, viewerCue } from '../shared/callstate'
import { fellBack, nextDevice, usable } from '../shared/devices'
import { type Jingle, LOOP_EVERY, RING_MS, loopNow } from '../shared/jingles'
import { type Mate, type Reason, type Tree, forward, reforward } from '../shared/forward'
import type { Fwd } from '../shared/fwdproto'
import { CALL_VERSION, type Event, type Key, type State, isKey, mutedNow } from '../shared/protocol'
import { type PingReading, SAMPLE_EVERY, type Sample, grade, handsFree, jitterTarget, lossy, ownLoss, ownLossWords, patched, pingSummary, remember, rememberPing, trouble, videoHold, worst } from '../shared/quality'
import type { SourceKind } from '../shared/sources'
import { gate, hear, rms } from '../shared/speaking'
import { type Opener, type Sealer, createOpener, createSealer } from '../shared/streamkeys'
import { decrypt, e2eeConnection, encrypt } from './e2ee'
import type { Layer } from '../shared/vp8layers'
import { play } from './jingles'
import {
  type Level,
  type Quality,
  PREVIEW_EVERY,
  PREVIEW_WIDTH,
  RAMP_MS,
  SOUND_KBPS,
  STARVED_AFTER,
  type Sent,
  type Source,
  type Verdict,
  canStream,
  cleanPreview,
  cameraSource,
  encodingFor,
  HOSTED_CAMERA_KBPS,
  HOSTED_SCREEN_KBPS,
  streamKbps,
  streamSummary,
  widthFor,
} from '../shared/video'

// A screen or window offered by the system for sharing, with what it can deliver.
export type ScreenSource = { id: string; kind: SourceKind; name: string; thumb: string; icon?: string; width: number; height: number; fps: number } // thumb '' when the system gave no preview
// A camera, with what it can deliver.
export type CameraSource = Source & { id: string; name: string }
export type Slot = 'screen' | 'camera'

declare global {
  interface Window {
    api: {
      call(method: string, ...args: any[]): Promise<any>
      on(fn: (e: Event) => void): () => void
      screens(): Promise<ScreenSource[]>
      chooseScreen(id: string, sound?: boolean): Promise<void>
      recordHotkey(): Promise<import('../shared/hotkeys').Hotkey | null>
      stopRecording(): Promise<void>
      isAdmin(): Promise<boolean>
      loginItem(on?: boolean): Promise<boolean | null>
      restartAsAdmin(): Promise<boolean>
      diag(area: import('../shared/reports').Area, text: string): void
      installUpdate(): Promise<void>
      platform: string
      checkUpdates(): Promise<{ state: 'found' | 'latest' | 'unavailable'; version: string; current: string }>
      quit(): Promise<void>
      programs(): Promise<string[]>
      steamGames(): Promise<{ app: number; name: string; hours: number }[]>
      steamUnlocked(app: number): Promise<{ ach: string; icon: string }[]>
      openSteam(app: number, kind: 'store' | 'run'): Promise<void>
      openLink(url: string): Promise<void>
      previewLink(url: string): Promise<import('../shared/links').LinkPreview | null>
      gsi(game: 'cs2' | 'dota', action: 'status' | 'install' | 'remove'): Promise<{ found: boolean; installed: boolean; folder: string | null; launch?: boolean | null; heard?: number; problem?: string }>
      bungie(action: 'status' | 'link' | 'cancel' | 'unlink'): Promise<{ configured: boolean; linked: boolean; waiting?: boolean; name?: string; marathon?: boolean; error?: string }>
      win(action: 'minimize' | 'maximize' | 'close' | 'state'): Promise<boolean>
      attach(items: ({ path: string } | { name: string; type: string; data: Uint8Array })[]): Promise<import('../shared/media').FileRef[]>
      pickFiles(): Promise<import('../shared/media').FileRef[]>
      gif(action: 'search?'): Promise<boolean>
      gif(action: 'search', q: string, offset?: number): Promise<{ id: string; title: string; w: number; h: number; preview: string; gif: string }[]>
      gif(action: 'pick' | 'data', id: string): Promise<import('./Gifs').Picked>
      saveFile(h: string, name: string): Promise<string | null>
      showFile(h: string): Promise<void>
      pathOf(file: File): string
      diagnostics(): Promise<{ meta: import('../shared/reports').Meta; events: import('../shared/reports').Diag[] }>
    }
  }
}

// Calls as a full mesh: one RTCPeerConnection per other participant, signaled over the control links.
// Each connection carries voice, plus slots that stay empty until used: a screen, a camera, and the sound of a shared
// screen. They are all set up with the first offer, so starting or stopping a share or a camera never needs a new one.
// A voice through the shared AudioContext: its source, the analyser behind the speaking ring, and when it was last loud.
type Listen = { source: MediaStreamAudioSourceNode; analyser: AnalyserNode; loudAt: number | null }

type Peer = {
  pc: RTCPeerConnection
  audio: HTMLAudioElement // muted: it only keeps their stream flowing into Web Audio (see playVoice)
  voice?: Listen & { gain: GainNode }
  relayed?: boolean // the route last logged: through the chat link (relay.ts) or direct
  at: number // when this connection was made, for the join time in the diagnostics
  timed?: boolean // its connect time is logged, once
  candidates: ReturnType<typeof createCandidates>
  offer?: number
  screen?: MediaStream // their shared screen, once frames arrive
  camera?: MediaStream // their camera
  sound?: { source: MediaStreamAudioSourceNode; gain: GainNode; el: HTMLAudioElement } // their shared screen's sound
}

export const active = new Map<string, Set<Key>>() // conversation -> peers we know are in its call
const unjoined = new Set<string>() // conversations with a call going on that we have not joined since it began
const blips = new Map<string, ReturnType<typeof setTimeout>>() // calls emptied by people going offline, for a minute
const announced = new Map<string, number>() // conversation -> when we last showed "started a call"
export const peers = new Map<Key, Peer>()
// Outlives a rebuilt connection, so reconnect attempts keep backing off until one holds.
const watchdogs = new Map<Key, ReturnType<typeof createWatchdog>>()
export let conv: string | null = null
export let muted = false
export let deafened = false // hear nobody; also keeps your microphone off

let state: State
let stream: MediaStream | null = null
// The devices actually in use: the chosen ones, or '' (system default) while a chosen one is unplugged.
// Call events for problem reports: counts, qualities and states only (never names, window titles or device names);
// the main process scrubs and keeps them in memory (shared/reports.ts).
const log = (text: string) => window.api.diag('call', text)
const who = (k: Key) => '…' + k.slice(-6).toUpperCase()
let lastGrade: string | null = null

let micId = ''
let outId = ''
let relayMissing = false // no network address the relay port could use
// Connection samples per person in the call, or '' for the network while nobody is connected. Memory only.
const samples = new Map<string, Sample[]>()
// Fresh ping readings per link over the last minute, for the number shown (pingSummary), and the stat counters they
// were taken from, so a value that has not updated is never read twice.
const pingReadings = new Map<string, PingReading[]>()
const counters = new Map<string, { stun: number; stunTotal: number; rtcp: number; rtcpTotal: number; lost: number; got: number }>()
// Their voice arriving: packets so far, and when that count last grew. A link whose audio still arrives is never
// restarted or rebuilt (createWatchdog's flowing), since that would cut a call that still works.
const heardFrom = new Map<Key, { n: number; at: number }>()
// The last ~10 s of each voice's made-up audio counters (patched), and the voices currently logged as patched over.
const concealment = new Map<Key, { concealed: number; total: number }[]>()
const patchy = new Set<Key>() // silence made up while someone is quiet (Opus sends nothing then) does not count
const flowing = (k: Key) => Date.now() - (heardFrom.get(k)?.at ?? 0) < SAMPLE_EVERY * 2 + 500
let sampler: ReturnType<typeof setInterval> | null = null
let measuring = false

// Screen sharing. Ours: the captured track, its source and the quality the user chose (always final).
// Theirs: what each sharer in the call told us. Wants: what each side is showing of the other's share.
// via: the call mate the sharer says our copy comes through (peer forwarding)
export type ShareInfo = { name: string; width: number; height: number; fps: number; starved: boolean; sound?: boolean; preview?: string; via?: Key }
export const shares = new Map<Key, ShareInfo>()
export const cameras = new Map<Key, ShareInfo>()
// Whether each person in the call has muted or deafened themselves, as they told us.
export const voices = new Map<Key, { muted: boolean; deafened: boolean }>()
// summary: the latest diagnostics line about it (streamSummary), logged once at 20 s and again when it ends
type Out<S> = { track: MediaStreamTrack; stream: MediaStream; src: S; q: Quality; at: number; summary?: string; logged?: boolean }
let screen: (Out<ScreenSource> & { sound?: MediaStreamTrack }) | null = null
let camera: Out<CameraSource> | null = null
let previews: ReturnType<typeof setInterval> | null = null
let grabbing = false // a still screen sends no new frame, so a grab can wait; one at a time
// Keyed `${slot}:${person}`: what each viewer shows of our screen and camera, and what we show of theirs.
const wants = new Map<string, Level>()
const shown = new Map<string, Level>()
// Nothing but voice goes through a friend's relay: it is capped for voice and text.
// A screen goes to no one until they join it; a camera starts at thumbnail size until a viewer shows it bigger, so
// someone in the call but reading another conversation is not sent full quality.
const want = (slot: Slot, k: Key): Level => (state?.relayed?.includes(k) ? 'off' : (wants.get(`${slot}:${k}`) ?? (slot === 'screen' ? 'off' : 'thumb')))
// Frame encryption for forwarded streams (design/plan-stream-forwarding.md, phase 3). Idle until the forwarding phase
// calls encryptOut/decryptIn on connections from e2ee.ts's e2eeConnection; the mesh's direct copies stay as they are.
// A stream's key goes over the chat link to the people watching it, and a new one replaces it when one stops.
const sealers = new Map<Slot, { sealer: Sealer; keyed: Set<Key> }>()
const openers = new Map<string, Opener>() // `${slot}:${streamer}`
const openerFor = (k: Key, slot: Slot) => openers.get(`${slot}:${k}`) ?? openers.set(`${slot}:${k}`, createOpener(k, slot)).get(`${slot}:${k}`)!
export function encryptOut(sender: RTCRtpSender, slot: Slot) {
  if (!sealers.has(slot)) sealers.set(slot, { sealer: createSealer(slot), keyed: new Set() })
  encrypt(sender, sealers.get(slot)!.sealer)
  shareKeys(slot)
}
export const decryptIn = (receiver: RTCRtpReceiver, from: Key, slot: Slot) => decrypt(receiver, openerFor(from, slot))
// Keys to viewers who lack them; one new key to the rest when someone stopped watching or left (rotation).
function shareKeys(slot: Slot) {
  const s = sealers.get(slot)
  if (!s || !conv) return
  const viewers = new Set([...(active.get(conv) ?? [])].filter((k) => want(slot, k) !== 'off'))
  const gone = [...s.keyed].filter((k) => !viewers.has(k))
  for (const k of gone) s.keyed.delete(k)
  const next = gone.length ? s.sealer.rotate() : null
  if (next) for (const k of s.keyed) sendInCall(k, next)
  for (const k of viewers) if (!s.keyed.has(k)) s.keyed.add(k), s.sealer.messages().forEach((m) => sendInCall(k, m))
}

// Peer forwarding (design/plan-stream-forwarding.md, phase 4). As the streamer, from 2 full viewers on: forward.ts
// picks who carries whom, each forwarder gets one encrypted copy (VP8 L1T3) on a connection of its own, and a viewer
// seated at a forwarder stops getting its direct copy once it says the forwarded one plays. As a viewer: the copy
// from the forwarder our sharer named (share's `via`), shown where the direct one would be. Screens only.
const ICE = [{ urls: 'stun:stun.l.google.com:19302' }]
const SPARE_CAP = 100000 // kbps; a reported spare upload is believed up to this
type Up = { pc: RTCPeerConnection; candidates: ReturnType<typeof createCandidates>; at: number; sent: string }
type In = { via: Key; pc: RTCPeerConnection; candidates: ReturnType<typeof createCandidates>; at: number; stream?: MediaStream; sound?: MediaStreamTrack; ok: boolean; bytes: number; still: number; seen: Sample[]; heard?: { lost: number; got: number }; lostAt?: number; snd?: { source: MediaStreamAudioSourceNode; gain: GainNode; el: HTMLAudioElement } }
let tree: Tree | null = null
let via: Record<Key, Key> = {} // viewer -> forwarder, as last told in our share signal
let cut = new Set<Key>() // viewers whose direct copy is off because the forwarded one plays
const ups = new Map<Key, Up>() // our screen to each forwarder
const downs = new Map<Key, { via: Key; sent: string }>() // second-level forwarders, fed by the forwarder `via`
const viaOk = new Map<Key, Key>() // viewer -> forwarder they say our screen plays through
const spares = new Map<Key, number>() // spare upload each call mate reported (kbps)
const benched = new Map<Key, number>() // forwarders that never connected, left out until then
const inbound = new Map<Key, In>() // sharer -> their screen reaching us through a forwarder
// The project's server forwarders (phase 5), with their handshake times; one is used last, when call mates cannot carry
export const isServer = (k: Key) => Object.hasOwn(state?.fwdServers ?? {}, k)
const fwdSend = (to: Key, m: Fwd) => window.api.call('fwd', to, m).catch(() => {})
const iceOf = (c: RTCIceCandidate) => ({ candidate: c.candidate, sdpMid: c.sdpMid ?? undefined, sdpMLineIndex: c.sdpMLineIndex ?? undefined })
const layerOf = (l: Level): Layer => (l === 'full' ? 'full' : l === 'thumb' ? 'quarter' : 'off')
// Our copy to forwarder f, or to the first-level forwarder that feeds it, is up
const live = (f: Key) => ups.get(downs.get(f)?.via ?? f)?.pc.connectionState === 'connected'
const forwarded = (k: Key) => !!via[k] && viaOk.get(k) === via[k] && live(via[k])
// The stage's picture of someone's screen, and who it comes through, if anyone
export const screenOf = (k: Key) => (inbound.get(k)?.ok ? inbound.get(k)!.stream : peers.get(k)?.screen)
export const throughOf = (k: Key) => (inbound.get(k)?.ok ? inbound.get(k)!.via : undefined)
// What we can give: measured upload minus what we send, null while unmeasured (then nobody counts on us).
// shortcut: counts one copy of each stream we send, not one per viewer; fine while forwarders are picked among viewers
const ourSpare = () => (upload?.kbps == null ? null : Math.max(0, Math.min(SPARE_CAP, upload.kbps - sendingKbps('screen') - (screen ? streamKbps(screen.src, screen.q) : 0))))
const noteSpare = (k: Key, v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? spares.set(k, Math.max(0, Math.min(SPARE_CAP, v))) : spares.delete(k))

// Runs every sample while sharing, and on joins, leaves and wants: reforward keeps everyone it can where they are
function replan(reasons: Reason[] = []) {
  if (!screen || !conv) return unplan()
  for (const [k, u] of ups) if (u.pc.connectionState !== 'connected' && Date.now() - u.at > 10000) benched.set(k, Date.now() + 60000), reasons.push({ key: k, why: 'starved' })
  for (const [k, until] of benched) if (until < Date.now()) benched.delete(k)
  const live = [...peers].filter(([, p]) => p.pc.connectionState === 'connected').map(([k]) => k)
  const mates: Mate[] = live.map((k) => ({
    key: k,
    want: want('screen', k),
    spareKbps: spares.get(k) ?? 0,
    grade: grade(samples.get(k) ?? []),
    strict: !!state.strict?.includes(k),
    busy: shares.has(k) || cameras.has(k) || !!state.activity[k]?.game,
    canForward: !!state.canForward?.includes(k) && !benched.has(k),
  }))
  if (!tree && mates.filter((m) => m.want === 'full').length < 2) return
  const sound = screen.sound ? SOUND_KBPS : 0
  const input = { layers: { full: streamKbps(screen.src, screen.q) + sound, low: 150 + sound }, uploadKbps: upload?.kbps ?? null, mates, servers: Object.fromEntries(Object.entries(state.fwdServers ?? {}).filter(([k]) => !benched.has(k))) }
  tree = tree ? reforward(tree, input, reasons) : forward(input)
  applyTree()
}

function applyTree() {
  const next: Record<Key, Record<Key, Layer>> = {}
  const feeds: Record<Key, Key> = {} // a second-level forwarder -> the first-level one feeding it (always full)
  const seats = tree?.seats ?? {}
  for (const f of tree?.forwarders ?? []) if (seats[f]?.from === 'streamer' && (peers.has(f) || isServer(f))) next[f] = {}
  // shortcut: a server fed by a call mate is left out and its viewers go direct; hub.ts takes no feed yet, upgrade when
  // servers carry second levels
  for (const f of tree?.forwarders ?? []) {
    const up = seats[f]?.from
    if (up && up !== 'streamer' && next[up] && !isServer(up) && peers.has(f)) (next[f] = {}), (feeds[f] = up), (next[up][f] = 'full')
  }
  for (const [v, seat] of Object.entries(seats)) if (next[seat.from] && !feeds[v] && want('screen', v) !== 'off') next[seat.from][v] = layerOf(want('screen', v))
  for (const f of Object.keys(next)) if (peers.has(f) && want('screen', f) !== 'off') next[f][f] = layerOf(want('screen', f)) // its own window watches through it
  for (const f of [...ups.keys()]) if (!next[f] || feeds[f]) closeUp(f)
  for (const f of [...downs.keys()]) if (!feeds[f]) closeDown(f)
  for (const f of Object.keys(feeds)) if (downs.get(f)?.via !== feeds[f]) reoffer(f)
  for (const [f, vs] of Object.entries(next)) {
    const body = JSON.stringify(vs)
    const d = downs.get(f)
    const u = ups.get(f)
    if (feeds[f] && d?.via !== feeds[f]) downs.set(f, { via: feeds[f], sent: body }), fwdSend(f, { k: 'feed', via: feeds[f], viewers: vs })
    else if (d) d.sent !== body && ((d.sent = body), fwdSend(f, { k: 'viewers', viewers: vs }))
    else if (!u) openUp(f, vs).catch((e) => (log(`could not open forwarding to ${who(f)}: ${e?.message ?? e}`), closeUp(f)))
    else if (u.sent !== body) (u.sent = body), fwdSend(f, { k: 'viewers', viewers: vs })
  }
  const was = JSON.stringify(via)
  // Who each viewer's copy comes through; a second-level forwarder's own feed is not watching
  via = Object.fromEntries(Object.entries(next).flatMap(([f, vs]) => Object.keys(vs).filter((v) => feeds[v] !== f).map((v) => [v, f])))
  if (JSON.stringify(via) !== was) {
    const fs = Object.keys(next)
    const levels = fs.map((f) => (feeds[f] ? `${who(f)} via ${who(feeds[f])}` : who(f))).join(', ')
    log(fs.length ? `forwarding our screen through ${fs.length} (${levels}) to ${Object.keys(via).length} at ${streamKbps(screen!.src, screen!.q) + (screen!.sound ? SOUND_KBPS : 0)} kbps` : 'forwarding our screen stopped')
    sendShare(null)
  }
  const now = new Set([...peers.keys()].filter(forwarded))
  for (const k of new Set([...cut, ...now])) if (cut.has(k) !== now.has(k)) applyLevel(k)
  cut = now
}

async function openUp(f: Key, viewers: Record<Key, Layer>) {
  if (!screen) return
  const pc = e2eeConnection({ iceServers: ICE })
  const up: Up = { pc, candidates: createCandidates(pc), at: Date.now(), sent: JSON.stringify(viewers) }
  ups.set(f, up)
  const kbps = streamKbps(screen.src, screen.q)
  const video = pc.addTransceiver(screen.track, { direction: 'sendonly', sendEncodings: [{ maxBitrate: kbps * 1000, scalabilityMode: 'L1T3' } as RTCRtpEncodingParameters] })
  // VP8: the forwarder reads its temporal layers to give each viewer a frame rate
  const vp8 = (RTCRtpReceiver.getCapabilities('video')?.codecs ?? []).filter((c) => /^video\/(vp8|rtx)$/i.test(c.mimeType))
  try {
    video.setCodecPreferences(vp8)
  } catch {}
  encryptOut(video.sender, 'screen')
  if (screen.sound) encryptOut(pc.addTransceiver(screen.sound, { direction: 'sendonly' }).sender, 'screen')
  pc.onicecandidate = (e) => e.candidate && fwdSend(f, { k: 'ice', to: 'fwd', c: iceOf(e.candidate) })
  pc.onconnectionstatechange = () => {
    if (ups.get(f) !== up) return
    log(`forwarding connection to ${who(f)}: ${pc.connectionState}`)
    if (pc.connectionState === 'failed') benched.set(f, Date.now() + 60000), replan([{ key: f, why: 'starved' }])
    else applyTree()
    notify()
  }
  await pc.setLocalDescription(await pc.createOffer())
  // The newest list: one made while the offer was being built went out as `viewers`, which the forwarder drops before
  // the stream exists
  if (ups.get(f) === up) fwdSend(f, { k: 'open', sdp: pc.localDescription!.sdp, viewers: JSON.parse(up.sent) })
}

function closeUp(f: Key) {
  const u = ups.get(f)
  if (!u) return
  ups.delete(f)
  u.pc.close()
  fwdSend(f, { k: 'close' })
}

function closeDown(f: Key) {
  if (downs.delete(f)) fwdSend(f, { k: 'close' }), reoffer(f)
}

// A forwarder becoming a second level, or no longer one, needs a fresh offer from upstream (to its forwarder instead
// of its window, or back): dropped from the upstream's list once, it is offered again with the next list
function reoffer(f: Key) {
  for (const [up, u] of ups) {
    const vs = JSON.parse(u.sent)
    if (!(f in vs)) continue
    delete vs[f]
    u.sent = JSON.stringify(vs)
    fwdSend(up, { k: 'viewers', viewers: vs })
  }
}

function unplan() {
  for (const f of [...ups.keys()]) closeUp(f)
  for (const f of [...downs.keys()]) closeDown(f)
  if (tree && Object.keys(via).length) log('forwarding our screen stopped')
  tree = null
  via = {}
  viaOk.clear()
  for (const k of cut) applyLevel(k)
  cut = new Set()
}

// A forwarder's offer of someone's screen: taken only when that sharer told us it comes through this forwarder
const early = new Map<Key, { f: Key; sdp: string; at: number }>() // an offer that beat the share signal naming its forwarder
async function takeOffer(f: Key, s: Key, sdp: string) {
  if (conv && peers.has(s) && shares.get(s)?.via !== f) early.set(s, { f, sdp, at: Date.now() })
  if (!conv || shares.get(s)?.via !== f || !peers.has(s)) return
  early.delete(s)
  closeIn(s, false)
  const pc = e2eeConnection({ iceServers: ICE })
  const i: In = { via: f, pc, candidates: createCandidates(pc), at: Date.now(), ok: false, bytes: 0, still: 0, seen: [] }
  inbound.set(s, i)
  pc.ontrack = (e) => {
    decryptIn(e.receiver, s, 'screen')
    if (e.track.kind === 'video') i.stream = new MediaStream([e.track])
    else i.sound = e.track
  }
  pc.onicecandidate = (e) => e.candidate && fwdSend(f, { k: 'ice', to: 'fwd', s, c: iceOf(e.candidate) })
  pc.onconnectionstatechange = () => inbound.get(s) === i && pc.connectionState === 'failed' && closeIn(s)
  await pc.setRemoteDescription({ type: 'offer', sdp })
  await i.candidates.flush()
  await pc.setLocalDescription(await pc.createAnswer())
  fwdSend(f, { k: 'accept', s, sdp: pc.localDescription!.sdp })
}

// Back to the direct copy (resend: tell the sharer at once, so it sends it again)
function closeIn(s: Key, resend = true) {
  const i = inbound.get(s)
  if (!i) return
  inbound.delete(s)
  i.pc.close()
  i.snd?.source.disconnect()
  i.snd?.gain.disconnect()
  if (i.snd) i.snd.el.srcObject = null
  if (i.ok) log(`${who(s)}'s screen through ${who(i.via)} stopped; direct again`)
  if (resend && conv && peers.has(s)) send(conv, s, wantOf(s))
  notify()
}

// Once frames decode, the forwarded copy plays (and its sound); one that stops for 15 s gives way to the direct one
async function checkIn() {
  for (const [s, i] of inbound) {
    let frames = 0
    let bytes = 0
    let rtt: number | undefined
    let heard = { lost: 0, got: 0 }
    ;(await i.pc.getStats()).forEach((x: any) => {
      if (x.type === 'inbound-rtp') (bytes += x.bytesReceived ?? 0), x.kind === 'video' && ((frames = x.framesDecoded ?? 0), (heard = { lost: Math.max(0, x.packetsLost ?? 0), got: x.packetsReceived ?? 0 }))
      if (x.type === 'candidate-pair' && x.nominated && x.currentRoundTripTime !== undefined) rtt = x.currentRoundTripTime * 1000
    })
    i.still = bytes > i.bytes ? 0 : i.still + 1
    i.bytes = bytes
    if (inbound.get(s) !== i) continue
    holdForwarded(i, rtt, heard)
    if (!i.ok && frames > 0) {
      i.ok = true
      log(`${who(s)}'s screen arrives through ${who(i.via)}`)
      if (i.sound) i.snd = playStream(s, new MediaStream([i.sound]))
      if (conv) send(conv, s, wantOf(s))
      notify()
    } else if ((i.ok && i.still * SAMPLE_EVERY >= 15000) || (!i.ok && Date.now() - i.at > 20000)) closeIn(s)
  }
}

// The forwarded copy waits for resent pieces like a direct screen (videoHold): resends come from the forwarder, so it
// goes by that connection's round trip and the video's own loss, as it has no voice to measure by.
function holdForwarded(i: In, rtt: number | undefined, heard: { lost: number; got: number }) {
  const was = i.heard
  i.heard = heard
  if (rtt === undefined) return
  const dLost = heard.lost - (was?.lost ?? 0)
  const dGot = heard.got - (was?.got ?? 0)
  i.seen = remember(i.seen, { rtt, inLoss: was && dLost >= 0 && dGot >= 0 && dLost + dGot > 0 ? dLost / (dLost + dGot) : 0 })
  const now = Date.now()
  if (i.seen.some(lossy)) i.lostAt = now
  const r = i.pc.getReceivers().find((x) => x.track.kind === 'video') as (RTCRtpReceiver & { jitterBufferTarget?: number | null }) | undefined
  if (!r || !('jitterBufferTarget' in r)) return
  const hold = videoHold(i.seen, r.jitterBufferTarget ?? null, now - (i.lostAt ?? -Infinity), true)
  if (r.jitterBufferTarget !== hold) log(`holding ${hold ?? 0} ms of the screen through ${who(i.via)}`), (r.jitterBufferTarget = hold)
}

// Forwarding signals for the window: answers to us as streamer, offers to us as viewer, and their candidates
export const onFwd = (from: Key, m: Fwd) =>
  serial(async () => {
    if (m.k === 'answer') {
      const u = ups.get(from)
      if (!u || u.pc.signalingState !== 'have-local-offer') return
      await u.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp })
      await u.candidates.flush()
    } else if (m.k === 'ice' && m.to === 'src') await ups.get(from)?.candidates.add(m.c)
    else if (m.k === 'offer') await takeOffer(from, m.s, m.sdp)
    else if (m.k === 'ice' && m.to === 'view' && inbound.get(m.s!)?.via === from) await inbound.get(m.s!)!.candidates.add(m.c)
  })
// The stream we joined (one at a time), kept here rather than in the Stage so it plays on in the floating player (Pip
// in Media.tsx) while another conversation is open.
export let watched: Key | null = null
export const watch = (k: Key | null) => ((watched = k), notify())
// People whose camera and screen we turned off (Disable video): we ask them for nothing.
export const noVideo = (k: Key) => !!state.settings.noVideo?.includes(k)
let starved = 0 // samples in a row where our stream to someone was held back by their or our bandwidth
let cpuBound = 0 // ... or by our computer not encoding fast enough
// Screens go out in H.264 High where a graphics card encodes it (NVENC, Quick Sync, AMF, VideoToolbox): software VP9
// and VP8 fall short of 1080p60 (design: streaming fix, step 4). Chromium offers High profile only with a hardware
// encoder behind it, and checkLimits reads back the encoder that runs: a software one turns this off for the session.
let hwShare: 'try' | 'off' = 'try'
const HARDWARE = /external|accelerator|mediafoundation|videotoolbox|vaapi|nvenc/i
const isHigh = (c: { mimeType: string; sdpFmtpLine?: string }) =>
  /^video\/h264$/i.test(c.mimeType) && /profile-level-id=(64|4d)/i.test(c.sdpFmtpLine ?? '') && /packetization-mode=1/.test(c.sdpFmtpLine ?? '')
let upload: { kbps: number | null; at: number } | null = null
let notify = () => {}
export const onChange = (fn: () => void) => void (notify = fn)
// Speaking rings change many times a second in a busy call: only what shows them listens (useSpeaking in Media.tsx),
// not the whole window.
let speakingAt = 0
const speakers = new Set<() => void>()
export const onSpeaking = (fn: () => void) => (speakers.add(fn), () => void speakers.delete(fn))
export const speakingVersion = () => speakingAt

const send = (c: string, to: Key | null, data: unknown) => window.api.call('signal', c, to, data)
// This window load's session, sent in every join, offer and answer so peers can tell a restarted copy from the one they hold (restarted)
const JOIN = { k: 'join', s: Math.random().toString(36).slice(2, 12) }
const sessions = new Map<Key, string>()
// For the timings in the diagnostics: from the window opening to the first person shown in a call, and from joining
// to connecting with each person
const openedAt = Date.now()
let shownAny = false
let joinedAt = 0
const met = new Set<Key>() // people connected to since our join, so a later connection reads as connected again
// Updates about our call (mute, share, camera) go only to the people in it, not every member of the group.
const sendInCall = (to: Key | null, data: unknown) => {
  if (!conv) return
  for (const k of to ? [to] : (active.get(conv) ?? [])) send(conv, k, data)
}

// Sounds. Joining and leaving are not heard while deafened; mute and deafen always are, to confirm them.
// The app's sounds follow both the master volume and their own (Settings: Sound volume).
const soundLevel = () => outVolume() * soundVolume()
const sound = (name: Jingle) => (log(`sound: ${name}`), play(name, soundLevel(), outId || state.settings.out || ''))
// A server's voice channel (`${server}.${channel}`) calls like a group: no ringing, no missed calls.
const serverOf = (c: string) => state.servers?.[c.split('.')[0]]
const isDm = (c: string) => !state.groups[c] && !serverOf(c)
// Server mute and deafen (signed server ops) in our voice channel call: ours, and whether a person's voice plays here.
export const serverVoice = (): { mute?: true; deafen?: true } => (conv && serverOf(conv)?.voice?.[state.me]) || {}
const serverSilenced = (k: Key) => ((v) => !!(v?.mute || v?.deafen))(conv ? serverOf(conv)?.voice?.[k] : undefined)
const deaf = () => deafened || !!serverVoice().deafen
// A sound only for the people around us, so not while deafened. For App.tsx: a poke arriving.
export const cue = (name: 'poke' | 'stream' | 'viewerJoin' | 'viewerLeave' | 'moved') => void (deaf() || sound(name))
// Ringing: direct calls we are not in, since when each started. Calling: since when we have waited alone in a direct
// call. Both repeat for 40 s at most (loopNow); after that the call carries on silently, it is never ended for it.
const ringing = new Map<string, number>()
let callingSince: number | null = null
let looping: { name: 'ring' | 'calling' | 'waiting'; at: number } | null = null
// Direct calls ringing right now (not silenced, under 40 s): the bar shown wherever you are (App.tsx).
export const ringingCalls = () => [...ringing].filter(([, at]) => Date.now() - at < RING_MS).map(([c]) => c)
let loopTimer: ReturnType<typeof setInterval> | null = null
function loops() {
  const now = Date.now()
  const name = loopNow(now, callingSince, [...ringing.values()], !!conv)
  if (!name) {
    if (looping) notify() // ringing ended: the bar goes
    looping = null
    if (loopTimer) clearInterval(loopTimer)
    loopTimer = null
    return
  }
  if (looping?.name !== name || now - looping.at >= LOOP_EVERY[name]) {
    if (looping?.name !== name) log(`sound: ${name}`)
    looping = { name, at: now }
    play(name, soundLevel(), outId || state.settings.out || '')
  }
  loopTimer ??= setInterval(loops, 250)
}
// A voice channel's members: everyone on its server (the node drops signals from whoever may not connect there)
const membersOf = (c: string) => state.groups[c]?.members ?? (serverOf(c) ? Object.keys(serverOf(c)!.members) : c.split('_'))
// A peer's call version, only logged: calls never wait on versions
const callVersionOf = (k: Key) => state.versions?.[k]?.call ?? 1
const compatible = (k: Key) => callVersionOf(k) === CALL_VERSION
// 0 to 2 (200%); played through a GainNode, so above 100% is a real boost.
const clampVolume = (v: number | undefined) => Math.min(2, Math.max(0, v ?? 1))
export const volumeOf = (k: Key) => clampVolume(state.settings.volumes?.[k])
// What their voice plays at: nothing when we muted them for us (localMuted) or the server muted or deafened them.
const voiceGain = (k: Key) => (state.settings.localMuted?.includes(k) || serverSilenced(k) ? 0 : volumeOf(k))
export const outVolume = () => clampVolume(state.settings.outVolume)
export const soundVolume = () => Math.min(1, Math.max(0, state.settings.soundVolume ?? 1))
// How loud each person's shared screen sound plays here, set beside their stream; for this session only.
const streamVolumes = new Map<Key, number>()
export const streamVolumeOf = (k: Key) => streamVolumes.get(k) ?? 1
export function setStreamVolume(k: Key, v: number) {
  streamVolumes.set(k, clampVolume(v))
  for (const g of [peers.get(k)?.sound?.gain, inbound.get(k)?.snd?.gain]) if (g) g.gain.value = streamVolumeOf(k)
  notify()
}
// Chromium's own, milder noise filter only when RNNoise (below) is off, so the voice is never cleaned twice.
const mic = (id: string) =>
  navigator.mediaDevices.getUserMedia({ audio: { ...(id ? { deviceId: { exact: id } } : {}), noiseSuppression: !suppressing(), echoCancellation: true, autoGainControl: true } })

// Noise suppression: RNNoise, a small neural network, takes taps, keys, fans and hum out of the microphone before it is
// sent. It runs in the audio thread on the CPU (about 1-2% of a core, a couple of MB) and only during a call; a GPU
// would cost more than it saves for a model this small. It wants 48 kHz, hence a context of its own. The page loads
// from local files, which fetch() cannot read, so its module and model come bundled.
const suppressing = () => state.settings.noiseSuppression !== false
let denoiseCtx: AudioContext | null = null
let rnnoise: Promise<ArrayBuffer> | null = null
let cleaned: { track: MediaStreamTrack; stop: () => void } | null = null // what is sent while suppression is on
async function clean(raw: MediaStream) {
  const ctx = (denoiseCtx ??= new AudioContext({ sampleRate: 48000 }))
  rnnoise ??= Promise.all([
    // Decoded here rather than fetched: the page may only fetch its own files. Electron's Chromium has WebAssembly SIMD.
    Uint8Array.from(atob(rnnoiseWasm.split(',')[1]), (c) => c.charCodeAt(0)).buffer,
    ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([rnnoiseWorklet], { type: 'text/javascript' }))),
  ]).then(([binary]) => binary)
  const wasmBinary = await rnnoise
  await ctx.resume()
  const source = ctx.createMediaStreamSource(raw)
  const node = new RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary })
  const out = ctx.createMediaStreamDestination()
  source.connect(node).connect(out)
  const stop = () => {
    source.disconnect()
    node.destroy()
    node.disconnect()
    out.stream.getTracks().forEach((t) => t.stop())
  }
  return { track: out.stream.getAudioTracks()[0], stop }
}
// The voice track people receive: cleaned while suppression is on (muting still works on the microphone itself).
const sent = () => cleaned?.track ?? stream?.getAudioTracks()[0]
async function cleanOrNot(raw: MediaStream) {
  if (!suppressing()) return log('noise suppression off'), null
  return clean(raw).then(
    (c) => (log('noise suppression on'), c),
    (e) => (window.api.diag('error', `noise suppression could not start: ${e?.message ?? e}`), null),
  )
}

// A connection's transceivers by role, from their order (the same on both sides): voice is the first audio, then the
// screen and camera videos, then the screen's sound. Connections with older versions have only voice and screen.
function slotsOf(pc: RTCPeerConnection) {
  const ts = pc.getTransceivers()
  const video = ts.filter((t) => t.receiver.track.kind === 'video')
  const audio = ts.filter((t) => t.receiver.track.kind === 'audio')
  return { voice: audio[0], screen: video[0], camera: video[1], sound: audio[1] }
}

// One change at a time per sender: setParameters turns down parameters read before another change landed, so two
// overlapping changes (a viewer's want, a quality switch, a reconnect) would lose one without a word.
const changing = new WeakMap<RTCRtpSender, Promise<void>>()
// hw: a screen sender's codec, H.264 High in hardware while hwShare allows it, else the connection's default
function setEncoding(sender: RTCRtpSender, e: object, hw?: boolean) {
  const next = (changing.get(sender) ?? Promise.resolve()).then(async () => {
    const p = sender.getParameters()
    if (!p.encodings?.length) return // not negotiated yet; applied again once connected
    Object.assign(p.encodings[0], e)
    const enc = p.encodings[0] as RTCRtpEncodingParameters & { codec?: object }
    const high = hw === undefined ? undefined : hw && hwShare === 'try' ? p.codecs.find(isHigh) : null
    if (high) enc.codec = { mimeType: high.mimeType, clockRate: high.clockRate, sdpFmtpLine: high.sdpFmtpLine }
    else if (high === null) delete enc.codec
    // A Chromium without per-sender codecs refuses the whole change: the bitrate still has to apply
    await sender.setParameters(p).catch(() => (delete enc.codec, sender.setParameters(p))).catch(() => {})
  })
  changing.set(sender, next)
  return next
}

// Voice goes first when the link is short of room: video gives way (priority on each sender), so a busy or long
// route drops picture quality before words. Set apart from the bitrate, so a browser that refused the priorities
// would still get it.
const bitrate = async (pc: RTCPeerConnection) => {
  const voice = slotsOf(pc).voice
  if (!voice) return
  await setEncoding(voice.sender, { maxBitrate: state.settings.audioKbps * 1000 })
  await setEncoding(voice.sender, { priority: 'high', networkPriority: 'high' })
}
const LOW = { priority: 'low', networkPriority: 'low' }

// One AudioContext for the whole app. Each person plays through source → gain (their volume) → master (deafen)
// → output, and feeds an analyser for the speaking ring. Your own microphone only feeds an analyser.
let ctx: AudioContext | null = null
let master: GainNode | null = null
let own: Listen | null = null
let listening: ReturnType<typeof setInterval> | null = null
export const speaking = new Set<Key>() // people speaking right now, you included
export const levels = new Map<Key, number>() // each voice's loudness (RMS) at the last reading, for the call banners' seam

function context() {
  if (!ctx) {
    ctx = new AudioContext()
    master = ctx.createGain()
    master.connect(ctx.destination)
  }
  return ctx
}
// Output device for every voice at once. AudioContext.setSinkId is not in the DOM typings yet.
const sinkTo = (id: string) => (context() as AudioContext & { setSinkId(id: string): Promise<void> }).setSinkId(id).catch(() => {})
const applyDeafen = () => master && (master.gain.value = deaf() ? 0 : outVolume())

function listen(s: MediaStream): Listen {
  const source = context().createMediaStreamSource(s)
  const analyser = context().createAnalyser()
  analyser.fftSize = 512
  source.connect(analyser)
  return { source, analyser, loudAt: null }
}
function unlisten(l: Listen | null | undefined) {
  l?.source.disconnect()
  l?.analyser.disconnect()
}
// Your own level is read from a copy of the microphone, which keeps hearing you while the one sent is switched off
// (muted, or held back by mic sensitivity), so the sensitivity can open it again.
function listenOwn(s: MediaStream) {
  unlistenOwn()
  own = listen(new MediaStream(s.getAudioTracks().map((t) => t.clone())))
}
function unlistenOwn() {
  own?.source.mediaStream.getTracks().forEach((t) => t.stop())
  unlisten(own)
  own = null
}

// Chromium only feeds a remote stream to Web Audio while a media element plays it, so the element plays it muted
// and the sound itself comes out of the gain chain.
function playVoice(k: Key, p: Peer, s: MediaStream) {
  release(k, p)
  p.audio.srcObject = s
  const l = listen(s)
  const gain = context().createGain()
  gain.gain.value = voiceGain(k)
  l.source.connect(gain).connect(master!)
  p.voice = { ...l, gain }
}
function release(k: Key, p: Peer) {
  unlisten(p.voice)
  p.voice?.gain.disconnect()
  p.voice = undefined
  speaking.delete(k)
}

// A shared screen's sound: played at the sharer's volume, but never counted as them speaking.
function playSound(k: Key, p: Peer, s: MediaStream) {
  stopSound(p)
  p.sound = playStream(k, s)
}
function playStream(k: Key, s: MediaStream) {
  const el = new Audio()
  el.autoplay = el.muted = true // as for voices, the element only keeps the stream flowing into Web Audio
  el.srcObject = s
  const source = context().createMediaStreamSource(s)
  const gain = context().createGain()
  gain.gain.value = streamVolumeOf(k)
  source.connect(gain).connect(master!)
  return { source, gain, el }
}
function stopSound(p: Peer) {
  p.sound?.source.disconnect()
  p.sound?.gain.disconnect()
  if (p.sound) p.sound.el.srcObject = null
  p.sound = undefined
}

// Levels are read 20 times a second; the UI re-renders only when someone starts or stops speaking.
const samplesBuf = new Float32Array(512)
function listenAll() {
  const now = performance.now()
  let changed = false
  const level = (l: Listen) => (l.analyser.getFloatTimeDomainData(samplesBuf), rms(samplesBuf))
  const check = (k: Key, l: Listen | null | undefined, v: number, allowed: boolean) => {
    levels.set(k, allowed ? v : 0)
    let on = false
    if (l) {
      const r = hear(v, now, l.loudAt)
      l.loudAt = r.loudAt
      on = r.speaking && allowed
    }
    if (on === speaking.has(k)) return
    changed = true
    if (on) speaking.add(k)
    else speaking.delete(k)
  }
  ownLevel = own ? level(own) : 0
  const g = gate(ownLevel, now, gateAt, state.settings.micGate)
  gateAt = g.loudAt
  if (g.open !== gateOpen) (gateOpen = g.open), applyMic()
  check(state.me, own, ownLevel, sending()) // your own ring stays off whenever your microphone is not sending
  for (const [k, p] of peers) check(k, p.voice, p.voice ? level(p.voice) : 0, true)
  if (changed) speakingAt++, speakers.forEach((f) => f())
}

function close(k: Key) {
  levels.delete(k)
  const p = peers.get(k)
  if (!p) return
  p.pc.close()
  release(k, p)
  stopSound(p)
  p.audio.srcObject = null
  peers.delete(k)
  window.api.call('relayClose', k)
}

// Ends the call with k for good: they left, went offline, or we left.
function drop(k: Key) {
  watchdogs.get(k)?.stop()
  watchdogs.delete(k)
  shares.delete(k)
  cameras.delete(k)
  for (const slot of ['screen', 'camera'] as const) wants.delete(`${slot}:${k}`), shown.delete(`${slot}:${k}`), openers.delete(`${slot}:${k}`), shareKeys(slot)
  voices.delete(k)
  if (watched === k) watched = null
  close(k)
  // Forwarding: their forwarded screen, viewers they carried (direct again at once), and our plan without them
  closeIn(k, false)
  for (const [s, i] of inbound) if (i.via === k) closeIn(s)
  spares.delete(k)
  viaOk.delete(k)
  if (screen) replan(ups.has(k) || downs.has(k) ? [{ key: k, why: 'gone' }] : [])
}

// A call that does not connect may mean someone is on a newer version: main checks for an update, at most every 5 min
let updateAskedAt = 0
function askUpdate(why: string) {
  if (Date.now() - updateAskedAt < 300000) return
  updateAskedAt = Date.now()
  log(`${why}: checking for updates`)
  window.api.checkUpdates().catch(() => {})
}

function connect(k: Key) {
  close(k)
  const c = conv!
  const pc = new RTCPeerConnection({ iceServers: ICE })
  const audio = new Audio()
  audio.autoplay = true
  audio.muted = true
  pc.addTrack(sent()!, stream!)
  pc.onicecandidate = (e) => e.candidate && send(c, k, { k: 'ice', c: e.candidate.toJSON() })
  const peer: Peer = { pc, audio, candidates: createCandidates(pc), at: Date.now() }
  pc.ontrack = (e) => {
    const s = slotsOf(pc)
    if (e.transceiver === s.screen) peer.screen = new MediaStream([e.track])
    else if (e.transceiver === s.camera) peer.camera = new MediaStream([e.track])
    else if (e.transceiver === s.sound) playSound(k, peer, new MediaStream([e.track]))
    else if (e.track.kind === 'audio') playVoice(k, peer, e.streams[0] ?? new MediaStream([e.track]))
    notify()
  }
  if (!watchdogs.has(k))
    watchdogs.set(
      k,
      createWatchdog(
        state.me,
        k,
        {
          restart: () => serial(() => restart(k)),
          rebuild: () => (log(`rebuilding the connection to ${who(k)}`), serial(() => offer(k))),
          ask: () => conv && (log(`asking ${who(k)} to reconnect`), send(conv, k, JOIN)),
          giveUp: () => conv && (log(`${who(k)} never reconnected; dropping them`), left(conv, k), drop(k), notify()),
        },
        undefined,
        { flowing: () => flowing(k), restartAfter: () => restartAfterFor(pingSummary(pingReadings.get(k) ?? [])?.ms) },
      ),
    )
  pc.onconnectionstatechange = async () => {
    if (peers.get(k) !== peer) return // a replaced connection
    log(`connection to ${who(k)}: ${pc.connectionState}`)
    watchdogs.get(k)?.update(pc.connectionState)
    if (pc.connectionState === 'failed') askUpdate(`the call with ${who(k)} failed`)
    if (pc.connectionState === 'connected') {
      // From our join or this connection, whichever came later: timed from our join alone, someone joining or
      // reconnecting 53 minutes into the call read as a 53-minute join (28 Nov). Once per connection, not per ICE restart.
      if (joinedAt && !peer.timed) {
        peer.timed = true
        log(`${met.has(k) ? "connected again" : "joined: connected"} to ${who(k)} in ${Date.now() - Math.max(joinedAt, peer.at)} ms`)
        met.add(k)
      }
      bitrate(pc)
      sendVoice(k)
      if (screen) sendShare(k)
      if (camera) sendCamera(k)
      await applyLevel(k)
      peer.relayed = undefined // a new route: measure() logs it on its next sample
    }
    notify()
  }
  peers.set(k, peer)
  setTimeout(() => peers.get(k) === peer && pc.connectionState !== 'connected' && askUpdate(`no call connection with ${who(k)} after 5 s`), 5000)
  return pc
}

// Offers the relay port as a last-resort path: ICE prefers any direct route, and only uses this one
// when routers block every direct route. Must run after the remote description is set.
async function addRelay(k: Key, pc: RTCPeerConnection) {
  const r = await window.api.call('relayOpen', k)
  relayMissing = !r // peers in a call are always known, so null means no usable address
  if (!r || pc.signalingState === 'closed') return
  const mid = pc.getTransceivers()[0]?.mid ?? '0'
  await pc.addIceCandidate({ candidate: relayCandidate(r.ip, r.port), sdpMid: mid, sdpMLineIndex: 0 })
}

// Answers echo their offer's id, so an answer to an older offer is never applied to a newer connection.
let offerId = 0

// Every description we send asks for Opus silence suppression (see lightOpus) and a quick video start (quickVideo).
async function local(pc: RTCPeerConnection, d: RTCSessionDescriptionInit) {
  await pc.setLocalDescription({ type: d.type, sdp: quickVideo(lightOpus(d.sdp ?? '')) })
}

// A connection's slots once they exist: video prefers VP9 (sharp text at low bitrates), then H.264 and VP8, and
// whatever we are already sharing goes straight in.
async function useSlots(k: Key) {
  const p = peers.get(k)
  if (!p) return
  const s = slotsOf(p.pc)
  const rank = (m: string) => ((i) => (i < 0 ? 9 : i))(['video/VP9', 'video/H264', 'video/VP8'].indexOf(m))
  const codecs = [...(RTCRtpReceiver.getCapabilities('video')?.codecs ?? [])].sort((a, b) => rank(a.mimeType) - rank(b.mimeType))
  for (const t of [s.screen, s.camera])
    try {
      t?.setCodecPreferences(codecs)
    } catch {} // the order is a preference; the default list works too
  // Voice with spare copies (RED: each packet also carries the one before), the third line after Opus's own repair
  // and the jitter hold. A longer hold cannot bring back lost voice (it is never resent), a spare copy can: on an
  // intercontinental test line (4-6 % loss in bursts) it cut the voice patched over from about 3 % to about 1 %. The
  // spare is only played when a packet is lost; it costs about 17 kbps more upload per person at the default 32 kbps,
  // so not through a friend's relay (capped) or at high voice bitrates. Chromium cannot switch it mid-call.
  const lower = (m: string) => m.toLowerCase()
  const spare = !state.relayed.includes(k) && state.settings.audioKbps <= 64
  const voice = (RTCRtpReceiver.getCapabilities('audio')?.codecs ?? []).filter((c) => spare || lower(c.mimeType) !== 'audio/red')
  try {
    s.voice?.setCodecPreferences(voice.sort((a, b) => Number(lower(b.mimeType) === 'audio/red') - Number(lower(a.mimeType) === 'audio/red')))
  } catch {}
  if (screen) await s.screen?.sender.replaceTrack(screen.track)
  if (screen?.sound) await s.sound?.sender.replaceTrack(screen.sound)
  if (camera) await s.camera?.sender.replaceTrack(camera.track)
}

async function offer(k: Key) {
  if (!conv) return
  const c = conv
  const pc = connect(k)
  for (const kind of ['video', 'video', 'audio']) pc.addTransceiver(kind, { direction: 'sendrecv' }) // screen, camera, sound
  await useSlots(k)
  const id = (peers.get(k)!.offer = ++offerId)
  await local(pc, await pc.createOffer())
  send(c, k, { k: 'offer', sdp: pc.localDescription!.toJSON(), id, s: JOIN.s })
}

// Finds a new route on the same connection; the other side answers without tearing anything down.
async function restart(k: Key) {
  const p = peers.get(k)
  if (!conv || !p || p.pc.signalingState === 'closed') return
  const id = (p.offer = ++offerId)
  log(`looking for a new route to ${who(k)}`)
  p.pc.restartIce()
  await local(p.pc, await p.pc.createOffer({ iceRestart: true }))
  send(conv, k, { k: 'offer', sdp: p.pc.localDescription!.toJSON(), restart: true, id, s: JOIN.s })
}

// Sets the remote side's description, then the candidates that arrived before it and the relay port.
async function describe(k: Key, pc: RTCPeerConnection, sdp: RTCSessionDescriptionInit) {
  await pc.setRemoteDescription(sdp)
  await peers.get(k)?.candidates.flush()
  await addRelay(k, pc)
}

// Sends one viewer what they are showing of our screen and camera: nothing, a thumbnail, or our chosen quality (see
// encodingFor). The screen's sound follows its picture, so nobody is sent sound for a screen they have hidden.
async function applyLevel(k: Key) {
  const p = peers.get(k)
  if (!p) return
  const s = slotsOf(p.pc)
  const direct = forwarded(k) ? 'off' : want('screen', k) // served through a forwarder: no direct copy
  const cap = (kbps: number, max: number) => (state?.hostedRelayed?.includes(k) ? Math.min(kbps, max) : kbps)
  if (screen && s.screen) await setEncoding(s.screen.sender, encodingFor(direct, screen.q, cap(streamKbps(screen.src, screen.q), HOSTED_SCREEN_KBPS)), true)
  // The sound goes to everyone who joined, even with their window minimised or the video hidden ('audio')
  if (screen?.sound && s.sound) await setEncoding(s.sound.sender, { active: direct !== 'off', maxBitrate: SOUND_KBPS * 1000 })
  if (camera && s.camera) await setEncoding(s.camera.sender, encodingFor(want('camera', k), camera.q, cap(streamKbps(camera.src, camera.q), HOSTED_CAMERA_KBPS)))
  for (const t of [s.screen, s.camera]) if (t) await setEncoding(t.sender, LOW)
}

const describeOut = (o: Out<Source & { name: string }>) => ({
  on: true,
  name: o.src.name,
  width: widthFor(o.src, o.q.height),
  height: o.q.height,
  fps: o.q.fps,
  starved: starved >= STARVED_AFTER,
})
function sendShare(k: Key | null) {
  sendInCall(k, { k: 'share', ...(screen ? { ...describeOut(screen), sound: !!screen.sound, via, spare: ourSpare() } : { on: false }) })
}
function sendCamera(k: Key | null) {
  sendInCall(k, { k: 'camera', ...(camera ? describeOut(camera) : { on: false }) })
}

const captureLimits = (src: ScreenSource, q: Quality) => ({ width: { max: widthFor(src, q.height) }, height: { max: q.height }, frameRate: { max: q.fps } })

export const sharing = () => screen && { src: screen.src, q: screen.q, stream: screen.stream, sound: !!screen.sound }
export const filming = () => camera && { src: camera.src, q: camera.q, stream: camera.stream }

// What our other streams already send each viewer, which a new one adds to.
const sendingKbps = (besides: Slot) =>
  (screen && besides !== 'screen' ? streamKbps(screen.src, screen.q) + (screen.sound ? SOUND_KBPS : 0) : 0) +
  (camera && besides !== 'camera' ? streamKbps(camera.src, camera.q) : 0)

// Whether a new stream fits the call (see canStream), on top of what we already send. Upload is measured against
// the best-connected person in the call and remembered for a minute.
async function measureUpload() {
  const live = [...peers].filter(([, p]) => p.pc.connectionState === 'connected')
  if (!upload || Date.now() - upload.at > 60000) {
    const best = live.map(([k]) => k).sort((a, b) => (samples.get(a)?.at(-1)?.rtt ?? 1e9) - (samples.get(b)?.at(-1)?.rtt ?? 1e9))[0]
    upload = best ? { kbps: await window.api.call('probe', best).catch(() => null), at: Date.now() } : null
  }
  return live
}
export async function checkStream(slot: Slot, src: Source, q: Quality, sound = false): Promise<Verdict> {
  const live = await measureUpload()
  return canStream({
    kbps: streamKbps(src, q) + (sound ? SOUND_KBPS : 0) + sendingKbps(slot),
    viewers: live.length,
    uploadKbps: upload?.kbps ?? null,
    starved: [...shares.values(), ...cameras.values()].some((s) => s.starved),
  })
}

// Computer sound is every app's audio except Eleusinia's own (Windows only): otherwise the people in the call would
// hear themselves back. If the system cannot leave our own audio out, no sound is shared rather than an echo.
let soundRefused = false
async function capture(src: ScreenSource, q: Quality, sound: boolean) {
  await window.api.chooseScreen(src.id, sound)
  const audio = sound && ({ restrictOwnAudio: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false } as MediaTrackConstraints)
  const media = await navigator.mediaDevices.getDisplayMedia({ video: captureLimits(src, q), audio })
  const track = media.getVideoTracks()[0]
  track.contentHint = q.motion ? 'motion' : 'detail'
  let heard: MediaStreamTrack | undefined = media.getAudioTracks()[0]
  soundRefused = sound && !(heard?.getSettings() as { restrictOwnAudio?: boolean } | undefined)?.restrictOwnAudio
  if (soundRefused) log('computer sound refused: this system cannot leave our own audio out')
  if (soundRefused) heard?.stop()
  if (heard) heard.contentHint = 'music'
  return { track, sound: soundRefused ? undefined : heard }
}

// Puts a captured screen (and its sound) on every connection, replacing whatever was shared before.
async function use(cap: { track: MediaStreamTrack; sound?: MediaStreamTrack }, src: ScreenSource, q: Quality) {
  unplan() // forwarders carry the old track; the next sample plans again
  const old = screen
  cap.track.onended = () => stopShare('the shared window or screen went away')
  screen = { track: cap.track, stream: new MediaStream([cap.track]), src, q, at: Date.now(), sound: cap.sound }
  starved = cpuBound = 0
  for (const [k, p] of peers) {
    const s = slotsOf(p.pc)
    // What each viewer gets is set first: a sender's default is everything, and nobody has joined a new stream yet
    await applyLevel(k)
    await s.screen?.sender.replaceTrack(cap.track)
    await s.sound?.sender.replaceTrack(cap.sound ?? null)
  }
  if (old) (old.track.onended = null), old.track.stop(), old.sound?.stop()
  sendShare(null)
  setTimeout(sendPreview, 1500) // once the capture has frames
  previews ??= setInterval(sendPreview, PREVIEW_EVERY)
  notify()
}

// A still of our screen for whoever in the call has not joined it, so their Join stream tile shows what it is. Never
// to anyone watching (they have the stream) or linked through a friend's relay (they cannot join).
async function sendPreview() {
  if (!conv || !screen) return
  const to = [...(active.get(conv) ?? [])].filter((k) => want('screen', k) === 'off' && !state.relayed.includes(k))
  if (!to.length) return
  if (grabbing) return
  grabbing = true
  const image = await snapshot(screen.track).catch(() => null)
  grabbing = false
  if (image && conv && screen) for (const k of to) send(conv, k, { k: 'preview', image })
}

async function snapshot(track: MediaStreamTrack) {
  const frame: ImageBitmap = await new (window as any).ImageCapture(track).grabFrame()
  const c = document.createElement('canvas')
  c.width = PREVIEW_WIDTH
  c.height = Math.round((PREVIEW_WIDTH * frame.height) / frame.width)
  c.getContext('2d')!.drawImage(frame, 0, 0, c.width, c.height)
  frame.close()
  return c.toDataURL('image/jpeg', 0.6)
}

const shareWords = (src: ScreenSource, q: Quality, sound: boolean) => `a ${src.id.startsWith('window') ? 'window' : 'screen'} at ${q.height}p ${q.fps} fps${q.motion ? ' (motion)' : ''}${sound ? ' with sound' : ''}`

export async function startShare(src: ScreenSource, q: Quality, sound = false) {
  if (!conv) return
  log(`started sharing ${shareWords(src, q, sound)}`)
  const cap = await capture(src, q, sound)
  if (!conv) return cap.track.stop(), cap.sound?.stop() // the call ended meanwhile
  await use(cap, src, q)
}

// Shares another screen or window, or turns its sound on or off, without stopping: viewers keep watching.
export async function switchShare(src: ScreenSource, q: Quality, sound = false) {
  if (!screen) return
  log(`switched to sharing ${shareWords(src, q, sound)}`)
  const cap = await capture(src, q, sound)
  if (!screen) return cap.track.stop(), cap.sound?.stop() // stopped meanwhile
  await use(cap, src, q)
}

// The streamer's choice is final: applied as asked, never second-guessed.
export async function setQuality(q: Quality) {
  if (!screen) return
  screen = { ...screen, q, at: Date.now() }
  starved = cpuBound = 0
  screen.track.contentHint = q.motion ? 'motion' : 'detail'
  await screen.track.applyConstraints(captureLimits(screen.src, q)).catch(() => {})
  for (const k of peers.keys()) await applyLevel(k)
  sendShare(null)
  notify()
}

export function stopShare(why = 'by choice') {
  if (!screen) return
  log(`stopped sharing (${why})`)
  if (screen.summary) log(`screen stream ended: ${screen.summary}`)
  screen.track.onended = null
  screen.track.stop()
  screen.sound?.stop()
  screen = null
  unplan()
  sealers.delete('screen') // a new share gets a new key
  if (previews) clearInterval(previews)
  previews = null
  soundRefused = false
  // A new share starts unjoined for everyone, whatever they watched of this one
  for (const id of [...wants.keys()]) if (id.startsWith('screen:')) wants.delete(id)
  for (const p of peers.values()) {
    const s = slotsOf(p.pc)
    s.screen?.sender.replaceTrack(null)
    s.sound?.sender.replaceTrack(null)
  }
  sendShare(null)
  notify()
}

// Cameras. A camera is opened first for its preview in Camera settings, then handed over as it is; what it can
// deliver comes from the camera itself.
export async function openCamera(id: string) {
  const media = await navigator.mediaDevices.getUserMedia({ video: id ? { deviceId: { exact: id } } : true })
  const track = media.getVideoTracks()[0]
  const now = track.getSettings()
  const src: CameraSource = { id: now.deviceId ?? id, name: track.label || 'Camera', ...cameraSource(track.getCapabilities(), now) }
  return { track, src }
}
export const cameraLimits = (src: CameraSource, q: Quality) => ({ width: { ideal: widthFor(src, q.height) }, height: { ideal: q.height }, frameRate: { ideal: q.fps } })

// Puts a camera on every connection, replacing any camera in use. The streamer's quality is applied as chosen.
export async function useCamera(track: MediaStreamTrack, src: CameraSource, q: Quality) {
  if (!conv) return track.stop()
  log(`camera on at ${q.height}p ${q.fps} fps`)
  await track.applyConstraints(cameraLimits(src, q)).catch(() => {})
  track.contentHint = 'motion'
  const old = camera?.track
  track.onended = () => stopCamera() // unplugged, or the system took it away
  camera = { track, stream: new MediaStream([track]), src, q, at: Date.now() }
  starved = cpuBound = 0
  for (const [k, p] of peers) {
    await slotsOf(p.pc).camera?.sender.replaceTrack(track)
    await applyLevel(k)
  }
  if (old && old !== track) (old.onended = null), old.stop()
  sendCamera(null)
  notify()
}

export function stopCamera() {
  if (!camera) return
  log('camera off')
  if (camera.summary) log(`camera stream ended: ${camera.summary}`)
  camera.track.onended = null
  camera.track.stop()
  camera = null
  sealers.delete('camera')
  for (const p of peers.values()) slotsOf(p.pc).camera?.sender.replaceTrack(null)
  sendCamera(null)
  notify()
}

// What we show of someone's screen or camera; they then send only that. Unchanged levels are not resent.
export function show(k: Key, slot: Slot, level: Level) {
  if (noVideo(k)) level = 'off'
  const id = `${slot}:${k}`
  if (!conv || shown.get(id) === level) return
  shown.set(id, level)
  send(conv, k, slot === 'screen' ? wantOf(k) : { k: 'want', level, slot })
  // Our spare upload, measured once we watch, goes with the next want, so the sharer may pick us to forward
  if (slot === 'screen' && level === 'full' && !upload) measureUpload().then(() => conv && upload?.kbps != null && send(conv, k, wantOf(k)))
}
// What we show of k's screen, our spare upload, and the forwarder it plays through
// strained: our machine cannot keep up, so we give no spare upload and the sharer stops using us as a forwarder
const wantOf = (k: Key) => ({ k: 'want', slot: 'screen', level: shown.get(`screen:${k}`) ?? 'off', spare: strained ? 0 : ourSpare(), ...(throughOf(k) && { via: throughOf(k) }), ...(strained && { strained: 1 }) })
// CPU budget: our encoders CPU-bound, or our main process lagging (forwarder.ts), tells each sharer we forward for
let strained = false
async function checkStrain() {
  const now = cpuBound >= STARVED_AFTER || !!(await window.api.call('fwdLagging').catch(() => false))
  if (now === strained) return
  strained = now
  log(strained ? 'this computer cannot keep up: no longer forwarding' : 'this computer keeps up again')
  if (conv) for (const s of Object.keys(state.forwarding ?? {})) send(conv, s, wantOf(s))
}

// Whether our stream is held back, by bandwidth (towards someone showing it full size) or by our own computer.
// Ignored while a stream ramps up after starting or changing quality.
async function checkLimits() {
  const outs = ([['screen', screen], ['camera', camera]] as const).filter(([, o]) => o && Date.now() - o.at >= RAMP_MS)
  if (!outs.length) return
  let bandwidth = false
  let cpu = false
  const sent: Record<Slot, Sent[]> = { screen: [], camera: [] }
  for (const [k, p] of peers) {
    if (p.pc.connectionState !== 'connected') continue
    for (const [slot] of outs) {
      const t = slotsOf(p.pc)[slot]
      if (!t || want(slot, k) !== 'full') continue
      const stats = await t.sender.getStats()
      stats.forEach((r: any) => {
        if (r.type !== 'outbound-rtp') return
        const codec = stats.get(r.codecId)?.mimeType
        if (slot === 'screen' && hwShare === 'try' && /h264/i.test(codec ?? '') && r.encoderImplementation && !HARDWARE.test(r.encoderImplementation)) {
          hwShare = 'off'
          log(`screen: H.264 is encoded in software here (${r.encoderImplementation}), back to the default codec`)
          for (const k of peers.keys()) applyLevel(k)
        }
        bandwidth ||= r.qualityLimitationReason === 'bandwidth'
        cpu ||= r.qualityLimitationReason === 'cpu'
        sent[slot].push({ reason: r.qualityLimitationReason ?? 'none', fps: r.framesPerSecond ?? 0, height: r.frameHeight ?? 0 })
      })
    }
  }
  for (const [slot, o] of outs) {
    o!.summary = streamSummary(o!.q, [...peers.keys()].map((k) => want(slot, k)), upload?.kbps ?? null, sent[slot])
    if (!o!.logged && Date.now() - o!.at >= 20000) (o!.logged = true), log(`${slot} stream at 20 s: ${o!.summary}`)
  }
  const was = starved >= STARVED_AFTER
  starved = bandwidth ? starved + 1 : 0
  cpuBound = cpu ? cpuBound + 1 : 0
  if (was !== starved >= STARVED_AFTER) sendShare(null), sendCamera(null)
}

// Round trip, loss and jitter of what we send, as the other side reports it; the route's round trip until it has.
// fresh: a round trip measured since the last sample, if any. The connection's own checks (STUN, every few seconds
// whether or not anyone talks) come first; the voice reports (RTCP) go quiet in silence, so they only fill in.
async function sampleLink(k: Key, pc: RTCPeerConnection): Promise<{ s: Sample | null; fresh: number | null; route: Route | null }> {
  const stats = await pc.getStats()
  let s: Sample | null = null
  let pair: any
  let rtcp: any
  let direct = 0 // direct candidate pairs that answered, to tell a blocked network from a route not yet switched
  let heard = { lost: 0, got: 0 } // their voice to us: packets lost and received so far
  // What our voice to them goes as: audio/red when it carries spare copies. From the negotiated parameters, not the
  // stats, which name the codec inside RED (Opus) either way; measured: 150 bytes a packet with RED, 80 without
  const codec: string | undefined = slotsOf(pc).voice?.sender.getParameters().codecs?.[0]?.mimeType
  const type = (id: string) => stats.get(id)?.candidateType
  stats.forEach((r) => {
    if (r.type === 'candidate-pair' && r.state === 'succeeded' && type(r.remoteCandidateId) !== 'relay') direct++
    if (r.type === 'remote-inbound-rtp' && r.kind === 'audio' && r.roundTripTime !== undefined) {
      rtcp = r
      s = { rtt: r.roundTripTime * 1000, loss: r.fractionLost ?? 0, jitter: (r.jitter ?? 0) * 1000 }
    }
    if (r.type === 'transport') pair = stats.get(r.selectedCandidatePairId)
    if (r.type === 'inbound-rtp' && r.kind === 'audio') heard = { lost: Math.max(0, r.packetsLost ?? 0), got: r.packetsReceived ?? 0 }
  })
  const was = counters.get(k)
  const now = { stun: pair?.responsesReceived ?? 0, stunTotal: pair?.totalRoundTripTime ?? 0, rtcp: rtcp?.roundTripTimeMeasurements ?? 0, rtcpTotal: rtcp?.totalRoundTripTime ?? 0, ...heard }
  counters.set(k, now)
  // After a new route (ICE restart) the counters start again from zero, which reads as nothing new this time.
  const delta = (n: number, total: number, n0 = 0, total0 = 0) => (n > n0 ? ((total - total0) / (n - n0)) * 1000 : null)
  const fresh = delta(now.stun, now.stunTotal, was?.stun, was?.stunTotal) ?? delta(now.rtcp, now.rtcpTotal, was?.rtcp, was?.rtcpTotal)
  // What we lost of their voice since the last sample (ownLoss tells our network's loss from theirs with it)
  const dLost = now.lost - (was?.lost ?? 0)
  const dGot = now.got - (was?.got ?? 0)
  if (s && dGot >= 0 && dLost >= 0 && dLost + dGot > 0) (s as Sample).inLoss = dLost / (dLost + dGot)
  const spare = codec ? codec.toLowerCase() === 'audio/red' : undefined
  const route = pair ? { relayed: type(pair.remoteCandidateId) === 'relay', local: type(pair.localCandidateId), remote: type(pair.remoteCandidateId), direct, spare } : null
  return { s: s ?? (pair?.currentRoundTripTime !== undefined ? { rtt: pair.currentRoundTripTime * 1000 } : null), fresh: fresh !== null && fresh >= 0 ? fresh : null, route }
}
type Route = { relayed: boolean; local?: string; remote?: string; direct: number; spare?: boolean }

// Logs a link's route when it is new or changes: through the chat link (which a closing chat link takes down with it)
// or direct, and with which kinds of address, so a report shows whether direct routes were blocked or just not used.
function noteRoute(k: Key, p: Peer, r: Route) {
  if (p.relayed === r.relayed) return
  p.relayed = r.relayed
  // and whether our voice carries spare copies (useSlots), which a report could not tell before
  const voice = r.spare === undefined ? '' : r.spare ? ', voice with spare copies' : ', voice without spare copies'
  log(`${r.relayed ? `connection to ${who(k)} goes through the chat link (${r.direct ? `${r.direct} direct routes answered too` : 'no direct route answered'})` : `connection to ${who(k)} goes direct (${r.local} to ${r.remote})`}${voice}`)
}

// Whether their voice still arrives (for the watchdog), and how much the player keeps in hand for it (jitterTarget).
async function hearing(k: Key, pc: RTCPeerConnection, at: number) {
  const voice = slotsOf(pc).voice?.receiver as (RTCRtpReceiver & { jitterBufferTarget?: number | null }) | undefined
  if (!voice || pc.signalingState === 'closed') return
  let n = 0
  let jitter = 0
  let counts = { concealed: 0, total: 0 }
  ;(await voice.getStats()).forEach((r) => {
    if (r.type === 'inbound-rtp') (n = r.packetsReceived ?? 0), (jitter = (r.jitter ?? 0) * 1000), (counts = { concealed: (r.concealedSamples ?? 0) - (r.silentConcealedSamples ?? 0), total: r.totalSamplesReceived ?? 0 })
  })
  const seen = [...(concealment.get(k) ?? []), counts].slice(-6)
  concealment.set(k, seen)
  const made = patched(seen[0], counts)
  if (made >= 0.05 && !patchy.has(k)) patchy.add(k), log(`${who(k)}'s voice arrives patched over: ${Math.round(made * 100)} % made up for lost or late packets`)
  else if (made < 0.02 && patchy.delete(k)) log(`${who(k)}'s voice arrives whole again`)
  const was = heardFrom.get(k)
  if (!was || n !== was.n) heardFrom.set(k, { n, at: n > (was?.n ?? 0) ? at : (was?.at ?? 0) })
  const target = jitterTarget(jitter, voice.jitterBufferTarget ?? null)
  if ('jitterBufferTarget' in voice && voice.jitterBufferTarget !== target) {
    if (target !== null || voice.jitterBufferTarget) log(`holding ${target ?? 0} ms of ${who(k)}'s voice (jitter ${Math.round(jitter)} ms)`)
    voice.jitterBufferTarget = target
  }
}

// Their screen and camera wait for resent pieces on a long lossy link (videoHold).
const lostAt = new Map<Key, number>() // when a sample last showed loss on their link
function holdVideo(k: Key, pc: RTCPeerConnection, at: number) {
  if (samples.get(k)?.some(lossy)) lostAt.set(k, at)
  const { screen, camera } = slotsOf(pc)
  for (const t of [screen, camera]) {
    const r = t?.receiver as (RTCRtpReceiver & { jitterBufferTarget?: number | null }) | undefined
    if (!r || !('jitterBufferTarget' in r)) continue
    const hold = videoHold(samples.get(k), r.jitterBufferTarget ?? null, at - (lostAt.get(k) ?? -Infinity), t === screen)
    if (r.jitterBufferTarget === hold) continue
    log(`holding ${hold ?? 0} ms of ${who(k)}'s ${t === screen ? 'screen' : 'camera'}`)
    r.jitterBufferTarget = hold
  }
}

// Samples every connected link; with nobody connected, the network itself, so the sign works when alone in a call.
async function measure() {
  if (measuring || !conv) return
  measuring = true
  try {
    const live = [...peers].filter(([, p]) => p.pc.connectionState === 'connected')
    for (const m of [samples, pingReadings, counters, concealment, patchy, lostAt]) for (const k of m.keys()) if (k && !live.some(([l]) => l === k)) m.delete(k)
    const at = Date.now()
    for (const [k, p] of peers) await hearing(k, p.pc, at).catch(() => {}) // every connection, connected or not
    if (live.length) {
      samples.delete('')
      pingReadings.delete('')
      for (const [k, p] of live) {
        const { s, fresh, route } = await sampleLink(k, p.pc).catch(() => ({ s: null, fresh: null, route: null }))
        if (route) noteRoute(k, p, route)
        if (s) samples.set(k, remember(samples.get(k), s))
        holdVideo(k, p.pc, at)
        if (fresh !== null) pingReadings.set(k, rememberPing(pingReadings.get(k), { ms: fresh, at }))
      }
    } else {
      const ms: number | null = await window.api.call('ping').catch(() => null)
      samples.set('', remember(samples.get(''), { rtt: ms ?? Infinity }))
      pingReadings.set('', rememberPing(pingReadings.get(''), { ms: ms ?? Infinity, at }))
    }
    await checkLimits()
    await checkIn()
    await checkStrain()
    if (screen) replan()
    const now = signal()
    noteOwnLoss()
    if (now.grade !== lastGrade) log(`connection ${now.grade ?? 'unknown'}; ping ${now.pings.map((p) => `${p.k ? who(p.k) : 'network'} ${Number.isFinite(p.ms) ? `${p.ms} ms ±${p.spread} (${[p.steadiness, routeWord(p.k), trouble(samples.get(p.k))].filter(Boolean).join(', ')})` : 'none'}`).join(', ')}`)
    lastGrade = now.grade
  } finally {
    measuring = false
  }
  if (conv) notify()
}

// Our own network losing packets on every link (ownLoss): logged when it starts and when it ends
let ownLossy = false
function noteOwnLoss() {
  const own = ownLoss([...samples.entries()].filter(([k]) => k).map(([, l]) => l))
  if (!!own === ownLossy) return
  ownLossy = !!own
  const pc = (x: number) => `${Math.round(x * 100)} %`
  log(own ? `our own connection loses packets on every link: ${own.sent ? pc(own.sent) + ' of what we send' : ''}${own.sent && own.received ? ', ' : ''}${own.received ? pc(own.received) + ' of what we receive' : ''}` : 'our own connection no longer loses packets on every link')
}

// Each link's route on every grade line, so a report that starts after the call did still says how it travels
const routeWord = (k: Key) => ((r) => (r === undefined ? '' : r ? 'through the chat link' : 'direct'))(k ? peers.get(k)?.relayed : undefined)

// For the Voice Connected sign: the weakest of your links (or the network while alone), and each one's ping over
// the last minute with how steady it is. A link that is reconnecting counts as poor.
export function signal() {
  const reconnecting = [...peers.values()].some((p) => ['disconnected', 'failed'].includes(p.pc.connectionState))
  const pings = [...pingReadings].flatMap(([k, list]) => ((p) => (p ? [{ k, ...p }] : []))(pingSummary(list)))
  return { grade: reconnecting ? ('poor' as const) : worst([...samples.values()].map(grade)), pings }
}

// Swaps in a microphone for every connection. A chosen one that fails to open gives way to the default.
async function useMic(id: string) {
  const fresh = await mic(id).catch(() => mic((id = '')))
  if (!stream) return fresh.getTracks().forEach((t) => t.stop()) // the call ended meanwhile
  const track = fresh.getAudioTracks()[0]
  track.enabled = sending()
  track.onended = () => followDevices(true) // unplugged, or the system took it away
  const fresher = await cleanOrNot(fresh)
  if (!stream) return fresh.getTracks().forEach((t) => t.stop()), fresher?.stop()
  for (const p of peers.values()) slotsOf(p.pc).voice?.sender.replaceTrack(fresher?.track ?? track)
  cleaned?.stop()
  cleaned = fresher
  stream.getTracks().forEach((t) => ((t.onended = null), t.stop()))
  stream = fresh
  micId = id
  noteHandsFree(track)
  listenOwn(fresh)
}

// Keeps the call on the chosen microphone and speakers while they are plugged in, and on the system
// default while they are not. Runs one check at a time, and only during a call.
let devicesQueue = Promise.resolve()
function followDevices(micEnded = false) {
  devicesQueue = devicesQueue
    .then(async () => {
      if (!stream) return
      const list = await navigator.mediaDevices.enumerateDevices()
      if (!stream) return
      const { mic: chosenMic, out: chosenOut, micLabel, outLabel } = state.settings
      const out = nextDevice(chosenOut, outId, 'audiooutput', list, outLabel)
      if (out !== null) {
        log(`speakers moved to ${out === chosenOut ? 'the chosen device' : 'the system default'}`)
        outId = out
        await sinkTo(outId)
      }
      const m = nextDevice(chosenMic, micId, 'audioinput', list, micLabel)
      if (m !== null || micEnded) log(`microphone moved to ${(m ?? micId) === chosenMic && chosenMic ? 'the chosen device' : 'the system default'}${micEnded ? ' (it stopped)' : ''}`)
      if (m !== null || micEnded) await useMic(m ?? micId)
    })
    .catch(console.error)
    .then(notify)
}
const onDeviceChange = () => followDevices()

const noteHandsFree = (t: MediaStreamTrack) => handsFree(t.label) && log('microphone is a Bluetooth hands-free one: phone quality both ways')

// Short notes for the call panel: devices standing in for unplugged ones, and a missing fallback route.
export function notices() {
  const out: string[] = []
  if (!conv) return out
  if (fellBack(state.settings.mic, micId)) out.push('Your microphone is unplugged, so the system default is in use.')
  if (fellBack(state.settings.out, outId)) out.push('Your speakers are unplugged, so the system default is in use.')
  const own = ownLoss([...samples.entries()].filter(([k]) => k).map(([, l]) => l))
  if (own) out.push(ownLossWords(own))
  if (handsFree(stream?.getAudioTracks()[0]?.label ?? '')) out.push("Your microphone is a Bluetooth headset's, which puts the headset in phone-call mode: you sound, and hear everyone, like a phone line. Another microphone keeps the headset's sound clear.")
  // Only worth saying while it matters: someone is not connected and the fallback could have helped.
  const struggling = [...peers.values()].some((p) => p.pc.connectionState !== 'connected')
  if (relayMissing && struggling) out.push('No network address for the fallback route, so a call works only where a direct connection does.')
  const video = screen || camera
  if (video && cpuBound >= STARVED_AFTER) out.push('Your computer cannot encode your video at this quality fast enough. You can lower it in Stream settings or Camera settings.')
  if (video && starved >= STARVED_AFTER) out.push('Your connection cannot carry your video at this quality to everyone. You can lower it in Stream settings or Camera settings.')
  if (screen && soundRefused) out.push("Your computer's sound is not being shared: this system cannot leave Eleusinia's own audio out, so the call would hear itself back.")
  return out
}

// Bumped by every join and leave: a join whose number is no longer current was overtaken (double click, a quick
// switch, a leave) and must give back what it opened instead of touching the call.
let joinSeq = 0
// moved: a server moved us here (onOrder), which we and the people in the channel hear as `moved` rather than `join`
export async function join(c: string, moved = false) {
  leave()
  const my = ++joinSeq
  const stale = () => my !== joinSeq
  log(`joining a ${isDm(c) ? 'direct' : serverOf(c) ? 'voice channel' : 'group'} call, ${active.get(c)?.size ?? 0} already in it`)
  const list = await navigator.mediaDevices.enumerateDevices()
  if (stale()) return
  const out = usable(state.settings.out, 'audiooutput', list, state.settings.outLabel)
  let id = usable(state.settings.mic, 'audioinput', list, state.settings.micLabel)
  const fresh = await mic(id).catch(() => mic((id = '')))
  if (stale()) return fresh.getTracks().forEach((t) => t.stop())
  const fresher = await cleanOrNot(fresh)
  if (stale()) return fresh.getTracks().forEach((t) => t.stop()), fresher?.stop()
  micId = id
  outId = out
  cleaned = fresher
  stream = fresh
  fresh.getAudioTracks().forEach((t) => ((t.onended = () => followDevices(true)), noteHandsFree(t)))
  conv = c
  unjoined.delete(c) // only once the join takes effect: an overtaken one must not clear a missed call
  muted = deafened = false
  relayMissing = false
  // From here a newer join or leave has already run leave(), which released this attempt's mic and suppression
  await context().resume()
  if (stale()) return
  await sinkTo(outId)
  if (stale()) return
  applyDeafen()
  gateOpen = state.settings.micGate === undefined
  gateAt = null
  listenOwn(fresh)
  listening = setInterval(listenAll, 50)
  navigator.mediaDevices.addEventListener('devicechange', onDeviceChange)
  joinedAt = Date.now()
  met.clear()
  send(c, null, moved ? { ...JOIN, m: 1 } : JOIN)
  // Those we offer to get the offer at once instead of after their reply to our join: one round trip less each, and
  // all of them in parallel
  for (const k of active.get(c) ?? []) if (k !== state.me && state.online.includes(k) && offers(state.me, k)) serial(() => offer(k))
  // The broadcast reaches only members linked with us; anyone already in the call who is not (a big group, known from
  // their presence note) gets it addressed, which makes the node dial them
  for (const k of active.get(c) ?? []) if (!state.online.includes(k)) send(c, k, JOIN)
  ringing.delete(c)
  callingSince = isDm(c) && !active.get(c)?.size ? Date.now() : null
  sound(moved ? 'moved' : 'join')
  loops()
  followDevices() // device ids are only listed once the microphone is allowed
  sampler = setInterval(measure, SAMPLE_EVERY)
  measure()
  notify()
}

export const leave = () => end(false)
// quiet: no leave sound, as when moved to another channel (its `moved` sound follows)
function end(quiet: boolean) {
  joinSeq++ // also cancels a join still opening the microphone
  if (!conv) return
  log(`left the call (${peers.size} connected)`)
  stopShare()
  stopCamera()
  send(conv, null, { k: 'leave' })
  if (!deaf() && !quiet) sound('leave')
  callingSince = null
  for (const s of [...inbound.keys()]) closeIn(s, false) // before the drops, which would ask for direct copies
  for (const k of [...peers.keys()]) drop(k)
  navigator.mediaDevices.removeEventListener('devicechange', onDeviceChange)
  if (sampler) clearInterval(sampler)
  sampler = null
  if (listening) clearInterval(listening)
  listening = null
  unlistenOwn()
  ownLevel = 0
  speaking.clear()
  ctx?.suspend()
  samples.clear()
  pingReadings.clear()
  counters.clear()
  lostAt.clear()
  heardFrom.clear()
  shares.clear()
  cameras.clear()
  wants.clear()
  shown.clear()
  sealers.clear()
  openers.clear()
  early.clear()
  spares.clear()
  benched.clear()
  voices.clear()
  watched = null
  upload = null
  stream?.getTracks().forEach((t) => ((t.onended = null), t.stop()))
  stream = null
  cleaned?.stop()
  cleaned = null
  denoiseCtx?.suspend() // no audio thread work between calls
  conv = null
  joinedAt = 0
  ownLossy = false
  notify()
}

// With a push-to-talk key bound, the microphone only sends while it is held.
export let talking = false
export const pushToTalk = () => state.settings.hotkeys?.ptt
// With mic sensitivity set (and no push to talk), it only sends while you are louder than the level you chose.
let gateOpen = true
let gateAt: number | null = null
export let ownLevel = 0 // your microphone's level right now, for the meter in Settings
const sending = () => !muted && !deafened && !serverVoice().mute && !serverVoice().deafen && (pushToTalk() ? talking : gateOpen)
const applyMic = () => stream?.getAudioTracks().forEach((t) => (t.enabled = sending()))

// A hotkey pressed anywhere, even with the app in the background. They only act during a call.
export function onHotkey(action: string, down: boolean) {
  if (action === 'ptt') {
    // A tick when the microphone opens and closes, only in a call and only when it changes (keys repeat while held).
    if (conv && down !== talking && !muted && !deaf()) sound(down ? 'talk' : 'untalk')
    talking = down
    applyMic()
    return notify()
  }
  if (!down || !conv) return
  if (action === 'mute') toggleMute()
  if (action === 'deafen') toggleDeafen()
}

const sendVoice = (k: Key | null) => sendInCall(k, { k: 'voice', muted, deafened })

// Unmuting while deafened also undeafens, since you cannot talk without hearing the reply.
export function toggleMute() {
  if (deafened) deafened = muted = false
  else muted = !muted
  sound(muted ? 'mute' : 'unmute')
  applyDeafen()
  applyMic()
  sendVoice(null)
  notify()
}

export function toggleDeafen() {
  deafened = !deafened
  sound(deafened ? 'deafen' : 'undeafen')
  applyDeafen()
  applyMic()
  sendVoice(null)
  notify()
}

async function handle(from: Key, c: string, d: any) {
  if (!d || typeof d !== 'object') return
  const set = active.get(c) ?? new Set()
  active.set(c, set)
  if (d.k === 'leave') {
    left(c, from)
    if (c === conv) drop(from)
    return
  }
  // Every join, offer and answer names its session; only a join from a new one means the copy we hold is gone
  // (a new offer replaces the connection by itself)
  const s = ['join', 'offer', 'answer'].includes(d.k) ? sessionOf(d.s) : undefined
  if (d.k === 'join' && peers.has(from) && restarted(sessions.get(from), s)) log(`${who(from)} restarted: dropping the old connection`), drop(from)
  if (s) sessions.set(from, s)
  // A call starting that we are not in: if it ends before we join, it was missed. Not one coming back from a blip,
  // nor any later signal of a call we already joined and left.
  const resumed = blips.has(c)
  clearTimeout(blips.get(c))
  blips.delete(c)
  if (c !== conv && !set.size && !resumed && !serverOf(c)) unjoined.add(c)
  // At most one a minute per conversation, so leaving and joining over and over cannot flood the notifications;
  // none for voice channels, where people come and go all day
  const ignored = isDm(c) && !!state.settings.ignored?.includes(from) // their DM calls ring silently: no sound, no bar
  if (!set.size && !conv && !serverOf(c) && !mutedNow(state.settings, c) && !ignored && (announced.get(c) ?? 0) < Date.now() - 60000) {
    announced.set(c, Date.now())
    new Notification('Eleusinia', { body: `${state.profiles[from]?.name || 'Someone'} started a call` })
  }
  const fresh = !set.has(from)
  set.add(from)
  if (!shownAny) (shownAny = true), log(`first person shown in a call ${Date.now() - openedAt} ms after the window opened`)
  if (fresh && c === conv) {
    callingSince = null // they answered
    if (!deaf()) sound(d.k === 'join' && d.m ? 'moved' : 'join')
  }
  if (fresh && c !== conv && isDm(c) && !ringing.has(c) && !ignored) ringing.set(c, Date.now()), notify()
  loops()
  if (c !== conv) return
  // In our call but never linked with us (a big group, known from their presence note): our join, addressed to them,
  // makes the node link up, and they answer over that link
  if (state.present.includes(from) && !state.online.includes(from)) return void send(c, from, JOIN)
  // Everyone updates to the latest version by themselves, so the call version is only noted, never a reason to wait
  if ((d.k === 'join' || d.k === 'offer') && state.versions?.[from] && !compatible(from)) log(`${who(from)} is on call version ${callVersionOf(from)}, we are on ${CALL_VERSION}`)

  if (d.k === 'join') {
    // A duplicate while our connection works or is being set up; otherwise they lost us and we start over.
    const p = peers.get(from)
    if (p && ['new', 'connecting', 'connected'].includes(p.pc.connectionState)) return
    if (!offers(state.me, from)) return void send(c, from, JOIN)
    await offer(from)
  } else if (d.k === 'offer') {
    // An ICE restart reuses the connection; any other offer starts a new one.
    const p = d.restart && peers.get(from)
    const reused = !!p && p.pc.signalingState !== 'closed'
    const pc: RTCPeerConnection = reused ? p.pc : connect(from)
    await describe(from, pc, d.sdp)
    // A new connection: take up the slots the offer brought, so we can send our screen, camera and sound on them too.
    if (!reused) {
      const s = slotsOf(pc)
      for (const t of [s.screen, s.camera, s.sound]) if (t) t.direction = 'sendrecv'
      await useSlots(from)
    }
    await local(pc, await pc.createAnswer())
    send(c, from, { k: 'answer', sdp: pc.localDescription!.toJSON(), id: d.id, s: JOIN.s })
  } else if (d.k === 'answer') {
    const p = peers.get(from)
    if (!p || (d.id !== undefined && d.id !== p.offer)) return
    await describe(from, p.pc, d.sdp)
  } else if (d.k === 'ice') {
    await peers.get(from)?.candidates.add(d.c)
  } else if (d.k === 'share') {
    // From another app, so every field is checked and capped.
    const n = (v: unknown, max: number) => Math.max(0, Math.min(max, Math.round(Number(v)) || 0))
    if (!!d.on !== shares.has(from)) log(`${who(from)} ${d.on ? 'started' : 'stopped'} sharing their screen`)
    if (d.on && !shares.has(from) && !deaf()) sound('stream')
    if (!d.on && watched === from) watched = null
    // via: only our own entry is read, and only a key in the call counts
    const through = d.on && d.via && typeof d.via === 'object' && isKey(d.via[state.me]) && (d.via[state.me] === state.me || peers.has(d.via[state.me]) || isServer(d.via[state.me])) ? (d.via[state.me] as Key) : undefined
    if (through && isServer(through)) window.api.call('fwdLink', through).catch(() => {}) // its offer comes over that link
    if (d.on) shares.set(from, { name: String(d.name ?? '').slice(0, 100), width: n(d.width, 8192), height: n(d.height, 8192), fps: n(d.fps, 480), starved: !!d.starved, sound: !!d.sound, preview: shares.get(from)?.preview, via: through })
    else (shares.delete(from), shown.delete(`screen:${from}`))
    noteSpare(from, d.spare)
    if (inbound.get(from)?.via !== through) closeIn(from, !!d.on)
    const e = early.get(from)
    if (e && e.f === through && !inbound.has(from) && Date.now() - e.at < 10000) await takeOffer(e.f, from, e.sdp)
  } else if (d.k === 'preview') {
    const s = shares.get(from)
    const image = cleanPreview(d.image)
    if (s && image) s.preview = image
  } else if (d.k === 'camera') {
    const n = (v: unknown, max: number) => Math.max(0, Math.min(max, Math.round(Number(v)) || 0))
    if (d.on) cameras.set(from, { name: String(d.name ?? '').slice(0, 100), width: n(d.width, 8192), height: n(d.height, 8192), fps: n(d.fps, 480), starved: !!d.starved })
    else (cameras.delete(from), shown.delete(`camera:${from}`))
  } else if (d.k === 'skey') {
    // Kept under the sender's own key: the opener takes keys only from the person whose stream it opens
    if (d.slot === 'screen' || d.slot === 'camera') openerFor(from, d.slot).take(from, d)
  } else if (d.k === 'voice') {
    voices.set(from, { muted: !!d.muted, deafened: !!d.deafened })
  } else if (d.k === 'want') {
    if (['off', 'audio', 'thumb', 'full'].includes(d.level)) {
      const id = `${d.slot === 'camera' ? 'camera' : 'screen'}:${from}`
      const heard = d.slot !== 'camera' && viewerCue(wants.get(id), d.level, !!screen)
      if (heard && !deaf()) sound(heard)
      wants.set(id, d.level)
      shareKeys(d.slot === 'camera' ? 'camera' : 'screen')
      if (d.slot !== 'camera') {
        noteSpare(from, d.spare)
        if (isKey(d.via)) viaOk.set(from, d.via)
        else viaOk.delete(from)
        // A forwarder whose machine cannot keep up drops out, and stays out a minute
        const drop = d.strained === 1 && (ups.has(from) || downs.has(from))
        if (drop) benched.set(from, Date.now() + 60000), log(`${who(from)} cannot keep up forwarding; their viewers move`)
        if (screen) replan(drop ? [{ key: from, why: 'starved' }] : [])
      }
      await applyLevel(from)
    }
  }
}

// Stops a direct call ringing without joining it; it can still be joined for as long as it lasts.
export function silence(c: string) {
  ringing.delete(c)
  loops()
  notify()
}

// Someone left a call, by saying so or by going offline.
function left(c: string, k: Key, offline = false) {
  const had = active.get(c)?.delete(k)
  if (had && c === conv && !deaf()) sound('leave')
  if (!active.get(c)?.size) {
    ringing.delete(c)
    // Gone offline rather than left: the call may come back within a minute, and is then the same call
    const ended = () => (blips.delete(c), unjoined.delete(c) && window.api.call('missedCall', c).catch(() => {}))
    if (offline && had) clearTimeout(blips.get(c)), blips.set(c, setTimeout(ended, 60000))
    else if (!blips.has(c)) ended()
  }
  loops()
}

// One at a time, so a candidate never overtakes the offer it belongs to, and a reconnect never
// interleaves with incoming signals.
let queue = Promise.resolve()
function serial(fn: () => Promise<void>) {
  queue = queue.then(fn).catch(console.error).then(notify)
}
export const onSignal = (from: Key, c: string, d: any) => serial(() => handle(from, c, d))

// A server's voice order aimed at us (node.ts `voiceOrder`), only acted on in a call on that server: disconnected,
// we leave; moved, we leave quietly and join the channel we were moved to.
export function onOrder(e: { server: string; kind: 'move' | 'disconnect'; channel?: string; by: Key }) {
  if (!conv?.startsWith(e.server + '.')) return
  const to = e.kind === 'move' && e.channel ? `${e.server}.${e.channel}` : null
  if (to === conv) return
  log(`${e.kind === 'move' ? 'moved to another voice channel' : 'disconnected from the voice channel'} by ${who(e.by)}`)
  if (!to) return leave()
  end(true)
  join(to, true).catch(console.error)
}

// Restarting into an update during a call: the call is remembered, and the new version rejoins it as it starts.
const REJOIN = 'rejoin-after-update'
export function restartForUpdate() {
  try {
    if (conv) localStorage.setItem(REJOIN, JSON.stringify({ conv, at: Date.now() }))
  } catch {}
  return window.api.installUpdate()
}
function rejoinAfterUpdate() {
  let saved: string | null = null
  try {
    saved = localStorage.getItem(REJOIN)
    localStorage.removeItem(REJOIN)
  } catch {}
  const c = rejoinFrom(saved, Date.now())
  if (!c || !membersOf(c).includes(state.me)) return
  log('rejoining the call after the update')
  join(c).catch(() => {})
}

export function onState(next: State) {
  const prev = state
  state = next
  if (!prev) return rejoinAfterUpdate()
  for (const k of prev.online) {
    if (next.online.includes(k)) continue
    const gone = () => {
      for (const c of active.keys()) left(c, k, true)
      drop(k)
    }
    const w = peers.has(k) && watchdogs.get(k)
    if (w) w.away(() => (gone(), notify()))
    else gone()
  }
  // Tell people who just came online that a call is running, unless our call with them never broke.
  for (const k of next.online) {
    if (prev.online.includes(k)) continue
    watchdogs.get(k)?.back()
    if (conv && membersOf(conv).includes(k) && peers.get(k)?.pc.connectionState !== 'connected') send(conv, k, JOIN)
  }

  const [a, b] = [prev.settings, next.settings]
  if (a.audioKbps !== b.audioKbps) for (const p of peers.values()) bitrate(p.pc)
  if (!b.hotkeys?.ptt) talking = false
  applyMic()
  for (const [k, p] of peers) if (p.voice) p.voice.gain.gain.value = voiceGain(k)
  // Disable video: what we showed of them goes off at once (the Stage then leaves them out)
  for (const k of next.settings.noVideo ?? []) if (!prev.settings.noVideo?.includes(k)) (show(k, 'screen', 'off'), show(k, 'camera', 'off'), watched === k && (watched = null))
  for (const k of new Set([...prev.relayed, ...next.relayed])) if (prev.relayed.includes(k) !== next.relayed.includes(k)) applyLevel(k)
  for (const k of new Set([...prev.hostedRelayed, ...next.hostedRelayed])) if (prev.hostedRelayed.includes(k) !== next.hostedRelayed.includes(k)) applyLevel(k)
  applyDeafen()
  if (a.mic !== b.mic || a.out !== b.out || a.micLabel !== b.micLabel || a.outLabel !== b.outLabel) followDevices()
  if (stream && (a.noiseSuppression !== false) !== (b.noiseSuppression !== false)) useMic(micId) // reopened with the other filter
  notify()
}
