import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Check, Cloud, Copy, Eye, EyeOff, Mail, RefreshCw, Search, X } from 'lucide-react'
import type {
  CloudConflict,
  CloudConflictChoice,
  CloudDuplicate,
  CloudDuplicateChoice,
  CloudError,
  CloudLibrarySong,
  CloudPreview,
  CloudStatus,
  CloudTransfer
} from '@shared/types'
import { formatCloudCode, isCloudCode, SUPPORT_EMAIL } from '@shared/cloud'
import { useModal } from '@/lib/modal'
import { formatAgo, t as tNow, useT } from '@/i18n'
import { useApp } from '@/store/useApp'

/** The cloud library's status, kept current from the main process. */
export function useCloudStatus(): CloudStatus | null {
  const [st, setSt] = useState<CloudStatus | null>(null)
  useEffect(() => {
    window.nl.cloud.status().then(setSt)
    return window.nl.cloud.onStatus(setSt)
  }, [])
  return st
}

const ERROR_KEY = {
  invalid_code: 'songs.cloud.errInvalid',
  offline: 'songs.cloud.errOffline',
  server: 'songs.cloud.errServer'
} as const satisfies Record<CloudError, string>

type Direction = 'upload' | 'download'

/**
 * Upload or download songs; when titles collide, asks (DuplicatePrompt) and runs again with the choices.
 * Returns the prompt to render, and run(ids) → the finished result (null when the user cancelled).
 */
export function useCloudTransfer(direction: Direction): {
  run: (ids: string[]) => Promise<CloudTransfer | null>
  prompt: React.ReactNode
} {
  const [ask, setAsk] = useState<{ ids: string[]; dups: CloudDuplicate[]; done: (r: CloudTransfer | null) => void } | null>(null)
  const call = (ids: string[], choices?: Record<string, CloudDuplicateChoice>): Promise<CloudTransfer> =>
    direction === 'upload' ? window.nl.cloud.upload(ids, choices) : window.nl.cloud.download(ids, choices)
  const run = async (ids: string[]): Promise<CloudTransfer | null> => {
    const first = await call(ids)
    if (first.ok || !('duplicates' in first)) return first
    return new Promise((done) => setAsk({ ids, dups: first.duplicates, done }))
  }
  const prompt = ask && (
    <DuplicatePrompt
      direction={direction}
      duplicates={ask.dups}
      onCancel={() => {
        ask.done(null)
        setAsk(null)
      }}
      onChoose={async (choices) => {
        const r = await call(ask.ids, choices)
        ask.done(r)
        setAsk(null)
      }}
    />
  )
  return { run, prompt }
}

/** Join a private song library with an access code, or manage the one this computer is in. */
export default function CloudLibraryDialog({ status, onClose }: { status: CloudStatus | null; onClose: () => void }) {
  useModal(true, onClose)
  const { t } = useT()
  const lib = status?.library ?? null
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-6" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className={`flex flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-2xl ${
          lib ? 'h-[min(680px,90vh)] w-[min(760px,94vw)]' : 'w-[min(520px,94vw)]'
        }`}
      >
        <div className="flex items-start gap-3 border-b border-line px-5 py-4">
          <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent-text">
            <Cloud size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-semibold">{t('songs.cloud.title')}</div>
            <div className="text-[12px] text-muted">{t('songs.cloud.subtitle')}</div>
          </div>
          <button onClick={onClose} title={t('common.close')} className="rounded p-1.5 text-muted hover:bg-panel-2 hover:text-fg">
            <X size={16} />
          </button>
        </div>
        {lib && status ? <Joined status={status} /> : <JoinForm onClose={onClose} />}
      </div>
    </div>
  )
}

/** Opens an email to the developer asking for a code (strings in the current language). */
const askForCode = (): void => {
  void window.nl.cloud.contact(tNow('songs.cloud.mailSubject'), tNow('songs.cloud.mailBody'))
}

function JoinForm({ onClose }: { onClose: () => void }) {
  const { t, tn } = useT()
  const [code, setCode] = useState('')
  const [preview, setPreview] = useState<Extract<CloudPreview, { ok: true }> | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<CloudError | null>(null)

  const check = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    const r = await window.nl.cloud.preview(code)
    setBusy(false)
    if (r.ok) setPreview(r)
    else setError(r.error)
  }
  const join = async (): Promise<void> => {
    setBusy(true)
    const r = await window.nl.cloud.join(code)
    setBusy(false)
    if (!r.ok) {
      setPreview(null)
      setError(r.error)
    }
  }

  return (
    <>
      <div className="flex flex-col gap-3 px-5 py-4 text-[13px]">
        <p className="text-muted">{t('songs.cloud.intro')}</p>
        <label className="flex flex-col gap-1">
          <span className="label-caps">{t('songs.cloud.codeLabel')}</span>
          <input
            autoFocus
            value={code}
            onChange={(e) => {
              setCode(e.target.value)
              setPreview(null)
              setError(null)
            }}
            onBlur={() => isCloudCode(code) && setCode(formatCloudCode(code))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && isCloudCode(code) && !busy) void (preview ? join() : check())
            }}
            placeholder="NLP-XXXX-XXXX-XXXX" // i18n-ignore
            spellCheck={false}
            className="h-9 rounded-md bg-panel-2 px-3 font-mono text-[14px] tracking-wider outline-none ring-accent/50 focus:ring-1"
          />
        </label>
        {error && <ErrorNote error={error} />}
        {preview && (
          <div className="rounded-lg bg-accent-soft px-3 py-2.5 text-[12.5px]">
            <div className="font-semibold">{preview.name}</div>
            <div className="text-muted">{t('songs.cloud.joinInfo', { songs: tn('songs.cloud.songCount', preview.songs) })}</div>
          </div>
        )}
        <div className="flex items-center gap-2 rounded-lg border border-line px-3 py-2.5 text-[12px] text-muted">
          <Mail size={14} className="shrink-0" />
          <span className="min-w-0 flex-1">{t('songs.cloud.noCode', { email: SUPPORT_EMAIL })}</span>
          <button onClick={askForCode} className="whitespace-nowrap rounded-md border border-line px-2 py-1 text-[12px] hover:border-accent hover:text-accent-text">
            {t('songs.cloud.requestCode')}
          </button>
        </div>
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
        <button onClick={onClose} className="rounded-md px-3 py-1.5 text-[13px] text-muted hover:bg-panel-2 hover:text-fg">
          {t('common.cancel')}
        </button>
        <button
          onClick={() => void (preview ? join() : check())}
          disabled={!isCloudCode(code) || busy}
          className="rounded-md bg-accent-fill px-3 py-1.5 text-[13px] font-semibold text-on-accent hover:brightness-110 disabled:opacity-50"
        >
          {preview ? t('songs.cloud.join') : t('songs.cloud.check')}
        </button>
      </div>
    </>
  )
}

type Tab = 'library' | 'local' | 'decisions'

function Joined({ status }: { status: CloudStatus }) {
  const { t, tn } = useT()
  const lib = status.library!
  const songs = useApp((s) => s.songs)
  const [tab, setTab] = useState<Tab>('library')
  const [library, setLibrary] = useState<CloudLibrarySong[]>([])
  const [decisions, setDecisions] = useState<CloudConflict[]>([])
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [q, setQ] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null)
  const upload = useCloudTransfer('upload')
  const download = useCloudTransfer('download')

  // Reload the lists whenever the status changes (a sync finished, songs were linked…).
  const reload = useCallback(() => {
    window.nl.cloud.library().then(setLibrary)
    window.nl.cloud.conflicts().then(setDecisions)
  }, [])
  useEffect(reload, [reload, status])
  useEffect(() => {
    if (tab === 'decisions' && !status.conflicts) setTab('library')
  }, [tab, status.conflicts])

  const linked = useMemo(() => new Set(status.linked), [status.linked])
  const localOnly = useMemo(() => songs.filter((s) => !linked.has(s.id)), [songs, linked])
  const needle = q.trim().toLowerCase()
  const match = (s: { title: string; author?: string }): boolean =>
    !needle || s.title.toLowerCase().includes(needle) || (s.author ?? '').toLowerCase().includes(needle)
  const rows =
    tab === 'library'
      ? library.filter(match).map((s) => ({ id: s.id, title: s.title, author: s.author, here: s.onThisComputer }))
      : localOnly.filter(match).map((s) => ({ id: s.id, title: s.title, author: s.author, here: false }))
  const visiblePicked = rows.filter((r) => picked.has(r.id))
  const toDownload = visiblePicked.filter((r) => !r.here).map((r) => r.id)
  const switchTab = (next: Tab): void => {
    setTab(next)
    setPicked(new Set())
    setNote(null)
  }
  const toggle = (id: string): void =>
    setPicked((p) => {
      const n = new Set(p)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  const allPicked = rows.length > 0 && rows.every((r) => picked.has(r.id))

  const finish = (r: CloudTransfer | null, okKey: 'songs.cloud.doneUpload' | 'songs.cloud.doneDownload' | 'songs.cloud.doneRemove'): void => {
    if (!r) return
    if (r.ok) {
      setNote({ text: tn(okKey, r.count) })
      setPicked(new Set())
    } else if ('error' in r) setNote({ text: t(ERROR_KEY[r.error], { email: SUPPORT_EMAIL }), error: true })
    reload()
  }
  const act = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setNote(null)
    try {
      await fn()
    } finally {
      setBusy(false)
    }
  }

  const leave = async (): Promise<void> => {
    if (!window.confirm(t('songs.cloud.confirmLeave', { name: lib.name }))) return
    await window.nl.cloud.leave()
  }

  const tabBtn = (id: Tab, label: string, count: number, warn = false) => (
    <button
      onClick={() => switchTab(id)}
      className={`flex items-center gap-1.5 whitespace-nowrap rounded px-2.5 py-1 ${tab === id ? 'bg-panel-3 text-fg' : 'text-muted hover:text-fg'}`}
    >
      {label}
      <span className={`rounded-full px-1.5 text-[11px] ${warn ? 'bg-live/20 text-live' : 'bg-panel-2 text-dim'}`}>{count}</span>
    </button>
  )

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line px-5 py-2.5 text-[12.5px]">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium">{lib.name}</span>
          <LibraryCode hint={lib.codeHint} />
        </span>
        <span className="text-muted">
          {status.syncing
            ? t('songs.cloud.syncing')
            : `${t('songs.cloud.lastSync')}: ${status.lastSyncAt ? formatAgo(status.lastSyncAt) : t('songs.cloud.never')}`}
          {status.pending > 0 && ` · ${tn('songs.cloud.pendingCount', status.pending)}`}
        </span>
        <button
          onClick={() => void window.nl.cloud.sync()}
          disabled={status.syncing}
          className="ml-auto flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1 text-[12px] text-muted hover:border-accent hover:text-accent-text disabled:opacity-50"
        >
          <RefreshCw size={13} className={status.syncing ? 'animate-spin' : ''} /> {t('songs.cloud.syncNow')}
        </button>
      </div>
      {status.error && (
        <div className="border-b border-line px-5 py-2">
          <ErrorNote error={status.error} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-b border-line px-5 py-2.5">
        <div className="flex rounded-md bg-panel-2 p-0.5 text-[12px]">
          {tabBtn('library', t('songs.cloud.tabLibrary'), library.length)}
          {tabBtn('local', t('songs.cloud.tabLocal'), localOnly.length)}
          {status.conflicts > 0 && tabBtn('decisions', t('songs.cloud.tabDecisions'), status.conflicts, true)}
        </div>
        {tab !== 'decisions' && (
          <div className="ml-auto flex min-w-[160px] flex-1 items-center gap-1.5 rounded-md bg-panel-2 px-2 ring-accent/50 focus-within:ring-1 sm:max-w-[240px]">
            <Search size={13} className="text-muted" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t('songs.cloud.filterPlaceholder')}
              className="h-7 min-w-0 flex-1 bg-transparent text-[12.5px] outline-none placeholder:text-dim"
            />
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-2">
        {tab === 'decisions' ? (
          <Decisions items={decisions} />
        ) : rows.length === 0 ? (
          <p className="py-10 text-center text-[13px] text-muted">
            {needle ? t('songs.cloud.noMatch') : tab === 'library' ? t('songs.cloud.emptyLibrary') : t('songs.cloud.emptyLocal')}
          </p>
        ) : (
          <>
            <label className="flex items-center gap-2.5 py-1.5 text-[12px] text-muted">
              <input
                type="checkbox"
                checked={allPicked}
                onChange={() => setPicked(allPicked ? new Set() : new Set(rows.map((r) => r.id)))}
                className="accent-[var(--color-accent)]"
              />
              {t('songs.cloud.selectAll')}
            </label>
            {rows.map((r) => (
              <label key={r.id} className="flex cursor-pointer items-center gap-2.5 rounded-md px-1 py-1.5 hover:bg-panel-2">
                <input type="checkbox" checked={picked.has(r.id)} onChange={() => toggle(r.id)} className="accent-[var(--color-accent)]" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px]">{r.title}</span>
                  {r.author && <span className="block truncate text-[11.5px] text-muted">{r.author}</span>}
                </span>
                {tab === 'library' && (
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] ${r.here ? 'bg-accent-soft text-accent-text' : 'bg-panel-2 text-dim'}`}>
                    {r.here ? t('songs.cloud.statusHere') : t('songs.cloud.statusNotHere')}
                  </span>
                )}
              </label>
            ))}
          </>
        )}
      </div>

      <div className="flex items-center gap-2 border-t border-line px-5 py-3">
        <button onClick={leave} className="rounded-md px-2.5 py-1.5 text-[12.5px] text-muted hover:bg-live/15 hover:text-live">
          {t('songs.cloud.leave')}
        </button>
        <span className={`min-w-0 flex-1 truncate text-[12px] ${note?.error ? 'text-live' : 'text-emerald-400'}`}>{note?.text}</span>
        {tab === 'library' && (
          <>
            <button
              disabled={busy || !visiblePicked.length}
              onClick={() =>
                act(async () => {
                  if (!window.confirm(tn('songs.cloud.confirmRemove', visiblePicked.length))) return
                  finish(await window.nl.cloud.remove(visiblePicked.map((r) => r.id)), 'songs.cloud.doneRemove')
                })
              }
              className="whitespace-nowrap rounded-md border border-line px-3 py-1.5 text-[13px] text-muted hover:border-live/50 hover:text-live disabled:opacity-40"
            >
              {t('songs.cloud.remove')}
            </button>
            <button
              disabled={busy || !toDownload.length}
              onClick={() => act(async () => finish(await download.run(toDownload), 'songs.cloud.doneDownload'))}
              className="whitespace-nowrap rounded-md bg-accent-fill px-3 py-1.5 text-[13px] font-semibold text-on-accent hover:brightness-110 disabled:opacity-50"
            >
              {t('songs.cloud.download', { count: toDownload.length })}
            </button>
          </>
        )}
        {tab === 'local' && (
          <button
            disabled={busy || !visiblePicked.length}
            onClick={() => act(async () => finish(await upload.run(visiblePicked.map((r) => r.id)), 'songs.cloud.doneUpload'))}
            className="whitespace-nowrap rounded-md bg-accent-fill px-3 py-1.5 text-[13px] font-semibold text-on-accent hover:brightness-110 disabled:opacity-50"
          >
            {t('songs.cloud.upload', { count: visiblePicked.length })}
          </button>
        )}
      </div>
      {upload.prompt}
      {download.prompt}
    </>
  )
}

/** The library's access code: hidden (last group only) until the eye is clicked; copy when shown. */
function LibraryCode({ hint }: { hint: string }) {
  const { t } = useT()
  const [code, setCode] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const toggle = async (): Promise<void> => setCode(code ? null : await window.nl.cloud.code())
  const copy = async (): Promise<void> => {
    if (!code) return
    await navigator.clipboard.writeText(code)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  const icon = 'rounded p-1 text-dim hover:bg-panel-2 hover:text-fg'
  return (
    <span className="flex shrink-0 items-center gap-0.5 text-dim">
      <span className={code ? 'select-all font-mono tracking-wider text-fg' : ''}>· {code ?? `…${hint}`}</span>
      <button onClick={toggle} title={code ? t('songs.cloud.hideCode') : t('songs.cloud.showCode')} className={icon}>
        {code ? <EyeOff size={13} /> : <Eye size={13} />}
      </button>
      {code && (
        <button onClick={copy} title={copied ? t('songs.cloud.copied') : t('songs.cloud.copyCode')} className={icon}>
          {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
        </button>
      )}
    </span>
  )
}

function Decisions({ items }: { items: CloudConflict[] }) {
  const { t } = useT()
  const pick = (id: string, choice: CloudConflictChoice): void => void window.nl.cloud.resolve(id, choice)
  const btn = 'whitespace-nowrap rounded-md border border-line px-2.5 py-1 text-[12px] hover:border-accent hover:text-accent-text'
  return (
    <div className="flex flex-col gap-2 py-1">
      <p className="text-[12.5px] text-muted">{t('songs.cloud.conflictIntro')}</p>
      {items.map((c) => (
        <div key={c.id} className="rounded-lg border border-line px-3 py-2.5">
          <div className="truncate text-[13.5px] font-medium">
            {c.title}
            {c.libraryTitle !== c.title && <span className="font-normal text-muted"> · {c.libraryTitle}</span>}
          </div>
          <div className="mb-2 text-[11.5px] text-muted">
            {t('songs.cloud.conflictWhen', {
              mine: c.mineAt ? formatAgo(c.mineAt) : '—',
              library: formatAgo(c.libraryAt)
            })}
          </div>
          <div className="flex flex-wrap gap-1.5">
            <button onClick={() => pick(c.id, 'library')} className={btn}>
              {t('songs.cloud.conflictLibrary')}
            </button>
            <button onClick={() => pick(c.id, 'mine')} className={btn}>
              {t('songs.cloud.conflictMine')}
            </button>
            <button onClick={() => pick(c.id, 'both')} className={btn}>
              {t('songs.cloud.conflictBoth', { newTitle: c.newTitle })}
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}

/** Same title on the other side: Replace or Keep both, per song (or for all at once). */
function DuplicatePrompt({
  direction,
  duplicates,
  onCancel,
  onChoose
}: {
  direction: Direction
  duplicates: CloudDuplicate[]
  onCancel: () => void
  onChoose: (choices: Record<string, CloudDuplicateChoice>) => Promise<void>
}) {
  const { t } = useT()
  const [choices, setChoices] = useState<Record<string, CloudDuplicateChoice>>({})
  const [busy, setBusy] = useState(false)
  const all = (c: CloudDuplicateChoice): void => setChoices(Object.fromEntries(duplicates.map((d) => [d.id, c])))
  const done = duplicates.every((d) => choices[d.id])
  const up = direction === 'upload'
  return (
    <div className="fixed inset-0 z-[60] grid place-items-center bg-black/50 p-6">
      <div className="flex max-h-[80vh] w-[min(560px,92vw)] flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-2xl">
        <div className="border-b border-line px-5 py-4">
          <div className="text-[15px] font-semibold">{up ? t('songs.cloud.dupTitleUpload') : t('songs.cloud.dupTitleDownload')}</div>
          <div className="text-[12px] text-muted">{up ? t('songs.cloud.dupIntroUpload') : t('songs.cloud.dupIntroDownload')}</div>
        </div>
        <div className="flex gap-2 border-b border-line px-5 py-2 text-[12px]">
          <button onClick={() => all('replace')} className="rounded-md border border-line px-2.5 py-1 text-muted hover:border-accent hover:text-accent-text">
            {t('songs.cloud.dupReplaceAll')}
          </button>
          <button onClick={() => all('both')} className="rounded-md border border-line px-2.5 py-1 text-muted hover:border-accent hover:text-accent-text">
            {t('songs.cloud.dupBothAll')}
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-2">
          {duplicates.map((d) => (
            <fieldset key={d.id} className="border-b border-line py-2.5 last:border-0">
              <legend className="truncate text-[13.5px] font-medium">{d.title}</legend>
              {(['replace', 'both'] as const).map((c) => (
                <label key={c} className="mt-1 flex cursor-pointer items-center gap-2 text-[12.5px]">
                  <input
                    type="radio"
                    name={`dup-${d.id}`}
                    checked={choices[d.id] === c}
                    onChange={() => setChoices((s) => ({ ...s, [d.id]: c }))}
                    className="accent-[var(--color-accent)]"
                  />
                  <span className={choices[d.id] === c ? 'text-fg' : 'text-muted'}>
                    {c === 'replace'
                      ? up
                        ? t('songs.cloud.dupReplaceUpload')
                        : t('songs.cloud.dupReplaceDownload')
                      : up
                        ? t('songs.cloud.dupBothUpload', { newTitle: d.newTitle })
                        : t('songs.cloud.dupBothDownload', { newTitle: d.newTitle })}
                  </span>
                </label>
              ))}
            </fieldset>
          ))}
        </div>
        <div className="flex justify-end gap-2 border-t border-line px-5 py-3">
          <button onClick={onCancel} className="rounded-md px-3 py-1.5 text-[13px] text-muted hover:bg-panel-2 hover:text-fg">
            {t('common.cancel')}
          </button>
          <button
            disabled={!done || busy}
            onClick={async () => {
              setBusy(true)
              await onChoose(choices)
            }}
            className="rounded-md bg-accent-fill px-3 py-1.5 text-[13px] font-semibold text-on-accent hover:brightness-110 disabled:opacity-50"
          >
            {t('songs.cloud.dupContinue')}
          </button>
        </div>
      </div>
    </div>
  )
}

function ErrorNote({ error }: { error: CloudError }) {
  const { t } = useT()
  return (
    <div className="flex items-start gap-2 rounded-lg bg-live/10 px-3 py-2 text-[12.5px] text-live">
      <AlertTriangle size={14} className="mt-0.5 shrink-0" />
      <span className="min-w-0 flex-1">{t(ERROR_KEY[error], { email: SUPPORT_EMAIL })}</span>
      {error === 'invalid_code' && (
        <button onClick={askForCode} className="whitespace-nowrap underline underline-offset-2">
          {t('songs.cloud.requestCode')}
        </button>
      )}
    </div>
  )
}
