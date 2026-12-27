// Checks that the writes a merge needs can be read from a real git history as Task 5 of the merging plan says.
// Not product code. Usage: node 2026-12-25-merge-model-git.mjs <first seed> <count>
// BREAK=one-file reads only the files a change altered, and shows that the check can fail.
// Each history of the model becomes a bare repository with two-parent merges, in a temporary folder.
// Every merge is then worked out again from `git log --raw --no-merges` and the two trees alone.
import {execFileSync} from 'node:child_process'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {run, stored, watcher} from './2026-12-25-merge-model.mjs'

const FIELDS = ['path', 'content', 'state']
const stats = {bad: 0, histories: 0, merges: 0, crissCross: 0, sidesWithMerges: 0, loneFromHistory: 0,
  missedWithoutOtherFile: 0, mergesDroppingCopies: 0}

// The files a commit would hold: the records, and an entry where the record does not tell the writes.
function files(raw) {
  const out = new Map()
  for (const [id, {lines, copy, path, content, state, same}] of stored(raw)) {
    out.set('records/' + id, JSON.stringify({path, content, state}))
    if (copy || same || Object.keys(lines).length) out.set('conflicts/' + id, JSON.stringify({copy, same, lines}))
  }
  return out
}
const parse = text => text === undefined ? undefined : JSON.parse(text)

// The sets of writes a tree tells of. A lone write has no change: w is null.
function readWrites(tree) {
  const out = new Map()
  for (const [file, text] of tree) {
    if (!file.startsWith('records/')) continue
    const id = file.slice(8), record = parse(text), entry = parse(tree.get('conflicts/' + id))
    if (entry?.copy) continue
    const set = {}
    for (const f of FIELDS) {
      const line = entry?.lines[f]
      set[f] = line === undefined ? [{v: record[f], w: null}]
        : [JSON.parse(line)].flat().map(e => typeof e === 'string' ? {v: e, w: null} : e)
    }
    out.set(id, set)
  }
  return out
}

// Which fields an ordinary change wrote, from the old and new text of the sample's two files.
function wrote(o, n) {
  const set = new Set()
  if (n.entry?.copy) return set
  for (const f of FIELDS) {
    if (!o.record || o.entry?.copy || o.record[f] !== n.record?.[f] || o.entry?.lines[f] !== n.entry?.lines[f]) set.add(f)
  }
  if (o.record && !o.entry?.copy && set.has('content') && n.record?.state === 'live') set.add('state')
  return set
}

function check(seed) {
  const commits = [], heads = [], ancestors = []
  const add = (parents, tree, raw, w) => {
    const n = commits.length
    commits.push({parents, tree, raw, w})
    ancestors.push(new Set([n, ...parents.flatMap(p => [...ancestors[p]])]))
    return n
  }
  const root = add([], new Map(), new Map(), 0), at = i => heads[i] ?? root
  watcher.on = (kind, i, j, state, w) => {
    if (kind === 'change') { heads[i] = add([at(i)], files(state.raw), state.raw, w); return }
    const ours = at(i), theirs = at(j)
    if (ancestors[ours].has(theirs)) return
    heads[i] = ancestors[theirs].has(ours) ? theirs : add([ours, theirs], files(state.raw), state.raw)
  }
  run(seed)

  const dir = mkdtempSync(join(tmpdir(), 'merge-model-'))
  try {
    const git = (args, input) => execFileSync('git', ['--git-dir=' + dir, ...args], {input, maxBuffer: 1 << 28}).toString()
    git(['init', '--quiet', '--bare', '--template=', '-b', 'main'])
    const data = text => `data ${Buffer.byteLength(text)}\n${text}\n`
    git(['fast-import', '--quiet', '--done'], commits.map(({parents, tree, w}, n) =>
      `commit refs/heads/c${n}\nmark :${n + 1}\ncommitter m <m> ${n} +0000\n${data(String(w ?? 'merge'))}`
      + parents.map((p, k) => `${k ? 'merge' : 'from'} :${p + 1}\n`).join('') + 'deleteall\n'
      + [...tree].map(([file, text]) => `M 100644 inline ${file}\n${data(text)}`).join('')).join('') + 'done\n')

    // One side: which changes only it has, and the newest of them for each field.
    const side = (head, other) => {
      const own = new Set(), newest = new Map(), wanted = [], found = []
      const parts = git(['log', '--raw', '--no-renames', '--no-merges', '--topo-order', '--no-abbrev', '-z',
        '--format=%x01%B', `c${other}..c${head}`]).split('\0')
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i].replace(/^\n/, '')
        if (part.startsWith('\x01')) { found.push({w: Number(part.slice(1)), files: new Map()}); continue }
        if (!part.startsWith(':')) continue
        const [, , old, now] = part.split(' ')
        found[found.length - 1].files.set(parts[++i], [old, now]); wanted.push(old, now)
      }
      const zero = '0'.repeat(40), ids = [...new Set(wanted)].filter(o => o !== zero), text = new Map()
      if (ids.length) {
        const out = Buffer.from(git(['cat-file', '--batch'], ids.join('\n') + '\n'))
        for (let p = 0; p < out.length;) {
          const end = out.indexOf(10, p), [oid, , size] = out.subarray(p, end).toString().split(' ')
          text.set(oid, out.subarray(end + 1, end + 1 + Number(size)).toString()); p = end + 2 + Number(size)
        }
      }
      for (const {w, files: changed} of found) {
        own.add(w)
        const tree = commits.find(c => c.w === w).tree
        for (const id of new Set([...changed.keys()].map(f => f.slice(f.indexOf('/') + 1)))) {
          const read = (kind, k, whole) => {
            const pair = changed.get(kind + '/' + id)
            // A file the change left alone is not in the log: it has to be read from the change's tree.
            return parse(pair ? text.get(pair[k]) : whole ? tree.get(kind + '/' + id) : undefined)
          }
          const both = whole => wrote({record: read('records', 0, whole), entry: read('conflicts', 0, whole)},
            {record: read('records', 1, whole), entry: read('conflicts', 1, whole)})
          const fields = both(process.env.BREAK !== 'one-file')
          if ([...both(false)].sort().join() !== [...fields].sort().join()) stats.missedWithoutOtherFile++
          for (const f of fields) if (!newest.has(id + '|' + f)) newest.set(id + '|' + f, w)
        }
      }
      return {writes: readWrites(commits[head].tree), own, newest}
    }

    commits.forEach(({parents, tree, raw}, n) => {
      if (parents.length < 2) return
      const [p, q] = parents, a = side(p, q), b = side(q, p), result = new Map()
      stats.merges++
      const inP = [...ancestors[p]].filter(c => ancestors[q].has(c))
      if (inP.filter(c => !inP.some(d => d !== c && ancestors[d].has(c))).length > 1) stats.crissCross++
      if ([...ancestors[p]].some(c => !ancestors[q].has(c) && commits[c].parents.length > 1)) stats.sidesWithMerges++
      for (const id of new Set([...a.writes.keys(), ...b.writes.keys()])) {
        const x = a.writes.get(id), y = b.writes.get(id), r = {}
        for (const f of FIELDS) {
          const key = id + '|' + f, byA = a.newest.has(key), byB = b.newest.has(key)
          if (!x || (y && !byA)) { r[f] = y[f]; continue }
          if (!y || !byB) { r[f] = x[f]; continue }
          const named = (set, newest) => set.map(e => e.w === null ? (stats.loneFromHistory++, {v: e.v, w: newest.get(key)}) : e)
          const ours = named(x[f], a.newest), theirs = named(y[f], b.newest), keep = new Map()
          for (const e of ours) if (a.own.has(e.w) || theirs.some(o => o.w === e.w)) keep.set(e.w, e)
          for (const e of theirs) if (b.own.has(e.w) || ours.some(o => o.w === e.w)) keep.set(e.w, e)
          r[f] = [...keep.values()]
        }
        result.set(id, r)
      }
      // Lone writes are compared by value where no ID was needed, and by ID everywhere else.
      const flat = m => JSON.stringify([...m].map(([id, r]) => [id, ...FIELDS.map(f => [...r[f]].sort((s, t) => s.w - t.w)
        .map(({v, w}) => r[f].length > 1 ? [v, w] : [v]))]).sort())
      if (flat(result) !== flat(raw)) throw new Error(`seed ${seed}: merge ${n} read from git differs`)
      for (const [id, r] of result) for (const f of FIELDS) for (const e of r[f]) {
        if (e.w !== null && !raw.get(id)[f].some(o => o.w === e.w)) throw new Error(`seed ${seed}: wrong change for ${id} ${f}`)
      }
      if ([...commits[p].tree.keys()].some(file => file.startsWith('records/') && !tree.has(file))) stats.mergesDroppingCopies++
    })
    stats.histories++
  } finally { rmSync(dir, {recursive: true}) }
}

const [first, count] = process.argv.slice(2).map(Number)
for (let s = first; s < first + count; s++) try { check(s) } catch (e) { if (++stats.bad <= 3) console.log(e.message) }
console.log(JSON.stringify(stats))
