import { createHash, randomBytes, randomInt } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CALL_VERSION,
  type Event,
  type FriendStatus,
  type Group,
  type Have,
  type Key,
  type Msg,
  type Nat,
  type Profile,
  type Settings,
  type State,
  type Wire,
  type Change,
  MAX_TEXT,
  cleanProfile,
  dmId,
  KEY_SETTINGS,
  type GifRef,
  isGifRef,
  isGroupId,
  isHandle,
  isKey,
  isKeyList,
  isPicture,
  isUsername,
  normHandle,
  type Version,
  versionOf,
} from '../shared/protocol'
import DHT from 'hyperdht'
import { idSeed, readClaims, signClaim, withClaim, writeClaims } from '../shared/idcard'
import { type FileRef, validFiles } from '../shared/media'
import { cleanLink } from '../shared/links'
import { EDIT_WINDOW, type Shown, fold, foldOne, isChange, isEmoji, signChange } from '../shared/edits'
import { num } from '../shared/clean'
import { type Area, type Pull, type Report, PULL_EVERY, cleanReport, pullFor, pullsIn } from '../shared/reports'
import { EDIT_AHEAD_MS, groupIdOf, heldFrom, mergeGroup, missing, ownerOf, signAdd, signEdit, signLeft, signMsg, profileVersion, signRemoved, validGroup, verifyAdd, verifyMsg, withLink } from '../shared/sync'
import { openRequest, requestSeed, sealRequest } from '../shared/sealed'
import { createImpairment, parseNetSim } from '../shared/netsim'
import { PRESENCE_TTL, createPresence } from './presence'
import { createServers } from './servers'
import type { Forwarder } from './forwarder'
import { type Fwd, cleanFwd, forForwarder } from '../shared/fwdproto'
import type { Layer } from '../shared/vp8layers'
import { type InviteCard, type InviteLink, type JoinReason, askOrder, checkJoinAsk, cleanInviteCard, inviteCard, isJoinAnswer, isJoinAsk, joinTopic, limiter, makeInvite, newInvite, parseInvite, serverTopic } from '../shared/invite'
import { type ServerState, joinProof, verifyJoin } from '../shared/server'
import { createFiles } from './files'
import { type Activity, type Game, type Recent, cleanActivity, dayKey, daysBack, noteRecent, prunePlayed, recentFromPlayed, shareable, sharing as activityOn, weekOf } from '../shared/activity'
import { type RelayLimits, RELAY_LIMITS, createNet } from './network'
import { pickRelays } from '../shared/relaypick'
import { type Hop, nearest, routeFor } from '../shared/relays'
import { createRelay } from './relay'
import { isNewer } from '../shared/updatesig'
import { type Check, type StartupEvent, type StepId, startupEvent } from '../shared/startup'

type Saved = {
  played?: Record<string, Record<string, number>> // our minutes per game per day (YYYY-MM-DD), the last 14 days, for the two weeks we share
  recent?: Recent // the last games we played, newest first (Recently played on the full card)
  unread?: Record<string, number> // per conversation: messages from others and missed calls since it was last read
  lastAt?: Record<string, number> // per conversation: when its newest message arrived here
  modDel?: Record<string, string[]> // per server channel: moderators' deletes (`author:seq`) judged allowed when they arrived
  blocked?: Record<Key, number> // people we blocked, and when: no friend requests, no links, their messages uncounted
  joinedAt?: Record<string, number> // per group: when it reached us; history written before that is not unread
  profileV?: Record<Key, string> // the profile version (profileVersion) we hold of each person, from a greeting or their card
  pulled?: string[] // developers' log pulls already answered (reports.ts pullFor), the newest 20
  profile: Profile
  friends: Record<Key, FriendStatus>
  profiles: Record<Key, Profile>
  groups: Record<string, Group>
  acked: Record<string, number> // per conversation: my highest seq some peer has confirmed holding
  settings: Settings
  declined?: Record<Key, number> // when we declined or removed someone: their announced requests are ignored for a while
  accepted?: Record<Key, number> // requests we accepted that they have not yet confirmed over a link
  // When a friend told us over a link that they removed us. Their old acceptance can stay announced on the DHT for a
  // while; it is not believed in that time (an acceptance over a link always is).
  unfriended?: Record<Key, number>
  requestedAt?: Record<Key, number> // when each waiting request arrived, so a full list drops the oldest
  // Per conversation and peer: the most of each author's messages that peer has ever confirmed holding. What they
  // confirmed is never sent to them again, so someone who steals a key cannot ask friends for the old history.
  confirmed?: Record<string, Record<Key, Have>>
  lastGood?: Record<Key, Hop> // per person, the relay our last relayed link with them went through
}

type Opts = {
  dir: string
  keyPair: { publicKey: Buffer; secretKey: Buffer }
  emit: (e: Event) => void
  dht?: object
  redialMs?: number
  noDirect?: boolean // testing: withhold ICE candidates so calls can only connect through the relay
  links?: (key: Key) => boolean // testing: refuse direct links to some peers, as two strict routers would
  maxRequests?: number // testing: a smaller cap on waiting friend requests
  netsim?: string // testing: a simulated bad line on relayed call packets (ELEUSINIA_TEST_NET, shared/netsim.ts)
  thumbnail?: (avatar: string) => Buffer | null // a JPEG of the picture under 1 KB for search (index.ts, Electron's nativeImage)
  strict?: boolean // testing: direct connections fail for real, as behind a strict router, so only a relay links
  relayLimits?: RelayLimits // testing: smaller caps on what we relay for contacts
  noRelay?: boolean // testing: never relay for others (as a strict copy) while our own links still work
  hostedRelays?: Key[] // the project's relays (shared/relays.ts parseRelays, from index.ts); none unless given
  hostedForwarders?: Key[] // the project's server forwarders (parseForwarders), used last when sharing; none unless given
  inbox?: Key // the developers' inbox, where problem and crash reports go
  // Tester builds: answer a developer's log pull (index.ts files the diagnostics with report); id: the answer's report
  // id, the same for one pull and copy, so a resent answer is stored once
  pullLogs?: (p: Pull, id: string) => void
  version?: string // this app's version, told to everyone we greet
  newerApp?: (version: string) => void // a contact runs a newer version than ours: an update is out (index.ts checks)
  diag?: (area: Area, text: string) => void // diagnostic events, kept in memory by the caller
  forwardTo?: number // how many members a group message is passed on to; testing: 0, so only asking delivers
  groupLinks?: number // how many members of each group we dial ourselves (besides friends and people in our call)
  // Conversations kept in memory: as many recently used ones as fit in this many messages (the one in use always
  // stays), so a server's busy channels are not read back from disk for every catch-up page. Testing: a few.
  keepMsgs?: number
  startupMs?: number // how long the startup checks wait before giving up (testing: shorter)
  appMemory?: () => number // the app's memory in MB, logged once startup has tidied up (index.ts: every process)
  forwarder?: Forwarder // passes call mates' streams on (main/forwarder.ts, from index.ts); without one we never forward
  testUploadKbps?: number // testing, local test DHT only (index.ts): what probe reports, so a smoke run forces forwarding
  testPlayed?: Record<string, Record<string, number>> // testing, local test DHT only: minutes per game per days ago, as if played
}

// Conversations whose messages stay in memory; the open one and a couple being synced.
const CATCHUP_PAGE = 200 // messages sent per catch-up round
// A new member of a group syncs only each author's newest this many; older ones come a page at a time on request
const SHALLOW = 100
const CATCHUP_BACKLOG = 1 << 20 // no new round while this much is still unsent on the link
// shortcut: one bucket per author and conversation, 20 a second after a burst of 400; servers want per-channel
// slow mode on top, set by their roles
const FLOOD = { burst: 400, perSecond: 20 }

// Everything except the window: friends, groups, message logs and their sync. No Electron imports, so tests can run it.
export function createNode({ dir, keyPair, emit, dht, redialMs = 15000, noDirect = false, inbox, pullLogs, diag = () => {}, version = '0.0.0', newerApp, links, strict, relayLimits, noRelay = false, hostedRelays = [], hostedForwarders = [], maxRequests = 200, netsim, thumbnail, forwardTo = 3, groupLinks = 8, keepMsgs = 50000, startupMs = 20000, appMemory = () => process.memoryUsage().rss / 2 ** 20, forwarder, testUploadKbps, testPlayed }: Opts) {
  const me: Key = keyPair.publicKey.toString('hex')
  const file = join(dir, 'state.json')
  mkdirSync(join(dir, 'msgs'), { recursive: true })
  // Pictures (ours, everyone's and the groups') are kept apart in pictures/<id>, named by their hash, and state.json
  // holds only `pic:<id>`: at 200 members they would be several MB, rewritten with every change. The window gets them
  // as eleusinia-pic://<id> (index.ts) for the same reason, instead of inside every state push.
  const pics = join(dir, 'pictures')
  mkdirSync(pics, { recursive: true })
  const picIds = new Map<string, string>() // data URL -> id, so each picture is hashed once
  const kept = new Set<string>() // ids state.json points to, read at start; others are deleted then
  function picId(data: string) {
    let id = picIds.get(data)
    if (id) return id
    id = createHash('sha256').update(data).digest('hex').slice(0, 32)
    if (!existsSync(join(pics, id))) writeFileSync(join(pics, id), data)
    picIds.set(data, id)
    return id
  }
  const toRef = (v: unknown) => (typeof v === 'string' && v.startsWith('data:') ? 'pic:' + picId(v) : v)
  function fromRef(v: unknown) {
    if (typeof v !== 'string' || !/^pic:[0-9a-f]{32}$/.test(v)) return v
    kept.add(v.slice(4))
    return existsSync(join(pics, v.slice(4))) ? readFileSync(join(pics, v.slice(4)), 'utf8') : ''
  }
  const picUrl = (p: Profile): Profile => ({
    ...p,
    ...(p.avatar && { avatar: 'eleusinia-pic://' + picId(p.avatar) }),
    ...(p.banner && 'pic' in p.banner && { banner: { pic: 'eleusinia-pic://' + picId(p.banner.pic) } }),
  })
  const s: Saved = {
    profile: { handle: '', name: '', about: '', avatar: '' },
    friends: {},
    profiles: {},
    groups: {},
    acked: {},
    settings: { audioKbps: 32, mic: '', out: '' },
    ...(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8'), (k, v) => (k === 'avatar' || k === 'pic' ? fromRef(v) : v)) : {}),
  }
  const save = () => {
    writeFileSync(file + '.tmp', JSON.stringify(s, function (k, v) { return this === s && k === 'confirmed' ? undefined : k === 'avatar' || k === 'pic' ? toRef(v) : v }))
    renameSync(file + '.tmp', file) // atomic, so a crash mid-write cannot corrupt the state
  }
  // Groups from before owners: their owner is found once, from the copy on this computer, and kept from then on, so a
  // member's later made-up copies cannot change who it is.
  for (const g of Object.values(s.groups)) if (!g.owner) g.owner = ownerOf(g) ?? undefined
  // Pictures nothing points to any more (changed or forgotten), unless state.json is from before pictures were apart
  if (kept.size) for (const f of readdirSync(pics)) if (!kept.has(f)) rmSync(join(pics, f), { force: true })
  if (!s.lastAt) {
    s.lastAt = {}
    for (const f of existsSync(join(dir, 'msgs')) ? readdirSync(join(dir, 'msgs')) : [])
      if (f.endsWith('.jsonl')) s.lastAt[f.slice(0, -6)] = statSync(join(dir, 'msgs', f)).mtimeMs
  }
  // What each member confirmed holding (`confirmed`) is kept apart in confirmed/<conv>.jsonl: it grows to members ×
  // authors (about 600 KB for a full group) and changes with every receipt, so inside state.json it would rewrite
  // all of that every 2 s. A receipt appends only the authors it raised; each file is compacted at start.
  const confDir = join(dir, 'confirmed')
  mkdirSync(confDir, { recursive: true })
  const confFile = (conv: string) => join(confDir, conv + '.jsonl')
  const writeConfirmed = (conv: string) => {
    const peers = s.confirmed?.[conv] ?? {}
    writeFileSync(confFile(conv) + '.tmp', Object.entries(peers).map(([k, h]) => JSON.stringify({ k, h }) + '\n').join(''))
    renameSync(confFile(conv) + '.tmp', confFile(conv))
  }
  for (const f of readdirSync(confDir)) {
    if (!f.endsWith('.jsonl')) continue
    const peers = ((s.confirmed ??= {})[f.slice(0, -6)] ??= {})
    for (const line of readFileSync(join(confDir, f), 'utf8').split('\n')) {
      try {
        const { k, h } = JSON.parse(line)
        for (const [a, n] of Object.entries(h as Have)) (peers[k] ??= {})[a] = Math.max(peers[k]?.[a] ?? 0, n)
      } catch {} // blank or torn last line
    }
  }
  for (const conv of Object.keys(s.confirmed ?? {})) writeConfirmed(conv) // also moves an older state.json's copy out

  // Groups we are in. Groups we left stay stored, so the notice of leaving keeps reaching their members.
  const ours = () => Object.values(s.groups).filter((g) => g.members.includes(me))
  // Everyone in a group with us, as one set: asked for every link, message and state push, which scanning each
  // group's members would make cost groups × members. Rebuilt when any group's member list changes (a merge always
  // makes a new list; nothing changes one in place).
  let matesOf: unknown[] = []
  let mates = new Set<Key>()
  function inGroupWith(key: Key) {
    const gs = Object.values(s.groups)
    if (gs.length !== matesOf.length || gs.some((g, i) => g.members !== matesOf[i])) {
      matesOf = gs.map((g) => g.members)
      mates = new Set(gs.filter((g) => g.members.includes(me)).flatMap((g) => g.members))
    }
    return mates.has(key)
  }
  const known = (key: Key) => s.friends[key] === 'friend' || inGroupWith(key) || servers.knows(key)
  const wants = (key: Key) => known(key) || s.friends[key] === 'outgoing'

  // Members of a conversation; empty means it is not a conversation we take part in.
  function members(conv: unknown): Key[] {
    if (typeof conv !== 'string') return []
    if (Object.hasOwn(s.groups, conv)) return s.groups[conv].members.includes(me) ? s.groups[conv].members : []
    const channel = servers.channelMembers(conv)
    if (channel) return channel
    const [a, b] = conv.split('_')
    const other = a === me ? b : a
    return isKey(other) && conv === dmId(me, other) && s.friends[other] === 'friend' ? [me, other] : []
  }
  // Who takes part in a conversation's call: a server channel's are those who may connect to that voice channel
  const callers = (conv: unknown): Key[] => servers.callMembers(conv) ?? members(conv)

  // Activity (shared/activity.ts): ours as found by main/activity.ts, and each linked contact's as they last sent it.
  // Memory only. Ours goes to friends and group members, minus anyone hidden, at most every 2 s, only when it changed.
  let mine: Game | null = null
  const theirs = new Map<Key, Activity>()
  const sentActivity = new Map<Key, string>()
  if (testPlayed) for (const [d, games] of Object.entries(testPlayed)) (s.played ??= {})[dayKey(daysBack(Date.now(), +d))] = games
  if (!s.recent && s.played) s.recent = recentFromPlayed(s.played) // a data folder from before the record
  const ourActivity = () => shareable({ now: Date.now(), ...(mine && { game: mine }), week: weekOf(s.played ?? {}), recent: s.recent ?? [] }, s.settings.activity)
  // Each minute of a game counts toward today, unless activity is off; days older than two weeks are dropped
  const playClock = setInterval(() => {
    if (!mine || !activityOn(s.settings.activity)) return
    const day = dayKey(Date.now())
    const played = prunePlayed((s.played ??= {}))
    played[day] = { ...played[day], [mine.name]: Math.min(1440, (played[day]?.[mine.name] ?? 0) + 1) }
    s.recent = noteRecent(s.recent, mine)
    saveSoon()
    shareActivity()
  }, 60000)
  function sendActivity(key: Key) {
    if (!known(key) || !net.linked(key)) return
    const a = s.settings.activity?.hidden?.includes(key) ? { now: Date.now() } : ourActivity()
    const body = JSON.stringify([a.game ?? null, a.week ?? null, a.recent ?? null])
    if (sentActivity.get(key) === body) return
    sentActivity.set(key, body)
    net.send(key, { t: 'activity', a })
  }
  let sharing: ReturnType<typeof setTimeout> | null = null
  const shareActivity = () => (sharing ??= setTimeout(() => ((sharing = null), net.keys().forEach(sendActivity)), 2000))
  // A burst of updates (several friends starting games) is one state push to the window.
  let pushing: ReturnType<typeof setTimeout> | null = null
  const pushSoon = () => (pushing ??= setTimeout(() => ((pushing = null), push()), 100))

  const state = (): State => ({
    me,
    profile: s.profile,
    friends: s.friends,
    profiles: Object.fromEntries(Object.entries(s.profiles).map(([k, p]) => [k, picUrl(p)])),
    online: net.keys().filter(known),
    groups: Object.fromEntries(ours().map((g) => [g.id, g])),
    settings: s.settings,
    reports: outgoing().length,
    versions: Object.fromEntries([...versions].filter(([k]) => known(k))),
    relayed: net.keys().filter((k) => known(k) && relayedVia.get(k)?.kind === 'friend'),
    hostedRelayed: net.keys().filter((k) => known(k) && relayedVia.get(k)?.kind === 'hosted'),
    activity: { ...Object.fromEntries([...theirs].filter(([k]) => known(k) && net.linked(k))), [me]: ourActivity() },
    chats: Object.fromEntries(Object.entries(s.lastAt ?? {}).filter(([c]) => members(c).length).map(([c, at]) => [c, { unread: s.unread?.[c] ?? 0, at }])),
    blocked: Object.keys(s.blocked ?? {}),
    present: presence.online().filter(known),
    // Both a direct dial and a round of relay asks failed, and nothing is being tried right now; tried again later
    unreachable: [...fails.keys()].filter((k) => directFailed.has(k) && !attempting.has(k) && !net.linked(k) && known(k)),
    servers: servers.summary(),
    canForward: net.keys().filter((k) => known(k) && canFwd.has(k)),
    strict: [...natOf].filter(([k, n]) => n === 'strict' && known(k)).map(([k]) => k),
    fwdServers: fwdRtts,
    forwarding: Object.fromEntries([...carried].map(([k, c]) => [k, [...c.viewers.keys()].filter((v) => v !== me).length])),
  })
  const push = () => emit({ type: 'state', state: state() })
  // For frequent small changes (receipts in a busy group): written within 2 s rather than once per message.
  let saving: ReturnType<typeof setTimeout> | null = null
  const saveSoon = () => (saving ??= setTimeout(() => ((saving = null), save()), 2000))
  // The whole state is rewritten, so many changes at once (contacts coming online at start) share one write.
  const changed = () => {
    saveSoon()
    pushSoon()
  }

  // Message logs live on disk. Only the few most recently used conversations stay in memory, so long histories
  // cost nothing while unused; what each author has sent so far (`have`) is tiny and always kept.
  const logs = new Map<string, Msg[]>() // least recently used first
  // The log as shown (edits applied, deleted ones left out) in time order, for history; dropped when a message is added.
  // The fold runs over the whole in-memory log, so a change applies to a target older than the page shown.
  const sorted = new Map<string, Shown[]>()
  const haves = new Map<string, Have>()
  const logFile = (conv: string) => join(dir, 'msgs', conv + '.jsonl')
  // Callers must pass a conv that members() accepted: it becomes a file name.
  function msgsOf(conv: string) {
    let msgs = logs.get(conv)
    if (msgs) logs.delete(conv)
    else {
      msgs = []
      const have: Have = {}
      const tail: Have = {}
      if (existsSync(logFile(conv))) {
        const text = readFileSync(logFile(conv), 'utf8')
        // A write cut short (power lost) leaves a torn last line: end it, or the next message would be glued to it and lost
        if (text && !text.endsWith('\n')) appendFileSync(logFile(conv), '\n')
        for (const line of text.split('\n')) {
          try {
            const m: Msg | { skip: Have } | { tail: Have } = JSON.parse(line)
            if ('skip' in m) for (const [a, n] of Object.entries(m.skip)) have[a] = Math.max(have[a] ?? 0, n)
            else if ('tail' in m) for (const [a, n] of Object.entries(m.tail)) (have[a] = Math.max(have[a] ?? 0, n)), (tail[a] = n)
            else msgs.push(m), (have[m.author] = Math.max(have[m.author] ?? 0, m.seq)) // older ones come later in the file
          } catch {} // blank or torn last line
        }
      }
      haves.set(conv, have)
      for (const a of Object.keys(tail)) if (!tail[a]) delete tail[a]
      tails.set(conv, tail)
    }
    logs.set(conv, msgs)
    let total = 0
    for (const l of logs.values()) total += l.length
    for (const [old, l] of logs) {
      if (total <= keepMsgs || old === conv) break
      logs.delete(old)
      sorted.delete(old)
      total -= l.length
    }
    return msgs
  }
  const haveOf = (conv: string) => haves.get(conv) ?? (msgsOf(conv), haves.get(conv)!)
  // Per author, the newest message never fetched because we joined after it (`{ tail }` lines): everything at or below
  // it is older history, fetched only on request (`older`), newest first, each step lowering it by one.
  const tails = new Map<string, Have>()
  const tailOf = (conv: string) => tails.get(conv) ?? (msgsOf(conv), tails.get(conv)!)
  function setTail(conv: string, a: Key, n: number) {
    const t = tailOf(conv)
    if (n > 0) t[a] = n
    else delete t[a]
    appendFileSync(logFile(conv), JSON.stringify({ tail: { [a]: n } }) + '\n')
  }
  // Only a group that reached us after this came in (joinedAt) takes a shallow start: a member of an older group, or
  // a friend's DM, still gets everything, as before.
  const shallow = (conv: string) => Object.hasOwn(s.groups, conv) && !!s.joinedAt?.[conv]
  function forget(conv: string) {
    logs.delete(conv)
    tails.delete(conv)
    sorted.delete(conv)
    haves.delete(conv)
    delete s.confirmed?.[conv]
    rmSync(confFile(conv), { force: true })
  }
  // History written before a group reached us, or before we joined a server, is not unread
  const since = (conv: string) => s.joinedAt?.[conv] ?? ((servers.isChannel(conv) && servers.state(conv.split('.')[0])?.members[me]?.joinedAt) || 0)
  // Who besides the author may delete a message: in a server channel a moderator (servers.ts mayModerate), else nobody
  // A moderator's delete counts if it was allowed when it arrived (append), so a later demotion cannot bring the message back
  const mayDel = (conv: string) => (servers.isChannel(conv) ? (d: Msg) => !!s.modDel?.[conv]?.includes(`${d.author}:${d.seq}`) : undefined)
  const shownOf = (conv: string, a: Key, n: number) => foldOne(msgsOf(conv), a, n, mayDel(conv))
  function append(m: Msg, old = false) {
    // An edit, delete or reaction is not news: it moves nothing up the rail and counts as nothing unread
    const change = isChange(m)
    if (change && m.x!.k === 'del' && m.x!.a !== m.author && servers.mayModerate(m.conv, m.author, m.x!.a))
      s.modDel = { ...s.modDel, [m.conv]: [...(s.modDel?.[m.conv] ?? []), `${m.author}:${m.seq}`] }
    if (!old && !change) s.lastAt = { ...s.lastAt, [m.conv]: Date.now() }
    if (!change && m.author !== me && !s.blocked?.[m.author] && m.ts > since(m.conv)) s.unread = { ...s.unread, [m.conv]: (s.unread?.[m.conv] ?? 0) + 1 }
    saveSoon()
    pushSoon()
    haveOf(m.conv)[m.author] = Math.max(haveOf(m.conv)[m.author] ?? 0, m.seq)
    logs.get(m.conv)?.push(m)
    sorted.delete(m.conv)
    appendFileSync(logFile(m.conv), JSON.stringify(m) + '\n')
    if (!change) {
      // Shown as folded: its edit or reactions may have come first, and one whose delete came first (a moderator's, or
      // history paged in later) is neither shown nor makes its files servable
      const shown = shownOf(m.conv, m.author, m.seq)
      if (shown?.deleted) return
      emit({ type: 'msg', m: shown ?? m })
      if (m.files) files.note(m)
      return
    }
    const { a, n } = m.x!
    const t = shownOf(m.conv, a, n)
    emit({ type: 'changed', conv: m.conv, a, n, m: t && !t.deleted ? t : null })
    if (m.x!.k !== 'del' || !t?.deleted) return
    // Its files stop being served here, unless another message still shown in this conversation carries them too
    const base = msgsOf(m.conv).find((x) => x.author === a && x.seq === n && !isChange(x))
    if (!base?.files) return
    const used = new Set(fold(msgsOf(m.conv), mayDel(m.conv)).flatMap((x) => (x.deleted ? [] : (x.files ?? []).map((f) => f.h))))
    files.forgetIn(m.conv, base.files.map((f) => f.h).filter((h) => !used.has(h)))
  }

  // Numbers, signs, logs and sends one message of ours (send and the changes); works with nobody online. x: a change
  // to an earlier message, signed apart (shared/edits.ts).
  function post(conv: string, text: string, refs?: FileRef[], link?: unknown, x?: Change) {
    // A friend confirmed more of ours than the log holds: it was lost. Carry on after those, or the next message
    // would take a number they already have and be dropped.
    const have = haveOf(conv)
    if ((have[me] ?? 0) < (s.acked[conv] ?? 0)) {
      have[me] = s.acked[conv]
      appendFileSync(logFile(conv), JSON.stringify({ skip: { [me]: have[me] } }) + '\n')
    }
    const base = { conv, author: me, seq: (have[me] ?? 0) + 1, ts: Date.now(), text }
    const signed = signMsg(refs ? { ...base, files: refs } : base, keyPair.secretKey)
    const preview = link === undefined ? null : cleanLink(link, text)
    const linked = preview ? withLink(signed, preview, keyPair.secretKey) : signed
    const m = x ? signChange(linked, x, keyPair.secretKey) : linked
    append(m)
    for (const k of members(conv)) if (k !== me) net.send(k, { t: 'msg', m }), used.set(k, Date.now()), need(k)
  }

  // Reports for the developers wait here, on disk, until their inbox confirms it holds them.
  const outbox = join(dir, 'outbox')
  const outgoing = () => (existsSync(outbox) ? readdirSync(outbox).filter((f) => f.endsWith('.json')) : [])
  function deliver() {
    if (!inbox || !outgoing().length) return
    if (!net.linked(inbox)) return due(inbox) && net.dial(inbox)
    for (const f of outgoing()) {
      try {
        net.send(inbox, { t: 'report', r: JSON.parse(readFileSync(join(outbox, f), 'utf8')) })
      } catch {} // a torn file: dropped below once the inbox has the rest
    }
  }

  const versions = new Map<Key, Version>()
  const hi = (key: Key) =>
    net.send(key, {
      t: 'hello',
      ...s.profile,
      friend: s.friends[key] === 'friend' || s.friends[key] === 'outgoing',
      app: version,
      call: CALL_VERSION,
      via: true,
      pieces: true,
      nat: ourNat(),
      ...(relayKey && { relay: relayKey }),
      ...(forwarder && { fwd: 1 as const }),
    })
  const sendHave = (key: Key, conv: string, re?: boolean) =>
    net.send(key, { t: 'have', conv, have: haveOf(conv), re, ...(shallow(conv) && { tail: true }) })
  // Group receipts also go, at most every 5 s per group, to a few random linked members (whoever passed a message on
  // got one already), so over a few rounds each of them knows what we hold and never sends it to our key again (see
  // `confirmed`), and one that missed a message asks for it. To every member, a big group would send members² a round.
  const receipts = new Set<string>()
  const askedFor = new Map<string, number>()
  const flood = new Map<string, { left: number; at: number }>()
  const askedOlder = new Map<Key, number>()
  const floodRetry = new Map<string, ReturnType<typeof setTimeout>>()
  const sentUpTo = new Map<string, { have: Have; at: number }>() // per link and conversation: what catch-up just sent
  // Startup (the splash): per link and conversation greeted, their first have, until we hold what it showed
  const catching = new Map<string, Have | null>()
  let starting = true
  let newMsgs = 0 // new messages from others while starting
  let mateHeard = false // a group or server mate greeted us, their presence snapshot first
  let cardsOut = 0 // card fetches in flight (unlinked members' names and profiles)
  const countedCard = (k: Key) => (cardsOut++, fetchCard(k).finally(() => cardsOut--))
  const few = (ks: Key[], n = forwardTo) => ks.sort(() => Math.random() - 0.5).slice(0, n)
  const sendReceipts = () => {
    for (const conv of receipts) for (const k of few(members(conv).filter((k) => k !== me && net.linked(k)), 3)) sendHave(k, conv, true)
    receipts.clear()
  }
  const receiptTimer = setInterval(sendReceipts, 5000)

  function greet(key: Key) {
    const shared = Object.values(s.groups).filter((g) => g.members.includes(key))
    // Group docs go first: they are how a member who is not our friend learns who we are.
    for (const g of shared) net.send(key, { t: 'group', g })
    // Then who is online and in which call, so a freshly started copy shows them from its first link on
    if (shared.length || servers.shares(key)) for (const p of presence.snapshot(key)) net.send(key, { t: 'presence', p })
    hi(key)
    // Only where both of us are members: a group we left is still held (its doc carries our leave), but asking there
    // gets no answer, and at startup would be waited on for nothing
    const ask = (conv: string) => members(conv).includes(key) && (starting && catching.set(key + conv, null), sendHave(key, conv))
    if (s.friends[key] === 'friend') ask(dmId(me, key))
    for (const g of shared) ask(g.id)
    servers.greet(key, starting)
    for (const conv of servers.channelsWith(key)) ask(conv)
    sendActivity(key)
  }
  function reach(key: Key) {
    if (!net.linked(key)) return need(key), direct(key)
    greet(key)
  }
  const spread = (g: Group) => g.members.forEach((m) => m !== me && reach(m))

  // At most 200 waiting requests. New identities cost nothing, so a full list drops its oldest rather than refusing new
  // ones: a flood of made-up requests can never block real ones for good, and Decline all clears it.
  const declinedRecently = (k: Key) => !!s.blocked?.[k] || (s.declined?.[k] ?? 0) > Date.now() - 30 * 864e5
  function takeRequest(k: Key) {
    const waiting = Object.keys(s.friends).filter((f) => s.friends[f] === 'incoming')
    if (waiting.length >= maxRequests) {
      const oldest = waiting.reduce((a, b) => ((s.requestedAt?.[a] ?? 0) <= (s.requestedAt?.[b] ?? 0) ? a : b))
      delete s.friends[oldest]
      delete s.requestedAt?.[oldest]
      if (!known(oldest)) delete s.profiles[oldest]
    }
    s.friends[k] = 'incoming'
    s.requestedAt = { ...s.requestedAt, [k]: Date.now() }
  }

  function onMsg(key: Key, w: Wire) {
    if (key === inbox && w.t === 'reportAck') {
      if (typeof w.id !== 'string' || !/^[0-9a-f]{16}$/.test(w.id) || !existsSync(join(outbox, w.id + '.json'))) return
      rmSync(join(outbox, w.id + '.json'), { force: true })
      diag('app', 'a report reached the developers')
      if (!outgoing().length && !wants(key)) net.drop(key)
      return push()
    }
    if (w.t === 'hello') {
      if (typeof w.name !== 'string') return
      if (inGroupWith(key) || servers.knows(key)) mateHeard = true // their presence snapshot came just before
      const st = s.friends[key]
      // Older versions do not say; they greeted only friends and people they asked, plus fellow group members.
      const said = typeof w.friend === 'boolean'
      const asks = said ? w.friend : !inGroupWith(key)
      if (asks && st === 'outgoing') {
        s.friends[key] = 'friend' // they accepted, or asked us at the same time
        if (s.unfriended) delete s.unfriended[key]
        greet(key)
      } else if (asks && !st && !declinedRecently(key)) {
        takeRequest(key) // a declined request stays declined, however it arrives
      } else if (said && !asks && st === 'friend') {
        s.friends[key] = 'outgoing' // they removed us: still wanted on our side, but no longer mutual
        s.unfriended = { ...s.unfriended, [key]: Date.now() }
      } else if (said && !asks && st === 'incoming') {
        delete s.friends[key] // they cancelled their request
      }
      if (asks && s.friends[key] === 'friend' && s.accepted?.[key]) delete s.accepted[key] // they know we accepted
      if (!known(key) && !s.friends[key]) return // a stranger who is not asking anything
      versions.set(key, versionOf(w))
      if (isNewer(versionOf(w).app, version)) newerApp?.(versionOf(w).app)
      if (isKey(w.relay)) {
        if (!relayKeys.has(key)) retryAt.clear() // someone new who might relay: waiting peers may try again now
        relayKeys.set(key, w.relay)
      } else relayKeys.delete(key)
      if (w.via === true) reachable.add(key)
      else reachable.delete(key)
      if (w.nat === 'strict' || w.nat === 'ok') natOf.set(key, w.nat)
      if (w.fwd === 1) canFwd.add(key)
      else canFwd.delete(key)
      if (w.pieces === true) canPiece.add(key)
      else canPiece.delete(key)
      // Every link opening greets: only a changed profile is written and sent to the window
      const profile = cleanProfile(w)
      if (s.profileV?.[key] !== profileVersion(profile)) s.profileV = { ...s.profileV, [key]: profileVersion(profile) }
      if (JSON.stringify(profile) === JSON.stringify(s.profiles[key])) return pushSoon()
      s.profiles[key] = profile
      return changed()
    }
    if (w.t === 'group') {
      const g = w.g
      // The sender is a member, or a member who just left (their signed notice is checked by validGroup).
      if (!validGroup(g) || !(g.members.includes(key) || g.left?.[key]) || !(g.members.includes(me) || s.groups[g.id])) return
      // A member we have never met may hand us the group, but only with proof that one of our friends added us.
      const add = g.adds?.[me]
      if (!known(key) && !(add && s.friends[add.by] === 'friend' && verifyAdd(g.id, me, add))) return
      const merged = mergeGroup(s.groups[g.id], g)
      // They are behind (for example, they have not heard that someone left): send them ours.
      if (JSON.stringify(merged) !== JSON.stringify(mergeGroup(undefined, g))) net.send(key, { t: 'group', g: merged })
      if (JSON.stringify(merged) === JSON.stringify(s.groups[g.id])) return
      if (!s.groups[g.id]) s.joinedAt = { ...s.joinedAt, [g.id]: Date.now() }
      if (merged.members.includes(me) && merged.members.some((k) => !s.groups[g.id]?.members.includes(k))) presence.announceSoon()
      s.groups[g.id] = merged
      changed()
      // Passed on to a few linked members, like messages: each member passing it to all would be members² copies.
      // Anyone it misses gets it when they next link with someone (greet), or back from a member who is ahead.
      for (const k of few(merged.members.filter((k) => k !== me && k !== key && net.linked(k)), 3)) net.send(k, { t: 'group', g: merged })
      return
    }
    // Join asks come from strangers (let in by lookJoiner) and answers from members we asked, so before the gate
    if (w.t === 'joinAsk') return answerJoin(key, w)
    if (w.t === 'joinOk' || w.t === 'joinNo') return joinAnswered(key, w)
    if (w.t === 'fwd') return onFwd(key, w) // also from a server forwarder, a stranger: onFwd checks who
    if (!known(key)) return
    if (w.t === 'poke') return takePoke(key, w)
    if (w.t === 'inviteInfo') return answerCard(key, w)
    if (w.t === 'inviteCard') return takeCard(key, w)
    if (w.t === 'activity') {
      const a = cleanActivity(w.a)
      if (a?.game) theirs.set(key, a)
      else theirs.delete(key)
      return pushSoon()
    }

    if (w.t === 'sops' || w.t === 'sop') return servers.receive(key, w)
    if (w.t === 'get') return files.onGet(key, w.h, w.off)
    if (w.t === 'part') return files.onPart(key, w.h, w.off, w.d)
    if (w.t === 'nope') return files.onNope(key, w.h)
    if (w.t === 'have') {
      if (!members(w.conv).includes(key) || !w.have || typeof w.have !== 'object') return
      const have = haveOf(w.conv)
      if (catching.has(key + w.conv)) catching.set(key + w.conv, w.have)
      const was = s.confirmed?.[w.conv]?.[key] ?? {}
      const now: Have = { ...was }
      for (const a of Object.keys(have)) now[a] = Math.max(was[a] ?? 0, Math.min(Number(w.have[a]) || 0, have[a]))
      const raised = Object.keys(now).filter((a) => now[a] !== was[a])
      if (raised.length) {
        ;((s.confirmed ??= {})[w.conv] ??= {})[key] = now
        appendFileSync(confFile(w.conv), JSON.stringify({ k: key, h: Object.fromEntries(raised.map((a) => [a, now[a]])) }) + '\n')
      }
      // Asking again for what it had confirmed: lost data or someone else with that key. Either way it is not sent
      // again; it is told where to carry on from, so new messages still reach it.
      if (Object.keys(was).some((a) => (Number(w.have[a]) || 0) < was[a])) {
        diag('network', `…${key.slice(-6)} asked again for messages it had confirmed; not sent again`)
        net.send(key, { t: 'have', conv: w.conv, have, re: true, held: was })
      }
      // We are told we confirmed holding more than we have (our messages were lost): carry on after them. Logged as a
      // skip line, so the gap stays known after a restart.
      const held = heldFrom(w.held, key, me, w.have, have, s.acked[w.conv] ?? 0)
      if (held.length) {
        const skip = Object.fromEntries(held)
        for (const [a, n] of held) have[a] = n
        appendFileSync(logFile(w.conv), JSON.stringify({ skip }) + '\n')
        diag('network', `…${key.slice(-6)} says we already had ${held.length === 1 ? 'some messages' : 'messages'} we no longer hold; carrying on after them`)
        sendHave(key, w.conv, true)
      }
      // Read the log only when they lack something; a receipt for what they already hold costs nothing. What this link
      // already carried is not sent again: receipts come per message, so a long catch-up would resend its tail each time.
      // A page at a time (CATCHUP_PAGE), the next when their receipts show this one arrived, and none while the link
      // still has a lot unsent: a new member of a busy group would otherwise be sent its whole history in one burst.
      // What was sent holds back only receipts, for 10 s: when they ask (a page they turned away, FLOOD), they get it.
      const sent = sentUpTo.get(key + w.conv)
      const from: Have = { ...now }
      if (sent && w.re && sent.at > Date.now() - 10000) for (const [a, n] of Object.entries(sent.have)) from[a] = Math.max(from[a] ?? 0, n)
      // A new member holding nothing of an author starts at that author's newest SHALLOW; the first one says so (start)
      const starts = new Set<string>()
      if (w.tail === true) for (const [a, n] of Object.entries(have)) if (!(Number(w.have[a]) > 0) && !(from[a] > 0) && n > SHALLOW) (from[a] = n - SHALLOW), starts.add(a)
      if (net.backlog(key) < CATCHUP_BACKLOG && Object.entries(have).some(([a, n]) => n > (from[a] ?? 0))) {
        const upTo = { ...from }
        for (const m of missing(msgsOf(w.conv), from).slice(0, CATCHUP_PAGE))
          net.send(key, { t: 'msg', m, ...(starts.has(m.author) && m.seq === from[m.author] + 1 && { start: true }) }), (upTo[m.author] = Math.max(upTo[m.author] ?? 0, m.seq))
        sentUpTo.set(key + w.conv, { have: upTo, at: Date.now() })
      }
      if (!w.re) sendHave(key, w.conv, true)
      // Their receipt shows messages we lack (passing on missed us): ask, and they send them. At most every 5 s per
      // peer, since what they hold back from us (see `confirmed`) would otherwise be asked for over and over.
      else if (Object.keys(w.have).some((a) => members(w.conv).includes(a) && (Number(w.have[a]) || 0) > (have[a] ?? 0)) && (askedFor.get(key + w.conv) ?? 0) < Date.now() - 5000) {
        if (askedFor.size > 1000) askedFor.clear()
        askedFor.set(key + w.conv, Date.now())
        sendHave(key, w.conv)
      }
      const seq = Math.min(Number(w.have[me]) || 0, have[me] ?? 0)
      if (seq > (s.acked[w.conv] ?? 0)) {
        s.acked[w.conv] = seq
        saveSoon() // every confirmed message: written within 2 s, and flushed when the node stops
        emit({ type: 'acked', conv: w.conv, seq })
      }
    } else if (w.t === 'msg') {
      used.set(key, Date.now())
      const m = w.m
      const ms = members(m?.conv)
      if (!ms.includes(key) || !ms.includes(m.author)) return
      const next = (haveOf(m.conv)[m.author] ?? 0) + 1
      // A channel message from someone who may no longer write there (it may have been written just before they lost
      // the right) is not kept, but stepped over as a skip line: refusing it would leave their later messages waiting
      // behind a gap that never fills.
      // A moderator's delete still counts where they may not write (servers.ts mayModerate)
      if (!servers.maySend(m.conv, m.author) && !(m.x?.k === 'del' && servers.mayModerate(m.conv, m.author, m.x.a))) {
        if (m.seq === next && verifyMsg(m)) appendFileSync(logFile(m.conv), JSON.stringify({ skip: { [m.author]: m.seq } }) + '\n'), (haveOf(m.conv)[m.author] = m.seq), sendHave(key, m.conv, true)
        return
      }
      const t = Number.isSafeInteger(m.seq) ? tailOf(m.conv)[m.author] : undefined
      const old = !!t && m.seq === t // the next older one, asked for with `older`
      if (m.seq < next && !old) return // already have it
      // gap: ask for what we lack, unless it is the start a member sent us on purpose because we are new here and hold
      // nothing of this author. Never for a message that merely overtook earlier ones (gossip, everyone talking at once).
      if (m.seq > next && !(w.start === true && next === 1 && shallow(m.conv) && verifyMsg(m) && m.ts <= Date.now() + EDIT_AHEAD_MS)) return sendHave(key, m.conv, true)
      if (!verifyMsg(m)) return
      // Dated far ahead it would stay pinned below everything for good: turned away until its time comes (it is asked
      // for again then, so only the author's own later messages wait behind it)
      if (m.ts > Date.now() + EDIT_AHEAD_MS) return
      // A member's messages count against a bucket per author and conversation (FLOOD); past it they are turned away
      // and come again when asked, so a burst from an honest catch-up only slows down, while a flood cannot outrun it.
      const b = flood.get(m.author + m.conv) ?? { left: FLOOD.burst, at: Date.now() }
      b.left = Math.min(FLOOD.burst, b.left + ((Date.now() - b.at) / 1000) * FLOOD.perSecond)
      b.at = Date.now()
      if (b.left < 1) {
        flood.set(m.author + m.conv, b)
        // Asked for again once the bucket has refilled a little, or a direct chat, with no regular receipts, would stall
        if (!floodRetry.has(m.author + m.conv)) floodRetry.set(m.author + m.conv, setTimeout(() => (floodRetry.delete(m.author + m.conv), sendHave(key, m.conv)), 2000))
        return
      }
      b.left--
      if (flood.size > 5000) flood.clear()
      flood.set(m.author + m.conv, b)
      if (old) return void (append(m, true), setTail(m.conv, m.author, m.seq - 1))
      if (m.seq > next) setTail(m.conv, m.author, m.seq - 1), (haveOf(m.conv)[m.author] = m.seq - 1)
      append(m)
      if (starting) newMsgs++
      sendHave(key, m.conv, true) // delivery receipt
      if (Object.hasOwn(s.groups, m.conv) || servers.isChannel(m.conv)) receipts.add(m.conv)
      // Passed on to a few linked members, not all: in a big group that would be members² sends per message. Anyone
      // it misses learns of it from the receipts within 5 s and asks (see `have`).
      const on = ms.filter((k) => k !== me && k !== key && k !== m.author && net.linked(k))
      for (const k of few(on)) net.send(k, { t: 'msg', m })
    } else if (w.t === 'call') {
      used.set(key, Date.now())
      if (!callers(w.conv).includes(key)) return
      callIn(key, w.conv, (w.data as { k?: unknown })?.k === 'leave')
      emit({ type: 'call', from: key, conv: w.conv, data: w.data })
    } else if (w.t === 'gone') {
      delete s.friends[key]
      s.declined = { ...s.declined, [key]: Date.now() } // their old request, still announced for a while, must not come back
      if (!known(key)) delete s.profiles[key]
      changed()
    } else if (w.t === 'older') {
      // A page of older history for a member who joined after it: per author, at or below what they asked, the newest
      // first; at most one page a second per peer
      if (!members(w.conv).includes(key) || !w.upTo || typeof w.upTo !== 'object' || (askedOlder.get(key) ?? 0) > Date.now() - 1000) return
      askedOlder.set(key, Date.now())
      const upTo = w.upTo as Record<string, unknown>
      // Each author's run by number, newest first, so a page never skips one (they take only the next one down); the
      // runs are merged by time, so the page is the conversation's newest older stretch
      const runs = new Map<string, Msg[]>()
      for (const m of msgsOf(w.conv)) if (Number(upTo[m.author]) >= m.seq) (runs.get(m.author) ?? runs.set(m.author, []).get(m.author)!).push(m)
      for (const r of runs.values()) r.sort((x, y) => y.seq - x.seq)
      for (let n = 0; n < CATCHUP_PAGE && runs.size; n++) {
        const [a, r] = [...runs].reduce((x, y) => (y[1][0].ts > x[1][0].ts ? y : x))
        net.send(key, { t: 'msg', m: r.shift()! })
        if (!r.length) runs.delete(a)
      }
    } else if (w.t === 'presence') {
      presence.receive(key, w.p)
    } else if (w.t === 'pkt') {
      if (typeof w.d === 'string') relay.deliver(key, Buffer.from(w.d, 'base64'))
    } else if (w.t === 'probe') {
      // Answer a finished probe, unless this peer has been sending probes far beyond what a measurement needs.
      const used = (probed.get(key) ?? 0) + (typeof w.d === 'string' ? w.d.length : 0)
      probed.set(key, used)
      if (w.end && used <= PROBE_LIMIT && Number.isSafeInteger(w.id)) net.send(key, { t: 'probed', id: w.id })
    } else if (w.t === 'probed') {
      probes.get(w.id)?.()
    } else if (w.t === 'reach') {
      if (!isKey(w.key)) return
      if (typeof w.ok === 'boolean') return reaching.get(w.key)?.(key, w.ok)
      relayFor(key, w.key)
    } else if (w.t === 'relayed') {
      // by: a friend's identity key (what older copies send and expect), or one of the hosted relays' keys
      const kind = !isKey(w.by) ? null : hostedRelays.includes(w.by) ? 'hosted' : known(w.by) ? 'friend' : null
      if (!kind) return
      relayedVia.set(key, { by: w.by, kind, path: net.path(key), at: Date.now() })
      push()
    }
  }

  // Upload measurement: bytes of probe filler received per peer (reset every minute), and our probes awaiting an answer.
  const PROBE_BYTES = 1 << 20
  const PROBE_LIMIT = 4 * PROBE_BYTES
  const probed = new Map<Key, number>()
  const probes = new Map<number, () => void>()
  let probeId = 0
  const asked = new Map<Key, number>() // reach questions per contact this minute
  let stopped = false // destroy ran: timers still pending must not dial on a closed DHT
  const dialingFor = new Set<Key>() // targets we are linking with because someone asked us to relay to them
  const dialedBack = new Map<Key, number>() // contacts whose dial reached us unlinked, when we last dialed back (incoming)
  const REACH_DIAL_MS = 10000 // a hole punch to a strict router can take 8 to 9 s
  const MAX_DIALS_FOR_OTHERS = 4
  // Someone asks us to relay to target. Yes only for two of our contacts, with the target on a version that accepts
  // relayed links. Not linked with the target yet: a fresh presence note of theirs says they are online, and the target
  // dials our relay itself, so we say yes at once; otherwise we link first (0.1.3 reports: most refusals were only
  // that), within 10 s and at most 4 such links at a time, since one asker must not make us dial a whole server.
  async function relayFor(asker: Key, target: Key) {
    const n = (asked.get(asker) ?? 0) + 1
    asked.set(asker, n)
    const why = !relayKey ? 'not relaying' : n > 10 ? 'too many asks' : target === asker || !known(target) ? 'not a contact' : ''
    const ready = () => net.linked(target) && (reachable.has(target) || relayKeys.has(target))
    if (!why && !s.blocked?.[target] && !net.linked(target) && presence.online().includes(target)) {
      tell(`now:${asker}:${target}`, `relaying for …${asker.slice(-6)} to …${target.slice(-6)}: online by their note, yes at once`)
      return answer(asker, target, '')
    }
    if (!why && !ready() && !s.blocked?.[target]) {
      if (!net.linked(target)) {
        if (!dialingFor.has(target) && dialingFor.size >= MAX_DIALS_FOR_OTHERS) return answer(asker, target, 'busy linking for others')
        tell(`first:${asker}:${target}`, `relaying for …${asker.slice(-6)} to …${target.slice(-6)}: linking with them first`)
        if (!dialingFor.has(target)) dialingFor.add(target), net.dial(target)
      }
      const t0 = Date.now()
      while (!ready() && Date.now() - t0 < REACH_DIAL_MS) await new Promise((r) => setTimeout(r, 200))
      dialingFor.delete(target)
      if (stopped) return
    }
    answer(asker, target, why || (!net.linked(target) ? 'could not link with them' : !ready() ? 'their version cannot be reached through a friend' : ''))
  }
  function answer(asker: Key, target: Key, why: string) {
    if (why) tell(`cant:${asker}:${target}`, `can't relay for …${asker.slice(-6)} to …${target.slice(-6)}: ${why}`)
    net.send(asker, { t: 'reach', key: target, ok: !why })
  }
  const probeReset = setInterval(() => (probed.clear(), asked.clear()), 60000)

  // Relaying through a mutual contact or a hosted relay, for peers no direct dial reaches (both behind strict routers).
  // The relay pairs our encrypted stream with theirs and sees only ciphertext, plus who talks to whom, when and how
  // much. Tried after a direct dial failed (or instead of one, both strict) for peers we have something for and online
  // friends (fallbackSweep); links through a friend that are not with a friend close again when idle.
  const IDLE = 10 * 60000
  // Relay attempts repeat every tick for as long as someone is unreachable; each line goes to the diagnostics once
  // until it changes, so the repeats do not push everything else out of a problem report.
  const told = new Map<string, string>()
  const tell = (id: string, text: string) => told.get(id) !== text && (told.set(id, text), diag('network', text))
  const RETRY = redialMs * 2 // first backoff after a failed attempt: 30 s in use, doubling up to 20 times that
  let relayKey: Key | null = null // ours, while relaying (always, unless we are strict)
  const relayKeys = new Map<Key, Key>() // contacts that relay, by the relay key their hello gave
  const reachable = new Set<Key>() // contacts whose version accepts links through a friend (hello.via), relaying or not
  // Relayed links: whose relay (a friend's identity key or a hosted relay's key) and which kind
  const relayedVia = new Map<Key, { by: Key; kind: Hop['kind']; path: string; at: number }>()
  const demand = new Map<Key, number>() // peers we have something for, since when
  const used = new Map<Key, number>() // last message or call signal per peer, for the idle close
  const directFailed = new Set<Key>()
  const attempting = new Set<Key>()
  const viaWaits = new Map<string, (ok: boolean, why: string) => void>()
  const reaching = new Map<Key, (from: Key, ok: boolean) => void>()
  const fails = new Map<Key, number>()
  const retryAt = new Map<Key, number>()
  const avoid = new Map<string, number>() // relay+peer pairs that just failed, for 10 minutes
  const natOf = new Map<Key, Nat>() // what each contact said of its router (hello, a signed note's nat, its card)

  // Peer forwarding (design/plan-stream-forwarding.md, phase 4). The link itself proves who sends (the handshake), so
  // a forwarder takes a stream only from someone in our call and serves only the viewers that streamer listed who are
  // in it too. callOf: the call each contact is in, from their call signals; ours under our own key.
  const callOf = new Map<Key, string>()
  const canFwd = new Set<Key>() // contacts whose copy forwards (hello.fwd)
  const canPiece = new Set<Key>() // contacts that rebuild call packets sent in pieces (hello.pieces)
  type Viewing = { layer: Layer; accept?: (sdp: string) => Promise<unknown>; addIce?: (c: unknown) => Promise<unknown> }
  // Streams we forward, by streamer. feed: a second level's upstream forwarder, which offers us the stream as to a
  // viewer (take); otherwise the streamer itself offers it (open)
  type Carried = { addIce: (c: unknown) => Promise<unknown>; viewers: Map<Key, Viewing>; feed?: Key; take?: (sdp: string) => Promise<void>; queue?: Promise<void>; list?: Record<Key, Layer> }
  const carried = new Map<Key, Carried>()
  const early = new Map<Key, { from: Key; sdp: string; at: number }>() // an upstream offer that beat the streamer's feed
  const mate = (k: Key) => !!callOf.get(me) && callOf.get(k) === callOf.get(me)
  function callIn(k: Key, conv: string, leaving: boolean) {
    if (leaving && callOf.get(k) !== conv) return // a leave of some other call
    if (leaving) callOf.delete(k)
    else callOf.set(k, conv)
    if (leaving && k === me) for (const s of [...carried.keys()]) unserve(s)
    else if (leaving) unserve(k)
  }
  // A server forwarder (phase 5) is no call mate: it serves anyone, but only the viewers the streamer lists. We dial it
  // when our tree uses it or we are seated on it; what we send before the link opens waits for it.
  const fwdServer = (k: Key) => hostedForwarders.includes(k)
  const toServer = new Map<Key, Wire[]>()
  let fwdRtts: Record<Key, number | null> = {} // server forwarders' handshake times (measureHosted)
  // Our own forwarder and window talk without the network: the forwarder's own window watches through it
  function sendFwd(to: Key, m: Fwd) {
    if (fwdServer(to) && !net.linked(to)) {
      const q = toServer.get(to) ?? []
      if (q.length < 200) toServer.set(to, [...q, { t: 'fwd', ...m }])
      return net.dial(to)
    }
    if (to !== me) return void net.send(to, { t: 'fwd', ...m })
    if (forForwarder(m)) serve(me, m).catch((e) => diag('call', `forwarding failed: ${e?.message ?? e}`))
    else emit({ type: 'fwd', from: me, data: m })
  }
  function onFwd(from: Key, w: unknown) {
    const m = cleanFwd(w)
    if (m && fwdServer(from)) return void (!forForwarder(m) && emit({ type: 'fwd', from, data: m })) // it only answers and offers
    if (!m || !mate(from)) return
    if (fedBy(from, m)) return
    if (!forForwarder(m)) return emit({ type: 'fwd', from, data: m })
    serve(from, m).catch((e) => diag('call', `forwarding for …${from.slice(-6)} failed: ${e?.message ?? e}`))
  }
  async function serve(from: Key, m: Fwd) {
    if (!forwarder) return
    if (m.k === 'open') {
      unserve(from)
      const st = forwarder.addStream(from, { onIce: (c) => sendFwd(from, { k: 'ice', to: 'src', c }) })
      const answered = st.answer(m.sdp)
      carried.set(from, { addIce: (c) => answered.then(() => st.addIce(c)), viewers: new Map() })
      // Queued before we wait for the answer, so a viewers list sent after this open is applied after it, not before
      const served = serveViewers(from, m.viewers)
      sendFwd(from, { k: 'answer', sdp: await answered })
      return served
    }
    if (m.k === 'feed') return feedFrom(from, m.via, m.viewers)
    if (m.k === 'viewers') return serveViewers(from, m.viewers)
    if (m.k === 'close') return unserve(from)
    if (m.k === 'ice' && !m.s) return void (await carried.get(from)?.addIce(m.c))
    const v = m.k === 'ice' || m.k === 'accept' ? carried.get(m.s!)?.viewers.get(from) : undefined
    if (m.k === 'ice') await v?.addIce?.(m.c)
    else if (m.k === 'accept') await v?.accept?.(m.sdp)
  }
  // A second level: the streamer names the forwarder that feeds us, and only that forwarder's offer of this stream is
  // taken as our feed (ciphertext as ever: we never hold the stream's key unless we also watch)
  async function feedFrom(s: Key, via: Key, viewers: Record<Key, Layer>) {
    if (!forwarder || via === s || via === me || !mate(via)) return
    unserve(s)
    const st = forwarder.addStream(s, { onIce: (c) => sendFwd(via, { k: 'ice', to: 'fwd', s, c }) })
    let answered: Promise<string> | undefined
    const c: Carried = {
      feed: via,
      viewers: new Map(),
      addIce: (ice) => (answered ?? Promise.reject(new Error('no offer yet'))).then(() => st.addIce(ice)),
      take: async (sdp) => {
        // A new offer means the upstream forwarder started over: so do we, keeping our viewers
        if (answered) return void (await feedFrom(s, via, Object.fromEntries([...c.viewers].map(([v, x]) => [v, x.layer]))), await carried.get(s)?.take?.(sdp))
        answered = st.answer(sdp)
        sendFwd(via, { k: 'accept', s, sdp: await answered })
      },
    }
    carried.set(s, c)
    const e = early.get(s)
    early.delete(s)
    if (e?.from === via && Date.now() - e.at < 10000) c.take!(e.sdp).catch((err) => diag('call', `forwarding feed failed: ${err?.message ?? err}`))
    return serveViewers(s, viewers)
  }
  // Whether a message from a mate is our feed's offer or candidate (handled here, never the window's)
  function fedBy(from: Key, m: Fwd) {
    if (!forwarder || (m.k !== 'offer' && !(m.k === 'ice' && m.to === 'view'))) return false
    const c = carried.get(m.s!)
    if (c?.feed !== from) {
      if (m.k === 'offer' && !c) early.set(m.s, { from, sdp: m.sdp, at: Date.now() }) // the window gets it too, and ignores it
      return false
    }
    const done = m.k === 'offer' ? c.take!(m.sdp) : c.addIce(m.c)
    done.catch((e) => diag('call', `forwarding feed from …${from.slice(-6)} failed: ${(e as Error)?.message ?? e}`))
    return true
  }
  // One list at a time per stream: lists arrive faster than peers are made, and two runs at once lost a viewer
  function serveViewers(s: Key, list: Record<Key, Layer>) {
    const c = carried.get(s)
    if (!c) return
    c.list = list
    const run = (c.queue ?? Promise.resolve()).then(() => serveNow(s, list))
    c.queue = run.catch(() => {})
    return run
  }
  async function serveNow(s: Key, list: Record<Key, Layer>) {
    const c = carried.get(s)
    if (!c || !forwarder) return
    for (const v of [...c.viewers.keys()]) if (!(v in list) || !mate(v)) c.viewers.delete(v), forwarder.removeViewer(s, v)
    const was = c.viewers.size
    for (const [v, layer] of Object.entries(list)) {
      // A new open replaced the stream under the same id: our peers would land in it and close its own
      if (carried.get(s) !== c) return
      const had = c.viewers.get(v)
      if (v === s || !mate(v) || had?.layer === layer) continue
      if (had) {
        had.layer = layer
        if (had.accept) forwarder.setLayer(s, v, layer) // else set once its peer exists
        continue
      }
      const entry: Viewing = { layer }
      c.viewers.set(v, entry)
      try {
        // A viewer that closed its side gets a fresh offer while still listed: it may have dropped us for a moment
        const onGone = () => {
          if (carried.get(s) !== c || c.viewers.get(v) !== entry) return
          c.viewers.delete(v)
          diag('call', `…${v.slice(-6)} closed its copy of …${s.slice(-6)}'s stream; offering again`)
          setTimeout(() => carried.get(s) === c && c.list && serveViewers(s, c.list), 1000)
        }
        const h = await forwarder.addViewer(s, v, { onIce: (ice) => sendFwd(v, { k: 'ice', to: 'view', s, c: ice }), onGone })
        if (carried.get(s) !== c || c.viewers.get(v) !== entry) continue // closed or replaced meanwhile
        Object.assign(entry, { accept: h.accept, addIce: h.addIce })
        forwarder.setLayer(s, v, entry.layer)
        sendFwd(v, { k: 'offer', s, sdp: h.offer })
      } catch (e) {
        // A newer list may have replaced this viewer while we waited (its peer closed under us): leave the new entry be
        if (c.viewers.get(v) !== entry) continue
        c.viewers.delete(v)
        diag('call', `could not forward …${s.slice(-6)}'s stream to …${v.slice(-6)}: ${(e as Error)?.message ?? e}`)
      }
    }
    if (c.viewers.size !== was) diag('call', `forwarding …${s.slice(-6)}'s stream to ${c.viewers.size}`)
    pushSoon()
  }
  // Stops what involves k: a stream from them, or them as a viewer of any stream we forward
  function unserve(k: Key) {
    if (!forwarder) return
    if (carried.delete(k)) forwarder.removeStream(k), diag('call', `stopped forwarding …${k.slice(-6)}'s stream`), pushSoon()
    early.delete(k)
    for (const [s, c] of carried) if (c.viewers.delete(k)) forwarder.removeViewer(s, k), pushSoon()
  }
  const ourNat = (): Nat => (net.strict() ? 'strict' : 'ok')
  // Both behind strict routers: a direct dial cannot work and only costs the 8 to 9 s of a hole punch, so it is skipped
  function skipDirect(k: Key) {
    const skip = net.strict() && natOf.get(k) === 'strict'
    if (skip) tell(`skip:${k}`, `…${k.slice(-6)} and we are both behind strict routers: no direct dial`)
    return skip
  }
  const direct = (k: Key) => void (skipDirect(k) || net.dial(k))
  let ranked: Key[] = [] // hosted relays that answered, nearest first (measureHosted)
  // Anyone can be reached through a relay. Only friends are sought
  // out this way: in a big group, every unlinked member would cost relay asks each tick. Group members link through them.
  const need = (k: Key) => void (k !== me && s.friends[k] === 'friend' && !net.linked(k) && !demand.has(k) && demand.set(k, Date.now()))

  // A signed change to a group's name or picture, merged here and spread to every member.
  function editGroup(id: string, next: (g: Group) => { name: string; avatar: string }) {
    const g = Object.hasOwn(s.groups, id) ? s.groups[id] : undefined
    if (!g || !g.members.includes(me)) throw new Error('You are not in that group')
    const { name, avatar } = next(g)
    const { avatar: _old, ...rest } = g
    const look = { id, name, ...(avatar && { avatar }), updatedAt: Math.max(Date.now(), g.updatedAt + 1) }
    s.groups[id] = mergeGroup(g, { ...rest, ...look, edit: signEdit(look, keyPair) })
    changed()
    spread(s.groups[id])
  }
  // Doubling waits after each failure, capped at 20 times the first (`cap` times when given).
  const later = (n: number, base: number, cap = 20) => Date.now() + base * Math.min(2 ** (n - 1), cap)
  function relayFailed(k: Key) {
    attempting.delete(k)
    const n = (fails.get(k) ?? 0) + 1
    fails.set(k, n)
    // Both behind strict routers, with a hosted relay answering: that relay is their only way, so they wait at most
    // 2 minutes between rounds, not 10 (two such testers went 50 minutes without a link on 27 Nov)
    retryAt.set(k, later(n, RETRY, onlyHosted(k) ? 4 : 20))
    push() // State.unreachable: the window stops saying "connecting"
  }
  const onlyHosted = (k: Key) => net.strict() && natOf.get(k) === 'strict' && ranked.length > 0
  // A failed dial through a friend's relay avoids that friend for this person 10 minutes; through a hosted relay only
  // RETRY (30 s in use). A hosted relay is everyone's last resort and the only way between two strict routers, and a
  // dial through it fails for passing reasons (a minute at its per-contact cap, a hole punch both sides raced).
  // A dial to k through a relay: resolves with whether it linked. A relay that failed is avoided for a while, unless the
  // failure was the target not being found (offline), which is not the relay's fault.
  function dialThrough(k: Key, hop: Hop, via: Key) {
    const id = k + '@' + via
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => done(false, 'no answer'), 30000) // a dial the network already had in flight tells us nothing
      const done = (ok: boolean, why: string) => {
        clearTimeout(timer)
        if (viaWaits.get(id) === done) viaWaits.delete(id)
        if (!ok && why !== 'PEER_NOT_FOUND') avoid.set(hop.key + k, Date.now() + (hop.kind === 'hosted' ? RETRY : 600000))
        resolve(ok)
      }
      viaWaits.set(id, done)
      net.dial(k, via)
    })
  }
  // Ask relaying contacts, those most likely to reach them first (shared/relaypick.ts); dial through the first that says
  // yes. A yes can take a few seconds, as the relay may link with them first (relayFor).
  async function viaFriend(k: Key, cands: Key[]) {
    if (!cands.length) return false
    tell(`ask:${k}`, `asking ${cands.length} contact${cands.length === 1 ? '' : 's'} to relay for …${k.slice(-6)}`)
    const by = await new Promise<Key | null>((resolve) => {
      let left = cands.length
      const timer = setTimeout(() => resolve(null), REACH_DIAL_MS + 2000) // room for the relay to link with them first
      reaching.set(k, (from, ok) => {
        if (!cands.includes(from)) return
        if (ok || !--left) clearTimeout(timer), resolve(ok ? from : null)
      })
      for (const c of cands) net.send(c, { t: 'reach', key: k })
    })
    if (!by || !relayKeys.has(by) || net.linked(k) || stopped) return net.linked(k)
    diag('network', `linking with …${k.slice(-6)} through …${by.slice(-6)}`)
    return dialThrough(k, { key: by, kind: 'friend' }, relayKeys.get(by)!)
  }
  // Whose relay a relay key is: a hosted relay, or a relaying contact (the friend's identity key goes in `relayed`)
  function hopOf(via: Key): Hop | null {
    if (hostedRelays.includes(via)) return { key: via, kind: 'hosted' }
    const friend = [...relayKeys].find(([, r]) => r === via)?.[0]
    return friend ? { key: friend, kind: 'friend' } : null
  }
  function viaHosted(k: Key, h: Key) {
    diag('network', `linking with …${k.slice(-6)} through hosted relay …${h.slice(-6)}`)
    return dialThrough(k, { key: h, kind: 'hosted' }, h)
  }
  const firstOk = (ps: Promise<boolean>[]) =>
    new Promise<boolean>((resolve) => {
      let left = ps.length
      if (!left) return resolve(false)
      for (const p of ps) p.then((ok) => (ok ? resolve(true) : --left || resolve(false)))
    })
  // Friend asks once the hosted dial has had its head start (shared/relays.ts HOSTED_HEADSTART), or at once when it fails
  function afterHosted(k: Key, hosted: Promise<boolean>, friends: Key[], wait: number) {
    if (!friends.length) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let asked = false
      const ask = () => {
        if (asked) return
        asked = true
        clearTimeout(timer)
        if (net.linked(k) || stopped) return resolve(false)
        viaFriend(k, friends).then(resolve)
      }
      const timer = setTimeout(ask, wait)
      hosted.then((ok) => (ok ? ((asked = true), clearTimeout(timer), resolve(false)) : ask()))
    })
  }
  // The order of routes (shared/relays.ts routeFor): the relay that worked last, alone; then the nearest hosted relay,
  // with friend relays asked after its head start (the first link winning: network.ts adopt drops a later one of
  // ours); then the other hosted relays one at a time.
  async function tryRelay(k: Key) {
    attempting.add(k)
    const now = Date.now()
    const ok = (by: Key) => (avoid.get(by + k) ?? 0) <= now
    const callOf = new Map(presence.calls())
    const shares = (c: Key) => ours().some((g) => g.members.includes(c) && g.members.includes(k)) || servers.lists().some((l) => l.includes(c) && l.includes(k))
    const last = s.lastGood?.[k]
    const friends = pickRelays(
      net.keys().filter((c) => c !== k && relayKeys.has(c) && known(c) && ok(c)),
      k,
      { last: last?.kind === 'friend' ? last.key : undefined, callOf: (c) => callOf.get(c), shares },
    )
    const them = natOf.get(k)
    const { first, race, next } = routeFor({ meStrict: net.strict(), themStrict: them ? them === 'strict' : null, lastGood: last, hosted: ranked.filter(ok), friends })
    const steps = [
      ...(first ? [() => (first.kind === 'friend' ? viaFriend(k, [first.key]) : viaHosted(k, first.key))] : []),
      () => {
        const hosted = race.hosted ? viaHosted(k, race.hosted) : Promise.resolve(false)
        return firstOk([hosted, afterHosted(k, hosted, race.friends, race.friendsAfter)])
      },
      ...next.map((h) => () => viaHosted(k, h)),
    ]
    for (const step of steps) if (stopped || net.linked(k) || (await step())) break
    if (net.linked(k) || stopped) return void attempting.delete(k)
    // Nobody to ask, or nobody able yet (often a mutual friend still linking with them): backs off, as trying every
    // tick adds up over many unreachable people. A contact who starts relaying, or a hosted relay answering, resets it.
    tell(`none:${k}`, `no contact could relay for …${k.slice(-6)} yet`)
    relayFailed(k)
  }
  function relayTick() {
    const now = Date.now()
    for (const [k, r] of relayedVia) {
      if (!net.linked(k)) relayedVia.delete(k)
      else if (net.path(k) !== r.path) relayedVia.delete(k), push() // hyperdht found a direct path after all
      // A friend stays linked, as over a direct link: fallbackSweep would only link them again
      else if (s.friends[k] !== 'friend' && now - Math.max(used.get(k) ?? 0, r.at) > IDLE) net.drop(k)
    }
    if (!ranked.length && hostedRelays.length) measureHosted() // none answered yet: look again, at most every RETRY
    for (const [k, at] of demand) {
      if (net.linked(k) || now - at > IDLE) demand.delete(k)
      else if ((directFailed.has(k) || skipDirect(k)) && !attempting.has(k) && (retryAt.get(k) ?? 0) <= now) tryRelay(k)
    }
  }
  // Relaying is always on, except behind a strict router (nobody could reach our relay) or a test's noRelay; a stored
  // Settings.relay is ignored
  async function applyRelay() {
    relayKey = await net.setRelay(!noRelay && !net.strict(), known, relayLimits ?? RELAY_LIMITS)
    for (const k of net.keys()) if (wants(k)) hi(k)
  }
  // Hosted relays nearest first, by one timed handshake each (shared/relays.ts nearest): on joining the DHT, every 30
  // minutes, when the network changes, and while none answers; at most once per RETRY.
  let measuring = false
  let measuredAt = 0
  async function measureHosted() {
    if (measuring || stopped || !joined || !(hostedRelays.length || hostedForwarders.length) || Date.now() - measuredAt < RETRY) return
    measuring = true
    measuredAt = Date.now()
    const timed = async (ks: Key[]) => Object.fromEntries(await Promise.all(ks.map(async (h) => [h, await net.rtt(h)] as const)))
    const [rtts, frtts] = await Promise.all([timed(hostedRelays), timed(hostedForwarders)])
    measuring = false
    if (JSON.stringify(frtts) !== JSON.stringify(fwdRtts)) (fwdRtts = frtts), push()
    if (!hostedRelays.length) return
    const before = ranked.length
    ranked = nearest(rtts)
    tell('hosted', `hosted relays answering: ${ranked.length} of ${hostedRelays.length}`)
    if (!before && ranked.length) retryAt.clear() // a way through for everyone waiting: try again now
  }
  // Contacts seen online and still not linked (design/plan-public-relay.md, Addition): friends and call mates are sought
  // through relays now, not only once something is pending (need), as is whoever we have something for (demand). Other
  // group and server members only on demand, as with direct links. Backoff and attempting still apply (relayTick).
  // Seen online: a presence note, a dial of ours that found them but failed, or theirs reaching our firewall.
  const alive = new Map<Key, number>()
  const seenAlive = (k: Key) => (alive.size > 1000 && alive.clear(), alive.set(k, Date.now()), fallbackSweep())
  function fallbackSweep() {
    if (starting || stopped) return
    const now = Date.now()
    const mates = new Set(callMates())
    const fresh = [...alive].filter(([, at]) => now - at < PRESENCE_TTL).map(([k]) => k)
    for (const k of new Set([...presence.online(), ...fresh]))
      if (!net.linked(k) && known(k) && !s.blocked?.[k] && (s.friends[k] === 'friend' || mates.has(k))) demand.set(k, demand.get(k) ?? now)
    relayTick()
  }

  // Joining a server by invite link (shared/invite.ts). The joiner is a stranger to every member, so they announce
  // themselves on the server's join topic, then dial; a member they knock on looks there and, finding them, lets them
  // link for 2 minutes to ask (a banned key too, so it hears why). Only the server id gets them that far: anyone holding
  // it already sees members online on serverTopic. The proof is checked on the ask, and nothing else from them is taken.
  const JOIN_WAIT = 60000
  const JOIN_NO: Record<JoinReason, string> = {
    server: 'That invite is for another server',
    unknown: 'That invite is not known to the server',
    proof: 'That invite link is not valid',
    revoked: 'That invite was revoked',
    expired: 'That invite has expired',
    used: 'That invite has been used up',
    banned: 'You are banned from that server',
    member: 'You are already a member',
    full: 'That server is full',
    busy: 'The server is busy, try again',
  }
  type Joining = { link: InviteLink; to: Key[]; no: Map<Key, JoinReason>; why?: JoinReason; done: (err?: Error) => void }
  const pending = new Map<string, Joining>() // servers we are joining, by id
  const joiners = new Map<Key, number>() // strangers found on a join topic, and when
  const joining = (k: Key) => (joiners.get(k) ?? 0) > Date.now() - 120000
  const lookEach = limiter(5000)
  const lookAny = limiter(500) // DHT looks cost: a flood of fresh keys knocking gets two a second, whoever they are
  const askEach = limiter(2000)
  async function lookJoiner(k: Key) {
    if (joining(k) || !lookEach(k, Date.now()) || !lookAny('', Date.now())) return
    const ours = servers.list().slice(0, 10)
    const found = await Promise.all(ours.map((v) => net.lookup(joinTopic(v.id)).catch(() => [] as Key[])))
    if (!found.some((ks) => ks.includes(k)) || s.blocked?.[k]) return
    if (joiners.size > 1000) joiners.clear()
    joiners.set(k, Date.now())
    setTimeout(() => !known(k) && net.drop(k), 120000).unref?.() // a stranger who never joins does not stay linked
  }
  function askJoin(j: Joining, k: Key) {
    if (!net.linked(k)) return void net.dial(k)
    const { server, invite, secret } = j.link
    net.send(k, { t: 'joinAsk', server, invite, key: me, proof: joinProof(server, invite, me, secret) })
  }
  // A member writes the join only when the replay would accept it; otherwise the asker hears why.
  function answerJoin(k: Key, w: unknown) {
    if (!isJoinAsk(w) || w.key !== k || s.blocked?.[k]) return
    const sv = servers.state(w.server)
    if (!sv || !Object.hasOwn(sv.members, me)) return // not a server of ours: nothing said about it
    const no = (why: JoinReason) => net.send(k, { t: 'joinNo', server: w.server, why })
    if (!askEach(k, Date.now())) return no('busy')
    let why = checkJoinAsk(sv, w, Date.now())
    if (why === 'ok') {
      try {
        servers.act(w.server, 'join', { invite: w.invite, key: k, proof: w.proof })
        diag('network', `…${k.slice(-6)} joined a server through an invite`)
      } catch {
        why = 'busy'
      }
    }
    if (why !== 'ok' && why !== 'member') return no(why)
    net.send(k, { t: 'joinOk', server: w.server })
    greet(k)
    pushSoon()
  }
  // Pokes (Invite to voice channel): ephemeral, from a fellow member we may both call with in that voice channel.
  // A peer could send them in a loop, so one per sender per 30 s and 10 a minute in all; anything else is dropped.
  const POKE_WAIT = 120000
  const pokeEach = limiter(30000)
  const poked: number[] = []
  const toPoke = new Map<Key, { w: Wire; sent: () => void }[]>() // waiting for a link with their recipient
  function takePoke(k: Key, w: { server: unknown; channel: unknown }) {
    const now = Date.now()
    while (poked.length && now - poked[0] > 60000) poked.shift()
    if (!isGroupId(w.server) || !isGroupId(w.channel) || s.blocked?.[k] || !servers.callMembers(`${w.server}.${w.channel}`)?.includes(k)) return
    if (poked.length >= 10 || !pokeEach(k, now)) return
    poked.push(now)
    emit({ type: 'poke', from: k, server: w.server, channel: w.channel })
  }
  // Invite cards. Only from our own replay, or asked of a contact named in the link that we are already linked with
  // (most often whoever sent it): no dialing or join topic for a card, so a preview never reaches out to strangers.
  const cardEach = limiter(2000)
  const cardWaits = new Map<string, ((c: InviteCard | null) => void)[]>() // by contact and server
  const onlineIn = (sv: ServerState) => {
    const on = new Set([me, ...net.keys(), ...presence.online()])
    return Object.keys(sv.members).filter((k) => on.has(k)).length
  }
  // Only for someone who holds the link (the join proof), so a card tells nobody more than the link itself would
  function answerCard(k: Key, w: { server: unknown; invite: unknown; key: unknown; proof: unknown }) {
    if (!isJoinAsk({ ...w, t: 'joinAsk' }) || w.key !== k || !cardEach(k, Date.now())) return
    const sv = servers.state(w.server as string)
    const inv = sv && Object.hasOwn(sv.members, me) && Object.hasOwn(sv.invites, w.invite as string) ? sv.invites[w.invite as string] : undefined
    if (!inv || !verifyJoin(sv!.id, inv, k, w.proof)) return
    net.send(k, { t: 'inviteCard', server: sv!.id, card: inviteCard(sv!, inv.id, onlineIn(sv!), Date.now()) })
  }
  function takeCard(k: Key, w: { server: unknown; card: unknown }) {
    const waits = typeof w.server === 'string' ? cardWaits.get(k + w.server) : undefined
    if (!waits) return
    cardWaits.delete(k + w.server)
    const card = cleanInviteCard(w.card, w.server as string)
    for (const done of waits) done(card)
  }
  function joinAnswered(k: Key, w: unknown) {
    const j = isJoinAnswer(w) ? pending.get(w.server) : undefined
    if (!j || !isJoinAnswer(w) || !j.to.includes(k)) return
    if (w.t === 'joinOk') {
      servers.expect(j.link.server, k)
      return reach(k)
    }
    if (w.why === 'busy') return // asked again on the next tick
    j.no.set(k, (j.why = w.why))
    if (j.to.every((x) => j.no.has(x))) j.done(new Error(JOIN_NO[w.why]))
  }

  const net = createNet(
    keyPair,
    {
      // Friends, fellow group members and people we asked. A stranger, even one sending a request (it arrives through
      // the DHT instead), cannot link, so cannot learn our address or see that we are online by dialing.
      // Someone we asked dialing us has most likely accepted: look now, which matters when the link itself cannot form
      // (two strict routers) and the acceptance only travels through the DHT. They dial as they accept, so their
      // announcement may land a moment later: one more look follows in 3 s.
      // Also someone found on one of our servers' join topics a moment ago (lookJoiner), so they can ask to join.
      admit: (key) => !s.blocked?.[key] && (s.friends[key] === 'outgoing' && ring(key, 3000), known(key) || s.friends[key] === 'outgoing' || joining(key)),
      // A stranger dialing is how a new request rings: they announce it first, then dial, so looking now finds it at
      // once instead of at the next 30 s check.
      knock: (key) => !s.friends[key] && !declinedRecently(key) && (ring(key), lookJoiner(key)),
      // A contact dialing us while unlinked (a relay linking with us for someone, a friend coming back): when our router
      // turns their dial away, ours to them often works, so we dial back once their attempt has had its chance. Their
      // hole punch can take 8 to 9 s through a strict router, so we wait REACH_DIAL_MS: dialing sooner races it, and the
      // later of two links can replace the one that just formed (network.ts adopt).
      incoming(key) {
        if (!known(key) || (dialedBack.get(key) ?? 0) > Date.now() - 10000) return
        dialedBack.set(key, Date.now())
        if (dialedBack.size > 1000) dialedBack.clear()
        diag('network', `…${key.slice(-6)} dialed us while unlinked: dialing back in ${REACH_DIAL_MS / 1000} s`)
        seenAlive(key)
        setTimeout(() => !stopped && !net.linked(key) && direct(key), REACH_DIAL_MS)
      },
      open(key, replaced, via) {
        const hop = via ? hopOf(via) : null
        if (hop) {
          fails.delete(key)
          s.lastGood = { ...s.lastGood, [key]: hop }
          saveSoon()
          relayedVia.set(key, { by: hop.key, kind: hop.kind, path: net.path(key), at: Date.now() })
          net.send(key, { t: 'relayed', by: hop.key })
        } else if (!via) directFailed.delete(key)
        retries.delete(key)
        if (via) viaWaits.get(key + '@' + via)?.(true, '')
        diag('network', `linked with …${key.slice(-6)}${replaced ? ' again, replacing its old link' : ''}${hop ? (hop.kind === 'hosted' ? ' through a hosted relay' : ' through a friend') : ''}${known(key) ? '' : key === inbox ? ' (developers inbox)' : ' (not a friend)'}`)
        if (key === inbox) deliver()
        for (const w of toServer.get(key) ?? []) net.send(key, w)
        toServer.delete(key)
        if (wants(key)) greet(key)
        for (const j of pending.values()) if (j.to.includes(key)) askJoin(j, key)
        for (const p of toPoke.get(key) ?? []) net.send(key, p.w), p.sent()
        toPoke.delete(key)
        if (known(key)) files.opened(key)
        push()
      },
      close(key) {
        diag('network', `link closed with …${key.slice(-6)}`)
        presence.closed(key)
        servers.closed(key)
        unserve(key)
        for (const m of [sentUpTo, catching]) for (const k of m.keys()) if (k.startsWith(key)) m.delete(k)
        theirs.delete(key)
        sentActivity.delete(key)
        // The call's relay port stays: the link comes back within seconds and WebRTC keeps using that candidate.
        // call.ts closes it with the call (relayClose), destroy with the app.
        relayedVia.delete(key)
        files.closed(key)
        // A relay went away: everyone linked through it is dropped now and retried through someone else.
        for (const [k, r] of relayedVia) {
          if (r.by !== key) continue
          net.drop(k)
          avoid.set(key + k, Date.now() + 600000)
          fails.delete(k)
          retryAt.delete(k)
          demand.set(k, Date.now())
        }
        push()
      },
      failed(key, via, why) {
        if (!via) toServer.delete(key)
        // Why a link never formed was missing from reports; once per peer and reason, so a redial loop does not flood them
        if (joined && why) tell(`fail:${key}:${via ?? ''}:${why}`, `${via ? `relayed link with …${key.slice(-6)} through …${(hopOf(via)?.key ?? via).slice(-6)}` : `direct link with …${key.slice(-6)}`} failed: ${why}`)
        if (via) return viaWaits.get(key + '@' + via)?.(false, why ?? '')
        directFailed.add(key)
        if (!joined) return // dials before we are on the DHT say nothing about them
        backOff(key)
        if (why && why !== 'PEER_NOT_FOUND' && known(key)) seenAlive(key) // found, so online, but not reached
      },
      msg: onMsg,
      packet: (key, b) => known(key) && relay.deliver(key, b),
      // Our router turned strict or stopped being so: relay or stop, and tell everyone. Any change: measure the
      // hosted relays again and look for whoever we lost.
      network() {
        if (stopped) return
        if (net.strict() !== wasStrict) {
          wasStrict = net.strict()
          diag('network', wasStrict ? 'behind a strict router: not relaying for others' : 'not behind a strict router: relaying for contacts')
          applyRelay().catch(() => {})
          presence.announce()
          publishCard()
        }
        measuredAt = 0
        measureHosted()
        fallbackSweep()
      },
    },
    dht,
    links,
    strict,
  )
  let wasStrict = net.strict()
  // Group members we are not linked with, online by their presence notes (presence.ts)
  const presence = createPresence({
    keyPair,
    net,
    emit,
    few,
    tell,
    ownProfile: () => s.profile,
    around: (k) => new Set([...ours().filter((g) => g.members.includes(k)).flatMap((g) => g.members), ...servers.around(k)]),
    inCall: (conv, k) => callers(conv).includes(k),
    accepts: (k) => (inGroupWith(k) || servers.knows(k)) && !s.blocked?.[k],
    version: (k) => s.profileV?.[k],
    async card(k, v) {
      const c = await countedCard(k)
      if (!c || !known(k) || net.linked(k)) return 'skip'
      if (JSON.stringify(c) === JSON.stringify(s.profiles[k])) return 'same'
      s.profiles[k] = c
      s.profileV = { ...s.profileV, [k]: v }
      changed()
      return 'stored'
    },
    changed: () => (pushSoon(), preDialSoon()),
    nat: ourNat,
    natHeard: (k, nat) => void natOf.set(k, nat),
  })
  // Servers' op logs and their sync (servers.ts). A channel we can newly read is asked for from members we are linked with.
  const servers = createServers({
    dir,
    keyPair,
    net,
    few,
    order: (server, kind, by, channel) => emit({ type: 'voiceOrder', server, kind, by, ...(channel && { channel }) }),
    changed(convs) {
      for (const c of sorted.keys()) if (servers.isChannel(c)) sorted.delete(c) // roles decide who may delete there
      for (const conv of convs) for (const k of members(conv)) if (k !== me && net.linked(k)) sendHave(k, conv)
      for (const j of pending.values()) if (servers.members(j.link.server).includes(me)) net.announce(serverTopic(j.link.server)), j.done()
      pushSoon()
    },
  })
  // Testing only: a simulated bad line on the relayed call path (shared/netsim.ts).
  const sim = parseNetSim(netsim)
  const impair = sim && createImpairment(sim)
  const relay = createRelay((key, b) => (impair ? impair(() => net.packet(key, b, canPiece.has(key))) : net.packet(key, b, canPiece.has(key))))
  const files = createFiles({
    dir,
    me,
    send: net.send,
    linked: net.linked,
    relayed: (k) => relayedVia.get(k)?.kind === 'friend', // a hosted relay carries files too
    backlog: net.backlog,
    members,
    everyone: net.keys,
    emit: (file) => emit({ type: 'file', file }),
    limitMB: () => s.settings.cacheMB,
    // Dialled with the next redial (it takes demand), and through a relaying friend if a direct dial fails
    want: (k) => void (k !== me && known(k) && !net.linked(k) && !demand.has(k) && demand.set(k, Date.now())),
  })

  // Someone offline is dialled less and less often (15 s, doubling to 5 minutes in use): every dial is a DHT lookup,
  // and many offline friends would otherwise cost a steady stream of them. Coming back online, they dial us anyway.
  const retries = new Map<Key, { n: number; next: number }>()
  let joined = false
  // Dials that failed before we were on the DHT said nothing (failed), so dial again at once, not at the next tick,
  // and name unlinked members now rather than in 30 s
  net.listening.then(() => ((joined = true), redial(), nameUnlinked(Infinity), checkPull(), measureHosted()), () => {})
  const measurer = setInterval(() => ((measuredAt = 0), measureHosted()), 30 * 60000)
  // While relaying, the first few retries skip the wait (a relay needs its contacts linked as soon as they can be, or
  // pairs wait minutes); after that it backs off too, or with relaying on by default nobody offline ever would.
  const due = (k: Key) => (retries.get(k)?.next ?? 0) <= Date.now() || (!!relayKey && (retries.get(k)?.n ?? 0) < 3)
  function backOff(k: Key) {
    const n = (retries.get(k)?.n ?? 0) + 1
    retries.set(k, { n, next: later(n, redialMs) })
  }
  // Who we dial ourselves: friends, whoever we have something for (a call signal), and a few members of each group,
  // picked by a hash of both keys so each member picks different ones. With everyone dialing everyone, a group of
  // 200 would be 20,000 links; this way each member has about 2 × groupLinks, and messages, receipts and presence
  // notes travel along them. Links others make to us are kept.
  // Down that list until groupLinks of them are linked or still being tried for the first time, so offline picks (a
  // dial that failed) do not leave us cut off; at most 3 times as many, each backing off while offline. Counting
  // first tries keeps a burst of dials at start from reaching 3 × groupLinks.
  function linkPick(list: Key[]) {
    const order = list
      .filter((k) => k !== me)
      .map((k) => [createHash('sha256').update(me + k).digest('hex'), k])
      .sort()
    const out: Key[] = []
    for (const [, k] of order) {
      if (out.filter((p) => net.linked(p) || !retries.get(p)?.n).length >= groupLinks || out.length >= groupLinks * 3) break
      out.push(k)
    }
    return out
  }
  // A link we dialed for something passing (a group change, a call, a file) and no longer need is closed after 10
  // minutes, or extra links would pile up into everyone linked with everyone again. Never a friend, one of our picks,
  // someone we still have something for, or anyone a call is using (its relay port).
  const signalled = new Map<Key, number>() // when we last sent someone a call signal
  function closeIdle(picked: Set<Key>) {
    for (const k of net.keys()) {
      const at = net.ours(k)
      if (at === null || s.friends[k] || picked.has(k) || demand.has(k) || k === inbox || (fwdServer(k) && !!callOf.get(me)) || relay.has(k) || files.busy(k) || net.backlog(k) > 0) continue
      if (Date.now() - Math.max(at, signalled.get(k) ?? 0) > IDLE) net.drop(k), signalled.delete(k)
    }
  }
  // What we keep about people only while they share something with us: their profile (also those who left one of our
  // groups, whose old messages still show their name, and blocked people, for the Blocked list) and, per
  // conversation, what each member confirmed holding. Links come and go with bounded links, so without this both
  // would grow with everyone ever seen, and state.json is rewritten with every change.
  function prune() {
    let gone = false
    const leavers = new Set(ours().flatMap((g) => [...Object.keys(g.left ?? {}), ...Object.keys(g.removed ?? {})]))
    for (const k of Object.keys(s.profiles))
      if (!s.friends[k] && !inGroupWith(k) && !servers.knows(k) && !leavers.has(k) && !s.blocked?.[k]) delete s.profiles[k], delete s.profileV?.[k], presence.forget(k), (gone = true)
    for (const [conv, peers] of Object.entries(s.confirmed ?? {})) {
      const ms = members(conv)
      if (!ms.length) delete s.confirmed![conv], rmSync(confFile(conv), { force: true })
      else if (Object.keys(peers).some((k) => !ms.includes(k))) {
        for (const k of Object.keys(peers)) if (!ms.includes(k)) delete peers[k]
        writeConfirmed(conv)
      }
    }
    if (gone) saveSoon(), pushSoon()
    // Memory only, one entry per peer ever linked: kept while they are linked or still a contact
    for (const m of [used, signalled]) for (const k of m.keys()) if (!net.linked(k)) m.delete(k)
    for (const k of versions.keys()) if (!net.linked(k) && !known(k)) versions.delete(k)
    for (const k of natOf.keys()) if (!known(k)) natOf.delete(k)
    for (const k of Object.keys(s.lastGood ?? {})) if (!known(k)) delete s.lastGood![k]
    for (const [id, b] of flood) if (Date.now() - b.at > 60000) flood.delete(id) // long since refilled
  }
  // Members in a call we could join (by their presence notes), up to 10 per call: dialled ahead so that joining needs
  // no dial, and kept linked while they are in it (closeIdle lets them go once their call ends)
  function callMates(): Key[] {
    const per = new Map<string, Key[]>()
    for (const [k, conv] of presence.calls()) {
      const ms = callers(conv)
      const l = per.get(conv) ?? []
      if (k !== me && l.length < 10 && ms.includes(me) && ms.includes(k)) per.set(conv, [...l, k])
    }
    return [...per.values()].flat()
  }
  function preDial() {
    for (const k of callMates()) if (!net.linked(k) && !s.blocked?.[k]) demand.set(k, demand.get(k) ?? Date.now()), due(k) && direct(k)
    fallbackSweep() // after presence notes: someone new online and not linked
  }
  let preDialing: ReturnType<typeof setTimeout> | null = null // after notes arrive, at most once a second
  const preDialSoon = () => void (preDialing ??= setTimeout(() => ((preDialing = null), preDial()), 1000))
  const redial = () => {
    relayTick()
    presence.expire()
    prune()
    const mates = callMates()
    for (const k of mates) if (!net.linked(k) && !s.blocked?.[k]) demand.set(k, demand.get(k) ?? Date.now())
    const picked = new Set([...[...ours().map((g) => g.members), ...servers.lists()].flatMap(linkPick), ...mates])
    closeIdle(picked)
    const keys = new Set([...picked, ...demand.keys()])
    for (const [k, st] of Object.entries(s.friends)) if (st !== 'incoming') keys.add(k)
    keys.delete(me)
    for (const k of keys) if (due(k)) direct(k)
  }
  redial()
  const timer = setInterval(redial, redialMs)
  const delivery = setInterval(deliver, redialMs) // only dials while reports are waiting, like redialing an offline friend
  deliver()
  // Tester builds: a developer's log pull, read from the inbox's own signed record, answered once each
  async function checkPull() {
    if (!inbox || !pullLogs || !joined || s.settings.shareLogs === false) return
    // Every pull of the day in the record, oldest first, so one made right after another does not hide it
    for (const p of pullsIn(await net.fetch(inbox, true)).reverse()) {
      if (!pullFor(p, { tail: me.slice(-6), handle: s.profile.handle }, s.pulled ?? [])) continue
      s.pulled = [...(s.pulled ?? []).slice(-19), p.id]
      changed()
      diag('app', `the developers asked for logs (pull ${p.id.slice(0, 6)}); sending them`)
      pullLogs(p, createHash('sha256').update(p.id + me).digest('hex').slice(0, 16))
    }
  }
  const pulls = setInterval(checkPull, PULL_EVERY)

  const prefixTopic = (prefix: string) => createHash('sha256').update('eleusinia-prefix:' + prefix).digest()
  // Only with Settings → suggest: every username prefix from 4 letters up, so people can be suggested while typing.
  // The exact ID is no longer announced (it said whether that ID was online to anyone asking); search finds people
  // by exact ID through their ID card instead.
  function topicsOf(handle: string) {
    const user = handle.split('#')[0]
    const topics: Buffer[] = []
    if (s.settings.suggest) for (let n = 4; n <= user.length; n++) topics.push(prefixTopic(user.slice(0, n)))
    return topics
  }
  // Friend requests do not depend on a direct link, which two strict routers may never manage, and strangers cannot
  // link at all. Asking someone announces a sealed request on a topic only they watch (shared/sealed.ts: observers see
  // a one-off key, not who asks), and accepting announces back; each side looks at its own topic every 30 seconds.
  // Our profile card (no picture) is published as a record signed by our key, so a request or a search result shows
  // who it is without connecting. The direct link, when there is one, still carries everything at once.
  const requestTopic = (key: Key) => createHash('sha256').update('eleusinia-request:' + key).digest()
  async function announceRequest(to: Key) {
    const seed = requestSeed(keyPair, to)
    await net.putShared(seed, sealRequest(keyPair, to, DHT.keyPair(seed).publicKey), Math.floor(Date.now() / 1000))
    await net.announce(requestTopic(to), seed)
  }
  // Who is behind each one-off key on our request topic, from the sealed record under it.
  // Not found is retried after 10 minutes: the record may not have spread yet.
  const senders = new Map<Key, { from: Key | null; at: number }>()
  async function senderOf(k: Key): Promise<Key | null> {
    const got = senders.get(k)
    if (got && (got.from || got.at > Date.now() - 600000)) return got.from
    const from = openRequest(keyPair, Buffer.from(k, 'hex'), await withTimeout(net.fetch(k), null))
    if (senders.size >= 1000) senders.clear()
    senders.set(k, { from, at: Date.now() })
    return from
  }
  const ACCEPT_FOR = 7 * 864e5 // an acceptance is announced until they confirm it, at most this long
  function requesting() {
    // Acceptances past their time, or for someone no longer a friend, are dropped so the saved state does not grow.
    for (const [k, at] of Object.entries(s.accepted ?? {})) if (s.friends[k] !== 'friend' || at <= Date.now() - ACCEPT_FOR) delete s.accepted![k]
    return [...Object.keys(s.friends).filter((k) => s.friends[k] === 'outgoing'), ...Object.keys(s.accepted ?? {})]
  }
  let published = 0
  // Search and requests show a stranger's picture without a link: a small thumbnail is published in a record of its
  // own (a key pair only we hold, which the signed card points to); the full picture arrives once linked.
  const thumbSeed = createHash('sha256').update('eleusinia-thumb:').update(keyPair.secretKey).digest()
  function publishCard() {
    if (!s.profile.handle) return
    published = Math.max(published + 1, Math.floor(Date.now() / 1000))
    const { name, handle, banner, gameArt, status, theme } = s.profile
    const thumb = s.profile.avatar ? thumbnail?.(s.profile.avatar) : null
    if (thumb) net.putShared(thumbSeed, thumb, published)
    const card = (about: string) => Buffer.from(JSON.stringify({ name, handle, about, nat: ourNat(), ...(banner && !('pic' in banner) && { banner }), ...(gameArt !== undefined && { gameArt }), ...(status && { status }), ...(theme && { theme }), // a picture banner comes with the greeting, too big for a card
      ...(thumb && { thumb: DHT.keyPair(thumbSeed).publicKey.toString('hex') }) }))
    let about = s.profile.about
    while (card(about).length > 1000) about = about.slice(0, -10) // records hold 1000 bytes; friends get it whole
    net.publish(card(about), published)
  }
  async function fetchCard(key: Key): Promise<Profile | null> {
    const value = await withTimeout(net.fetch(key), null)
    try {
      const card = JSON.parse(String(value))
      // Up to 6 hours old: a hello or a signed note says it fresher
      if ((card.nat === 'strict' || card.nat === 'ok') && !natOf.has(key)) natOf.set(key, card.nat)
      const thumb = isKey(card.thumb) ? await withTimeout(net.fetch(card.thumb), null) : null
      const avatar = thumb && thumb[0] === 0xff && thumb[1] === 0xd8 ? 'data:image/jpeg;base64,' + thumb.toString('base64') : ''
      const p = cleanProfile({ ...card, avatar })
      return p.name && p.handle ? p : null
    } catch {
      return null
    }
  }
  // Our ID card (shared/idcard.ts), so search finds us by friend ID while we are offline. Written with our claim first
  // every 6 hours (records last 48); friends' cards are kept alive the same way, so someone away for days stays
  // findable while any of their friends is online.
  let idPublished = 0
  const withTimeout = <T>(p: Promise<T>, fallback: T) => Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), 6000))])
  async function publishId() {
    const h = s.profile.handle
    if (!h) return
    idPublished = Date.now()
    const r = await withTimeout(net.getShared(idSeed(h)), null)
    const claims = withClaim(signClaim(h, keyPair), r ? readClaims(h, r.value) : [])
    await net.putShared(idSeed(h), writeClaims(claims), Math.max((r?.seq ?? 0) + 1, Math.floor(Date.now() / 1000)))
  }
  async function keepFriendsFindable() {
    for (const k of Object.keys(s.friends)) {
      const h = s.friends[k] === 'friend' ? s.profiles[k]?.handle : undefined
      if (!h) continue
      const r = await withTimeout(net.getShared(idSeed(h)), null)
      const claims = r ? readClaims(h, r.value) : []
      // Only rewritten with their own claim in it, and only with claims that verify: nothing they did not sign spreads.
      if (r && claims.some((c) => c.key === k)) await net.putShared(idSeed(h), writeClaims(claims), r.seq + 1)
    }
  }
  // Everyone whose signed claim to this friend ID is on the DHT, online or not.
  async function idOwners(handle: string): Promise<Key[]> {
    const r = await withTimeout(net.getShared(idSeed(handle)), null)
    return r ? readClaims(handle, r.value).map((c) => c.key) : []
  }

  // At most one look per person per 5 s, and looks never overlap (checkRequests reruns once if rung meanwhile).
  const STALE_ACCEPT = 30 * 60000 // longer than a DHT announcement lives
  const NEW_PER_LOOK = 20
  const knocks = new Map<Key, number>()
  function ring(key: Key, again?: number) {
    if ((knocks.get(key) ?? 0) > Date.now() - 5000) return
    knocks.set(key, Date.now())
    if (knocks.size > 1000) knocks.clear()
    checkRequests()
    if (again) setTimeout(() => s.friends[key] === 'outgoing' && checkRequests(), again)
  }
  let checking = false
  let again = false
  async function checkRequests() {
    if (checking) return void (again = true)
    if (!s.profile.handle) return
    checking = true
    try {
      let change = false
      // Keys not yet known each cost DHT reads, so a look takes a random few of them, all at once: junk keys
      // flooding our topic slow real requests down a little but cannot hold them back.
      const oneOffs = (await net.lookup(requestTopic(me)).catch(() => [] as Key[])).filter(isKey)
      const known = (k: Key) => !!senders.get(k)?.from || (senders.get(k)?.at ?? 0) > Date.now() - 600000
      const unknown = oneOffs.filter((k) => !known(k)).sort(() => Math.random() - 0.5).slice(0, NEW_PER_LOOK)
      for (const k of await Promise.all([...oneOffs.filter(known), ...unknown].map(senderOf))) {
        if (!k || k === me) continue
        const st = s.friends[k]
        if (st === 'outgoing' && (s.unfriended?.[k] ?? 0) > Date.now() - STALE_ACCEPT) continue // an acceptance from before they removed us
        if (st === 'outgoing') {
          s.friends[k] = 'friend' // they accepted
          diag('network', `request to …${k.slice(-6)} accepted`)
          change = true
          reach(k)
        } else if (!st && !declinedRecently(k)) {
          takeRequest(k)
          diag('network', `request from …${k.slice(-6)} found`)
          change = true
          const card = await fetchCard(k)
          if (card && !s.profiles[k]?.name) s.profiles[k] = card
        }
      }
      if (change) changed()
    } finally {
      checking = false
      if (again) (again = false), checkRequests() // a knock arrived during this look
    }
  }
  const announce = async () => {
    if (!s.profile.handle) return
    if (Date.now() / 1000 - published > 6 * 3600) publishCard() // records last 48 hours
    // Our ID card is now the only way search finds us, so it is written before startup counts as ready.
    const card = Date.now() - idPublished > 6 * 3600e3 ? publishId().catch(() => {}) : null
    card?.then(keepFriendsFindable).catch(() => {})
    await Promise.all([card,...topicsOf(s.profile.handle).map((t) => net.announce(t)), ...requesting().map(announceRequest), ...servers.list().map((v) => net.announce(serverTopic(v.id)))])
  }
  const ready = Promise.all([applyRelay(), announce().then(checkRequests)])
  const announcer = setInterval(announce, 5 * 60000)
  const presenceTimer = setInterval(() => presence.announce(), 60000)
  const watcher = setInterval(checkRequests, redialMs * 2) // every 30 s in use
  // A group member we have never linked with (two strict routers) would show as their key: their published card
  // names them. A few at a time, each at most hourly.
  const carded = new Map<Key, number>()
  const unnamed = () =>
    [...new Set([...ours().flatMap((g) => g.members), ...servers.list().flatMap((v) => Object.keys(v.members))])].filter((k) => k !== me && !s.profiles[k]?.name && !net.linked(k) && (carded.get(k) ?? 0) < Date.now() - 3600e3)
  async function nameUnlinked(most = 5) {
    const keys = unnamed().slice(0, most)
    for (const k of keys) carded.set(k, Date.now())
    for (let i = 0; i < keys.length; i += 5)
      await Promise.all(
        keys.slice(i, i + 5).map(async (k) => {
          const card = await countedCard(k)
          if (card && known(k) && !s.profiles[k]?.name) (s.profiles[k] = card), changed()
        }),
      )
  }
  const namer = setInterval(nameUnlinked, redialMs * 2)

  // Startup checks behind the splash (shared/startup.ts): each done when it really is, emitted at most every 200 ms
  // when something changed, until all are done or startupMs has passed. index.ts reports the update check.
  const startedAt = Date.now()
  // holding: an update is being downloaded and installed, so the splash does not give up on it (index.ts relaunches)
  let updates: Check & { holding?: boolean } = { done: true, detail: 'Updates are not checked in this copy' }
  // shortcut: a stalled update download holds the splash at most this long, then the app opens on this version
  const HOLD_MS = 5 * 60e3
  let tidied = false
  let lastStartup: StartupEvent | null = null
  const nameOf = (k: Key) => s.profiles[k]?.name || `…${k.slice(-6)}`
  function linkCheck(): Check {
    const picks = [...ours().map((g) => g.members), ...servers.lists()].flatMap(linkPick)
    const targets = [...new Set([...Object.keys(s.friends).filter((k) => s.friends[k] === 'friend'), ...picks])].filter((k) => k !== me && !s.blocked?.[k])
    // Settled: linked, or its first dial failed. Not the relay attempt that may follow: it starts at the next redial
    // (15 s in use) and waits up to 12 s for a yes, which held the splash ~14.5 s in 0.1.3 reports
    const failed = (k: Key) => (retries.get(k)?.n ?? 0) > 0
    const linked = targets.filter((k) => net.linked(k)).length
    const waiting = targets.filter((k) => !net.linked(k) && !failed(k))
    return {
      done: joined && !waiting.length,
      detail: targets.length ? `linked with ${linked} of ${linked + waiting.length} online` : 'Nobody to connect to yet',
      waiting: waiting.map((k) => `Still connecting to ${nameOf(k)}`),
    }
  }
  // A greeted conversation is caught up once their first have came and we hold all it showed of its members
  function caughtUp(x: string, h: Have | null) {
    const conv = x.slice(64)
    const ok = !!h && !members(conv).some((a) => (Number(h[a]) || 0) > (haveOf(conv)[a] ?? 0))
    if (ok) catching.delete(x)
    return ok
  }
  function startupChecks(): Record<StepId, Check> {
    const friends = Object.values(s.friends).filter((f) => f === 'friend').length
    const links = linkCheck()
    const mates = new Set([...ours().flatMap((g) => g.members), ...servers.lists().flat()].filter((k) => k !== me))
    const mateLinked = [...mates].filter((k) => net.linked(k)).length
    const left = unnamed().length + cardsOut
    const heard = !mates.size || mateHeard || (links.done && !mateLinked)
    const behind = [...new Set([...[...catching].filter(([x, h]) => !caughtUp(x, h)).map(([x]) => x.slice(0, 64)), ...servers.behind()])]
    // No prune of its own: every redial prunes, the first one as the node starts
    if (links.done && heard && !left && !behind.length && !tidied) {
      tidied = true
      diag('app', `startup checks done in ${Date.now() - startedAt} ms; app memory ${Math.round(appMemory())} MB`)
    }
    return {
      account: { done: true, detail: `${friends} friend${friends === 1 ? '' : 's'}, ${ours().length + servers.list().length} groups and servers` },
      network: { done: joined, detail: joined ? 'On the network' : 'Finding the network' },
      updates,
      links,
      presence: {
        done: heard && !left,
        detail: `${presence.online().length + mateLinked} online in your groups`,
        waiting: [...(heard ? [] : ['Still waiting to hear who is around']), ...(left ? [`Still fetching ${left} name${left === 1 ? '' : 's'}`] : [])],
      },
      catchup: { done: !behind.length, detail: `${newMsgs} new message${newMsgs === 1 ? '' : 's'}`, waiting: behind.map((k) => `Still catching up with ${nameOf(k)}`) },
      memory: { done: tidied, detail: tidied ? `${Math.round(appMemory())} MB in use` : 'Waiting for the rest' },
    }
  }
  function startupTick() {
    const e = startupEvent(startupChecks(), Date.now() - startedAt > (updates.holding ? HOLD_MS : startupMs))
    if (JSON.stringify(e) !== JSON.stringify(lastStartup)) emit(e)
    lastStartup = e
    if (!e.ready && !e.gaveUp) return
    // Which catch-ups held it up: a conversation with no answer, or one whose answer showed what we still lack
    const held = [...catching].map(([x, h]) => `…${x.slice(58, 64)} ${x.slice(64)} ${h ? `lacking ${JSON.stringify(h)} of ${JSON.stringify(haveOf(x.slice(64)))}` : 'no answer'}`)
    if (e.gaveUp) diag('app', `startup gave up after ${startupMs / 1000} s: ${e.pending.join(', ')}${held.length ? `; catch-up: ${held.join('; ')}` : ''}`)
    starting = false
    catching.clear()
    clearInterval(startupTimer)
    fallbackSweep()
  }
  const startupTimer = setInterval(startupTick, 200)
  return {
    state,
    ready,
    // The latest startup event, for a window that subscribes late
    startup: () => lastStartup ?? startupEvent(startupChecks(), false),
    // index.ts: the startup update check answered, or is installing a newer version (holding)
    updateStep(u: Check & { holding?: boolean }) {
      updates = u
    },
    // Still behind the splash: index.ts installs an update found now at once, and only offers one found later
    starting: () => !lastStartup?.ready && !lastStartup?.gaveUp,
    // The first call also takes a username and fixes the handle for good; later calls cannot change it.
    async setProfile(p: Partial<Profile> & { username?: string }) {
      const clean = cleanProfile({ ...p, handle: s.profile.handle })
      if (!clean.name) throw new Error('Please enter a display name')
      // Dropped by the check above only when too large or not a picture: say so rather than lose it quietly
      if ((p.avatar && !clean.avatar) || (p.banner && 'pic' in p.banner && !(clean.banner && 'pic' in clean.banner))) throw new Error('That picture is too large to use')
      // A GIF goes by hash, so it must be here to hand out (the picker added it)
      for (const g of [clean.gif, clean.banner && 'gif' in clean.banner && clean.banner.gif]) if (g && !files.publish(g.h)) throw new Error('That GIF is not on this computer any more: choose it again')
      const fresh = !clean.handle
      if (fresh) {
        const username = normHandle(String(p.username ?? ''))
        if (!isUsername(username)) throw new Error('Usernames are 2 to 20 characters: letters, numbers, dots and underscores')
        // Re-rolled if someone online already uses that exact ID. People who are offline cannot be checked.
        for (let i = 0; i < 5; i++) {
          clean.handle = username + '#' + String(randomInt(10000)).padStart(4, '0')
          if (!(await idOwners(clean.handle)).length) break
        }
      }
      s.profile = clean
      changed()
      publishCard()
      for (const k of net.keys()) if (wants(k)) hi(k)
      presence.announce() // members not linked with us see the new version and fetch the card
      if (fresh) await Promise.all([announce(), publishId().catch(() => {})]) // so the ID can be found as soon as setup finishes
    },
    // People matching what has been typed so far: an exact friend ID (online, or offline through their ID card), or
    // (from 4 letters) usernames of people online starting with it. Nothing central keeps IDs unique, so one ID can
    // match several people; the user picks.
    async findFriend(text: string) {
      const q = normHandle(String(text)).slice(0, 25)
      const user = q.split('#')[0]
      const exact = isHandle(q)
      if (!exact && (user.length < 4 || !isUsername(user))) return []
      const [around, owners] = await Promise.all([exact ? [] : net.lookup(prefixTopic(user)), exact ? idOwners(q) : Promise.resolve([] as Key[])])
      const keys = [...new Set([...around, ...owners])].filter((k) => k !== me).slice(0, 8)
      // Contacts as we know them; anyone else from their published card, with its thumbnail (strangers cannot link,
      // and dialing them would only ring their door before any request exists). linked: whether we have a link now.
      const best = async (key: Key) => {
        const profile = (known(key) && s.profiles[key]) || (await fetchCard(key)) || cleanProfile(null)
        return { profile, linked: net.linked(key) }
      }
      const found = await Promise.all(
        // Found by exact ID we know which ID they announced; found by prefix we only have their own word for it.
        keys.map(async (key) => {
          const { profile, linked } = await best(key)
          return { key, linked, profile: exact ? { ...profile, handle: q } : profile }
        }),
      )
      return exact ? found : found.filter((f) => f.profile.handle.startsWith(q))
    },
    idOwners: (handle: string) => (isHandle(handle) ? idOwners(handle) : Promise.resolve([] as Key[])),
    // Sends a friend request to one exact person, or accepts theirs. `profile` labels the pending request.
    addFriend(key: Key, profile?: Profile) {
      if (s.blocked?.[key]) delete s.blocked[key]
      if (!isKey(key) || key === me) throw new Error('That is not someone you can add')
      if (profile) s.profiles[key] ??= cleanProfile(profile)
      if (s.declined) delete s.declined[key]
      delete s.requestedAt?.[key]
      const accepting = s.friends[key] === 'incoming'
      if (accepting) {
        s.friends[key] = 'friend'
        s.accepted = { ...s.accepted, [key]: Date.now() }
      } else if (!s.friends[key]) s.friends[key] = 'outgoing'
      changed()
      // Accepting: they let us in (we are someone they asked), so the link and the friendship are immediate. Asking: the
      // request is announced first (it also reaches them when no link ever can), then our dial rings their door.
      const announced = announceRequest(key).catch(() => {})
      if (accepting) reach(key)
      else announced.then(() => reach(key))
    },
    // Declines every waiting request at once, as after a flood of made-up ones; they stay ignored for 30 days.
    declineAll() {
      for (const k of Object.keys(s.friends)) {
        if (s.friends[k] !== 'incoming') continue
        delete s.friends[k]
        s.declined = { ...s.declined, [k]: Date.now() }
        if (!known(k)) delete s.profiles[k], net.drop(k)
      }
      s.requestedAt = {}
      changed()
    },
    removeFriend(key: Key) {
      delete s.friends[key]
      delete s.requestedAt?.[key]
      if (s.accepted) delete s.accepted[key]
      s.declined = { ...s.declined, [key]: Date.now() } // their still-announced request must not come back
      if (!known(key)) {
        delete s.profiles[key]
        net.drop(key)
      } else hi(key) // still linked through a group: tell them, so they stop treating us as a friend
      changed()
    },
    createGroup(name: string, others: Key[]) {
      const nonce = randomBytes(16).toString('hex')
      const id = groupIdOf(me, nonce)
      const members = [...new Set(others.filter((k) => s.friends[k] === 'friend'))]
      if (members.length >= 100) throw new Error('A group can have at most 100 members') // every peer rejects a bigger one (validGroup)
      const adds = Object.fromEntries(members.map((k) => [k, signAdd(id, k, keyPair)]))
      const look = { id, name: String(name).slice(0, 100), updatedAt: Date.now() }
      const g = mergeGroup(undefined, { ...look, members: [me, ...members], adds, owner: me, nonce, edit: signEdit(look, keyPair) })
      s.groups[id] = g
      changed()
      spread(g)
      return g.id
    },
    // A new picture for a group (or '' to go back to its letter), told to every member like any other change.
    setGroupPicture(id: string, avatar: string) {
      if (avatar !== '' && !isPicture(avatar)) throw new Error('That picture cannot be used')
      editGroup(id, (g) => ({ name: g.name, avatar }))
    },
    // A new name, signed and spread like a picture change; any member may rename, as any may change the picture.
    renameGroup(id: string, name: string) {
      const n = typeof name === 'string' ? name.trim().slice(0, 100) : ''
      if (!n) throw new Error('A group needs a name')
      editGroup(id, (g) => ({ name: n, avatar: g.avatar ?? '' }))
    },
    addToGroup(id: string, key: Key) {
      const g = Object.hasOwn(s.groups, id) ? s.groups[id] : undefined
      if (!g || s.friends[key] !== 'friend' || g.members.includes(key) || g.removed?.[key]) return
      if (g.members.length >= 100) throw new Error('A group can have at most 100 members')
      const adds = { ...g.adds, [key]: signAdd(id, key, keyPair) }
      s.groups[id] = mergeGroup(g, { ...g, members: [...g.members, key], adds })
      changed()
      spread(s.groups[id])
    },
    // The newest `limit` messages by time, and how many there are in all, so the window only holds what it shows.
    // Everything in a conversation counts as read: its messages and missed calls.
    markRead(conv: string) {
      if (!s.unread?.[conv]) return
      delete s.unread[conv]
      saveSoon()
      push()
    },
    // A call in a conversation that came and went without us (call.ts sees it): counted like an unread message.
    missedCall(conv: string) {
      if (!members(conv).length) return
      s.unread = { ...s.unread, [conv]: (s.unread?.[conv] ?? 0) + 1 }
      s.lastAt = { ...s.lastAt, [conv]: Date.now() }
      saveSoon()
      push()
    },
    // Blocking ends a friendship, turns away their requests and links, and leaves their messages uncounted
    // (the page hides them). In a shared group they stay a member: only the owner can remove them.
    block(key: Key) {
      if (!isKey(key) || key === me) throw new Error('Cannot block that')
      if (s.friends[key]) this.removeFriend(key)
      s.blocked = { ...s.blocked, [key]: Date.now() }
      if (!inGroupWith(key)) net.drop(key)
      changed()
    },
    unblock(key: Key) {
      if (!s.blocked?.[key]) return
      delete s.blocked[key]
      delete s.declined?.[key]
      changed()
    },
    // Older history of a group we joined after it, from up to two linked members; it arrives as messages.
    older(conv: string) {
      const upTo = members(conv).length ? tailOf(conv) : {}
      if (!Object.keys(upTo).length) return false
      for (const k of few(members(conv).filter((k) => k !== me && net.linked(k)), 2)) net.send(k, { t: 'older', conv, upTo })
      return true
    },
    // A picture the window was given as eleusinia-pic://<id>, for index.ts to serve.
    picture: (id: string) => (/^[0-9a-f]{32}$/.test(id) && existsSync(join(pics, id)) ? readFileSync(join(pics, id), 'utf8') : null),
    history(conv: string, limit = Infinity) {
      if (!members(conv).length) return { msgs: [], acked: 0, total: 0 }
      members(conv).forEach(need) // looking at a conversation is a reason to reach its people
      const all = msgsOf(conv)
      const n = Math.max(1, Number(limit) || 1)
      const earlier = Object.keys(tailOf(conv)).length > 0 // older history on other members' computers, by request
      // Folded and sorted once per change, not on every look (opening the chat, loading earlier messages)
      let shown = sorted.get(conv)
      if (!shown) sorted.set(conv, (shown = fold(all, mayDel(conv)).filter((m) => !m.deleted).sort((a, b) => a.ts - b.ts)))
      return { msgs: shown.slice(-n), acked: s.acked[conv] ?? 0, total: shown.length, earlier }
    },
    // Works with nobody online: the message is logged now and synced whenever a member connects.
    // refs: files added with addFile or addBytes first, so we can hand them to whoever asks.
    // link: a preview of a link in the text (main's previewLink), signed with the message.
    send(conv: string, text: string, refs?: FileRef[], link?: unknown) {
      const withFiles = refs !== undefined && refs.length > 0
      if (withFiles && (!validFiles(refs) || refs.some((f) => files.status(f.h).state !== 'done'))) throw new Error('Cannot send those files')
      if (!members(conv).length || !servers.maySend(conv, me) || typeof text !== 'string' || (!text && !withFiles) || text.length > MAX_TEXT) throw new Error('Cannot send that')
      post(conv, text, withFiles ? refs.map(({ h, n, s, t, th }) => ({ h, n, s, t, ...(th && { th }) })) : undefined, link)
    },
    // Edits, deletes and reactions (shared/edits.ts): each is our next message carrying the change, with short words
    // in its text for copies from before them. Arguments come from the page: all checked here.
    // Our own message n, within EDIT_WINDOW of writing it; link as in send.
    editMessage(conv: string, n: number, text: string, link?: unknown) {
      const t = members(conv).length && servers.maySend(conv, me) && Number.isSafeInteger(n) ? shownOf(conv, me, n) : null
      if (!t || t.deleted || Date.now() - t.ts > EDIT_WINDOW) throw new Error('Cannot edit that message')
      if (typeof text !== 'string' || !text || text.length > MAX_TEXT) throw new Error('Cannot send that')
      if (text === t.text) return false
      post(conv, text, undefined, link, { k: 'edit', a: me, n })
      return true
    },
    // Our own message, or in a server channel someone's we may moderate
    deleteMessage(conv: string, a: Key, n: number) {
      const t = members(conv).length && isKey(a) && Number.isSafeInteger(n) ? shownOf(conv, a, n) : null
      const mod = servers.isChannel(conv) && servers.mayModerate(conv, me, a)
      if (!t || t.deleted || !(mod || (a === me && servers.maySend(conv, me)))) throw new Error('Cannot delete that message')
      post(conv, 'deleted a message', undefined, undefined, { k: 'del', a, n })
      return true
    },
    // on false takes our reaction off; false when there is nothing to change
    react(conv: string, a: Key, n: number, emoji: string, on: boolean) {
      const t = members(conv).length && servers.maySend(conv, me) && isKey(a) && Number.isSafeInteger(n) ? shownOf(conv, a, n) : null
      if (!t || t.deleted || !isEmoji(emoji) || typeof on !== 'boolean') throw new Error('Cannot react to that')
      const rs = t.reactions ?? {}
      if (!!rs[emoji]?.includes(me) === on) return false
      // The caps fold applies (10 of ours on a message, 20 different emoji on it): past them a reaction would not show
      if (on && (Object.values(rs).filter((ks) => ks.includes(me)).length >= 10 || (!rs[emoji] && Object.keys(rs).length >= 20))) throw new Error('Too many reactions on that message')
      post(conv, on ? `reacted ${emoji}` : `removed ${emoji}`, undefined, undefined, { k: 'react', a, n, e: emoji, ...(!on && { on: false as const }) })
      return true
    },
    // Servers (servers.ts): ours, a new one, and any change to one as a signed op (shared/server.ts kinds and bodies).
    // A channel's messages (text or voice) go through send and history with `${serverId}.${channelId}` as the conversation.
    servers: () => servers.list(),
    createServer(name: string) {
      const id = servers.create(name)
      net.announce(serverTopic(id))
      return id
    },
    // Accepted ops, newest first (at most 500), for the settings page; empty without viewAuditLog
    serverAudit: (id: string) => servers.audit(String(id)),
    serverAct(id: string, kind: string, body: unknown) {
      if (kind === 'server.edit') for (const g of [(body as any)?.gif, (body as any)?.banner?.gif]) if (isGifRef(g) && !files.publish(g.h)) throw new Error('That GIF is not on this computer any more: choose it again')
      servers.act(String(id), String(kind), body)
      pushSoon()
    },
    // A new invite in the log and its link: us and one other member we are linked with as the contacts.
    createInvite(id: string, opts: { expires?: number; maxUses?: number } = {}) {
      const { body, secret } = newInvite({ expires: opts?.expires, maxUses: opts?.maxUses })
      servers.act(String(id), 'invite.add', body)
      pushSoon()
      const other = servers.members(String(id)).find((k) => k !== me && net.linked(k))
      return makeInvite({ server: String(id), invite: body.id, secret, contacts: other ? [me, other] : [me] })
    },
    // Resolves once we are a member, or fails with why the members said no (or that nobody answered within a minute).
    joinServer(text: string): Promise<{ server: string }> {
      const link = parseInvite(text)
      if (!link) return Promise.reject(new Error('That is not an invite link'))
      const joined = { server: link.server }
      if (servers.members(link.server).includes(me)) return Promise.resolve(joined)
      if (pending.has(link.server)) return Promise.reject(new Error('Already joining that server'))
      return new Promise((resolve, reject) => {
        const tick = () => j.to.forEach((k) => !j.no.has(k) && askJoin(j, k))
        const timer = setInterval(tick, 2000)
        const stop = setTimeout(() => j.done(new Error(j.why ? JOIN_NO[j.why] : 'No member of that server answered')), JOIN_WAIT)
        const j: Joining = {
          link,
          to: askOrder(link.contacts, [], me),
          no: new Map(),
          done(err) {
            clearInterval(timer)
            clearTimeout(stop)
            pending.delete(link.server)
            if (err) reject(err)
            else resolve(joined)
          },
        }
        pending.set(link.server, j)
        // Announced before the first dial: the member we knock on looks for us there
        net.announce(joinTopic(link.server)).then(tick)
        net.lookup(serverTopic(link.server)).then((found) => ((j.to = askOrder(j.to, found, me)), tick()), () => {})
      })
    },
    // What an invite card shows: from our own replay when we are in that server, else from a contact in the link we
    // are linked with (5 s at most); null when neither can tell.
    invitePreview(text: string): Promise<(InviteCard & { member: boolean }) | null> {
      const link = parseInvite(text)
      if (!link) return Promise.resolve(null)
      const sv = servers.state(link.server)
      if (sv && Object.hasOwn(sv.members, me)) return Promise.resolve({ ...inviteCard(sv, link.invite, onlineIn(sv), Date.now()), member: true })
      const to = link.contacts.find((k) => k !== me && net.linked(k) && known(k))
      if (!to) return Promise.resolve(null)
      return new Promise((resolve) => {
        const id = to + link.server
        const done = (c: InviteCard | null) => (clearTimeout(timer), resolve(c && { ...c, member: false }))
        const timer = setTimeout(() => {
          const left = (cardWaits.get(id) ?? []).filter((x) => x !== done)
          if (left.length) cardWaits.set(id, left)
          else cardWaits.delete(id)
          resolve(null)
        }, 5000)
        if (!cardWaits.has(id)) {
          if (cardWaits.size > 100) return done(null) // shortcut: at most 100 servers asked at once, plenty for one chat
          net.send(to, { t: 'inviteInfo', server: link.server, invite: link.invite, key: me, proof: joinProof(link.server, link.invite, me, link.secret) })
        }
        cardWaits.set(id, [...(cardWaits.get(id) ?? []), done])
      })
    },
    // Asks a fellow member to join a voice channel's call with us. True once sent; false when they could not be
    // reached within 2 minutes (dialled like a call signal's recipient meanwhile).
    poke(server: string, channel: string, key: Key): Promise<boolean> {
      if (key === me || !servers.callMembers(`${server}.${channel}`)?.includes(key)) throw new Error('They cannot join that voice channel')
      const w: Wire = { t: 'poke', server, channel }
      if (net.linked(key)) return net.send(key, w), Promise.resolve(true)
      return new Promise((resolve) => {
        const p = { w, sent: () => (clearTimeout(timer), resolve(true)) }
        const timer = setTimeout(() => {
          const left = (toPoke.get(key) ?? []).filter((x) => x !== p)
          if (left.length) toPoke.set(key, left)
          else toPoke.delete(key)
          resolve(false)
        }, POKE_WAIT)
        toPoke.set(key, [...(toPoke.get(key) ?? []), p])
        demand.set(key, demand.get(key) ?? Date.now())
        if (due(key)) net.dial(key)
      })
    },
    // Only the owner can remove someone; like leaving, it is signed and permanent. Everyone, the removed member
    // included, is told, and anyone only they had added drops out with them until a member adds them again.
    removeFromGroup(id: string, key: Key) {
      const g = Object.hasOwn(s.groups, id) ? s.groups[id] : undefined
      if (!g || g.owner !== me || key === me || !g.members.includes(key)) return
      s.groups[id] = mergeGroup(g, { ...g, removed: { ...g.removed, [key]: signRemoved(id, key, keyPair) } })
      changed()
      for (const k of g.members) if (k !== me) net.send(k, { t: 'group', g: s.groups[id] })
    },
    // Leaving is signed and permanent. The group's messages are deleted from this computer.
    leaveGroup(id: string) {
      const g = Object.hasOwn(s.groups, id) ? s.groups[id] : undefined
      if (!g || !g.members.includes(me)) return
      s.groups[id] = mergeGroup(g, { ...g, left: { ...g.left, [me]: signLeft(id, keyPair) } })
      forget(id)
      rmSync(logFile(id), { force: true })
      files.forgetConv(id)
      changed()
      for (const k of g.members) if (k !== me) net.send(k, { t: 'group', g: s.groups[id] })
    },
    // Leaves every group, tells online friends, then erases this account's identity, friends, groups and
    // messages from this computer. The caller restarts the app afterwards.
    async deleteAccount() {
      for (const g of ours()) this.leaveGroup(g.id)
      for (const k of net.keys()) if (s.friends[k] === 'friend') net.send(k, { t: 'gone' })
      await new Promise((r) => setTimeout(r, 1500)) // let those notices leave before the links close
      await this.destroy()
      for (const f of ['state.json', 'state.json.tmp', 'identity.json', 'msgs', 'files', 'pictures', 'confirmed', 'servers']) rmSync(join(dir, f), { recursive: true, force: true })
    },
    signal(conv: string, to: Key | null, data: unknown) {
      if (noDirect && (data as { k?: string })?.k === 'ice') return
      const ms = callers(conv)
      if (!ms.includes(me)) return
      for (const k of ms) if (k !== me && (!to || to === k)) net.send(k, { t: 'call', conv, data }), used.set(k, Date.now()), need(k)
      if (to) signalled.set(to, Date.now())
      // Whoever a signal is addressed to is in the call with us: sought out even when not a friend, and dialled now.
      if (to && to !== me && ms.includes(to) && !net.linked(to)) {
        demand.set(to, demand.get(to) ?? Date.now())
        if (due(to)) net.dial(to)
      }
      // Our own group or voice channel call, told in our presence note so members not linked with us see it too. Never a direct call.
      const k = (data as { k?: string })?.k
      if (!to && (k === 'join' || k === 'leave')) callIn(me, conv, k === 'leave')
      if (!to && (k === 'join' || k === 'leave')) presence.inGroupCall(k === 'join' && (Object.hasOwn(s.groups, conv) || servers.isChannel(conv)) ? conv : null)
    },
    // A UDP port on this machine that carries a call with `key` over the peer link (see relay.ts).
    relayOpen: (key: Key) => (known(key) ? relay.open(key) : null),
    relayClose: (key: Key) => relay.close(key),
    ping: () => net.ping(),
    // Testing only (index.ts allows it on a local test DHT): closes the chat link with a peer, as a network blip does.
    dropLink: (key: Key) => net.drop(key),
    // Upload speed in kbps: about 1 MB of filler sent to a call member over the chat link, timed until they confirm
    // it all arrived. Bounded by their download too, which is what a stream to them would face. Null if they do not answer.
    async probe(key: Key) {
      if (!known(key) || !net.linked(key) || relayedVia.has(key)) return null // a relay would refuse the burst
      if (testUploadKbps) return testUploadKbps
      const id = ++probeId
      const chunk = randomBytes(48 * 1024).toString('base64')
      const start = performance.now()
      const done = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => (probes.delete(id), resolve(false)), 15000)
        probes.set(id, () => (clearTimeout(timer), probes.delete(id), resolve(true)))
      })
      let sent = 0
      while (sent < PROBE_BYTES) {
        net.send(key, { t: 'probe', id, d: chunk })
        sent += chunk.length
      }
      net.send(key, { t: 'probe', id, end: true })
      if (!(await done)) return null
      return Math.round((sent * 8) / (performance.now() - start))
    },
    // Shared files: sending one from where it is, or as bytes (a picture without its metadata, or pasted).
    addFile: (path: string) => files.addPath(String(path)),
    addBytes: (name: string, type: string, data: Uint8Array) => files.addBytes(String(name), String(type), data),
    // saveTo: where the user chose to save it (asked in the main process); without one it goes to the picture cache.
    download: (h: string, saveTo?: string) => files.fetch(String(h), saveTo),
    fileStatus: (hs: string[]) => (Array.isArray(hs) ? hs.slice(0, 500).map((h) => files.status(String(h))) : []),
    filePath: (h: string) => files.pathOf(String(h)),
    // A person's or server's GIF the window shows: fetched by hash (files.ts open entries). by: whose it is.
    openGif: (g: GifRef, by?: Key) => (isGifRef(g) ? files.openGif(g.h, g.s, [g.by, by].find(isKey) ?? me) : null),
    // The GIF picker's own GIFs: starred ones, then the most recently used ones here (sent, received, picked)
    localGifs() {
      const recent = files.gifs()
      const stars = (s.settings.gifStars ?? []).map((h) => files.status(h)).filter((f) => f.state === 'done')
      return { stars: stars.map((f) => ({ h: f.h, n: f.h.slice(0, 12) + '.gif', s: f.size, t: 'image/gif' })), recent }
    },
    starGif(h: string, on: boolean) {
      if (!/^[0-9a-f]{64}$/.test(String(h)) || (on && !files.keep(String(h)))) return
      const rest = (s.settings.gifStars ?? []).filter((x) => x !== h)
      s.settings.gifStars = on ? [String(h), ...rest].slice(0, 200) : rest
      changed()
    },
    cacheSize: () => files.cacheBytes(),
    clearCache: () => files.clearCache(),
    // What we are playing now, from main/activity.ts (null: nothing).
    setActivity(game: Game | null) {
      mine = game
      shareActivity()
      pushSoon()
    },
    async setSettings(p: Partial<Settings>) {
      for (const k of KEY_SETTINGS) if (p[k] !== undefined && !isKeyList(p[k])) throw new Error('Those settings are not valid')
      Object.assign(s.settings, p)
      changed()
      if (p.activity) shareActivity()
      if (p.cacheMB !== undefined) files.trim()
      if (p.suggest) announce().catch(() => {}) // turned off, the announcements lapse within about 20 minutes
    },
    // Queues a problem or crash report for the developers. It is checked and scrubbed here (shared/reports.ts) as
    // well as at the inbox, then sent whenever the inbox is reachable.
    // id: given for a log pull's answer, so the same pull is stored once at the inbox
    report(r: Omit<Report, 'id' | 'at'>, id = randomBytes(8).toString('hex')) {
      const clean = cleanReport({ ...r, id, at: Date.now() })
      if (!clean) throw new Error('That report cannot be sent')
      mkdirSync(outbox, { recursive: true })
      writeFileSync(join(outbox, clean.id + '.json'), JSON.stringify(clean))
      push()
      if (inbox) retries.delete(inbox) // a new report is worth trying at once
      deliver()
      return clean.id
    },
    // Writes pending changes now, for when the app is ended without destroy (Windows shutting down).
    flush: () => saving && (clearTimeout(saving), (saving = null), save()),
    // Forwarding signals from the window (call.ts, as streamer or viewer), to a call mate or to our own forwarder
    fwd(to: Key, d: unknown) {
      const m = cleanFwd(d)
      if (m && isKey(to) && (mate(to) || fwdServer(to))) sendFwd(to, m)
    },
    // A viewer seated on a server forwarder links to it, so its offer can reach us (call.ts, from the share signal)
    fwdLink: (to: Key) => void (isKey(to) && fwdServer(to) && net.dial(to)),
    // Whether our main process lags too long to forward well (forwarder.ts): the window then asks to drop out
    fwdLagging: () => !!forwarder?.lagging(),
    // Testing only (index.ts: local test DHT): loss on our forwarder's lines in percent, or this process kept busy (`busy`
    // ms of every 100 ms for `ms`), which makes the forwarder lag for real: the smoke run's bad lines and overload
    testFwd(o: { inbound?: number; outbound?: number; busy?: number; ms?: number }) {
      forwarder?.testLoss({ inbound: num(o?.inbound, 100) ?? 0, outbound: num(o?.outbound, 100) ?? 0 })
      const busy = num(o?.busy, 95)
      if (!busy) return
      // Atomics.wait blocks the thread like real work would; an empty busy loop is dropped by the bundler
      const cell = new Int32Array(new SharedArrayBuffer(4))
      const t = setInterval(() => Atomics.wait(cell, 0, 0, busy), 100)
      setTimeout(() => clearInterval(t), num(o?.ms, 120000) ?? 0)
    },
    async destroy() {
      stopped = true
      forwarder?.close()
      if (saving) clearTimeout(saving), save()
      if (sharing) clearTimeout(sharing)
      if (pushing) clearTimeout(pushing)
      clearInterval(timer)
      clearInterval(delivery)
      clearInterval(pulls)
      clearInterval(announcer)
      clearInterval(presenceTimer)
      clearInterval(playClock)
      clearInterval(measurer)
      if (preDialing) clearTimeout(preDialing)
      for (const t of floodRetry.values()) clearTimeout(t)
      presence.destroy()
      servers.destroy()
      for (const j of pending.values()) j.done(new Error('Closed'))
      clearInterval(watcher)
      clearInterval(namer)
      clearInterval(startupTimer)
      clearInterval(probeReset)
      clearInterval(receiptTimer)
      relay.closeAll()
      files.destroy()
      await net.destroy()
    },
  }
}
