// A log pull made on the server's inbox, so its answers arrive and are filed there (a pull made by a second inbox
// with the same identity had its answers land on the server unfiled, 28 Nov): asks it over SSH, then waits for the
// answers and copies them to this computer. `npm run logs:server -- all` or `-- kestrel#2741 a1b2c3`.
// ELEUSINIA_INBOX_SSH: user@host of the server (docs/oracle-setup.md); ELEUSINIA_INBOX_SSH_KEY: its key file, optional.
// --wait <minutes> (default 10, 0 to only ask): how long to wait for answers before copying them.
// --copy <pull>: only copy the answers an earlier pull (its 6 characters) has so far, asking nothing.
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// deploy/inbox.service
const APP = '/var/lib/eleusinia/relay-app'
const DATA = '/var/lib/eleusinia/inbox'

const args = process.argv.slice(2)
const w = args.indexOf('--wait')
const waitMin = w >= 0 ? Number(args.splice(w, 2)[1]) : 10
const c = args.indexOf('--copy')
const only = c >= 0 ? args.splice(c, 2)[1] : null
if (only !== null && !/^[0-9a-f]{6}$/.test(only ?? '')) fail('--copy takes a pull as its 6 characters')
const targets = args.length ? args : ['all']
const host = process.env.ELEUSINIA_INBOX_SSH
if (!host || !/^[\w.-]+@[\w.-]+$/.test(host)) fail('set ELEUSINIA_INBOX_SSH to the server as user@host (docs/oracle-setup.md)')
if (!Number.isFinite(waitMin) || waitMin < 0 || waitMin > 120) fail('--wait takes minutes, 0 to 120')
// The same rule as shared/reports.ts pullTargets; checked here too since the names go into a remote shell command
if (!targets.every((t) => /^(all|[0-9a-f]{6}|[a-z0-9._]{2,20}#\d{4})$/i.test(t))) fail('say all, friend IDs (name#1234) or Unique Keys (6 characters)')

const key = process.env.ELEUSINIA_INBOX_SSH_KEY
const ssh = (cmd, opts = {}) => spawnSync('ssh', [...(key ? ['-i', key] : []), '-o', 'BatchMode=yes', host, cmd], { encoding: opts.binary ? 'buffer' : 'utf8', maxBuffer: 64 * 2 ** 20 })
// The server's own clock: this computer's may be seconds ahead, which hid the inbox's reply
const since = ssh(`date -u +'%F %T'`).stdout?.trim()
if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(since ?? '')) fail(`could not reach the server: ${ssh('true').stderr}`)

if (only) copy(only), process.exit(0)
const asked = ssh(`sudo -u eleusinia sh -c "cd ${APP} && node inbox.cjs --data ${DATA} --pull ${targets.map((t) => `'${t.toLowerCase()}'`).join(' ')}"`)
if (asked.status !== 0) fail(`could not ask the server: ${asked.stderr || asked.stdout}`)
// The inbox takes asks every 2 s, then reads its record before publishing (inbox.ts adopt): a few seconds in all
let out = ''
for (let i = 0; i < 15 && !/published|did not take it|is not a friend ID/.test(out); i++) await sleep(2000), (out = inboxSince(since))
const pull = /pull ([0-9a-f]{6}) published/.exec(out)?.[1]
console.log(out.trim() || 'the inbox said nothing')
if (!pull) fail('the pull is not out: see journalctl -u eleusinia-inbox on the server')
if (!waitMin) process.exit(0)

console.log(`waiting ${waitMin} min for answers to pull ${pull} (the server files its issue 10 min after the pull)`)
const seen = new Set()
for (let left = waitMin * 60; left > 0; left -= 30) {
  await sleep(Math.min(30, left) * 1000)
  for (const line of inboxSince(since).split('\n')) if (/received logs|in issue #/.test(line) && !seen.has(line)) seen.add(line), console.log(line.trim())
}
copy(pull)

// The answers to a pull, copied beside the local inbox's folder (never mixed into it)
function copy(p) {
  const to = join(process.env.APPDATA ?? join(homedir(), '.config'), 'Eleusinia Inbox', 'from-server')
  mkdirSync(to, { recursive: true })
  const files = answersTo(p)
  for (const id of files)
    for (const ext of ['json', 'txt']) {
      const r = ssh(`sudo cat ${DATA}/reports/${id}.${ext}`, { binary: true })
      if (r.status === 0) writeFileSync(join(to, `${id}.${ext}`), r.stdout, { mode: 0o600 })
    }
  console.log(`${files.length} answer${files.length === 1 ? '' : 's'} to pull ${p} copied to ${to}`)
}

// The reports folder is the inbox user's only, so the glob has to be expanded under sudo too
function answersTo(p) {
  const r = ssh(`sudo sh -c 'grep -l "Logs for pull ${p}" ${DATA}/reports/*.json 2>/dev/null' | xargs -r -n1 basename`)
  return (r.stdout ?? '').split('\n').map((f) => f.replace(/\.json$/, '')).filter((id) => /^[0-9a-f]{16}$/.test(id))
}
function inboxSince(t) {
  return ssh(`journalctl -u eleusinia-inbox --since '${t}' --no-pager -o cat`).stdout ?? ''
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}
function fail(why) {
  console.error(why)
  process.exit(1)
}
