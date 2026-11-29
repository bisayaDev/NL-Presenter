# Cloud song library (Supabase)

The Songs tab's **Cloud** button syncs a computer's song library with a private library on the server.
There are no user accounts. Anyone who has a library's access code can join it. People ask for a code by
email (the app shows `SUPPORT_EMAIL` from `src/shared/cloud.ts`).

The Supabase project also hosts another app. Everything for NLPresenter lives in its own schema, `nlp`, plus
three `public.nlp_*` functions. Nothing else in the project is touched. Schema:
[`migrations/20261125120000_nlp_song_library.sql`](migrations/20261125120000_nlp_song_library.sql).

## Handing out a code

Run these in the Supabase SQL editor. The code is shown only once, because only its hash is stored.

```sql
-- New library: returns its code, e.g. NLP-7KQ4-X9MZ-T2HD
select nlp.create_library('Grace Church');

-- See libraries and their sizes
select l.name, l.created_at, l.revoked_at,
       count(s.*) filter (where not s.deleted) as songs
from nlp.libraries l left join nlp.songs s on s.library_id = l.id
group by l.id order by l.created_at;

-- Lost code: revoke the old one, then make a new library and copy the songs across
update nlp.libraries set revoked_at = now() where name = 'Grace Church';

-- Delete a library and all its songs (cannot be undone)
delete from nlp.libraries where name = 'Grace Church';
```

A revoked code stops working right away. The app shows "This code doesn't open a library" and the support
email, and songs already on that computer are kept.

## How it is protected

- The app uses the publishable key (in `src/main/cloudSync.ts`). That key can't read any table. It can only
  call `nlp_library_info`, `nlp_pull` and `nlp_push`, and each of those checks the code first.
- `anon` has no access to the `nlp` schema. Row-level security is on with no policies, as a second lock.
- Codes have about 60 bits of randomness, which is far beyond guessing.
- The Supabase advisor flags the three functions as "security definer callable by anon". That is intended.

## Sync rules (in `src/main/cloudSync.ts`)

- **Nothing moves by itself.** After joining, people pick songs to **upload** (the "Only on this computer" tab, or
  the song preview) and to **download** (the "Library" tab). Those songs are then shared, and their edits sync
  both ways.
- **Same title on both sides: the app asks.** Songs are never merged. The choices are:
  - **Replace**: one song with the chosen words. On upload, the library's song gets this computer's words. On
    download, this computer's song is swapped for the library's.
  - **Keep both**: the song on this computer that isn't shared yet gets a number, like "Amazing Grace (2)".
    Its lyrics are left untouched.
- **Edited on two computers: the app asks.** If a shared song changed here and in the library since the last
  sync, nothing is overwritten. The song shows up under **Needs your decision** (with a count on the Cloud
  button). The choices are: use the library's version, keep mine, or keep both (mine gets a number). The
  server enforces this: every upload says which version it started from, and an upload based on an
  outdated version is refused.
- **Deleting a shared song** asks whether to delete it only here (the library keeps it) or also remove it from
  the library. Songs removed from the library **stay on the computers that have them**; they just stop syncing.
- **Leaving or switching libraries** keeps every song on the computer and unlinks them, so nothing carries
  over to the next library.
- Only song text and settings sync. Song backgrounds and looks point at media on each computer and fall back
  to the default look elsewhere.
- Sync runs at start-up, every 3 minutes, and 4 seconds after a shared song is saved or deleted.
