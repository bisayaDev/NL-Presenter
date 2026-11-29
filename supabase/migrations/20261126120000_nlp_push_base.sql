-- NLPresenter cloud library: uploads carry "base", the library version the change was made from.
-- If the library's copy changed since (another computer edited it), the upload is refused and the library's
-- copy comes back in "stale", so the app can ask the user instead of silently overwriting someone's edit.
-- Replaces only public.nlp_push (same signature, same grants); nothing else in the project is touched.

create or replace function public.nlp_push(p_code text, p_songs jsonb, p_device text default null) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  lib nlp.libraries := nlp.library_for(p_code);
  item jsonb;
  sid text;
  upd bigint;
  base bigint;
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
    base := (item ->> 'base')::bigint;
    del := coalesce((item ->> 'deleted')::boolean, false);
    if sid is null or length(sid) > 100 or upd is null then
      raise exception 'bad_song' using errcode = 'P0001';
    end if;
    if not del and (jsonb_typeof(item -> 'data') is distinct from 'object'
                    or octet_length((item -> 'data')::text) > 262144) then
      raise exception 'bad_song' using errcode = 'P0001';
    end if;
    select * into cur from nlp.songs where library_id = lib.id and song_id = sid;
    if found and (cur.updated_at >= upd or (base is not null and cur.updated_at <> base)) then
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

revoke all on function public.nlp_push(text, jsonb, text) from public;
grant execute on function public.nlp_push(text, jsonb, text) to anon, authenticated;
