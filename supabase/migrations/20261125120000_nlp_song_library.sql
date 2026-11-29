-- NLPresenter private song libraries (cloud sync for the Songs tab).
--
-- Self-contained on purpose: this Supabase project also hosts another app, so this migration only ADDS
-- a new schema "nlp" and three public.nlp_* functions. It never alters, grants on or references any
-- existing table, policy or default privilege.
--
-- Access model: no user accounts. Each library has an access code (NLP-XXXX-XXXX-XXXX, ~60 bits of
-- randomness) handed out by the developer by email. Only a SHA-256 of the code is stored. The app
-- (anon key) can't touch the nlp tables at all: the schema isn't exposed and anon has no USAGE on it.
-- It can only call the three security-definer functions, and each checks the code first.
--
-- Make a library (SQL editor, as the project owner):   select nlp.create_library('Grace Church');
-- Revoke a code:      update nlp.libraries set revoked_at = now() where name = 'Grace Church';

create schema if not exists nlp;
revoke all on schema nlp from public;
revoke all on schema nlp from anon, authenticated;

create table nlp.libraries (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 120),
  code_hash text not null unique,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

-- One counter for all libraries: the pull cursor. Pushes to one library are serialized (advisory lock),
-- so within a library seq order is commit order and a cursor never skips a row.
create sequence nlp.song_seq;

create table nlp.songs (
  library_id uuid not null references nlp.libraries (id) on delete cascade,
  song_id text not null check (length(song_id) between 1 and 100),
  data jsonb, -- the app's Song object; null once deleted
  updated_at bigint not null, -- the song's updatedAt (ms) from the device that wrote it: last write wins
  deleted boolean not null default false,
  seq bigint not null default nextval('nlp.song_seq'),
  device text,
  primary key (library_id, song_id)
);
create index songs_library_seq on nlp.songs (library_id, seq);

-- No policies: even if the schema were ever exposed, anon/authenticated would see nothing.
alter table nlp.libraries enable row level security;
alter table nlp.songs enable row level security;

-- "nlp-7kq4 x9mz-t2hd", "7KQ4X9MZT2HD" and "NLP-7KQ4-X9MZ-T2HD" are the same code.
create function nlp.code_hash(p_code text) returns text
language sql immutable set search_path = ''
as $$
  select encode(extensions.digest(
    (select case when length(c) = 15 and left(c, 3) = 'NLP' then substr(c, 4) else c end
       from (select upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g')) as c) n),
    'sha256'), 'hex')
$$;

create function nlp.library_for(p_code text) returns nlp.libraries
language plpgsql stable security definer set search_path = ''
as $$
declare
  lib nlp.libraries;
begin
  select * into lib from nlp.libraries where code_hash = nlp.code_hash(p_code) and revoked_at is null;
  if not found then
    raise exception 'invalid_code' using errcode = 'P0001';
  end if;
  return lib;
end
$$;

-- Developer only: returns the new library's code (shown once; only its hash is kept).
create function nlp.create_library(p_name text) returns text
language plpgsql volatile security definer set search_path = ''
as $$
declare
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; -- 32 symbols, no 0/O/1/I
  b bytea := extensions.gen_random_bytes(12);
  raw text := '';
  code text;
begin
  for i in 0..11 loop
    raw := raw || substr(alphabet, (get_byte(b, i) & 31) + 1, 1);
  end loop;
  code := 'NLP-' || substr(raw, 1, 4) || '-' || substr(raw, 5, 4) || '-' || substr(raw, 9, 4);
  insert into nlp.libraries (name, code_hash) values (p_name, nlp.code_hash(code));
  return code;
end
$$;

revoke all on function nlp.code_hash(text) from public;
revoke all on function nlp.library_for(text) from public;
revoke all on function nlp.create_library(text) from public;

-- ---------- the app's API (PostgREST RPC) ----------

create function public.nlp_library_info(p_code text) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  lib nlp.libraries := nlp.library_for(p_code);
begin
  return jsonb_build_object(
    'id', lib.id,
    'name', lib.name,
    'songs', (select count(*) from nlp.songs where library_id = lib.id and not deleted)
  );
end
$$;

-- Changes after cursor p_since, oldest first, a page at a time ("more": call again from the last seq).
create function public.nlp_pull(p_code text, p_since bigint default 0, p_limit int default 500) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  lib nlp.libraries := nlp.library_for(p_code);
  lim int := least(greatest(coalesce(p_limit, 500), 1), 1000);
  rows jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', s.song_id, 'data', s.data, 'updatedAt', s.updated_at, 'deleted', s.deleted, 'seq', s.seq
         ) order by s.seq), '[]'::jsonb)
    into rows
    from (select * from nlp.songs
           where library_id = lib.id and seq > coalesce(p_since, 0)
           order by seq limit lim) s;
  return jsonb_build_object(
    'library', jsonb_build_object('id', lib.id, 'name', lib.name),
    'songs', rows,
    'more', jsonb_array_length(rows) = lim
  );
end
$$;

-- Upload up to 200 changed songs: [{id, updatedAt, base?, deleted?, data?}]. A song is taken only when it
-- is newer than the library's copy and (when "base" is given) the library still holds the version the
-- change was made from; otherwise the library's copy comes back in "stale" (see the next migration).
create function public.nlp_push(p_code text, p_songs jsonb, p_device text default null) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  lib nlp.libraries := nlp.library_for(p_code);
  item jsonb;
  sid text;
  upd bigint;
  del boolean;
  cur nlp.songs;
  accepted int := 0;
  stale jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(p_songs) is distinct from 'array' then
    raise exception 'bad_payload' using errcode = 'P0001';
  end if;
  if jsonb_array_length(p_songs) > 200 then
    raise exception 'too_many' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('nlp:' || lib.id::text, 0));
  for item in select value from jsonb_array_elements(p_songs) loop
    sid := item ->> 'id';
    upd := (item ->> 'updatedAt')::bigint;
    del := coalesce((item ->> 'deleted')::boolean, false);
    if sid is null or length(sid) > 100 or upd is null then
      raise exception 'bad_song' using errcode = 'P0001';
    end if;
    if not del and (jsonb_typeof(item -> 'data') is distinct from 'object'
                    or octet_length((item -> 'data')::text) > 262144) then
      raise exception 'bad_song' using errcode = 'P0001';
    end if;
    select * into cur from nlp.songs where library_id = lib.id and song_id = sid;
    if found and cur.updated_at >= upd then
      stale := stale || jsonb_build_object(
        'id', sid, 'data', cur.data, 'updatedAt', cur.updated_at, 'deleted', cur.deleted, 'seq', cur.seq);
      continue;
    end if;
    insert into nlp.songs as s (library_id, song_id, data, updated_at, deleted, device)
    values (lib.id, sid, case when del then null else item -> 'data' end, upd, del, left(p_device, 100))
    on conflict (library_id, song_id) do update
      set data = excluded.data, updated_at = excluded.updated_at, deleted = excluded.deleted,
          device = excluded.device, seq = nextval('nlp.song_seq');
    accepted := accepted + 1;
  end loop;
  return jsonb_build_object('accepted', accepted, 'stale', stale);
end
$$;

revoke all on function public.nlp_library_info(text) from public;
revoke all on function public.nlp_pull(text, bigint, int) from public;
revoke all on function public.nlp_push(text, jsonb, text) from public;
grant execute on function public.nlp_library_info(text) to anon, authenticated;
grant execute on function public.nlp_pull(text, bigint, int) to anon, authenticated;
grant execute on function public.nlp_push(text, jsonb, text) to anon, authenticated;
