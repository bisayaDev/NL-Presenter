// Private cloud song library: shares chosen songs between computers through a library on the server.
//
// Joining takes an access code (NLP-XXXX-XXXX-XXXX) the developer emails out. The server is a Supabase project;
// the app can only call three functions there (nlp_library_info / nlp_pull / nlp_push), each of which checks the
// code. See supabase/migrations/*_nlp_*.sql.
//
// Nothing moves by itself: the user uploads songs from this computer and downloads songs from the library.
// Those songs are then "linked" (table cloud_songs) and keep syncing: edits both ways, and a song deleted
// here (with "remove from library") is removed from the library.
//  - pull: every library change after our cursor, a page at a time. All of it updates the library list
//    (cloud_index); linked songs also take the change.
//  - push: linked songs whose updatedAt differs from the version both sides last agreed on, plus deletions.
//    Each carries that agreed version as "base"; the server refuses it if the library moved on since.
// Never merged automatically:
//  - same title on both sides when uploading/downloading → the user picks Replace or Keep both (the song on
//    this computer that isn't shared yet gets a numbered title: "Amazing Grace (2)");
//  - a linked song changed here and in the library → kept as is until the user picks (cloud_conflicts).
// A song removed from the library stays on the computers that have it, just no longer synced.
// Local SQLite stays the main copy: everything works offline and syncs when the network is back.
import { net } from 'electron'
import { randomUUID } from 'node:crypto'
import { formatCloudCode } from '@shared/cloud'
import type {
  CloudConflict,
  CloudConflictChoice,
  CloudDuplicate,
  CloudDuplicateChoice,
  CloudError,
  CloudLibrarySong,
  CloudPreview,
  CloudSongsChanged,
  CloudStatus,
  CloudTransfer,
  Slide,
  Song
} from '@shared/types'
import * as db from './db'

const API = 'https://bpqwejuxucuggrhmtygp.supabase.co/rest/v1/rpc'
// Publishable key: meant to ship inside apps. It can't read any table; it can only call the nlp_* functions.
const KEY = 'sb_publishable_gTQ1MfpMuZimreTEz6KAzQ__UgKRHy7'
const SETTING = 'cloudLibrary'
/** Saved state format. Older states had no library list: their cursor restarts so the list fills in. */
const STATE_VERSION = 2
const PUSH_BATCH = 100 // server takes up to 200 per call
const TIMEOUT_MS = 20_000
const FIRST_SYNC_MS = 6_000 // after start-up
const EVERY_MS = 3 * 60_000
const AFTER_EDIT_MS = 4_000

interface Joined {
  code: string
  name: string
  cursor: number
  lastSyncAt: number | null
}

interface Remote {
  id: string
  data: unknown
  updatedAt: number
  deleted: boolean
  seq: number
}

interface Outgoing {
  id: string
  updatedAt: number
  base: number
  deleted?: true
  data?: Song
}

class CloudFail extends Error {
  constructor(
    readonly kind: CloudError,
    detail?: string
  ) {
    super(detail ?? kind)
  }
}
class Left extends Error {}

let notify: { status: (s: CloudStatus) => void; songs: (c: CloudSongsChanged) => void } | null = null
let lastError: CloudError | null = null
let running: Promise<CloudStatus> | null = null
let again = false
let editTimer: ReturnType<typeof setTimeout> | null = null

function joined(): Joined | null {
  const v = db.getSettings()[SETTING] as (Partial<Joined> & { v?: number }) | undefined
  if (!v || typeof v.code !== 'string' || !v.code) return null
  return {
    code: v.code,
    name: String(v.name ?? ''),
    cursor: v.v === STATE_VERSION ? Number(v.cursor) || 0 : 0,
    lastSyncAt: typeof v.lastSyncAt === 'number' ? v.lastSyncAt : null
  }
}

function saveJoined(j: Joined | null): void {
  db.setSetting(SETTING, j && { ...j, v: STATE_VERSION })
}

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  let res: Response
  try {
    res = await net.fetch(`${API}/${fn}`, {
      method: 'POST',
      headers: { apikey: KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
  } catch (e) {
    throw new CloudFail('offline', e instanceof Error ? e.message : String(e))
  }
  const text = await res.text()
  if (!res.ok) {
    let msg = text
    try {
      msg = (JSON.parse(text) as { message?: string }).message ?? text
    } catch {
      /* not JSON */
    }
    if (msg === 'invalid_code') throw new CloudFail('invalid_code')
    throw new CloudFail('server', `HTTP ${res.status} ${msg.slice(0, 200)}`)
  }
  return JSON.parse(text) as T
}

const failKind = (e: unknown): CloudError => (e instanceof CloudFail ? e.kind : 'server')

/** A library song as this app's Song, or null when it's unreadable (it is then skipped). */
function readSong(id: string, updatedAt: number, data: unknown): Song | null {
  if (!data || typeof data !== 'object') return null
  const d = data as Partial<Song>
  if (typeof d.title !== 'string' || !d.title.trim() || !Array.isArray(d.slides)) return null
  const slides = d.slides.filter(
    (s): s is Slide => !!s && typeof s === 'object' && typeof (s as Slide).id === 'string' && typeof (s as Slide).text === 'string'
  )
  const tags = Array.isArray(d.tags) ? d.tags.filter((t): t is string => typeof t === 'string') : []
  return { ...d, id, title: d.title, tags, slides, updatedAt } as Song
}

const norm = (title: string): string => title.trim().toLowerCase()

/** "Amazing Grace" → "Amazing Grace (2)", "Amazing Grace (2)" → "Amazing Grace (3)", skipping titles in use. */
export function numberedTitle(title: string, taken: Set<string>): string {
  const m = /^(.*\S)\s*\((\d+)\)$/.exec(title.trim())
  const base = m ? m[1] : title.trim()
  let n = m ? Number(m[2]) + 1 : 2
  while (taken.has(norm(`${base} (${n})`))) n++
  return `${base} (${n})`
}

/** Every title on this computer and in the library (normalized), so a new name collides with neither. */
const takenTitles = (): Set<string> => new Set([...db.listSongs(), ...db.cloudIndex()].map((s) => norm(s.title)))

/** Same song apart from when it was saved (key order and empty fields don't count). */
function sameSong(a: Song, b: Song): boolean {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .filter((k) => k !== 'updatedAt' && (v as Record<string, unknown>)[k] !== undefined && (v as Record<string, unknown>)[k] !== null)
              .sort()
              .map((k) => [k, canon((v as Record<string, unknown>)[k])])
          )
        : v
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b))
}

/** Changes linked songs still need to send (edits, new uploads, deletions), apart from undecided conflicts. */
function outgoing(known: Map<string, number>): Outgoing[] {
  const conflicted = new Set(db.cloudConflicts().map((c) => c.id))
  const local = new Map(db.listSongs().map((s) => [s.id, s]))
  const out: Outgoing[] = []
  for (const [id, agreed] of known) {
    if (conflicted.has(id)) continue
    const s = local.get(id)
    if (!s) out.push({ id, updatedAt: Math.max(Date.now(), agreed + 1), base: agreed, deleted: true })
    else if (s.updatedAt !== agreed) out.push({ id, updatedAt: s.updatedAt, base: agreed, data: s })
  }
  return out
}

export function cloudStatus(): CloudStatus {
  const j = joined()
  const known = j ? db.cloudKnown() : new Map<string, number>()
  return {
    library: j ? { name: j.name, codeHint: j.code.slice(-4) } : null,
    syncing: !!running,
    lastSyncAt: j?.lastSyncAt ?? null,
    error: j ? lastError : null,
    pending: j ? outgoing(known).length : 0,
    linked: [...known.keys()],
    librarySongs: j ? db.cloudIndexSize() : 0,
    conflicts: j ? db.cloudConflicts().length : 0
  }
}

const emitStatus = (): void => notify?.status(cloudStatus())
const emitSongs = (renamed: [string, string][] = []): void => notify?.songs({ songs: db.listSongs(), renamed })

interface Pass {
  known: Map<string, number>
  touched: boolean
}

/** One library change: always the library list; for a linked song, also the song here. */
function applyRemote(r: Remote, p: Pass): void {
  const song = r.deleted ? null : readSong(r.id, r.updatedAt, r.data)
  if (song) db.cloudIndexPut(song)
  else db.cloudIndexDelete(r.id)

  const agreed = p.known.get(r.id)
  if (agreed === undefined || r.updatedAt === agreed) return
  const agree = (v: number | null): void => {
    if (v == null) p.known.delete(r.id)
    else p.known.set(r.id, v)
    db.setCloudKnown(r.id, v)
    db.cloudConflictDelete(r.id)
  }
  const loc = db.getSong(r.id)

  // Removed from the library: the copy here stays, it just stops syncing.
  if (r.deleted || !song) return agree(null)
  // Deleted here but changed in the library since: bring the library's version back.
  if (!loc) {
    db.saveSong(song, true)
    p.touched = true
    return agree(r.updatedAt)
  }
  if (loc.updatedAt === r.updatedAt) return agree(r.updatedAt)
  const editedHere = loc.updatedAt !== agreed
  if (editedHere && !sameSong(loc, song)) {
    db.cloudConflictPut(song) // both changed: the user decides (nothing changes here meanwhile)
    return
  }
  db.saveSong(song, true)
  p.touched = true
  agree(r.updatedAt)
}

async function syncOnce(): Promise<void> {
  const start = joined()
  if (!start) return
  const code = start.code
  const still = (): Joined => {
    const j = joined()
    if (!j || j.code !== code) throw new Left()
    return j
  }
  const p: Pass = { known: db.cloudKnown(), touched: false }
  const before = db.cloudConflicts().length
  try {
    for (;;) {
      const page = await rpc<{ library: { name: string }; songs: Remote[]; more: boolean }>('nlp_pull', {
        p_code: code,
        p_since: still().cursor,
        p_limit: 500
      })
      const j = still()
      db.inTx(() => page.songs.forEach((r) => applyRemote(r, p)))
      saveJoined({ ...j, name: page.library.name, cursor: page.songs.length ? page.songs[page.songs.length - 1].seq : j.cursor })
      if (!page.more) break
    }
    const out = outgoing(p.known)
    for (let i = 0; i < out.length; i += PUSH_BATCH) {
      const batch = out.slice(i, i + PUSH_BATCH)
      const res = await rpc<{ accepted: number; stale: Remote[] }>('nlp_push', { p_code: code, p_songs: batch, p_device: process.platform })
      still()
      const stale = new Set(res.stale.map((r) => r.id))
      db.inTx(() => {
        for (const o of batch) {
          if (stale.has(o.id)) continue
          if (o.deleted) {
            p.known.delete(o.id)
            db.setCloudKnown(o.id, null)
            db.cloudIndexDelete(o.id)
          } else {
            p.known.set(o.id, o.updatedAt)
            db.setCloudKnown(o.id, o.updatedAt)
            if (o.data) db.cloudIndexPut(o.data)
          }
        }
        res.stale.forEach((r) => applyRemote(r, p))
      })
    }
    saveJoined({ ...still(), lastSyncAt: Date.now() })
    lastError = null
  } catch (e) {
    if (e instanceof Left) return
    lastError = failKind(e)
    console.warn('[cloud] sync failed:', e instanceof Error ? e.message : e)
  } finally {
    if (p.touched || db.cloudConflicts().length !== before) emitSongs()
  }
}

/** Sync now (joins a sync already running, then runs once more so the latest edits go up). */
export function syncNow(): Promise<CloudStatus> {
  if (running) {
    again = true
    return running
  }
  running = (async () => {
    try {
      do {
        again = false
        await syncOnce()
      } while (again)
    } finally {
      running = null
    }
    const s = cloudStatus()
    notify?.status(s)
    return s
  })()
  emitStatus()
  return running
}

/** The joined library's access code, for the user to see or copy (not part of the status broadcast). */
export const libraryCode = (): string | null => joined()?.code ?? null

/** What a code opens (name, song count), without joining. */
export async function previewCode(code: string): Promise<CloudPreview> {
  try {
    const r = await rpc<{ name: string; songs: number }>('nlp_library_info', { p_code: formatCloudCode(code) })
    return { ok: true, name: r.name, songs: r.songs }
  } catch (e) {
    return { ok: false, error: failKind(e) }
  }
}

/** Join a library (leaving any other one) and load its song list. Nothing is uploaded or downloaded. */
export async function joinLibrary(code: string): Promise<CloudPreview> {
  const p = await previewCode(code)
  if (!p.ok) return p
  db.clearCloud()
  saveJoined({ code: formatCloudCode(code), name: p.name, cursor: 0, lastSyncAt: null })
  lastError = null
  void syncNow()
  return p
}

/** Stop syncing. Songs stay on this computer, unlinked; the library keeps its songs. */
export function leaveLibrary(): CloudStatus {
  saveJoined(null)
  db.clearCloud()
  lastError = null
  const s = cloudStatus()
  notify?.status(s)
  emitSongs()
  return s
}

/** The library's songs, and which of them are on this computer. */
export function librarySongs(): CloudLibrarySong[] {
  const known = db.cloudKnown()
  return db
    .cloudIndex()
    .map((s) => ({ id: s.id, title: s.title, author: s.author, updatedAt: s.updatedAt, onThisComputer: known.has(s.id) }))
    .sort((a, b) => a.title.localeCompare(b.title))
}

/**
 * Share songs from this computer. A song whose title (or id) is already in the library needs a choice:
 * without one for every such song, nothing happens and the duplicates come back to ask about.
 */
export async function uploadSongs(ids: string[], choices: Record<string, CloudDuplicateChoice> = {}): Promise<CloudTransfer> {
  if (!joined()) return { ok: false, error: 'invalid_code' }
  const known = db.cloudKnown()
  const index = db.cloudIndex()
  const byId = new Map(index.map((s) => [s.id, s]))
  const byTitle = new Map(index.map((s) => [norm(s.title), s]))
  const songs = ids.map((id) => db.getSong(id)).filter((s): s is Song => !!s && !known.has(s.id))
  const match = (s: Song): Song | undefined => byId.get(s.id) ?? byTitle.get(norm(s.title))
  const taken = takenTitles()

  const ask: CloudDuplicate[] = []
  for (const s of songs) {
    const other = match(s)
    if (other && !choices[s.id]) ask.push({ id: s.id, title: s.title, otherTitle: other.title, newTitle: numberedTitle(s.title, taken) })
  }
  if (ask.length) return { ok: false, duplicates: ask }

  const renamed: [string, string][] = []
  db.inTx(() => {
    for (const s of songs) {
      const other = match(s)
      if (!other) {
        db.setCloudKnown(s.id, 0)
      } else if (choices[s.id] === 'replace') {
        // These words become the library's song (its id, so computers that have it get this version).
        if (other.id !== s.id) {
          db.deleteSong(s.id)
          db.remapSongId(s.id, other.id)
          renamed.push([s.id, other.id])
        }
        db.saveSong({ ...s, id: other.id })
        db.setCloudKnown(other.id, other.updatedAt)
      } else {
        const title = numberedTitle(s.title, taken)
        taken.add(norm(title))
        if (other.id === s.id) {
          const id = randomUUID()
          db.deleteSong(s.id)
          db.saveSong({ ...s, id, title })
          db.remapSongId(s.id, id)
          renamed.push([s.id, id])
          db.setCloudKnown(id, 0)
        } else {
          db.saveSong({ ...s, title })
          db.setCloudKnown(s.id, 0)
        }
      }
    }
  })
  emitSongs(renamed)
  const st = await syncNow()
  return st.error ? { ok: false, error: st.error } : { ok: true, count: songs.length }
}

/**
 * Bring library songs to this computer. A song here with the same title (or id) that isn't shared needs a
 * choice: `replace` swaps it for the library's song; `both` keeps it, renamed with a number.
 */
export function downloadSongs(ids: string[], choices: Record<string, CloudDuplicateChoice> = {}): CloudTransfer {
  if (!joined()) return { ok: false, error: 'invalid_code' }
  const known = db.cloudKnown()
  const index = new Map(db.cloudIndex().map((s) => [s.id, s]))
  const unshared = db.listSongs().filter((s) => !known.has(s.id))
  const localById = new Map(unshared.map((s) => [s.id, s]))
  const localByTitle = new Map(unshared.map((s) => [norm(s.title), s]))
  const wanted = ids.map((id) => index.get(id)).filter((s): s is Song => !!s && !known.has(s.id))
  const mineFor = (s: Song): Song | undefined => localById.get(s.id) ?? localByTitle.get(norm(s.title))
  const taken = takenTitles()

  const ask: CloudDuplicate[] = []
  for (const s of wanted) {
    const mine = mineFor(s)
    if (!mine || choices[s.id] || (mine.id === s.id && sameSong(mine, s))) continue
    ask.push({ id: s.id, title: s.title, otherTitle: mine.title, newTitle: numberedTitle(mine.title, taken) })
  }
  if (ask.length) return { ok: false, duplicates: ask }

  const renamed: [string, string][] = []
  db.inTx(() => {
    for (const s of wanted) {
      const mine = mineFor(s)
      if (mine && !(mine.id === s.id && sameSong(mine, s))) {
        if (choices[s.id] === 'replace') {
          if (mine.id !== s.id) {
            db.deleteSong(mine.id)
            db.remapSongId(mine.id, s.id)
            renamed.push([mine.id, s.id])
          }
        } else {
          const title = numberedTitle(mine.title, taken)
          taken.add(norm(title))
          if (mine.id === s.id) {
            // Same id, other words: this computer's version moves to a new id (services keep showing it).
            const id = randomUUID()
            db.saveSong({ ...mine, id, title })
            db.remapSongId(mine.id, id)
            renamed.push([mine.id, id])
          } else {
            db.saveSong({ ...mine, title })
          }
        }
      }
      db.saveSong(s, true)
      db.setCloudKnown(s.id, s.updatedAt)
    }
  })
  emitSongs(renamed)
  emitStatus()
  return { ok: true, count: wanted.length }
}

/** Take songs out of the library (for everyone). Copies on computers stay there, no longer synced. */
export async function removeFromLibrary(ids: string[]): Promise<CloudTransfer> {
  const j = joined()
  if (!j) return { ok: false, error: 'invalid_code' }
  const known = db.cloudKnown()
  const index = new Map(db.cloudIndex().map((s) => [s.id, s]))
  const out: Outgoing[] = ids
    .map((id) => index.get(id))
    .filter((s): s is Song => !!s)
    .map((s) => ({ id: s.id, updatedAt: Math.max(Date.now(), s.updatedAt + 1), base: known.get(s.id) || s.updatedAt, deleted: true }))
  try {
    for (let i = 0; i < out.length; i += PUSH_BATCH) {
      await rpc('nlp_push', { p_code: j.code, p_songs: out.slice(i, i + PUSH_BATCH), p_device: process.platform })
    }
  } catch (e) {
    return { ok: false, error: failKind(e) }
  }
  const st = await syncNow() // brings back anything changed meanwhile, and unlinks the removed songs
  return st.error ? { ok: false, error: st.error } : { ok: true, count: out.length }
}

export function conflicts(): CloudConflict[] {
  const taken = takenTitles()
  return db.cloudConflicts().map((lib) => {
    const mine = db.getSong(lib.id)
    return {
      id: lib.id,
      title: mine?.title ?? lib.title,
      libraryTitle: lib.title,
      mineAt: mine?.updatedAt ?? null,
      libraryAt: lib.updatedAt,
      newTitle: numberedTitle(mine?.title ?? lib.title, taken)
    }
  })
}

/** Settle a song changed both here and in the library. */
export function resolveConflict(id: string, choice: CloudConflictChoice): void {
  const lib = db.cloudConflicts().find((c) => c.id === id)
  if (!lib) return
  const mine = db.getSong(id)
  db.inTx(() => {
    if (choice === 'mine') {
      // Upload this computer's version over the library's (newer than it, based on it).
      if (mine) db.saveSong({ ...mine, updatedAt: Math.max(Date.now(), lib.updatedAt + 1) }, true)
    } else {
      if (choice === 'both' && mine) {
        db.saveSong({ ...mine, id: randomUUID(), title: numberedTitle(mine.title, takenTitles()) })
      }
      db.saveSong(lib, true)
    }
    db.setCloudKnown(id, lib.updatedAt)
    db.cloudConflictDelete(id)
  })
  emitSongs()
  void syncNow()
}

/** A song was deleted here. `keepInLibrary`: only this computer (it stops syncing; the library keeps it). */
export function songDeleted(id: string, keepInLibrary: boolean): void {
  if (keepInLibrary) {
    db.setCloudKnown(id, null)
    db.cloudConflictDelete(id)
  }
  songsEdited()
}

/** A song was saved or deleted here: upload it shortly (edits made together go up in one sync). */
export function songsEdited(): void {
  if (!joined()) return
  if (editTimer) clearTimeout(editTimer)
  editTimer = setTimeout(() => {
    editTimer = null
    void syncNow()
  }, AFTER_EDIT_MS)
  emitStatus()
}

export function initCloudSync(n: NonNullable<typeof notify>): void {
  notify = n
  setTimeout(() => joined() && void syncNow(), FIRST_SYNC_MS)
  setInterval(() => joined() && void syncNow(), EVERY_MS)
}
