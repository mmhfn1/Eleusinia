// A conversation's messages: history, live updates, delivery marks and the message box.
import { type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode, memo, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { findInvites } from '../shared/invitelink'
import { type LinkPreview, firstLink, splitLinks } from '../shared/links'
import { type FileRef, MAX_FILES, inlineKind, sizeLabel } from '../shared/media'
import { type FileState, type Key, type Msg, type Profile, type State, MAX_TEXT, stack } from '../shared/protocol'
import * as call from './call'
import { Avatar, Dialog, Emblem, GroupEmblem, Icon, VerifiedSeal, copyText } from './ui'
import { type People, type Run, api } from './common'
import { EDIT_WINDOW, type Shown } from '../shared/edits'
import { ContextMenu, type Item } from './Rail'
import { below } from './Server'
import { GifPicker } from './Gifs'
import { pendingWords, reachOf, routeWords } from '../shared/reach'
import { daysAgo } from '../shared/activity'

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString()
// By calendar day: 24 h before just past midnight after the 23-hour spring day is the day before yesterday
const dayLabel = (ts: number) =>
  daysAgo(ts) === 0 ? 'Today' : daysAgo(ts) === 1 ? 'Yesterday' : new Date(ts).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
// A message from before times were checked could hold one no Date can show; toISOString would throw on it
const iso = (ts: number) => (Number.isFinite(new Date(ts).getTime()) ? new Date(ts).toISOString() : undefined)
const clock = (ts: number) => new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
const QUICK = ['👍', '❤️', '😂', '😮', '😢', '🔥', '🎉', '👀']
const idOf = (m: Msg) => `${m.author}:${m.seq}`
// What a message row can ask of the chat; one stable object, so rows stay memoized
type Act = { react: (m: Shown, e: string) => void; edit: (m: Shown | null) => void; save: (m: Shown, text: string) => void; del: (m: Shown, now: boolean) => void; menu: (m: Shown, e: MouseEvent<HTMLElement>) => void }

// head and about: a server channel's own header (name and topic) and empty-chat line, in place of a group's or person's;
// go: opens a server joined from an invite card; menu: the header's right-click menu
type ChatProps = { st: State; conv: string; title: string; people: People; run: Run; home: () => void; go: (c: string) => void; menu: (e: MouseEvent<HTMLElement>) => void; stage: ReactNode; head?: ReactNode; about?: string }

// Messages a conversation opens with; older ones load on request, so a long history costs nothing until wanted.
const PAGE = 200

export function Chat({ st, conv, title, people, run, home, go, menu, stage, head, about }: ChatProps) {
  const [leaving, setLeaving] = useState(false)
  const [removing, setRemoving] = useState<Key | null>(null)
  const [msgs, setMsgs] = useState<Shown[]>([])
  const msgsNow = useRef(msgs)
  msgsNow.current = msgs
  const [editing, setEditing] = useState('') // idOf the message being edited in place
  const [menuAt, setMenuAt] = useState<{ x: number; y: number; m: Shown } | null>(null)
  const [reactFold, setReactFold] = useState(false)
  const [deleting, setDeleting] = useState<Shown | null>(null)
  const [acked, setAcked] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const [total, setTotal] = useState(0)
  const [earlier, setEarlier] = useState(false) // older history on other members' computers (we joined after it)
  // Asking members for that older history: what the count was when we asked, and whether nobody answered in time
  const [olderAsk, setOlderAsk] = useState<{ conv: string; total: number; none?: boolean } | null>(null)
  const asking = olderAsk?.conv === conv && !olderAsk.none && total <= olderAsk.total
  useEffect(() => {
    if (!asking) return
    const t = setTimeout(() => setOlderAsk((a) => a && { ...a, none: true }), 8000)
    return () => clearTimeout(t)
  }, [asking])
  const [more, setMore] = useState({ conv, limit: PAGE })
  const limit = more.conv === conv ? more.limit : PAGE
  const kept = useRef<number | null>(null) // the list's height before older messages were added above
  const [length, setLength] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const box = useRef<HTMLTextAreaElement>(null)
  const { prof, name, isOnline, show } = people
  const [attached, setAttached] = useState<FileRef[]>([])
  const [gifs, setGifs] = useState(false)
  const [preparing, setPreparing] = useState(0)
  const [files, setFiles] = useState<Record<string, FileState>>({})
  const asked = useRef(new Set<string>())
  const [viewing, setViewing] = useState<FileRef | null>(null)
  const link = useLinkDraft()
  // Read only while really being read: the window focused (not just visible on a second screen during a game) and the
  // newest messages in view. Checked again when the window gains focus or the list reaches the bottom.
  const [, seen] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    window.addEventListener('focus', seen)
    document.addEventListener('visibilitychange', seen)
    return () => (window.removeEventListener('focus', seen), document.removeEventListener('visibilitychange', seen))
  }, [])
  useEffect(() => () => invites.clear(), [])
  const unread = st.chats[conv]?.unread ?? 0
  useEffect(() => {
    if (unread && !document.hidden && document.hasFocus() && atBottom.current) api.call('markRead', conv)
  })

  useEffect(() => {
    api.call('history', conv, limit).then((h) => {
      setMsgs(h.msgs)
      setAcked(h.acked)
      setTotal(h.total)
      setEarlier(!!h.earlier)
      setLoaded(true)
    })
    return api.on((e) => {
      if (e.type === 'msg' && e.m.conv === conv) {
        setMsgs((m) => [...m, e.m].slice(-(limit + PAGE))) // a chat left open in a busy group keeps a bounded window
        setTotal((t) => t + 1)
      }
      if (e.type === 'changed' && e.conv === conv) {
        const same = (m: Msg) => m.author === e.a && m.seq === e.n
        const to = e.m
        if (!to && msgsNow.current.some(same)) setTotal((t) => t - 1)
        setMsgs((ms) => (to ? ms.map((m) => (same(m) ? to : m)) : ms.filter((m) => !same(m))))
      }
      if (e.type === 'acked' && e.conv === conv) setAcked(e.seq)
      if (e.type === 'file') setFiles((f) => ({ ...f, [e.file.h]: e.file }))
    })
  }, [conv, limit])
  // Where each shown file stands (downloaded, loading, …), asked once per file; events keep it current after that.
  useEffect(() => {
    const hs = msgs.flatMap((m) => m.files?.map((f) => f.h) ?? []).filter((h) => !asked.current.has(h))
    if (!hs.length) return
    hs.forEach((h) => asked.current.add(h))
    api.call('fileStatus', hs).then((list: FileState[]) => setFiles((f) => ({ ...Object.fromEntries(list.map((x) => [x.h, x])), ...f })))
  }, [msgs])
  useEffect(() => setAttached([]), [conv])

  // Files picked, dropped or pasted: pictures are re-encoded without their metadata before they are attached.
  function attach(items: Parameters<typeof api.attach>[0] | null) {
    if (!items?.length) return
    setPreparing((n) => n + 1)
    run(
      api
        .attach(items)
        .then((refs) => setAttached((a) => [...a, ...refs].slice(0, MAX_FILES)))
        .finally(() => setPreparing((n) => n - 1)),
    )
  }
  const fromFiles = (list: FileList) =>
    Promise.all(
      [...list].map(async (f) => {
        const path = api.pathOf(f)
        return path ? { path } : { name: f.name || 'pasted.png', type: f.type, data: new Uint8Array(await f.arrayBuffer()) }
      }),
    )
  function drop(e: DragEvent) {
    if (!e.dataTransfer.files.length) return
    e.preventDefault()
    fromFiles(e.dataTransfer.files).then(attach)
  }
  function paste(e: ClipboardEvent) {
    if (!e.clipboardData.files.length) return
    e.preventDefault()
    fromFiles(e.clipboardData.files).then(attach)
  }
  // Follow new messages only if the reader was already at the bottom, or wrote the newest one themselves.
  useLayoutEffect(() => {
    const el = list.current
    if (el && kept.current !== null) (el.scrollTop += el.scrollHeight - kept.current), (kept.current = null) // stay on what was being read
    else if (el && (atBottom.current || msgs[msgs.length - 1]?.author === st.me)) el.scrollTop = el.scrollHeight
  }, [msgs, st.me])

  const group = st.groups[conv]
  const other = conv.split('_').find((k) => k !== st.me)!
  const addable = group ? Object.keys(st.friends).filter((k) => st.friends[k] === 'friend' && !group.members.includes(k) && !group.left?.[k] && !group.removed?.[k]) : []
  const removable = group?.owner === st.me ? group.members.filter((k) => k !== st.me) : []
  const sorted = [...msgs].sort((a, b) => a.ts - b.ts)
  const lastDelivered = [...sorted].reverse().find((m) => m.author === st.me && m.seq <= acked)
  // Why our messages still wait, in a DM: they are offline, or online and we are still linking (or could not yet)
  const reach = !group && st.friends[other] ? reachOf(st, other) : 'offline'
  const waitingWords = pendingWords(reach)
  // On a server channel, moderators (Manage messages there, and ranked above the author) may delete others' messages
  const [srv, ch] = conv.split('.')
  const sv = ch ? st.servers[srv] : undefined
  const moderate = !!sv?.mine.channels[ch]?.includes('manageMessages')
  const mayEdit = (m: Shown) => m.author === st.me && !!m.text && Date.now() - m.ts < EDIT_WINDOW
  const mayDel = (m: Shown) => m.author === st.me || (moderate && below(sv!, st.me, m.author))
  const react = (m: Shown, e: string) => run(api.call('react', conv, m.author, m.seq, e, !m.reactions?.[e]?.includes(st.me)))
  const remove = (m: Shown) => run(api.call('deleteMessage', conv, m.author, m.seq))
  const latest = useRef<Act>(null!)
  latest.current = {
    react,
    edit: (m) => (setEditing(m ? idOf(m) : ''), m || box.current?.focus()),
    save(m, text) {
      setEditing('')
      box.current?.focus()
      // shortcut: an edit keeps the preview of a link it still starts with and makes none for a new link; fetch one
      // (as useLinkDraft does) if edits that add links turn out common
      const keep = m.link && firstLink(text) === m.link.u ? m.link : undefined
      if (text.trim() && text !== m.text) run(api.call('editMessage', conv, m.seq, text, keep))
    },
    del: (m, now) => (now ? remove(m) : setDeleting(m)),
    menu(m, e) {
      e.preventDefault()
      const r = e.currentTarget.getBoundingClientRect()
      setReactFold(false)
      // A keyboard's menu key gives no pointer position: open by the message instead
      setMenuAt(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY, m } : { x: r.left + 60, y: r.top + 24, m })
    },
  }
  const [act] = useState<Act>(() => ({
    react: (m, e) => latest.current.react(m, e),
    edit: (m) => latest.current.edit(m),
    save: (m, t) => latest.current.save(m, t),
    del: (m, now) => latest.current.del(m, now),
    menu: (m, e) => latest.current.menu(m, e),
  }))
  const menuFor = (m: Shown): Item[][] => [
    [
      { label: `React ${reactFold ? '▾' : '▸'}`, act: () => setReactFold(!reactFold), sub: true },
      ...(reactFold ? QUICK.map((e) => ({ label: e, act: () => react(m, e), sub: false })) : []),
      ...(mayEdit(m) ? [{ label: 'Edit', act: () => setEditing(idOf(m)) }] : []),
      ...(m.text ? [{ label: 'Copy text', act: () => copyText(m.text) }] : []),
    ],
    mayDel(m) ? [{ label: 'Delete', danger: true, act: () => setDeleting(m) }] : [],
  ]

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const input = e.currentTarget.elements.namedItem('text') as HTMLTextAreaElement
    if ((!input.value.trim() && !attached.length) || preparing) return
    const text = input.value.trim() ? input.value : ''
    run(api.call('send', conv, text, attached, link.for(text)))
    input.value = ''
    setAttached([])
    grow()
  }
  // The composer grows with its text up to a few lines, then scrolls.
  function grow() {
    const el = box.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 200) + 'px'
    setLength(el.value.length)
    link.watch(el.value)
  }
  function keys(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Up in an empty message box edits our last message, as in most chat apps
    if (e.key === 'ArrowUp' && !e.currentTarget.value && !attached.length) {
      const last = [...sorted].reverse().find(mayEdit)
      if (last) return e.preventDefault(), setEditing(idOf(last))
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      e.currentTarget.form?.requestSubmit()
    }
  }

  // Consecutive messages by the same author within five minutes share one header (see stack), never across days.
  const rows: ReactNode[] = []
  stack(msgs).forEach(({ m: msg, first }, i, all) => {
    const m = msg as Shown
    const prev = all[i - 1]?.m
    const newDay = !prev || !sameDay(prev.ts, m.ts)
    if (newDay) rows.push(<DayRule key={'d' + m.ts} ts={m.ts} />)
    if (st.blocked.includes(m.author)) return void rows.push(<p key={m.author + m.seq} className="msg-blocked">A message from someone you blocked</p>)
    const continued = !first && !newDay
    const mine = m.author === st.me
    const pending = mine && m.seq > acked
    rows.push(
      <MsgRow
        key={m.author + m.seq}
        m={m}
        continued={continued}
        mine={mine}
        pending={pending}
        waiting={pending ? waitingWords : ''}
        delivered={m === lastDelivered}
        p={prof(m.author)}
        name={name(m.author)}
        verified={!!st.settings.verified?.includes(m.author)}
        files={m.files?.map((f) => files[f.h]) ?? []}
        canEdit={mayEdit(m)}
        canDel={mayDel(m)}
        editing={editing === idOf(m)}
        me={st.me}
        who={name}
        act={act}
        show={show}
        view={setViewing}
        go={go}
      />,
    )
  })

  return (
    <main className="workspace chat" onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()} onDrop={drop}>
      <header className="chat-head" onContextMenu={menu}>
        {head ?? (group ? (
          <>
            <GroupEmblem g={group} size={32} />
            <div className="row-text">
              <h1>{title}</h1>
              <span className="row-sub">{`${group.members.length === 1 ? '1 member' : `${group.members.length} members`} · ${group.members.filter(isOnline).length} online`}</span>
            </div>
          </>
        ) : (
          <button className="chat-person" onClick={(e) => show(other, e.currentTarget)} aria-label={`Open ${title}'s profile`}>
            <Avatar k={other} p={prof(other)} size={32} online={isOnline(other)} />
            <span className="row-text">
              <span className="chat-title">{title}</span>
              <span className="row-sub">
                <span className="handle">{prof(other).handle}</span> · {isOnline(other) ? 'Online' : 'Offline'}
              </span>
            </span>
          </button>
        ))}
        {!group && !head && <KeepChip st={st} k={other} name={title} online={isOnline(other)} />}
        {addable.length > 0 && (
          <label className="add-member">
            <Icon name="userPlus" size={16} />
            <select aria-label="Add a member" value="" onChange={(e) => run(api.call('addToGroup', conv, e.target.value))}>
              <option value="">Add member…</option>
              {addable.map((k) => (
                <option key={k} value={k}>
                  {name(k)}
                </option>
              ))}
            </select>
          </label>
        )}
        {removable.length > 0 && (
          <label className="add-member">
            <Icon name="leave" size={16} />
            <select aria-label="Remove a member" value="" onChange={(e) => setRemoving(e.target.value || null)}>
              <option value="">Remove member…</option>
              {removable.map((k) => (
                <option key={k} value={k}>
                  {name(k)}
                </option>
              ))}
            </select>
          </label>
        )}
        {group && (
          <button className="icon-button" aria-label="Leave group" title="Leave group" onClick={() => setLeaving(true)}>
            <Icon name="leave" size={18} />
          </button>
        )}
      </header>
      {removing && (
        <Dialog label="Remove member" close={() => setRemoving(null)}>
          <h1>Remove {name(removing)}?</h1>
          <p>They stop receiving this group's messages and cannot be added back. Anyone only they added leaves with them until someone adds them again.</p>
          <div className="form-actions">
            <button className="button" onClick={() => setRemoving(null)}>
              Cancel
            </button>
            <button className="button danger" onClick={() => (run(api.call('removeFromGroup', conv, removing)), setRemoving(null))}>
              <Icon name="leave" size={16} /> Remove
            </button>
          </div>
        </Dialog>
      )}
      {leaving && (
        <Dialog label="Leave group" close={() => setLeaving(false)}>
          <h1>Leave {title}?</h1>
          <p>Its messages are deleted from this computer, and you cannot be added back to this group.</p>
          <div className="form-actions">
            <button className="button" onClick={() => setLeaving(false)}>
              Cancel
            </button>
            <button
              className="button danger"
              onClick={() => {
                if (call.conv === conv) call.leave()
                run(api.call('leaveGroup', conv))
                home()
              }}
            >
              <Icon name="leave" size={16} /> Leave group
            </button>
          </div>
        </Dialog>
      )}

      {menuAt && <ContextMenu x={menuAt.x} y={menuAt.y} sections={menuFor(menuAt.m)} close={() => setMenuAt(null)} />}
      {deleting && (
        <Dialog label="Delete this message?" close={() => setDeleting(null)}>
          <h1>Delete this message?</h1>
          <p>It disappears for everyone whose app has updated. Copies that already have it may keep it.</p>
          <div className="form-actions">
            <button className="button" onClick={() => setDeleting(null)}>
              Cancel
            </button>
            <button className="button danger" onClick={() => (remove(deleting), setDeleting(null))}>
              Delete
            </button>
          </div>
        </Dialog>
      )}
      {viewing && (
        <Dialog label={viewing.n} close={() => setViewing(null)} className="image-view">
          <img src={`eleusinia-file://${viewing.h}`} alt={viewing.n} />
          <p className="quiet">
            {viewing.n} · {sizeLabel(viewing.s)}
          </p>
        </Dialog>
      )}
      {stage}
      <div className="msgs" ref={list} onScroll={(e) => {
          const was = atBottom.current
          atBottom.current = e.currentTarget.scrollHeight - e.currentTarget.scrollTop - e.currentTarget.clientHeight < 40
          if (atBottom.current && !was) seen()
        }}>
        {loaded && !sorted.length && (
          <div className="empty-state">
            <Emblem size={84} className="faint" />
            <p className="empty-title">No messages yet</p>
            <p className="quiet">
              {about ?? (group
                ? `Messages here travel directly between the members of ${title}. Members who are offline receive them when they return.`
                : `Messages travel directly between you and ${title}. If they are offline, yours wait and arrive when you are both online.`)}
            </p>
          </div>
        )}
        {(total > msgs.length || earlier) && (
          <button
            className="button subtle earlier"
            disabled={asking}
            onClick={() => {
              kept.current = list.current!.scrollHeight
              setMore({ conv, limit: limit + PAGE })
              // Everything here is shown: the next page comes from another member, arriving as messages
              if (total <= msgs.length) setOlderAsk({ conv, total }), api.call('older', conv)
            }}
          >
            {asking ? 'Asking members who are online…' : 'Show earlier messages'}
          </button>
        )}
        {olderAsk?.conv === conv && olderAsk.none && total <= olderAsk.total && <p className="quiet earlier-none">No one online has earlier messages right now. Try again later.</p>}
        {rows}
      </div>

      <form className="send composer" onSubmit={submit}>
        {link.draft && <LinkCard l={link.draft} draft remove={link.drop} />}
        {(attached.length > 0 || preparing > 0) && (
          <ul className="attach-list" aria-label="Attached files">
            {attached.map((f, i) => (
              <li key={f.h + i} className="attach-chip">
                {f.th ? <img src={f.th} alt="" /> : <Icon name="file" size={16} />}
                <span className="attach-name">{f.n}</span>
                <span className="attach-size">
                  {sizeLabel(f.s)}
                  {/* Only JPEG and PNG are re-encoded; other pictures keep whatever details they carry. */}
                  {inlineKind(f.t) === 'image' && f.t !== 'image/jpeg' && f.t !== 'image/png' && ' · sent as it is'}
                </span>
                <button type="button" className="icon-button" aria-label={`Remove ${f.n}`} onClick={() => setAttached((a) => a.filter((_, j) => j !== i))}>
                  <Icon name="close" size={14} />
                </button>
              </li>
            ))}
            {preparing > 0 && <li className="attach-chip quiet">Preparing…</li>}
          </ul>
        )}
        <button
          type="button"
          className="icon-button attach-button"
          aria-label="Attach files"
          title="Attach files (you can also drop or paste them)"
          disabled={attached.length >= MAX_FILES}
          onClick={() => run(api.pickFiles().then((refs) => setAttached((a) => [...a, ...refs].slice(0, MAX_FILES))))}
        >
          <Icon name="attach" size={18} />
        </button>
        <button type="button" className="icon-button attach-button" aria-label="Add a GIF" title="Add a GIF" disabled={attached.length >= MAX_FILES} onClick={() => setGifs(true)}>
          <Icon name="gif" size={18} />
        </button>
        {gifs && <GifPicker close={() => (setGifs(false), box.current?.focus())} pick={(g) => setAttached((a) => [...a, g.ref].slice(0, MAX_FILES))} />}
        <textarea
          ref={box}
          name="text"
          rows={1}
          aria-label={`Message ${title}`}
          placeholder={`Message ${title}`}
          maxLength={MAX_TEXT}
          onInput={grow}
          onKeyDown={keys}
          onPaste={paste}
          autoFocus
        />
        {length > MAX_TEXT - 500 && (
          <span className="counter" aria-live="polite">
            {MAX_TEXT - length} left
          </span>
        )}
        <button className="send-button" aria-label="Send message" title="Send (Enter). New line: Shift+Enter" disabled={(!length && !attached.length) || preparing > 0}>
          <Icon name="send" size={18} />
        </button>
      </form>
    </main>
  )
}

// One shared file in a message. Pictures show inline (a tiny preview until they arrive); videos and sounds play
// inline once downloaded; anything else is a card to download and then find in its folder.
type RowProps = {
  m: Shown
  verified: boolean // their key compared in person: a seal beside the name
  continued: boolean
  mine: boolean
  pending: boolean
  waiting: string // what the pending line says
  delivered: boolean
  p: Profile
  name: string
  files: (FileState | undefined)[]
  show: People['show']
  view: (f: FileRef) => void
  go: (c: string) => void
  canEdit: boolean
  canDel: boolean
  editing: boolean
  me: Key
  who: (k: Key) => string // reactors' names
  act: Act
}
// One message. Kept from redrawing unless it changed: every state push (someone coming online) would otherwise redraw
// the whole history. show, view and act are left out of the comparison: they only open things and never change what
// shows; who too, so a reactor's new nickname shows once the message next changes.
const MsgRow = memo(
  function MsgRow({ m, continued, mine, pending, waiting, delivered, p, name, verified, files, show, view, go, canEdit, canDel, editing, me, who, act }: RowProps) {
    // An invite link shows as its card instead of its text
    const invites = m.text ? findInvites(m.text) : []
    const text = invites.reduce((t, l) => t.split(l).join(''), m.text ?? '').trim()
    return (
      <div
        className={`msg ${mine ? 'mine' : ''} ${continued ? 'continued' : ''} ${editing ? 'editing' : ''}`}
        onContextMenu={(e) => !(e.target as HTMLElement).closest('textarea, video, audio') && act.menu(m, e)}
      >
        <div className="msg-gutter">{continued ? <time className="msg-hover-time">{clock(m.ts)}</time> : <Avatar k={m.author} p={p} size={36} />}</div>
        <div className="msg-main">
          {!continued && (
            <div className="msg-head">
              <button className="user" onClick={(e) => show(m.author, e.currentTarget)}>
                {name}
              </button>
              {verified && <VerifiedSeal />}
              <time dateTime={iso(m.ts)} title={new Date(m.ts).toLocaleString()}>
                {clock(m.ts)}
              </time>
            </div>
          )}
          {editing ? (
            <EditBox m={m} act={act} />
          ) : (
            text && (
              <p className="msg-text">
                <MsgText text={text} />
                {m.edited && (
                  <>
                    {' '}
                    <span className="edited">
                      (edited)
                      <span className="tip" role="tooltip">
                        Edited {new Date(m.edited).toLocaleString()}
                      </span>
                    </span>
                  </>
                )}
              </p>
            )
          )}
          {invites.map((l) => (
            <InviteCard key={l} link={l} go={go} />
          ))}
          {m.link && <LinkCard l={m.link} />}
          {m.files && (
            <div className="msg-files">
              {m.files.map((f, i) => (
                <Attachment key={f.h} f={f} st={files[i]} view={() => view(f)} />
              ))}
            </div>
          )}
          {m.reactions && <Reactions m={m} me={me} who={who} act={act} />}
          {pending && (
            <span className="msg-status pending" title="Not delivered yet. It will be sent automatically when they are online.">
              <Icon name="clock" size={12} /> {waiting}
            </span>
          )}
          {delivered && (
            <span className="msg-status delivered">
              <Icon name="check" size={12} /> Delivered
            </span>
          )}
        </div>
        {!editing && <Tools m={m} canEdit={canEdit} canDel={canDel} act={act} />}
        {!editing && <Seal name={name} />}
      </div>
    )
  },
  (a, b) =>
    a.m === b.m &&
    a.continued === b.continued &&
    a.mine === b.mine &&
    a.pending === b.pending &&
    a.waiting === b.waiting &&
    a.delivered === b.delivered &&
    a.name === b.name &&
    a.verified === b.verified &&
    a.canEdit === b.canEdit &&
    a.canDel === b.canDel &&
    a.editing === b.editing &&
    a.p.name === b.p.name &&
    a.p.avatar === b.p.avatar &&
    a.files.length === b.files.length &&
    a.files.every((f, i) => f === b.files[i]),
)

// A row's hover tools: React (opening the quick picker), and Edit and Delete where allowed. Shift+click on Delete
// skips asking.
function Tools({ m, canEdit, canDel, act }: { m: Shown; canEdit: boolean; canDel: boolean; act: Act }) {
  const [pick, setPick] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!pick) return
    ref.current?.querySelector<HTMLElement>('.react-pick button')?.focus()
    const away = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setPick(false)
    document.addEventListener('pointerdown', away, true)
    return () => document.removeEventListener('pointerdown', away, true)
  }, [pick])
  const close = () => (setPick(false), ref.current?.querySelector<HTMLElement>('[aria-label="React"]')?.focus())
  return (
    <div ref={ref} className={`msg-tools ${pick ? 'open' : ''}`} role="toolbar" aria-label="Message actions" onKeyDown={(e) => pick && e.key === 'Escape' && (e.stopPropagation(), close())}>
      {pick && (
        <div className="react-pick" role="menu" aria-label="React">
          {QUICK.map((e) => (
            <button key={e} role="menuitem" aria-label={`React ${e}`} title={`React ${e}`} onClick={() => (close(), act.react(m, e))}>
              {e}
            </button>
          ))}
        </div>
      )}
      <button className="icon-button small" aria-label="React" title="React" aria-expanded={pick} onClick={() => setPick(!pick)}>
        <Icon name="smile" size={16} />
      </button>
      {canEdit && (
        <button className="icon-button small" aria-label="Edit" title="Edit" onClick={() => act.edit(m)}>
          <Icon name="pencil" size={16} />
        </button>
      )}
      {canDel && (
        <button className="icon-button small del" aria-label="Delete" title="Delete (Shift+click deletes without asking)" onClick={(e) => act.del(m, e.shiftKey)}>
          <Icon name="trash" size={16} />
        </button>
      )}
    </div>
  )
}

// Reactions under a message: emoji and count, ours in gold; a click puts ours on or takes it off.
function Reactions({ m, me, who, act }: { m: Shown; me: Key; who: (k: Key) => string; act: Act }) {
  return (
    <div className="reacts">
      {Object.entries(m.reactions!).map(([e, ks]) => {
        const ours = ks.includes(me)
        const names = ks.map((k) => (k === me ? 'You' : who(k))).join(', ')
        return (
          <span key={e} className="react-wrap">
            <button className={`react ${ours ? 'mine' : ''}`} aria-pressed={ours} aria-label={`${e} ${ks.length}, ${names}`} onClick={() => act.react(m, e)}>
              <span className="e">{e}</span>
              {ks.length}
            </button>
            <span className="tip" aria-hidden="true">
              <b>{e}</b>
              {names}
            </span>
          </span>
        )
      })}
    </div>
  )
}

// Our message's text in a box: Enter saves, Shift+Enter is a new line, Escape (or nothing changed) cancels.
function EditBox({ m, act }: { m: Shown; act: Act }) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const fit = () => {
    const el = ref.current!
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 200) + 'px'
  }
  useLayoutEffect(fit, [])
  // After layout effects: a context menu closing in the same render hands focus back first, then this takes it
  useEffect(() => {
    const el = ref.current!
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Escape while an input method is composing closes its candidates, not the edit
    if (e.key === 'Escape' && !e.nativeEvent.isComposing) return e.preventDefault(), e.stopPropagation(), act.edit(null)
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) e.preventDefault(), act.save(m, e.currentTarget.value)
  }
  return (
    <div className="msg-edit">
      <textarea ref={ref} rows={1} defaultValue={m.text} maxLength={MAX_TEXT} aria-label="Edit message" onInput={fit} onKeyDown={keys} />
      <span className="hint">Enter to save · Esc to cancel</span>
    </div>
  )
}

// Every message is signed by its author and checked before it shows (sync.ts verifyMsg): the seal says so when asked.
function Seal({ name }: { name: string }) {
  const [open, setOpen] = useState(false)
  return (
    <span className="msg-seal-wrap">
      <button className="msg-seal" aria-label={`Signed by ${name}`} aria-expanded={open} title={`Signed by ${name}`} onClick={() => setOpen(!open)}>
        <Icon name="check" size={12} />
      </button>
      {open && (
        <span className="msg-seal-note" role="note">
          <b>Signed by {name}</b> Their key signed this message, so nobody passing it on could have changed a word.
        </span>
      )}
    </span>
  )
}

// In a DM's header: why the conversation is private, in one line, and the walls behind it on click (an Edo castle's
// rings: the two of you, the route, the network).
function KeepChip({ st, k, name, online }: { st: State; k: Key; name: string; online: boolean }) {
  const [open, setOpen] = useState(false)
  const route = routeWords(st, k)
  const how = !online ? '' : route ? ` · ${route}` : ' · direct'
  const lit = (i: number) => (i === 0 || (i === 1 && online) || i === 2 ? 'lit' : '')
  return (
    <span className="keep">
      <button className="keep-chip" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="lock" size={13} /> Private{how}
      </button>
      {open && (
        <span className="keep-pop" role="dialog" aria-label="Why this conversation is private">
          <b className="keep-title">Private{online ? (route ? `, ${route}` : ', and direct') : ''}</b>
          <svg className="keep-walls" viewBox="-60 -60 120 120" aria-hidden="true">
            {[52, 36, 20].map((r, i) => (
              <path key={r} className={lit(2 - i)} d={wall(r)} />
            ))}
          </svg>
          <span className="keep-facts">
            <span><b>Only the two of you</b> Sealed with {name}'s key and yours, and signed by whoever wrote it.</span>
            <span><b>{online ? (route ? `Carried ${route}` : `Straight to ${name}`) : 'Sent when they are back'}</b> {online ? (route ? 'It carries sealed messages it cannot read.' : 'Nothing sits between you.') : 'It waits on your computer until then.'}</span>
            <span><b>Kept on your computers</b> No copy lives anywhere else.</span>
          </span>
          <span className="keep-key">
            {name}'s key <code>{k.slice(0, 16).replace(/(.{4})/g, '$1 ').trim()}</code>
          </span>
        </span>
      )}
    </span>
  )
}
// A stepped, crenellated wall of radius r, for the keep
function wall(r: number) {
  const c = 6, n = 5, st = (2 * r) / (n * 2)
  let d = `M ${-r} ${-r + c}`
  for (let i = 0; i < n * 2; i++) {
    const x = -r + i * st
    d += i % 2 ? ` L ${x} ${-r - 4} L ${x + st} ${-r - 4}` : ` L ${x} ${-r} L ${x + st} ${-r}`
  }
  return d + ` L ${r} ${-r + c} L ${r} ${r - c} L ${r - c} ${r} L ${-r + c} ${r} L ${-r} ${r - c} Z`
}

type Invite = { server: string; name: string; avatar: string; members: number; online: number; member: boolean; expired?: boolean; revoked?: boolean; usedUp?: boolean } | null
// Invite cards already asked for, while a chat is open (Chat clears it when it closes)
const invites = new Map<string, Promise<Invite>>()

// A server invite in a message: the server's picture and name, its members, and Join (Open once we are in).
function InviteCard({ link, go }: { link: string; go: (c: string) => void }) {
  const [c, setC] = useState<Invite | undefined>()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [joined, setJoined] = useState(false)
  useEffect(() => {
    if (!invites.has(link)) invites.set(link, api.call('invitePreview', link).catch(() => null))
    let live = true
    invites.get(link)!.then((x) => live && setC(x))
    return () => void (live = false)
  }, [link])
  const dead = c && (c.expired || c.revoked || c.usedUp)
  const join = () => {
    if (c?.member || joined) return go(c!.server)
    setBusy(true)
    setErr('')
    api.call('joinServer', link).then(
      (r?: { server: string }) => (setJoined(true), setBusy(false), r?.server && go(r.server)),
      (e: Error) => (setErr(String(e.message ?? e).replace(/^.*Error: /, '')), setBusy(false)),
    )
  }
  const sub = c === undefined ? 'Loading…' : dead ? 'This invite has expired' : c ? `${c.members} ${c.members === 1 ? 'member' : 'members'}, ${c.online} online` : 'Nobody from this server can be reached right now'
  return (
    <div className={`invite-card ${dead ? 'dead' : ''}`}>
      {c ? <GroupEmblem g={{ id: c.server, name: c.name, avatar: c.avatar }} size={44} /> : <span className="crest invite-blank" style={{ width: 44, height: 44 }} />}
      <span className="row-text">
        <span className="row-sub">Server invite</span>
        <span className="row-title">{c?.name || 'Server invite'}</span>
        <span className="row-sub">{err || sub}</span>
      </span>
      <button className={`button ${c?.member || joined ? '' : 'primary'}`} disabled={busy || !!dead} onClick={join}>
        {c?.member || joined ? 'Open' : busy ? 'Joining…' : 'Join'}
      </button>
    </div>
  )
}

function Attachment({ f, st, view }: { f: FileRef; st?: FileState; view: () => void }) {
  const kind = inlineKind(f.t)
  const done = st?.state === 'done'
  const src = `eleusinia-file://${f.h}`
  const pct = st && st.size ? Math.floor((st.got / st.size) * 100) : 0
  const save = () => api.saveFile(f.h, f.n)
  const line =
    st?.state === 'loading' ? `Downloading ${pct}%` : st?.state === 'waiting' ? `Waiting: ${st.why}` : st?.state === 'failed' ? `Failed: ${st.why}` : ''
  if (kind === 'image' && (done || f.th)) {
    return (
      <figure className="msg-image">
        {done ? (
          <button className="image-button" onClick={view} aria-label={`View ${f.n}`}>
            <img src={src} alt={f.n} loading="lazy" />
          </button>
        ) : (
          <img className="image-preview" src={f.th} alt={f.n} />
        )}
        {!done && (
          <figcaption>
            {line || sizeLabel(f.s)}
            {(!st || st.state === 'none' || st.state === 'failed') && (
              <button className="button subtle" onClick={() => api.call('download', f.h)}>
                <Icon name="download" size={14} /> {st?.state === 'failed' ? 'Try again' : 'Load picture'}
              </button>
            )}
          </figcaption>
        )}
      </figure>
    )
  }
  if (done && (kind === 'video' || kind === 'audio')) {
    return (
      <figure className={`msg-media ${kind}`}>
        {kind === 'video' ? <video src={src} controls preload="metadata" /> : <audio src={src} controls preload="metadata" />}
        <figcaption>
          {f.n} · {sizeLabel(f.s)}
        </figcaption>
      </figure>
    )
  }
  return (
    <div className="file-card">
      <Icon name="file" size={22} />
      <span className="row-text">
        <span className="row-title">{f.n}</span>
        <span className="row-sub">{line || sizeLabel(f.s)}</span>
      </span>
      {st?.state === 'loading' && <progress max={100} value={pct} aria-label={`Downloading ${f.n}`} />}
      {done && st?.saved && (
        <button className="button subtle" onClick={() => api.showFile(f.h)}>
          <Icon name="folder" size={14} /> Show in folder
        </button>
      )}
      {(!st || st.state === 'none' || st.state === 'failed') && (
        <button className="button subtle" onClick={save}>
          <Icon name="download" size={14} /> {st?.state === 'failed' ? 'Try again' : 'Download'}
        </button>
      )}
    </div>
  )
}

function DayRule({ ts }: { ts: number }) {
  return (
    <div className="day-rule" role="separator" aria-label={dayLabel(ts)}>
      <span />
      <b>{dayLabel(ts)}</b>
      <span />
    </div>
  )
}

// A message's text with its web links clickable; they open in the browser, the full address shown on hover.
export function MsgText({ text }: { text: string }) {
  return (
    <>
      {splitLinks(text).map((p, i) =>
        p.url ? (
          <a key={i} className="msg-link" href={p.url} title={p.url} onClick={(e) => (e.preventDefault(), window.api.openLink(p.url!))}>
            {p.text}
          </a>
        ) : (
          p.text
        ),
      )}
    </>
  )
}

const hostOf = (u: string) => new URL(u).hostname.replace(/^www\./, '')
// The preview a message carries for its link: made by the sender's app, so showing it fetches nothing. draft: the
// one being written, with a button to send the message without it.
export function LinkCard({ l, draft, remove }: { l: LinkPreview; draft?: boolean; remove?: () => void }) {
  const open = () => window.api.openLink(l.u)
  return (
    <div className={`link-card ${draft ? 'draft' : ''} ${l.i ? 'with-image' : ''}`}>
      <div className="link-text">
        <span className="link-site">{l.s ?? hostOf(l.u)}</span>
        {l.t && (
          <a className="link-title" href={l.u} title={l.u} onClick={(e) => (e.preventDefault(), open())}>
            {l.t}
          </a>
        )}
        {l.d && <p className="link-desc">{l.d}</p>}
      </div>
      {l.i && (
        <button type="button" className="link-image" onClick={open} aria-label={`Open ${l.t ?? hostOf(l.u)}`} tabIndex={-1}>
          <img src={l.i} alt="" />
        </button>
      )}
      {remove && (
        <button type="button" className="icon-button link-remove" aria-label="Send without the preview" title="Send without the preview" onClick={remove}>
          <Icon name="close" size={14} />
        </button>
      )}
    </div>
  )
}

// The preview for the first link in a message being written: asked for once the typing pauses, and dropped when the
// link leaves the text or the writer removes it.
export function useLinkDraft() {
  const [draft, setDraft] = useState<LinkPreview | null>(null)
  const dropped = useRef<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const wanted = useRef<string | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return {
    draft,
    watch(text: string) {
      const url = firstLink(text)
      wanted.current = url
      clearTimeout(timer.current)
      if (!url || url === dropped.current) return setDraft(null)
      if (draft?.u === url) return
      timer.current = setTimeout(() => window.api.previewLink(url).then((p) => wanted.current === url && setDraft(p)), 400)
    },
    drop: () => ((dropped.current = draft?.u ?? null), setDraft(null)),
    // The preview to send with this text, then cleared for the next message.
    for(text: string) {
      const p = draft && firstLink(text) === draft.u ? draft : undefined
      setDraft(null)
      wanted.current = undefined
      dropped.current = null
      return p
    },
  }
}
