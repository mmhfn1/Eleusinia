import { type FormEvent, type KeyboardEvent, useEffect, useReducer, useRef, useState } from 'react'
import { type Offset, clampOffset, cropRect } from '../shared/crop'
import { usable } from '../shared/devices'
import { type Group, type Key, type Profile, type State, dmId, keyTail, mutedNow, statusOf } from '../shared/protocol'
import * as call from './call'
import { Avatar, BannerArt, BannerPick, CopyButton, Dialog, Emblem, GroupEmblem, Icon, Splitter, ThemeLayer, VerifiedSeal, leftWidth, rightWidth, Wordmark, gifPicture, useAccent, useWidth } from './ui'
import { GifPicker, type Picked, gifFile } from './Gifs'
import { Chat } from './Chat'
import { CameraDialog, Oculus, PersonVolume, Pip, RingBar, ShareDialog, Stage, VoiceMark, VoiceSignal } from './Media'
import { DeleteAccount, ReportDialog, SettingsDialog } from './Settings'
import { ActivityLine, ProfileActivity, liveOf } from './Activity'
import { MemberRow, Server, Speaking, channelOf, newId } from './Server'
import { ProfileBanner, ProfilePop } from './Profile'
import { type Modal, NOBODY, type People, type Run, api, card, groupName, labelOf } from './common'
import { REACH_WORDS, callWords, forwardingWords, reachOf, routeWords } from '../shared/reach'
import { ContextMenu, type Item, Rail, railDms, useMenus } from './Rail'
import { Splash, StillConnecting } from './Splash'
import { ActivityNotices, DmList, callName, observe as observeFeed, voiceWords } from './Lists'
import { PersonPanel, PlayDays, RecentlyPlayed, ShowcaseView } from './Person'
import { TOGETHER_TICK, tick as tickTogether } from './together'

type Poke = { from: Key; server: string; channel: string }
// "Ann invites you to Lounge in Ashen Vanguard", or null when that is not a channel we can see.
function pokeText(s: State | null, p: Poke) {
  const sv = s?.servers[p.server]
  const ch = sv?.channels.find((c) => c.id === p.channel)
  if (!s || !sv || !ch) return null
  return `${s.settings.nicknames?.[p.from] || sv.members[p.from]?.nick || labelOf(s.profiles[p.from] ?? NOBODY, p.from)} invites you to ${ch.name} in ${sv.name}`
}

// The splash covers the window until startup is done; the app loads and takes events underneath, out of reach meanwhile.
export default function Root() {
  const [loaded, setLoaded] = useState(false)
  const [after, setAfter] = useState<string[] | null>(null) // set once the splash has closed: who is still connecting
  return (
    <>
      <div style={{ display: 'contents' }} inert={!after}>
        <App loaded={() => setLoaded(true)} />
        {after && <StillConnecting first={after} />}
      </div>
      {!after && (
        <Splash loaded={loaded} closed={setAfter}>
          <TitleBar place="" />
        </Splash>
      )}
    </>
  )
}

function App({ loaded }: { loaded: () => void }) {
  useEffect(() => void (latest.current && observeFeed(latest.current)))
  useEffect(() => {
    const t = setInterval(() => latest.current && tickTogether(latest.current), TOGETHER_TICK)
    return () => clearInterval(t)
  }, [])
  const [st, setSt] = useState<State | null>(null)
  const [sel, setSel] = useState<string | null>(null)
  const [modal, setModal] = useState<Modal>(null)
  const [editing, setEditing] = useState(false)
  const [err, setErr] = useState('')
  const [update, setUpdate] = useState<string | null>(null) // a downloaded version waiting for a restart
  const [poke, setPoke] = useState<Poke | null>(null) // the latest poke into a voice channel, for 2 minutes
  const latest = useRef<State | null>(null) // for events, which arrive outside a render
  const [, tick] = useReducer((n: number) => n + 1, 0)
  // Where you have been, for the mouse's back and forward buttons (mouse 4 and 5).
  const trail = useRef({ back: [] as (string | null)[], forward: [] as (string | null)[], at: null as string | null })
  trail.current.at = sel
  const go = (c: string | null) => {
    const t = trail.current
    if (c === t.at) return
    t.back.push(t.at)
    t.forward = []
    setSel(c)
  }
  // Back and forward through where we have been: the title bar's arrows and the mouse's own buttons
  const stepTrail = (back: boolean) => {
    const t = trail.current
    const [from, to] = back ? [t.back, t.forward] : [t.forward, t.back]
    if (!from.length) return
    to.push(t.at)
    setSel(from.pop()!)
  }
  useEffect(() => {
    const step = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return
      e.preventDefault()
      stepTrail(e.button === 3)
    }
    window.addEventListener('mouseup', step)
    return () => window.removeEventListener('mouseup', step)
  }, [])

  // Ctrl K (Cmd K) also opens the Eleusinia menu from anywhere: an unadvertised shortcut, kept for those who find it.
  useEffect(() => {
    const key = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') e.preventDefault(), setModal((m) => (m?.kind === 'menu' ? null : { kind: 'menu' }))
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])

  useEffect(() => {
    const got = (s: State) => {
      latest.current = s
      setSt(s)
      loaded()
      call.onState(s)
    }
    const poked = (p: Poke) => {
      const text = pokeText(latest.current, p)
      // An ignored person's pokes show nothing and make no sound
      if (!text || latest.current!.settings.ignored?.includes(p.from)) return
      if (statusOf(latest.current!.profile)?.quiet) return // our status asks for quiet
      call.cue('poke')
      setPoke(p)
      setTimeout(() => setPoke((x) => (x === p ? null : x)), 120000)
      // The toast shows while the window has focus; the desktop notice is for when it has not, unless muted
      if (!document.hasFocus() && !mutedNow(latest.current!.settings, p.server) && !mutedNow(latest.current!.settings, `${p.server}.${p.channel}`)) new Notification('Eleusinia', { body: text })
    }
    api.call('state').then(got)
    call.onChange(tick)
    return api.on((e) => {
      if (e.type === 'state') got(e.state)
      if (e.type === 'call') call.onSignal(e.from, e.conv, e.data)
      if (e.type === 'fwd') call.onFwd(e.from, e.data)
      if (e.type === 'hotkey') call.onHotkey(e.action, e.down)
      if (e.type === 'update') setUpdate(e.version)
      if (e.type === 'poke') poked({ from: e.from, server: e.server, channel: e.channel })
      if (e.type === 'voiceOrder') call.onOrder(e)
    })
  }, [])

  // A new friend request shows as a desktop notification, so it is not missed while Eleusinia is in the background.
  const asked = useRef<Set<Key> | null>(null)
  useEffect(() => {
    if (!st) return
    const now = new Set(Object.keys(st.friends).filter((k) => st.friends[k] === 'incoming'))
    if (asked.current) for (const k of now) if (!asked.current.has(k)) new Notification('Eleusinia', { body: `${labelOf(st.profiles[k] ?? NOBODY, k)} wants to be friends` })
    asked.current = now
  }, [st])

  if (!st) return null
  if (!st.profile.handle || editing)
    return (
      <>
        <TitleBar place={st.profile.handle ? 'Edit profile' : 'Create your account'} />
        <ProfileForm st={st} first={!st.profile.handle} done={() => setEditing(false)} />
      </>
    )

  // Runs an action and shows its failure instead of swallowing it.
  const run: Run = (p) => p.then(() => setErr(''), (e) => setErr(String(e.message ?? e).replace(/^.*Error: /, '')))
  const prof = (k: Key) => (k === st.me ? st.profile : (st.profiles[k] ?? NOBODY))
  const people: People = {
    prof,
    name: (k) => st.settings.nicknames?.[k] || labelOf(prof(k), k),
    user: (k) => (
      <button key={k} className="user" onClick={(e) => people.show(k, e.currentTarget)}>
        {people.name(k)}
      </button>
    ),
    // Linked, or a group member known online from their presence note
    isOnline: (k) => k === st.me || st.online.includes(k) || st.present.includes(k),
    // Clicking the same person again closes their panel.
    show: (k, from) => setModal((m) => (!from ? { kind: 'card', k } : m?.kind === 'pop' && m.k === k && m.from === from ? null : { kind: 'pop', k, from })),
  }
  // A server is open as its id, or as `${server}.${channel}` (also that channel's conversation and call).
  const serverOf = (c: string) => st.servers?.[c.split('.')[0]]
  const sv = sel ? serverOf(sel) : undefined
  // A conversation that no longer exists (friend removed, server left) falls back to Home.
  const open = sel && (st.groups[sel] || sv || st.friends[sel.split('_').find((k) => k !== st.me)!] === 'friend') ? sel : null
  const other = (c: string) => c.split('_').find((k) => k !== st.me)!
  const convName = (c: string) => {
    const s = serverOf(c)
    const ch = s?.channels.find((x) => x.id === (c.split('.')[1] ?? channelOf(s)))
    if (s) return ch ? `${s.name} · ${ch.kind === 'text' ? '#' : ''}${ch.name}` : s.name
    return st.groups[c] ? groupName(st.groups[c]) : people.name(other(c))
  }

  const place = open ? convName(open) : 'Friends'
  const callAway = call.conv && call.conv !== open ? call.conv : null
  // Direct calls ringing for us, shown wherever we are (the open conversation shows its own); joining one opens it.
  const incoming = call.ringingCalls().filter((c) => c !== open && st.friends[other(c)] === 'friend' && !st.settings.ignored?.includes(other(c)))
  // "In a call in Raid", but "with Ann" for a direct call
  const callLabel = callAway && `${st.groups[callAway] || st.servers[callAway.split('.')[0]] ? 'in' : 'with'} ${convName(callAway)}`
  // The voice bar names a channel call "Raid · Ashen Vanguard"
  const callWhere = (c: string) => {
    const s = serverOf(c)
    const ch = s?.channels.find((x) => x.id === c.split('.')[1])
    return s && ch ? `${ch.name} · ${s.name}` : convName(c)
  }
  return (
    <>
    <TitleBar place={place} call={callAway ? { name: callLabel!, back: () => go(callAway) } : undefined} nav={{ step: stepTrail, find: () => setModal({ kind: 'menu' }) }} />
    <div className="app">
      <Rail st={st} people={people} open={open} go={go} show={setModal} run={run} />
      {sv ? (
        <Server key={sv.id} st={st} sv={sv} channel={open!.split('.')[1]} people={people} run={run} go={go} show={setModal} />
      ) : open ? (
        <Conversation key={open} st={st} conv={open} people={people} run={run} go={go} show={setModal} />
      ) : (
        <Home st={st} people={people} run={run} open={go} ring={(c) => (go(c), run(call.join(c)))} showModal={setModal} />
      )}
      <ActivityNotices st={st} people={people} go={go} />
      <Bars st={st} people={people} where={call.conv ? callWhere(call.conv) : ''} back={() => call.conv && go(call.conv)} show={setModal} />
      <div className="pip-layer">
        <Pip st={st} name={people.name} back={() => call.conv && go(call.conv)} />
      </div>
      {incoming.length > 0 && (
        <div className="incoming-calls">
          {incoming.map((c) => (
            <RingBar key={c} conv={c} who={other(c)} st={st} name={people.name} join={(muted) => (go(c), run(call.join(c).then(() => muted && !call.muted && call.toggleMute())))} />
          ))}
        </div>
      )}
      {update && (
        <div role="status" className="toast update-toast">
          <span>
            Eleusinia {update} is ready.{call.conv ? ' You rejoin your call after the restart.' : ''}
          </span>
          <button className="button primary" onClick={() => call.restartForUpdate()}>
            Restart now
          </button>
          <button className="button subtle" onClick={() => setUpdate(null)}>
            Later
          </button>
        </div>
      )}
      {poke && pokeText(st, poke) && (
        <div role="status" className="toast poke-toast">
          <span>{pokeText(st, poke)}</span>
          <button className="button primary" onClick={() => (setPoke(null), go(`${poke.server}.${poke.channel}`), call.conv !== `${poke.server}.${poke.channel}` && run(call.join(`${poke.server}.${poke.channel}`)))}>
            Join
          </button>
          <button className="icon-button" aria-label="Dismiss" onClick={() => setPoke(null)}>
            <Icon name="close" size={16} />
          </button>
        </div>
      )}
      {err && (
        <div role="alert" className="toast">
          <span>{err}</span>
          <button className="icon-button" aria-label="Dismiss" onClick={() => setErr('')}>
            <Icon name="close" size={16} />
          </button>
        </div>
      )}
      {modal?.kind === 'pop' && (
        <ProfilePop
          key={modal.k}
          k={modal.k}
          from={modal.from}
          st={st}
          people={people}
          run={run}
          close={() => setModal(null)}
          expand={() => setModal({ kind: 'card', k: modal.k })}
          chat={() => (setModal(null), go(dmId(st.me, modal.k)))}
          edit={() => setEditing(true)}
        />
      )}
      {modal?.kind === 'card' && (
        <Card
          k={modal.k}
          st={st}
          p={{ ...prof(modal.k), name: people.name(modal.k) }}
          close={() => setModal(null)}
          message={() => go(dmId(st.me, modal.k))}
          ring={() => (go(dmId(st.me, modal.k)), run(call.join(dmId(st.me, modal.k))))}
          edit={() => setEditing(true)}
          run={run}
        />
      )}
      {modal?.kind === 'settings' && <SettingsDialog st={st} close={() => setModal(null)} edit={() => setEditing(true)} remove={() => setModal({ kind: 'delete' })} />}
      {modal?.kind === 'delete' && <DeleteAccount st={st} close={() => setModal(null)} />}
      {modal?.kind === 'group' && <NewGroup st={st} people={people} run={run} close={() => setModal(null)} open={go} />}
      {modal?.kind === 'server' && <NewServer run={run} close={() => setModal(null)} open={go} />}
      {modal?.kind === 'join' && <JoinServer close={() => setModal(null)} open={go} />}
      {modal?.kind === 'menu' && <Menu st={st} people={people} close={() => setModal(null)} go={go} report={() => setModal({ kind: 'report' })} />}
      {modal?.kind === 'report' && <ReportDialog st={st} close={() => setModal(null)} />}
    </div>
    </>
  )
}

// The window's own title bar: where you are, a way back to a call you are in elsewhere, and the window buttons. The
// strip itself drags the window (and double-click maximizes, as Windows does); the buttons opt out of dragging.
function TitleBar({ place, call: live, nav }: { place: string; call?: { name: string; back: () => void }; nav?: { step: (back: boolean) => void; find: () => void } }) {
  const [max, setMax] = useState(false)
  useEffect(() => {
    window.api.win('state').then(setMax)
    return api.on((e) => e.type === 'window' && setMax(e.maximized))
  }, [])
  return (
    <header className="titlebar">
      {nav && (
        <span className="titlebar-nav">
          <button className="icon-button small" aria-label="Back" title="Back" onClick={() => nav.step(true)}>
            <Icon name="back" size={16} />
          </button>
          <button className="icon-button small" aria-label="Forward" title="Forward" onClick={() => nav.step(false)}>
            <Icon name="back" size={16} />
          </button>
        </span>
      )}
      <span className="titlebar-place">{place}</span>
      {live && (
        <button className="titlebar-call" onClick={live.back} title="Back to your call">
          <span className="titlebar-live" aria-hidden="true" />
          In a call {live.name}
        </button>
      )}
      {nav && (
        <button className="titlebar-find" onClick={nav.find}>
          <Icon name="search" size={14} />
          Find a friend, group, server or channel
          <kbd>Ctrl K</kbd>
        </button>
      )}
      <div className="window-buttons">
        <button aria-label="Minimize" title="Minimize" onClick={() => window.api.win('minimize')}>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M0 5.5h10" />
          </svg>
        </button>
        <button aria-label={max ? 'Restore' : 'Maximize'} title={max ? 'Restore' : 'Maximize'} onClick={() => window.api.win('maximize').then(setMax)}>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            {max ? <path d="M2.5.5h7v7M.5 2.5h7v7h-7z" /> : <path d="M.5.5h9v9h-9z" />}
          </svg>
        </button>
        <button className="close" aria-label="Close" title="Close" onClick={() => window.api.win('close')}>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M.5.5l9 9M9.5.5l-9 9" />
          </svg>
        </button>
      </div>
    </header>
  )
}

// Home (design/system s=home): the column lists Friends, direct messages and groups; the page opens on friends
// in game as art, then live calls, then everyone online and offline, with friend requests and the search on top.
function Home({ st, people, run, open, ring, showModal }: { st: State; people: People; run: Run; open: (conv: string) => void; ring: (conv: string) => void; showModal: (m: Modal) => void }) {
  const [width, setWidth] = useWidth('left', leftWidth())
  const menus = useMenus({ st, people, open: null, go: (c) => c && open(c), show: showModal, run })
  const searchRef = useRef<HTMLDivElement>(null)
  const { prof, name, user, isOnline, show } = people
  const byStatus = (s: string) => Object.keys(st.friends).filter((k) => st.friends[k] === s)
  const friends = byStatus('friend').sort((a, b) => name(a).localeCompare(name(b)))
  const callOf = (k: Key) => [...call.active].find(([, ks]) => ks.has(k))?.[0]
  const sub = (k: Key) => {
    const r = reachOf(st, k)
    if (st.activity[k]?.game) return <ActivityLine a={st.activity[k]} />
    const c = callOf(k)
    if (c) return <span className="voice-line">{voiceWords(st, name, c)}</span>
    return r === 'connecting' || r === 'unreachable' ? REACH_WORDS[r] : isOnline(k) ? 'Online' : <span className="handle">{prof(k).handle}</span>
  }
  const friend = (k: Key) => (
    <div key={k} className="friend-row">
      <button className="row-button" onClick={() => open(dmId(st.me, k))} onContextMenu={card(show, k)}>
        <Avatar k={k} p={prof(k)} size={36} online={isOnline(k)} />
        <span className="row-text">
          <span className="row-title">{name(k)}</span>
          <span className="row-sub">{sub(k)}</span>
        </span>
        {call.conv !== dmId(st.me, k) && call.active.get(dmId(st.me, k))?.size ? (
          <span className="call-chip">
            <Icon name="phone" size={14} /> Calling
          </span>
        ) : null}
      </button>
      <span className="row-actions">
        {isOnline(k) && (
          <button className="icon-button" aria-label={`Call ${name(k)}`} title="Call" onClick={() => ring(dmId(st.me, k))}>
            <Icon name="phone" size={16} />
          </button>
        )}
      </span>
    </div>
  )
  // Online by a presence note counts too: seen online but not linked yet, which the row says
  const online = friends.filter(isOnline)
  const offline = friends.filter((k) => !isOnline(k))
  const incoming = byStatus('incoming')
  const outgoing = byStatus('outgoing')
  const groups = Object.values(st.groups).sort((a, b) => groupName(a).localeCompare(groupName(b)))
  const dms = railDms(st)
  const playing = online.filter((k) => st.activity[k]?.game).sort((a, b) => st.activity[b]!.game!.since - st.activity[a]!.game!.since)
  // Calls with people in them that we are not in: groups and servers' voice channels (a direct call rings instead)
  const live = [...call.active].filter(([c, ks]) => ks.size && c !== call.conv && (st.groups[c] || st.servers[c.split('.')[0]]))

  return (
    <>
      <aside className="sidebar side home-column" style={{ width }} aria-label="Home">
        <header className="side-title">Home</header>
        <nav className="side-list">
          <button className="side-row on" aria-current="page">
            <Icon name="userPlus" size={18} />
            <span className="row-title">Friends</span>
          </button>
          <DmList st={st} people={people} here={null} go={open} menu={menus.open} />
        </nav>
        <FriendId st={st} />
      </aside>
      <Splitter label="Resize groups sidebar" width={width} set={setWidth} dir={1} />

      <main className="workspace home">
        <header className="page-head">
          <h1>Friends</h1>
          <span className="page-sub">
            {friends.length > 0 && `${online.length} of ${friends.length} online`}{playing.length ? `, ${playing.length} in game` : ''}
          </span>
          <button className="button primary page-action" onClick={() => searchRef.current?.querySelector('input')?.focus()}>
            <Icon name="userPlus" size={16} /> Add friend
          </button>
        </header>
        <div className="page-body">
          <div ref={searchRef}>
            <Search st={st} run={run} />
          </div>
          {(incoming.length > 0 || outgoing.length > 0) && (
            <section className="requests" aria-label="Friend requests">
              <div className="requests-head">
                <h2>Requests</h2>
                {incoming.length > 1 && (
                  <button className="button subtle" onClick={() => run(api.call('declineAll'))}>
                    Decline all
                  </button>
                )}
              </div>
              {incoming.map((k) => (
                <div className="request" key={k}>
                  <Avatar k={k} p={prof(k)} size={36} />
                  <span className="row-text">
                    <span className="row-title">{user(k)}</span>
                    <span className="row-sub">
                      <span className="handle">{prof(k).handle}</span> <span className="tail">{keyTail(k)}</span>
                    </span>
                  </span>
                  <button className="button primary" onClick={() => run(api.call('addFriend', k))}>
                    Accept
                  </button>
                  <button className="button" onClick={() => run(api.call('removeFriend', k))}>
                    Decline
                  </button>
                </div>
              ))}
              {outgoing.map((k) => (
                <div className="request" key={k}>
                  <Avatar k={k} p={prof(k)} size={36} />
                  <span className="row-text">
                    <span className="row-title">{name(k)}</span>
                    <span className="row-sub">Request sent</span>
                  </span>
                  <button className="button" onClick={() => run(api.call('removeFriend', k))}>
                    Cancel
                  </button>
                </div>
              ))}
            </section>
          )}
          {playing.length > 0 && (
            <section className="playing-now" aria-label="Playing now">
              <h2 className="shelf-title">
                Playing now <span>{playing.length}</span>
              </h2>
              <div className="shelf">
                {playing.map((k) => {
                  const a = st.activity[k]!
                  const g = a.game!
                  const where = liveOf(g)
                  const c = callOf(k)
                  return (
                    <article key={k} className="game-card">
                      {g.app ? <img className="game-card-art" src={`eleusinia-art://steam/${g.app}/header`} alt="" onError={(e) => (e.currentTarget.style.display = 'none')} /> : <BannerArt id={k} p={prof(k)} still />}
                      <div className="game-card-top">
                        <span className="game-card-game">{g.name}</span>
                        {(g.cs2 || g.dota) && <span className="game-card-live">Live</span>}
                      </div>
                      <div className="game-card-bottom">
                        <div className="game-card-score">{where || g.name}</div>
                        <div className="game-card-line">
                          <ActivityLine a={a} />
                        </div>
                        <div className="game-card-foot">
                          <button className="game-card-who" onClick={(e) => show(k, e.currentTarget)} aria-label={`${name(k)}'s profile`}>
                            <Avatar k={k} p={prof(k)} size={24} />
                            <span>{name(k)}</span>
                          </button>
                          {c ? (
                            <button className="button" onClick={() => ring(c)}>
                              <Icon name="phone" size={15} /> Join call
                            </button>
                          ) : (
                            <button className="button" onClick={() => open(dmId(st.me, k))}>
                              <Icon name="send" size={15} /> Message
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  )
                })}
              </div>
            </section>
          )}
          {live.length > 0 && (
            <section className="live-calls" aria-label="Live calls">
              <h2 className="shelf-title">
                Live calls <span>{live.length}</span>
              </h2>
              <div className="call-cards">
                {live.map(([c, ks]) => (
                  <div key={c} className="call-card live-call">
                    <span className="live-faces">
                      {[...ks].slice(0, 4).map((k) => (
                        <Avatar key={k} k={k} p={prof(k)} size={32} />
                      ))}
                    </span>
                    <span className="row-text">
                      <span className="row-title">{callName(st, name, c)}</span>
                      <span className="row-sub">{[...ks].map(name).join(', ')}</span>
                    </span>
                    <button className="button primary" onClick={() => ring(c)}>
                      <Icon name="phone" size={15} /> Join
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}
          {!friends.length ? (
            <div className="empty-state">
              <p className="empty-title">No friends yet</p>
              <p className="quiet">Search for someone's friend ID above. Your own ID is in the column on the left for them to find you.</p>
            </div>
          ) : (
            <>
              <section className="online people-list" aria-label="Online friends">
                <h2 className="shelf-title">
                  Online <span>{online.length}</span>
                </h2>
                {online.map(friend)}
              </section>
              <hr className="people-divider" />
              <section className="offline people-list" aria-label="Offline friends">
                <h2 className="shelf-title">
                  Offline <span>{offline.length}</span>
                </h2>
                {offline.map(friend)}
              </section>
            </>
          )}
        </div>
      </main>
      {menus.node}
    </>
  )
}

function FriendId({ st }: { st: State }) {
  return (
    <section className="friend-id" aria-labelledby="friend-id-title">
      <h2 id="friend-id-title">Friend ID</h2>
      <div className="id-plate">
        <b>{st.profile.handle}</b>
        <CopyButton text={st.profile.handle} label="Copy friend ID" />
      </div>
      <p className="row-sub">
        Unique Key <span className="tail">{keyTail(st.me)}</span>
      </p>
    </section>
  )
}

type Found = { key: Key; profile: Profile; linked: boolean }

// Suggests people as their username or ID is typed (from 4 characters). The request goes only to the row clicked.
function Search({ st, run }: { st: State; run: Run }) {
  const [text, setText] = useState('')
  const [found, setFound] = useState<Found[] | null>(null)
  const [busy, setBusy] = useState(false)
  const latest = useRef(0)

  useEffect(() => {
    const q = text.trim()
    const id = ++latest.current // answers to older keystrokes are dropped
    if (q.length < 4) {
      setFound(null)
      setBusy(false)
      return
    }
    setBusy(true)
    // Asked again a few times while nobody is found (someone who just came online takes a few seconds to be findable)
    // or someone was found only by their published card: once a link is made, their picture comes too.
    let timer: ReturnType<typeof setTimeout>
    const look = (tries: number) => {
      api.call('findFriend', q).then(
        (r: Found[]) => {
          if (id !== latest.current) return
          setFound(r)
          if (r.length) setBusy(false)
          if ((!r.length || r.some((f) => !f.linked)) && tries > 0) timer = setTimeout(() => look(tries - 1), 3000)
          else setBusy(false)
        },
        () => id === latest.current && setBusy(false),
      )
    }
    timer = setTimeout(() => look(4), 350)
    return () => clearTimeout(timer)
  }, [text])

  const sameId = found && new Set(found.map((f) => f.profile.handle)).size < found.length
  const pick = (r: Found) => {
    run(api.call('addFriend', r.key, r.profile))
    setText('')
  }
  const status = (k: Key) => ({ friend: 'Already friends', outgoing: 'Request sent', incoming: 'Wants to be friends' })[st.friends[k]]
  const action = (k: Key) => ({ friend: 'Friends', outgoing: 'Requested', incoming: 'Accept' })[st.friends[k]] ?? 'Add friend'

  return (
    <div className="search-box">
      <div className="field with-icon">
        <Icon name="search" size={16} />
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="Find a friend"
          aria-describedby="search-status"
          placeholder="Username (4+ letters) or friend ID"
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      <p id="search-status" className="row-sub" aria-live="polite">
        {busy ? 'Searching…' : found && (found.length ? found.some((f) => !st.friends[f.key]) ? 'Choose Add friend to send them a request.' : `${found.length} found` : 'No one online matches that.')}
      </p>
      {found && found.length > 0 && (
        <div className="results" role="group" aria-label="Suggestions">
          {sameId && <p className="notice">Some people here share the same ID. Ask your friend for their Unique Key and choose that one.</p>}
          {found.map((r) => (
            <div key={r.key} className={`result ${r.linked ? '' : 'away'}`}>
              <button
                className="button primary add-friend"
                disabled={st.friends[r.key] === 'friend' || st.friends[r.key] === 'outgoing'}
                onClick={() => pick(r)}
                aria-label={`${action(r.key)}: ${r.profile.name || r.profile.handle}`}
              >
                {!st.friends[r.key] && <Icon name="userPlus" size={16} />} {action(r.key)}
              </button>
              <Avatar k={r.key} p={r.profile} size={36} />
              <span className="row-text">
                <span className="row-title">
                  <b className="handle">{r.profile.handle}</b> {r.profile.name}
                </span>
                <span className="row-sub">{status(r.key) ?? (r.linked ? 'Online' : 'Offline')}</span>
              </span>
              <span className="tail" title="Unique Key">
                {keyTail(r.key)}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

const FRAME = 240 // the cropper's frame, in CSS pixels
const PORTRAIT = 128 // saved portrait size: small enough to send to every contact

// Lets the user move, zoom and rotate a picture under a round frame before it becomes their portrait.
function Cropper({ file, done, close }: { file: File; done: (url: string) => void; close: (err?: string) => void }) {
  const [img, setImg] = useState<ImageBitmap | null>(null)
  const [zoom, setZoom] = useState(1)
  const [off, setOff] = useState<Offset>({ x: 0, y: 0 })
  const view = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ x: number; y: number; o: Offset } | null>(null)

  useEffect(() => {
    createImageBitmap(file).then(setImg, () => close('That picture could not be read'))
  }, [file])
  useEffect(() => () => img?.close(), [img]) // frees the decoded picture as soon as it is replaced or closed
  const draw = (c: HTMLCanvasElement, px: number) => {
    if (!img) return
    const r = cropRect(img.width, img.height, FRAME, zoom, off)
    c.getContext('2d')!.drawImage(img, r.x, r.y, r.size, r.size, 0, 0, px, px)
  }
  useEffect(() => {
    const c = view.current
    if (!c || !img) return
    c.width = c.height = Math.round(FRAME * devicePixelRatio)
    draw(c, c.width)
  }, [img, zoom, off])

  const place = (o: Offset, z = zoom) => img && setOff(clampOffset(img.width, img.height, FRAME, z, o))
  const zoomTo = (z: number) => {
    const next = Math.min(4, Math.max(1, z))
    setZoom(next)
    place(off, next)
  }
  async function rotate() {
    if (!img) return
    const c = document.createElement('canvas')
    ;[c.width, c.height] = [img.height, img.width]
    const ctx = c.getContext('2d')!
    ctx.translate(c.width, 0)
    ctx.rotate(Math.PI / 2)
    ctx.drawImage(img, 0, 0)
    setImg(await createImageBitmap(c))
    setOff({ x: 0, y: 0 })
  }
  function save() {
    const c = document.createElement('canvas')
    c.width = c.height = PORTRAIT
    draw(c, PORTRAIT)
    done(c.toDataURL('image/jpeg', 0.85))
  }
  function keys(e: KeyboardEvent<HTMLDivElement>) {
    const step = ({ ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, -8], ArrowDown: [0, 8] } as Record<string, number[]>)[e.key]
    if (step) place({ x: off.x + step[0], y: off.y + step[1] })
    else if (e.key === '+' || e.key === '=') zoomTo(zoom + 0.1)
    else if (e.key === '-') zoomTo(zoom - 0.1)
    else return
    e.preventDefault()
  }

  return (
    <Dialog label="Position your picture" close={() => close()}>
      <h1>Position your picture</h1>
      <div
        className="crop-frame"
        style={{ width: FRAME, height: FRAME }}
        tabIndex={0}
        role="group"
        aria-label="Picture position. Drag, or use the arrow keys to move and plus or minus to zoom."
        onKeyDown={keys}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { x: e.clientX, y: e.clientY, o: off }
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (d && e.currentTarget.hasPointerCapture(e.pointerId)) place({ x: d.o.x + e.clientX - d.x, y: d.o.y + e.clientY - d.y })
        }}
        onPointerUp={() => (drag.current = null)}
        onWheel={(e) => zoomTo(zoom - e.deltaY / 500)}
      >
        <canvas ref={view} style={{ width: FRAME, height: FRAME }} />
      </div>
      <p className="row-sub">Drag to line it up. Only the area inside the circle shows as your picture.</p>
      <label className="field-label">
        Zoom
        <input type="range" min={1} max={4} step={0.01} value={zoom} onChange={(e) => zoomTo(Number(e.target.value))} />
      </label>
      <div className="form-actions">
        <button type="button" className="button subtle" onClick={rotate} disabled={!img}>
          <Icon name="rotate" size={16} /> Rotate
        </button>
        <button type="button" className="button" onClick={() => close()}>
          Cancel
        </button>
        <button type="button" className="button primary" onClick={save} disabled={!img}>
          Use picture
        </button>
      </div>
    </Dialog>
  )
}

// First launch (and Edit profile): the threshold into Eleusinia.
function ProfileForm({ st, first, done }: { st: State; first: boolean; done: () => void }) {
  const [avatar, setAvatar] = useState(st.profile.avatar)
  const [gif, setGif] = useState(st.profile.gif) // the picture as a GIF, avatar then being its first frame
  const [gifs, setGifs] = useState(false)
  const [banner, setBanner] = useState(st.profile.banner)
  const [gameArt, setGameArt] = useState(st.profile.gameArt === true)
  const [picking, setPicking] = useState<File | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const picture = (still: string, g?: typeof gif) => (setAvatar(still), setGif(g))
  const pickGif = (p: Picked) => gifPicture(p, 256, 256).then(({ still, gif }) => picture(still, gif))
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    setBusy(true)
    // What this form does not edit (status, showcase, theme) is kept: setProfile replaces the whole profile
    const { status, showcase, theme } = st.profile
    api.call('setProfile', { username: f.get('username'), name: f.get('name'), about: f.get('about'), avatar, ...(gif && { gif }), ...(banner && { banner }), gameArt, ...(status && { status }), ...(showcase && { showcase }), ...(theme && { theme }) }).then(done, (x) => {
      setErr(String(x.message ?? x).replace(/^.*Error: /, ''))
      setBusy(false)
    })
  }
  return (
    <main className="threshold">
      <div className="threshold-inner">
        {first && (
          <header className="threshold-head">
            <Emblem size={112} className="glow" />
            <Wordmark className="large" />
          </header>
        )}
        <form className="profile panel" onSubmit={submit}>
          <h1>{first ? 'Create your account' : 'Edit profile'}</h1>
          <div className="portrait-pick">
            <Avatar k={st.me} p={{ ...st.profile, avatar, gif }} size={88} />
            <div>
              <label className="button file-button">
                {avatar ? 'Change picture' : 'Choose a picture'}
                <input
                  type="file"
                  accept="image/*"
                  className="visually-hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    e.target.value = '' // so choosing the same file again reopens the cropper
                    if (f?.type === 'image/gif') gifFile(f).then(pickGif).catch((x) => setErr(String(x.message ?? x)))
                    else if (f) setPicking(f)
                  }}
                />
              </label>
              <button type="button" className="button" onClick={() => setGifs(true)}>
                <Icon name="gif" size={16} /> GIF
              </button>
              {avatar && (
                <button type="button" className="button subtle" onClick={() => picture('')}>
                  Use the picture from my key
                </button>
              )}
            </div>
          </div>
          {first ? (
            <label className="field-label">
              Username
              <input name="username" required pattern="[A-Za-z0-9_.]{2,20}" maxLength={20} autoFocus aria-describedby="username-hint" spellCheck={false} />
              <span id="username-hint" className="hint">
                Letters, numbers, dots and underscores. A random 4-digit number is added to make your friend ID, like name#1234. It cannot be changed later.
              </span>
            </label>
          ) : (
            <div className="field-label">
              Friend ID
              <div className="id-plate">
                <b>{st.profile.handle}</b>
                <CopyButton text={st.profile.handle} label="Copy friend ID" />
              </div>
            </div>
          )}
          <label className="field-label">
            Display name
            <input name="name" defaultValue={st.profile.name} required maxLength={40} autoFocus={!first} />
          </label>
          <label className="field-label">
            <span>
              About you <span className="hint inline">(optional)</span>
            </span>
            <input name="about" defaultValue={st.profile.about} maxLength={200} />
          </label>
          {!first && (
            <div className="field-label">
              Banner
              <div className="banner-preview profile">
                <BannerArt id={st.me} p={{ ...st.profile, avatar, gif, banner }} />
              </div>
              <BannerPick id={st.me} p={{ ...st.profile, avatar, gif, banner }} set={setBanner} />
              <label className="check-row">
                <input type="checkbox" role="switch" checked={gameArt} onChange={(e) => setGameArt(e.target.checked)} />
                <span>Show the game's art as my banner while I play</span>
              </label>
            </div>
          )}
          {err && (
            <p role="alert" className="form-error">
              {err}
            </p>
          )}
          {picking && (
            <Cropper
              file={picking}
              done={(url) => {
                picture(url)
                setPicking(null)
              }}
              close={(e) => {
                setPicking(null)
                if (e) setErr(e)
              }}
            />
          )}
          {gifs && <GifPicker close={() => setGifs(false)} pick={pickGif} />}
          <div className="form-actions">
            {!first && (
              <button type="button" className="button" onClick={done}>
                Cancel
              </button>
            )}
            <button className="button primary" disabled={busy}>
              {busy ? 'Saving…' : first ? 'Enter Eleusinia' : 'Save'}
            </button>
          </div>
        </form>
      </div>
    </main>
  )
}

type CardProps = { k: Key; st: State; p: Profile; close: () => void; message: () => void; ring: () => void; edit: () => void; run: Run }

function Card({ k, st, p, close, message, ring, edit, run }: CardProps) {
  const status = st.friends[k]
  const accent = useAccent(k, p, p.gameArt === true ? st.activity[k]?.game?.app : undefined)
  const shared = k === st.me ? [] : Object.values(st.groups).filter((g) => g.members.includes(k)).map(groupName)
  const then = (fn: () => void) => () => {
    fn()
    close()
  }
  return (
    <Dialog label={`Profile of ${p.name}`} close={close} className="card-dialog">
      <ThemeLayer k={k} theme={p.theme} />
      <ProfileBanner st={st} k={k} p={p} />
      <div className="card" style={{ ['--person' as string]: accent }}>
        <div className="card-portrait">
          <Avatar k={k} p={p} size={96} online={k === st.me ? undefined : reachOf(st, k) !== 'offline'} />
        </div>
        <h1>
          {p.name} {st.settings.verified?.includes(k) && <VerifiedSeal />}
        </h1>
        {statusOf(p) && <p className="card-status">{statusOf(p)!.text}</p>}
        <PlayDays st={st} k={k} />
        {k !== st.me && (
          <p className="row-sub">
            {st.hostedRelayed.includes(k) ? 'Online through an Eleusinia relay' : st.relayed.includes(k) ? 'Online through a friend: voice and text only' : REACH_WORDS[reachOf(st, k)]}
            {st.versions[k] && ` · Eleusinia ${st.versions[k].app}`}
          </p>
        )}
        {p.about && <p className="about">{p.about}</p>}
        <ProfileActivity st={st} k={k} />
        <ShowcaseView items={p.showcase} />
        <RecentlyPlayed st={st} k={k} />
        <dl className="identity">
          <dt>Friend ID</dt>
          <dd>
            <b>{p.handle || 'not set up yet'}</b> {p.handle && <CopyButton text={p.handle} label="Copy friend ID" />}
          </dd>
          <dt>Unique Key</dt>
          <dd>
            <b className="tail">{keyTail(k)}</b>
          </dd>
          {k !== st.me && <dd className="key-hint">Their key's last letters. Read them out on a call or compare them in person to be sure this is really {p.name}.</dd>}
          {k !== st.me && (
            <dd className="key-verify">
              <button
                className="link-button"
                onClick={() => {
                  const v = st.settings.verified ?? []
                  run(api.call('setSettings', { verified: v.includes(k) ? v.filter((x) => x !== k) : [...v, k] }))
                }}
              >
                {st.settings.verified?.includes(k) ? 'Verified in person · Undo' : 'We compared it: mark as verified'}
              </button>
            </dd>
          )}
          {shared.length > 0 && (
            <>
              <dt>Groups</dt>
              <dd className="plain">{shared.join(', ')}</dd>
            </>
          )}
        </dl>
        <div className="card-actions">
          {k === st.me && (
            <button className="button primary" onClick={then(edit)}>
              Edit profile
            </button>
          )}
          {status === 'friend' && (
            <button className="button primary" onClick={then(message)}>
              Message
            </button>
          )}
          {status === 'friend' && st.online.includes(k) && (
            <button className="button" onClick={then(ring)}>
              <Icon name="phone" size={16} /> Call
            </button>
          )}
          {status === 'friend' && (
            <button className="button danger" onClick={then(() => run(api.call('removeFriend', k)))}>
              Remove friend
            </button>
          )}
          {status === 'outgoing' && <span className="row-sub">Friend request sent</span>}
          {k !== st.me && (!status || status === 'incoming') && (
            <button className="button primary" onClick={then(() => run(api.call('addFriend', k, p)))}>
              {status ? 'Accept request' : 'Add friend'}
            </button>
          )}
          <button className="button" onClick={close}>
            Close
          </button>
        </div>
      </div>
    </Dialog>
  )
}

function NewGroup({ st, people, run, close, open }: { st: State; people: People; run: Run; close: () => void; open: (c: string) => void }) {
  const friends = Object.keys(st.friends)
    .filter((k) => st.friends[k] === 'friend')
    .sort((a, b) => people.name(a).localeCompare(people.name(b)))
  return (
    <Dialog label="Create a group" close={close}>
      <form
        className="new-group"
        onSubmit={(e) => {
          e.preventDefault()
          const f = new FormData(e.currentTarget)
          run(api.call('createGroup', f.get('name'), f.getAll('member')).then(open))
          close()
        }}
      >
        <h1>Create a group</h1>
        <label className="field-label">
          Group name
          <input name="name" required maxLength={100} autoFocus />
        </label>
        <fieldset>
          <legend>Members</legend>
          {friends.map((k) => (
            <label key={k} className="check-row">
              <input type="checkbox" role="switch" name="member" value={k} />
              <Avatar k={k} p={people.prof(k)} size={28} />
              <span>{people.name(k)}</span>
            </label>
          ))}
          {!friends.length && <p className="quiet">Add friends first; groups are made from your friends. You can add more members later.</p>}
        </fieldset>
        <div className="form-actions">
          <button type="button" className="button" onClick={close}>
            Cancel
          </button>
          <button className="button primary">Create group</button>
        </div>
      </form>
    </Dialog>
  )
}

// A new server: a name and an optional picture; it starts with a text channel and a voice channel.
function NewServer({ run, close, open }: { run: Run; close: () => void; open: (c: string) => void }) {
  const [name, setName] = useState('')
  const [avatar, setAvatar] = useState('')
  const [picking, setPicking] = useState<File | null>(null)
  const [err, setErr] = useState('')
  const create = async () => {
    const id: string = await api.call('createServer', name.trim())
    for (const [n, kind] of [['general', 'text'], ['Lounge', 'voice']]) await api.call('serverAct', id, 'channel.add', { id: newId(), kind, name: n })
    if (avatar) await api.call('serverAct', id, 'server.edit', { avatar })
    open(id)
  }
  return (
    <Dialog label="Create a server" close={close}>
      <form className="new-group" onSubmit={(e) => (e.preventDefault(), run(create()), close())}>
        <h1>Create a server</h1>
        <div className="settings-row">
          <GroupEmblem g={{ id: '0000', name: name || '?', avatar }} size={56} />
          <span className="row-text">
            <span className="row-title">Server picture</span>
            <span className="row-sub">Square, PNG, JPEG or WebP</span>
          </span>
          <label className="button file-button">
            {avatar ? 'Change picture' : 'Choose picture'}
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="visually-hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = '' // so the same file can be chosen again
                if (f) setPicking(f)
              }}
            />
          </label>
        </div>
        <label className="field-label">
          Server name
          <input name="name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} pattern=".*\S.*" />
        </label>
        <p className="hint">
          You will be its owner. It starts with a text channel, general, and a voice channel, Lounge. A server lives on its members' computers: while nobody is online, nobody new can join.
        </p>
        {err && (
          <p role="alert" className="form-error">
            {err}
          </p>
        )}
        {picking && <Cropper file={picking} done={(url) => (setPicking(null), setAvatar(url))} close={(e) => (setPicking(null), e && setErr(e))} />}
        <div className="form-actions">
          <button type="button" className="button" onClick={close}>
            Cancel
          </button>
          <button className="button primary">Create server</button>
        </div>
      </form>
    </Dialog>
  )
}

// Joining by a pasted invite link: the members' refusal shows here.
function JoinServer({ close, open }: { close: () => void; open: (c: string) => void }) {
  const [link, setLink] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const join = () => {
    setErr('')
    setBusy(true)
    api.call('joinServer', link).then(
      (r?: { server: string }) => (close(), r?.server && open(r.server)),
      (e: Error) => (setErr(String(e.message ?? e).replace(/^.*Error: /, '')), setBusy(false)),
    )
  }
  return (
    <Dialog label="Join a server" close={close}>
      <form className="new-group" onSubmit={(e) => (e.preventDefault(), join())}>
        <h1>Join a server</h1>
        <label className="field-label">
          Invite link
          <input className="invite-input" value={link} onChange={(e) => setLink(e.target.value)} required spellCheck={false} autoComplete="off" placeholder="eleusinia://invite/…" />
        </label>
        <p className="hint">Paste the link someone sent you. Someone in the server has to be online to let you in.</p>
        {err && (
          <p role="alert" className="form-error">
            {err}
          </p>
        )}
        <div className="form-actions">
          <button type="button" className="button" onClick={close}>
            Cancel
          </button>
          <button className="button primary" disabled={busy}>
            {busy ? 'Joining…' : 'Join server'}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

// What the Eleusinia emblem opens (also Ctrl K): go anywhere by typing, copy your ID, updates, a problem report, quit.
function Menu({ st, people, close, go, report }: { st: State; people: People; close: () => void; go: (c: string | null) => void; report: () => void }) {
  const [q, setQ] = useState('')
  const [update, setUpdate] = useState('')
  const [copied, setCopied] = useState(false)
  const places = [
    ...Object.values(st.groups).map((g) => ({ id: g.id, label: groupName(g), sub: g.members.length === 1 ? '1 member' : `${g.members.length} members`, k: null as Key | null, g })),
    ...Object.keys(st.friends)
      .filter((k) => st.friends[k] === 'friend')
      .map((k) => ({ id: dmId(st.me, k), label: people.name(k), sub: people.prof(k).handle, k, g: null as Group | null })),
  ]
  const hits = q.trim() ? places.filter((p) => (p.label + ' ' + p.sub).toLowerCase().includes(q.trim().toLowerCase())).slice(0, 6) : []
  const pick = (id: string) => (go(id), close())
  const check = async () => {
    setUpdate('Checking…')
    const r = await window.api.checkUpdates().catch(() => null)
    setUpdate(!r ? 'Could not reach the update server' : r.state === 'found' ? `Eleusinia ${r.version} is downloading` : r.state === 'latest' ? `Eleusinia ${r.current} is the newest` : `Eleusinia ${r.current}: updates come with the installed app`)
  }
  return (
    <Dialog label="Eleusinia menu" close={close} className="menu-dialog">
      <div className="menu">
        <div className="field with-icon">
          <Icon name="search" size={16} />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && hits[0] && pick(hits[0].id)}
            aria-label="Go to a friend or group"
            placeholder="Go to a friend or group"
          />
        </div>
        {hits.map((h) => (
          <button key={h.id} className="menu-item" onClick={() => pick(h.id)}>
            {h.g ? <GroupEmblem g={h.g} size={28} /> : <Avatar k={h.k!} p={people.prof(h.k!)} size={28} online={people.isOnline(h.k!)} />}
            <span className="row-text">
              <span className="row-title">{h.label}</span>
              <span className="row-sub">{h.k ? <span className="handle">{h.sub}</span> : h.sub}</span>
            </span>
          </button>
        ))}
        {q.trim() && !hits.length && <p className="row-sub menu-none">No friend or group by that name</p>}
        <hr />
        <button
          className="menu-item"
          onClick={() => {
            navigator.clipboard.writeText(st.profile.handle)
            setCopied(true)
          }}
        >
          <Icon name="copy" size={16} />
          <span className="row-title">{copied ? 'Copied' : 'Copy my friend ID'}</span>
          <span className="handle">{st.profile.handle}</span>
        </button>
        <button className="menu-item" onClick={check}>
          <Icon name="rotate" size={16} />
          <span className="row-text">
            <span className="row-title">Check for updates</span>
            {update && <span className="row-sub">{update}</span>}
          </span>
        </button>
        <button className="menu-item" onClick={() => report()}>
          <Icon name="info" size={16} />
          <span className="row-title">Report a problem</span>
        </button>
        <hr />
        <button className="menu-item danger" onClick={() => window.api.quit()}>
          <Icon name="leave" size={16} />
          <span className="row-title">Quit Eleusinia</span>
        </button>
      </div>
    </Dialog>
  )
}

type ConvProps = { st: State; conv: string; people: People; run: Run; go: (c: string | null) => void; show: (m: Modal) => void }

// A group or direct chat: the voice chamber on the left, text in the middle, group members on the right.
// A group's name, renamed in place: click it, type, Enter or click away saves, Escape keeps the old name.
function GroupName({ g, run }: { g: Group; run: Run }) {
  const [draft, setDraft] = useState<string | null>(null)
  const done = useRef(false)
  const finish = (keep: boolean) => {
    if (done.current || draft === null) return
    done.current = true
    const n = draft.trim()
    setDraft(null)
    if (keep && n && n !== g.name) run(api.call('renameGroup', g.id, n))
  }
  if (draft === null)
    return (
      <h1>
        <button className="group-name" title="Rename the group" onClick={() => ((done.current = false), setDraft(g.name))}>
          {groupName(g)}
        </button>
      </h1>
    )
  return (
    <h1>
      <input
        className="group-name-edit"
        autoFocus
        value={draft}
        maxLength={100}
        aria-label="Group name"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => (e.key === 'Enter' ? finish(true) : e.key === 'Escape' && (e.stopPropagation(), finish(false)))}
        onBlur={() => finish(true)}
      />
    </h1>
  )
}

function Conversation({ st, conv, people, run, go, show: showModal }: ConvProps) {
  const [shareDialog, setShareDialog] = useState(false)
  const [picking, setPicking] = useState<File | null>(null)
  const menus = useMenus({ st, people, open: conv, go, show: showModal, run })
  const home = () => go(null)
  const [left, setLeft] = useWidth('left', leftWidth())
  const [right, setRight] = useWidth('right', rightWidth())
  const { prof, name, isOnline, show } = people
  const group = st.groups[conv]
  const other = conv.split('_').find((k) => k !== st.me)!
  const title = group ? groupName(group) : name(other)
  const inCall = call.conv === conv
  const others = call.active.get(conv)?.size ?? 0
  // A speaking ring wherever someone in this call appears.
  const ring = (k: Key) => (inCall && call.speaking.has(k) ? ' speaking' : '')
  const member = (k: Key) => (
    <MemberRow key={k} k={k} p={prof(k)} name={name(k)} you={k === st.me} online={isOnline(k)} speaking={!!ring(k)} a={st.activity[k]} show={show} />
  )
  const ringing = !group && !inCall && others > 0
  // A direct chat lists its two people the way a group lists its members.
  const members = group ? group.members : [st.me, other]
  const onlineMembers = members.filter(isOnline)
  const offlineMembers = members.filter((k) => !isOnline(k))

  return (
    <>
      <aside className={`voice side ${inCall ? 'live' : ''}`} style={{ width: left }} aria-label="Voice call">
        <button className="home back" onClick={home}>
          <Icon name="back" size={16} /> Home
        </button>
        {group ? (
          <div className="chamber-id">
            <label className="crest-pick" title="Change the group picture">
              <GroupEmblem g={group} size={56} />
              <span className="crest-edit" aria-hidden="true">
                <Icon name="camera" size={16} />
              </span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="visually-hidden"
                aria-label="Change the group picture"
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  e.target.value = '' // so the same file can be chosen again
                  if (f) setPicking(f)
                }}
              />
            </label>
            <GroupName g={group} run={run} />
            {group.avatar && (
              <button className="button subtle" onClick={() => run(api.call('setGroupPicture', conv, ''))}>
                Remove picture
              </button>
            )}
            {picking && (
              <Cropper
                file={picking}
                done={(url) => {
                  setPicking(null)
                  run(api.call('setGroupPicture', conv, url))
                }}
                close={(err) => {
                  setPicking(null)
                  if (err) run(Promise.reject(new Error(err)))
                }}
              />
            )}
          </div>
        ) : null}
        <section className="chamber" aria-labelledby="voice-title">
          <h2 id="voice-title">Voice</h2>
          {inCall ? (
            <>
              <div className="callers" aria-live="polite">
                <Speaking>
                  {() => (
                    <>
                    <div className={`caller${ring(st.me)}`}>
                      <button className="caller-who" onClick={(e) => show(st.me, e.currentTarget)} aria-label="Your profile">
                        <Avatar k={st.me} p={st.profile} size={44} />
                      </button>
                      <span className="row-text">
                        <span className="row-title">
                          You <VoiceMark muted={call.muted} deafened={call.deafened} />
                        </span>
                        {call.pushToTalk() && !call.muted && !call.deafened && (
                          <span className={`row-sub ptt ${call.talking ? 'on' : ''}`}>
                            {call.talking ? 'Talking' : `Push to talk: hold ${call.pushToTalk()!.label}`}
                          </span>
                        )}
                        {Object.entries(st.forwarding ?? {}).filter(([, n]) => n > 0).map(([k, n]) => (
                          <span className="row-sub forwarding" key={k}>
                            {forwardingWords(name(k), n)}
                          </span>
                        ))}
                      </span>
                    </div>
                    {[...call.peers].map(([k, p]) => (
                      <div className={`caller state-${p.pc.connectionState}${ring(k)}`} key={k} aria-haspopup="menu" onContextMenu={menus.open(`${k} ${conv}`)}>
                        <button className="caller-who" onClick={(e) => show(k, e.currentTarget.closest('.caller') as HTMLElement)} aria-label={`${name(k)}: open profile`}>
                          <Avatar k={k} p={prof(k)} size={44} />
                        </button>
                        <span className="row-text">
                          <span className="row-title">
                            <button className="user" onClick={(e) => show(k, e.currentTarget.closest('.caller') as HTMLElement)}>
                              {name(k)}
                            </button>{' '}
                            <VoiceMark {...call.voices.get(k)} />
                          </span>
                          <span className="row-sub">
                            {callWords(st, k, p.pc.connectionState)}
                            {p.relayed && p.pc.connectionState === 'connected' && ` · relayed ${routeWords(st, k) ?? 'through the chat link'}`}
                          </span>
                          <PersonVolume st={st} k={k} name={name(k)} />
                        </span>
                      </div>
                    ))}
                    </>
                  )}
                </Speaking>
                {!call.peers.size && <p className="quiet">Waiting for others to join…</p>}
              </div>
              {call.notices().map((n) => (
                <p className="call-notice" role="status" key={n}>
                  {n}
                </p>
              ))}
              {shareDialog && <ShareDialog close={() => setShareDialog(false)} />}
            </>
          ) : (
            <>
              <button className="button primary wide" onClick={() => run(call.join(conv))}>
                <Icon name="phone" size={16} /> {others ? `Join call (${others})` : 'Start call'}
              </button>
            </>
          )}
        </section>
        <div className="side-list">
          <DmList st={st} people={people} here={conv} go={go} menu={menus.open} />
        </div>
      </aside>
      <Splitter label="Resize voice sidebar" width={left} set={setLeft} dir={1} />

      <Chat
        st={st}
        conv={conv}
        title={title}
        people={people}
        run={run}
        home={home}
        go={go}
        menu={menus.open(conv)}
        stage={
          inCall ? (
            <>
              <Oculus st={st} name={name} show={show} />
              <Stage st={st} name={name} settings={() => setShareDialog(true)} />
            </>
          ) : ringing ? (
            <RingBar conv={conv} who={other} st={st} name={name} join={(muted) => run(call.join(conv).then(() => muted && !call.muted && call.toggleMute()))} />
          ) : null
        }
      />

      <Splitter label="Resize members sidebar" width={right} set={setRight} dir={-1} />
      <aside className="members" style={{ width: right }} aria-label={group ? 'Group members' : 'People in this chat'}>
        {!group && <PersonPanel st={st} k={other} conv={conv} people={people} />}
        {!group && <h2 className="in-chat">In this chat</h2>}
        <h2>Online ({onlineMembers.length})</h2>
        <Speaking>{() => onlineMembers.map(member)}</Speaking>
        {offlineMembers.length > 0 && (
          <>
            <hr />
            <h2>Offline ({offlineMembers.length})</h2>
            <Speaking>{() => offlineMembers.map(member)}</Speaking>
          </>
        )}
      </aside>
      {menus.node}
    </>
  )
}

// The two bars under the rail and the left column, as wide as both: the call, only while in one, wherever we are
// (design/mockups/voice.html frames 2 and 3), and ourselves, always (frame 11).
function Bars({ st, people, where, back, show }: { st: State; people: People; where: string; back: () => void; show: (m: Modal) => void }) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [menu, setMenu] = useState<{ x: number; y: number; kind: 'audioinput' | 'audiooutput' } | null>(null)
  const [dialog, setDialog] = useState<'share' | 'camera' | null>(null)
  const set = (p: Partial<State['settings']>) => api.call('setSettings', p)
  const noise = st.settings.noiseSuppression !== false
  // An icon-only button; its name stays readable to screen readers (and to the smoke test).
  const control = (label: string, icon: Parameters<typeof Icon>[0]['name'], onClick: () => void, pressed?: boolean, extra = 'icon-button') => (
    <button className={`${extra} ${pressed ? 'on' : ''}`} aria-pressed={pressed} title={label} onClick={onClick}>
      <Icon name={icon} size={18} />
      <span className="visually-hidden">{label}</span>
    </button>
  )
  // The small arrow beside mute and deafen: the microphones or speakers to pick from (frame 4)
  const arrow = (kind: 'audioinput' | 'audiooutput', label: string) => (
    <button
      className="bar-arrow"
      aria-label={label}
      title={label}
      aria-haspopup="menu"
      aria-expanded={menu?.kind === kind}
      onClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        navigator.mediaDevices.enumerateDevices().then(setDevices)
        setMenu({ x: r.left, y: r.top - 6, kind })
      }}
    >
      <Icon name="chevron" size={14} />
    </button>
  )
  const field = menu?.kind === 'audioinput' ? 'mic' : 'out'
  const chosen = menu ? usable(st.settings[field], menu.kind, devices, st.settings[`${field}Label`]) || st.settings[field] || '' : ''
  const pick = (id: string, label: string) => set({ [field]: id, [`${field}Label`]: label })
  const pct = Math.round(call.outVolume() * 100)
  const held = call.serverVoice() // a server mute or deafen on us in a voice channel
  const sections: Item[][] = menu
    ? [
        [
          { label: 'head', node: <p className="context-head">{menu.kind === 'audioinput' ? 'Input device' : 'Output device'}</p> },
          { label: 'System default', checked: !chosen, act: () => pick('', '') },
          ...devices
            .filter((d) => d.kind === menu.kind && d.deviceId !== 'default')
            .map((d) => ({ label: d.label || d.deviceId.slice(0, 8), checked: chosen === d.deviceId, act: () => pick(d.deviceId, d.label) })),
        ],
        menu.kind === 'audiooutput'
          ? [
              {
                label: 'Output volume',
                node: (
                  <>
                    <p className="context-head">Output volume</p>
                    <label className="person-volume">
                      <Icon name="volume" size={14} />
                      <input type="range" min={0} max={200} step={5} value={pct} aria-label="Output volume" onChange={(e) => set({ outVolume: Number(e.target.value) / 100 })} />
                      <span className="person-volume-pct">{pct}%</span>
                    </label>
                  </>
                ),
              },
            ]
          : [],
        [{ label: 'Voice settings', act: () => show({ kind: 'settings' }) }],
      ]
    : []
  return (
    <div className="bars">
      {call.conv && (
        <div className="voice-bar">
          <div className="voice-bar-head">
            <span className="row-text">
              <VoiceSignal name={people.name} />
              <button className="voice-where" title="Back to your call" onClick={back}>
                {where}
              </button>
            </span>
            {control('Noise suppression', 'wave', () => set({ noiseSuppression: !noise }), noise, 'icon-button')}
            {control('Disconnect', 'phone', call.leave, undefined, 'icon-button leave')}
          </div>
          <div className="voice-bar-row">
            {control(call.filming() ? 'Camera settings' : 'Turn on camera', 'camera', () => setDialog('camera'), !!call.filming(), 'icon-button wide')}
            {call.filming() && control('Turn off camera', 'cameraOff', call.stopCamera)}
            {control(call.sharing() ? 'Stream settings' : 'Share screen', 'screen', () => setDialog('share'), !!call.sharing(), 'icon-button wide')}
            {call.sharing() && control('Stop sharing', 'screenOff', () => call.stopShare())}
          </div>
        </div>
      )}
      <div className="user-bar">
        <button className="user-bar-me" aria-label="Your profile" onClick={() => show({ kind: 'card', k: st.me })}>
          <Avatar k={st.me} p={st.profile} size={32} online />
          <span className="row-text">
            <span className="row-title">{st.profile.name || st.profile.handle}</span>
            <span className="row-sub">{call.conv ? 'In voice' : st.activity[st.me]?.game ? <ActivityLine a={st.activity[st.me]} /> : <span className="handle">{st.profile.handle}</span>}</span>
          </span>
        </button>
        {held.mute || held.deafen
          ? control(held.deafen ? 'Server deafened: your microphone stays off' : 'Server muted: your microphone stays off', 'micOff', () => {}, true, 'icon-button held')
          : control(call.muted || call.deafened ? 'Unmute' : 'Mute', call.muted || call.deafened ? 'micOff' : 'mic', call.toggleMute, call.muted || call.deafened, 'icon-button')}
        {arrow('audioinput', 'Input devices')}
        {held.deafen
          ? control('Server deafened: you hear nobody', 'headphonesOff', () => {}, true, 'icon-button held')
          : control(call.deafened ? 'Undeafen' : 'Deafen', call.deafened ? 'headphonesOff' : 'headphones', call.toggleDeafen, call.deafened, 'icon-button')}
        {arrow('audiooutput', 'Output devices')}
        {control('Settings', 'settings', () => show({ kind: 'settings' }), undefined, 'icon-button')}
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} up sections={sections} close={() => setMenu(null)} />}
      {dialog === 'share' && <ShareDialog close={() => setDialog(null)} />}
      {dialog === 'camera' && <CameraDialog st={st} close={() => setDialog(null)} />}
    </div>
  )
}
