// A model of the merge rules in the phase 2 merging plan, checked on random histories. Not product code.
// Usage: node 2026-12-25-merge-model.mjs <first seed> <count>. BREAK=seen or BREAK=dead shows that it can fail.
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
const FIELDS = ['path', 'content', 'state']
const sha = s => createHash('sha256').update(s).digest('hex')
const derive = (id, content) => 'c' + sha(id + '|' + content).slice(0, 11)
const key = p => p.toLowerCase()
const uniq = set => [...new Set(set.map(x => x.v))].sort()
const beside = (p, tag) => { const s = p.lastIndexOf('/') + 1, d = p.lastIndexOf('.')
  return d > s ? `${p.slice(0, d)} (conflict ${tag})${p.slice(d)}` : `${p} (conflict ${tag})` }

// raw: Map id -> {path:[{v,w}], content:[..], state:[..]}: the writes no later change has replaced
export function view(raw) {
  const shown = new Map(), live = []
  for (const id of [...raw.keys()].sort()) {
    const r = raw.get(id), path = uniq(r.path)[0], contents = uniq(r.content)
    const isLive = process.env.BREAK === 'dead' ? r.state.every(x => x.v === 'live') : r.state.some(x => x.v === 'live')
    shown.set(id, {path, content: contents[0], state: isLive ? 'live' : 'deleted'})
    if (!isLive) continue
    live.push({id, want: path, content: contents[0], copy: 0})
    for (const c of contents.slice(1)) {
      let x = derive(id, c)
      while (raw.has(x) && !(raw.get(x).state.some(s => s.v === 'live') && raw.get(x).content.some(y => y.v === c))) x = derive(x, c)
      if (!raw.has(x)) live.push({id: x, want: beside(path, c.slice(0, 4)), content: c, copy: 1, of: id})
    }
  }
  live.sort((a, b) => a.copy - b.copy || (a.id < b.id ? -1 : 1))
  const folders = new Set(), wanted = new Set(live.map(e => key(e.want)))
  for (const e of live) { const parts = key(e.want).split('/'); for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/')) }
  const keeper = new Map(), used = new Set()
  for (const e of live) {
    const k = key(e.want), first = keeper.get(k)
    if (process.env.BREAK !== 'same' && first && first.content === e.content && !e.copy) { shown.set(e.id, {path: e.want, content: e.content, state: 'deleted', same: first.id}); continue }
    if (!first) keeper.set(k, e)
    let p = e.want
    if (first || folders.has(k)) {
      let tag = e.id.slice(0, 6)
      p = beside(e.want, tag)
      for (let n = 0; wanted.has(key(p)) || used.has(key(p)) || folders.has(key(p)); n++) p = beside(e.want, e.id + (n ? '-' + n : ''))
    }
    used.add(key(p))
    shown.set(e.id, {path: p, content: e.content, state: 'live', ...(e.of ? {of: e.of} : {})})
  }
  return shown
}

const clone = raw => new Map([...raw].map(([id, r]) => [id, {path: [...r.path], content: [...r.content], state: [...r.state]}]))
const same = (a, b) => a.path === b.path && a.content === b.content && a.state === b.state

// An ordinary change: `patch` holds the records as the owner is to see them afterwards.
export function change(raw, patch, w) {
  const before = view(raw), expected = new Map(before)
  for (const [id, r] of patch) expected.set(id, r)
  const next = clone(raw), writes = new Map()
  const write = (id, f, v) => {
    const r = next.get(id) ?? {path: [], content: [], state: []}
    r[f] = [{v, w}]; next.set(id, r); writes.set(id, (writes.get(id) ?? new Set()).add(f))
  }
  const materialise = id => { const e = expected.get(id); for (const f of FIELDS) write(id, f, e[f]) }
  const settleSource = of => { if (of !== undefined && next.has(of) && next.get(of).content.length > 1) write(of, 'content', expected.get(of).content), expected.get(of).state === 'live' && write(of, 'state', 'live') }
  for (const [id, r] of patch) {
    const old = before.get(id)
    if (!raw.has(id)) { materialise(id); settleSource(old?.of); continue }
    for (const f of FIELDS) if (old[f] !== r[f]) write(id, f, r[f])
    if (old.content !== r.content && r.state === 'live') write(id, 'state', 'live')
  }
  const written = () => [...writes.values()].reduce((n, fields) => n + fields.size, 0)
  for (let last = -1; ;) {
    const now = view(next); let changed = false
    for (const id of new Set([...now.keys(), ...expected.keys()])) {
      const n = now.get(id), e = expected.get(id)
      if (n && e && same(n, e)) continue
      changed = true
      if (!e) { settleSource(n.of); continue }          // a copy nobody was shown
      if (!next.has(id)) { materialise(id); settleSource(e.of); continue }
      for (const f of FIELDS) if (n[f] !== e[f]) write(id, f, e[f])
      if (n.content !== e.content && e.state === 'live') write(id, 'state', 'live')
    }
    // Every round writes a field that no earlier one did, so this ends.
    if (changed && written() <= last) throw new Error('settling does not end')
    last = written()
    if (!changed) {
      // A field that ends as it began was not written.
      const real = detect(stored(raw), stored(next))
      for (const [id, fields] of writes) for (const f of fields) if (!real.get(id)?.has(f)) next.get(id)[f] = raw.get(id)[f]
      return {raw: next, writes: real}
    }
  }
}

// What the journal would hold beside the records, and what can be read back from two versions of it.
export function stored(raw) {
  const shown = view(raw), out = new Map()
  for (const [id, s] of shown) {
    const r = raw.get(id), lines = {}
    if (r) for (const f of FIELDS) if (r[f].length > 1 || r[f][0].v !== s[f]) lines[f] = JSON.stringify(r[f].length > 1 ? [...r[f]].sort((a, b) => a.w - b.w) : r[f][0].v)
    out.set(id, {...s, lines, copy: !r})
  }
  return out
}
function detect(a, b) {
  const found = new Map()
  for (const [id, n] of b) {
    if (n.copy) continue
    const o = a.get(id), set = new Set()
    for (const f of FIELDS) if (!o || o.copy || o[f] !== n[f] || o.lines[f] !== n.lines[f]) set.add(f)
    if (o && !o.copy && set.has('content') && n.state === 'live') set.add('state')
    if (set.size) found.set(id, set)
  }
  return found
}

// The rule: keep a write if both sides still have it, or if the other side has never seen it.
export function merge(a, b) {
  const raw = new Map(), flat = set => JSON.stringify([...set].sort((p, q) => p.w - q.w))
  // Which fields each side has written since the histories parted.
  const wrote = (x, y) => { const f = new Set(); for (const c of LOG) if (x.seen.has(c.w) && !y.seen.has(c.w)) for (const [id, fields] of c.writes) for (const g of fields) f.add(id + '|' + g); return f }
  const byA = wrote(a, b), byB = wrote(b, a)
  for (const id of new Set([...a.raw.keys(), ...b.raw.keys()])) {
    const x = a.raw.get(id), y = b.raw.get(id)
    if (!x || !y) { raw.set(id, x ?? y); continue }
    const r = {}
    for (const f of FIELDS) {
      const m = new Map()
      for (const e of x[f]) if (y[f].some(o => o.w === e.w) || (process.env.BREAK === 'seen' ? true : !b.seen.has(e.w))) m.set(e.w, e)
      for (const e of y[f]) if (x[f].some(o => o.w === e.w) || !a.seen.has(e.w)) m.set(e.w, e)
      r[f] = [...m.values()].sort((p, q) => p.w - q.w)
      // The shortcut of the plan: a side that has not written the field leaves it to the other.
      if (!byA.has(id + '|' + f) && flat(y[f]) !== flat(r[f])) throw new Error('shortcut: theirs')
      if (!byB.has(id + '|' + f) && flat(x[f]) !== flat(r[f])) throw new Error('shortcut: ours')
    }
    raw.set(id, r)
  }
  return {raw, seen: new Set([...a.seen, ...b.seen])}
}

const rng = seed => () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const text = raw => JSON.stringify([...stored(raw)].sort((a, b) => a[0] < b[0] ? -1 : 1))
const PATHS = ['a.wav', 'A.wav', 'D', 'D/a.wav', 'D/b.wav', 'E/a.wav', 'E/D/b.wav', 'd/B.wav']
const CONTENT = ['1111', '2222', '3333', '4444', '5555']
let LOG = []
const stats = {runs: 0, changes: 0, merges: 0, contentConflicts: 0, renamed: 0, same: 0, refused: 0, detectMiss: 0}

/** Told of every change and merge: (kind, machine, other machine, result, seen, number of the change). */
export const watcher = {on: () => undefined}
export function run(seed) {
  const r = rng(seed), pick = l => l[Math.floor(r() * l.length)], n = 3 + Math.floor(r() * 3)
  let w = 0
  const log = LOG = [], M = Array.from({length: n}, () => ({raw: new Map(), seen: new Set()}))
  const free = (v, p, self) => { const k = key(p); for (const [id, e] of v) if (!self.has(id) && e.state === 'live') { const q = key(e.path); if (q === k || q.startsWith(k + '/') || k.startsWith(q + '/')) return false } return true }
  const steps = 10 + Math.floor(r() * 40)
  for (let s = 0; s < steps; s++) {
    const i = Math.floor(r() * n), m = M[i]
    if (r() < 0.35) { const j = Math.floor(r() * n); if (j !== i) { M[i] = merge(m, M[j]); watcher.on('merge', i, j, M[i]); stats.merges++; check(M[i], log, seed) } continue }
    const v = view(m.raw), live = [...v].filter(([, e]) => e.state === 'live'), patch = new Map(), op = r()
    if (op < 0.35 || !live.length) { const p = pick(PATHS); if (!free(v, p, new Set())) { stats.refused++; continue } patch.set('s' + seed + '-' + (w + 1), {path: p, content: pick(CONTENT), state: 'live'}) }
    else if (op < 0.6) { const [id, e] = pick(live); const c = pick(CONTENT); if (c === e.content) continue; patch.set(id, {path: e.path, content: c, state: 'live'}) }
    else if (op < 0.75) { const [id, e] = pick(live); const p = pick(PATHS); if (p === e.path || !free(v, p, new Set([id]))) { stats.refused++; continue } patch.set(id, {path: p, content: e.content, state: 'live'}) }
    else if (op < 0.85) { const from = pick(['D', 'E', 'd']), to = pick(['F', 'G']); const moved = live.filter(([, e]) => key(e.path).startsWith(key(from) + '/')); if (!moved.length || !free(v, to, new Set())) continue; for (const [id, e] of moved) patch.set(id, {path: to + e.path.slice(from.length), content: e.content, state: 'live'}) }
    else if (op < 0.93) { const [id, e] = pick(live); patch.set(id, {path: e.path, content: e.content, state: 'deleted'}) }
    else { const dead = [...v].filter(([, e]) => e.state === 'deleted' && !e.same); if (!dead.length) continue; const [id, e] = pick(dead); if (!free(v, e.path, new Set())) continue; patch.set(id, {path: e.path, content: e.content, state: 'live'}) }
    const old = stored(m.raw), id = ++w, done = change(m.raw, patch, id)
    log.push({w: id, seen: new Set(m.seen), raw: done.raw, writes: done.writes})
    const show = view(done.raw)
    for (const [x, e] of patch) if (!same(show.get(x), e)) throw new Error(`seed ${seed}: the owner's change is not what is shown`)
    for (const [x, e] of v) if (!patch.has(x) && !same(show.get(x) ?? {}, e)) throw new Error(`seed ${seed}: something else changed: ${x}`)
    const got = detect(old, stored(done.raw))
    const flat = q => JSON.stringify([...q].map(([a, b]) => [a, [...b].sort()]).sort())
    if (flat(got) !== flat(done.writes)) { stats.detectMiss++; throw new Error(`seed ${seed}: writes cannot be read back`) }
    M[i] = {raw: done.raw, seen: new Set([...m.seen, id])}; watcher.on('change', i, null, M[i], id); stats.changes++
    check(M[i], log, seed)
  }
  const orders = []
  for (let k = 0; k < 6; k++) {
    let pool = [...M]
    while (pool.length > 1) { const a = pool.splice(Math.floor(r() * pool.length), 1)[0], b = pool.splice(Math.floor(r() * pool.length), 1)[0]; const c = merge(a, b); pool.push(c); if (r() < 0.3) pool.push(pick([a, b, c])) }
    orders.push(text(pool[0].raw))
  }
  if (new Set(orders).size !== 1) throw new Error(`seed ${seed}: orders disagree`)
  stats.runs++
}
// Against the definition, worked out from the whole history; and no audio may be out of sight.
function check(m, log, seed) {
  const want = new Map(), mine = log.filter(c => m.seen.has(c.w))
  for (const c of mine) for (const [id, fields] of c.writes) for (const f of fields) {
    if (mine.some(o => o.w !== c.w && o.seen.has(c.w) && o.writes.get(id)?.has(f))) continue
    const t = want.get(id) ?? {path: [], content: [], state: []}; t[f].push({v: c.raw.get(id)[f][0].v, w: c.w}); want.set(id, t)
  }
  const flat = raw => JSON.stringify([...raw].map(([id, r]) => [id, ...FIELDS.map(f => [...r[f]].sort((a, b) => a.w - b.w))]).sort())
  if (flat(want) !== flat(m.raw)) throw new Error(`seed ${seed}: not what the history says`)
  const v = view(m.raw), liveNow = [...v.values()].filter(e => e.state === 'live'), audible = new Set(liveNow.map(e => e.content))
  for (const [id, r] of m.raw) if (r.state.some(x => x.v === 'live')) { for (const c of uniq(r.content)) if (!audible.has(c)) throw new Error(`seed ${seed}: audio ${c} of ${id} is out of sight`); if (uniq(r.content).length > 1) stats.contentConflicts++ }
  const keys = liveNow.map(e => key(e.path)); if (new Set(keys).size !== keys.length) throw new Error(`seed ${seed}: two at one path`)
  for (const k of keys) if (keys.some(o => o.startsWith(k + '/'))) throw new Error(`seed ${seed}: file and folder clash`)
  for (const e of v.values()) { if (e.same) stats.same++; if (e.path.includes('conflict')) stats.renamed++ }
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [first, count] = process.argv.slice(2).map(Number)
  let bad = 0
  for (let s = first; s < first + count; s++) try { run(s) } catch (e) { if (++bad <= 5) console.log(e.message) }
  console.log(JSON.stringify({bad, ...stats}))
}
