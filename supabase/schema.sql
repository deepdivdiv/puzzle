-- =====================================================================
-- 같이 맞추는 퍼즐 — Supabase DB 설정
-- Supabase 대시보드 → SQL Editor 에 전부 붙여넣고 Run 하세요.
-- 여러 번 실행해도 괜찮아요.
--
-- 실시간 전달은 브라우저끼리 "브로드캐스트"로 해요(옮길 때 메시지 1건).
-- DB는 저장소 역할: 새로 들어온 사람·재연결된 사람이 여기서 다시 받아와요.
-- =====================================================================

-- ---------- 테이블 ----------
create table if not exists public.rooms (
  id           uuid primary key default gen_random_uuid(),
  code         text not null unique,
  owner        uuid not null,
  image_path   text not null,
  img_w        int  not null,
  img_h        int  not null,
  cols         int  not null,
  rows         int  not null,
  seed         int  not null,
  border       boolean not null default false,  -- 테두리 조각을 미리 맞춰 두는지
  created_at   timestamptz not null default now(),
  started_at   timestamptz not null default now(),
  completed_at timestamptz
);
alter table public.rooms add column if not exists border boolean not null default false;
alter table public.rooms add column if not exists last_active_at timestamptz not null default now();
-- 방에서 함께 듣는 유튜브 (영상 ID / 플레이리스트 ID / 바꾼 사람 닉네임)
alter table public.rooms add column if not exists music_video text;
alter table public.rooms add column if not exists music_list  text;
alter table public.rooms add column if not exists music_by    text;

create table if not exists public.members (
  room_id   uuid not null references public.rooms(id) on delete cascade,
  user_id   uuid not null,
  nickname  text not null,
  score     int  not null default 0,
  joined_at timestamptz not null default now(),
  primary key (room_id, user_id)
);

-- 조각 위치는 "정답 자리에서 얼마나 떨어져 있는지(ox, oy)"로 저장해요.
-- 같은 그룹(서로 붙은 조각들)은 ox, oy 가 같고, 정답 자리에 고정되면 0, 0 이에요.
create table if not exists public.pieces (
  room_id  uuid not null references public.rooms(id) on delete cascade,
  idx      int  not null,
  group_id int  not null,
  ox       real not null,
  oy       real not null,
  locked   boolean not null default false,
  held_by  uuid,
  held_at  timestamptz,
  primary key (room_id, idx)
);
create index if not exists pieces_room_group on public.pieces(room_id, group_id);

create table if not exists public.messages (
  id         bigint generated always as identity primary key,
  room_id    uuid not null references public.rooms(id) on delete cascade,
  user_id    uuid not null,
  nickname   text not null,
  body       text not null check (char_length(body) between 1 and 300),
  created_at timestamptz not null default now()
);
create index if not exists messages_room_id on public.messages(room_id, id desc);

alter table public.rooms    enable row level security;
alter table public.members  enable row level security;
alter table public.pieces   enable row level security;
alter table public.messages enable row level security;

-- 브라우저에서는 "읽기"만 직접 가능. 쓰기는 전부 아래 함수(RPC)로만 해요.
revoke all on public.rooms, public.members, public.pieces, public.messages from anon, authenticated;
grant select on public.rooms, public.members, public.pieces, public.messages to authenticated;

-- ---------- 접근 규칙: 그 방 참여자만 볼 수 있음 ----------
create or replace function public.is_member(p_room uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from members where room_id = p_room and user_id = auth.uid());
$$;

drop policy if exists "members can read room" on public.rooms;
create policy "members can read room" on public.rooms
  for select to authenticated using (public.is_member(id));
drop policy if exists "members can read members" on public.members;
create policy "members can read members" on public.members
  for select to authenticated using (public.is_member(room_id));
drop policy if exists "members can read pieces" on public.pieces;
create policy "members can read pieces" on public.pieces
  for select to authenticated using (public.is_member(room_id));
drop policy if exists "members can read messages" on public.messages;
create policy "members can read messages" on public.messages
  for select to authenticated using (public.is_member(room_id));

-- 조각 배치 공통: 테두리 옵션이면 테두리 조각은 그룹 0, 정답 자리 고정
create or replace function public.place_pieces(p_room uuid, p_offsets jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare r rooms;
begin
  select * into r from rooms where id = p_room;
  delete from pieces where room_id = p_room;
  insert into pieces (room_id, idx, group_id, ox, oy, locked)
  select p_room, s.i,
         case when s.b then 0 else s.i end,
         case when s.b then 0 else (s.v->>0)::real end,
         case when s.b then 0 else (s.v->>1)::real end,
         s.b
    from (
      select (o.n - 1)::int as i, o.v,
             r.border and (((o.n - 1)::int % r.cols) in (0, r.cols - 1)
                        or ((o.n - 1)::int / r.cols) in (0, r.rows - 1)) as b
        from jsonb_array_elements(p_offsets) with ordinality as o(v, n)
    ) s;
end $$;

-- ---------- 방 만들기 ----------
drop function if exists public.create_room(text, text, int, int, int, int, int, jsonb);
create or replace function public.create_room(
  p_nickname text, p_image_path text, p_img_w int, p_img_h int,
  p_cols int, p_rows int, p_seed int, p_offsets jsonb, p_border boolean default true)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_uid   uuid := auth.uid();
  v_alpha text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_code  text;
  v_room  uuid;
  i int;
begin
  if v_uid is null then raise exception 'NOT_SIGNED_IN'; end if;
  if p_cols < 2 or p_rows < 2 or p_cols * p_rows > 2000 then raise exception 'BAD_SIZE'; end if;
  if p_border and (p_cols < 3 or p_rows < 3) then raise exception 'NO_INTERIOR'; end if;
  if jsonb_array_length(p_offsets) <> p_cols * p_rows then raise exception 'BAD_OFFSETS'; end if;
  if split_part(p_image_path, '/', 1) <> v_uid::text then raise exception 'BAD_IMAGE_PATH'; end if;

  loop
    v_code := '';
    for i in 1..6 loop
      v_code := v_code || substr(v_alpha, 1 + floor(random() * length(v_alpha))::int, 1);
    end loop;
    exit when not exists (select 1 from rooms where code = v_code);
  end loop;

  insert into rooms (code, owner, image_path, img_w, img_h, cols, rows, seed, border)
  values (v_code, v_uid, p_image_path, p_img_w, p_img_h, p_cols, p_rows, p_seed, p_border)
  returning id into v_room;

  insert into members (room_id, user_id, nickname)
  values (v_room, v_uid, left(coalesce(nullif(trim(p_nickname), ''), '방장'), 20));

  perform public.place_pieces(v_room, p_offsets);
  return v_code;
end $$;

-- ---------- 초대코드로 참여 ----------
create or replace function public.join_room(p_code text, p_nickname text)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_room uuid;
begin
  if auth.uid() is null then raise exception 'NOT_SIGNED_IN'; end if;
  select id into v_room from rooms where code = upper(trim(p_code));
  if v_room is null then raise exception 'ROOM_NOT_FOUND'; end if;
  insert into members (room_id, user_id, nickname)
  values (v_room, auth.uid(), left(coalesce(nullif(trim(p_nickname), ''), '손님'), 20))
  on conflict (room_id, user_id) do update set nickname = excluded.nickname;
  update rooms set last_active_at = now() where id = v_room;
  return v_room;
end $$;

-- ---------- 조각 잡기 (다른 사람이 잡고 있으면 false) ----------
create or replace function public.grab_group(p_room uuid, p_gid int)
returns boolean language plpgsql security definer set search_path = public as $$
declare v_uid uuid := auth.uid();
begin
  if not public.is_member(p_room) then raise exception 'NOT_MEMBER'; end if;
  perform 1 from rooms where id = p_room for update;  -- 같은 방의 잡기·놓기는 하나씩
  if not exists (select 1 from pieces where room_id = p_room and group_id = p_gid) then return false; end if;
  if exists (
    select 1 from pieces where room_id = p_room and group_id = p_gid
      and (locked or (held_by is not null and held_by <> v_uid and held_at > now() - interval '15 seconds'))
  ) then return false; end if;
  update pieces set held_by = v_uid, held_at = now()
   where room_id = p_room and group_id = p_gid;
  return true;
end $$;

-- ---------- 조각 놓기 (+ 붙이기 / 정답 자리 고정 / 완성 판정) ----------
-- 결과는 짧게 돌려줘요: { ok, gid, ox, oy, locked, merged[], done, snapped, score }
create or replace function public.drop_group(p_room uuid, p_gid int, p_ox real, p_oy real)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid  uuid := auth.uid();
  v_pw   real; v_ph real; v_tol real; v_cols int;
  v_lock boolean;
  v_ok   int[] := '{}';
  v_new  int[];
  v_done boolean := false;
  v_score int;
  g record;
begin
  if not public.is_member(p_room) then raise exception 'NOT_MEMBER'; end if;
  select img_w::real / cols, img_h::real / rows, cols into v_pw, v_ph, v_cols
    from rooms where id = p_room for update;
  v_tol := least(v_pw, v_ph) * 0.3;

  if exists (
    select 1 from pieces where room_id = p_room and group_id = p_gid
      and (locked or (held_by is not null and held_by <> v_uid and held_at > now() - interval '15 seconds'))
  ) then
    select ox, oy, locked into g from pieces where room_id = p_room and group_id = p_gid limit 1;
    return jsonb_build_object('ok', false, 'gid', p_gid, 'ox', g.ox, 'oy', g.oy, 'locked', g.locked, 'merged', '[]'::jsonb);
  end if;

  -- 정답 자리 근처면 고정
  v_lock := abs(p_ox) < v_tol and abs(p_oy) < v_tol;
  if v_lock then p_ox := 0; p_oy := 0; end if;

  -- 붙일 그룹은 서버가 직접 찾아요: 바로 옆(상하좌우)에 있고, 위치가 맞고,
  -- 다른 사람이 잡고 있지 않은 그룹. 붙은 그룹의 이웃까지 차례로 넓혀가며 찾아요.
  loop
    select coalesce(array_agg(distinct q.group_id), '{}') into v_new
      from pieces p
      cross join lateral (values
        (p.idx - 1,      p.idx % v_cols > 0),
        (p.idx + 1,      p.idx % v_cols < v_cols - 1),
        (p.idx - v_cols, true),
        (p.idx + v_cols, true)) as n(nidx, valid)
      join pieces q on q.room_id = p_room and q.idx = n.nidx
     where n.valid
       and p.room_id = p_room
       and (p.group_id = p_gid or p.group_id = any(v_ok))
       and q.group_id <> p_gid and not (q.group_id = any(v_ok))
       and abs(q.ox - p_ox) < v_tol and abs(q.oy - p_oy) < v_tol
       and (q.held_by is null or q.held_by = v_uid or q.held_at < now() - interval '15 seconds');
    exit when cardinality(v_new) = 0;
    v_ok := v_ok || v_new;
  end loop;

  -- 이미 고정된 그룹과 붙으면 같이 고정
  if not v_lock and exists (select 1 from pieces where room_id = p_room and group_id = any(v_ok) and locked) then
    v_lock := true; p_ox := 0; p_oy := 0;
  end if;

  update pieces
     set group_id = p_gid, ox = p_ox, oy = p_oy, locked = v_lock, held_by = null, held_at = null
   where room_id = p_room and (group_id = p_gid or group_id = any(v_ok));

  update members set score = score + case when cardinality(v_ok) > 0 or v_lock then 1 else 0 end
   where room_id = p_room and user_id = v_uid
   returning score into v_score;

  if not exists (select 1 from pieces where room_id = p_room and group_id <> p_gid) then
    update rooms set completed_at = coalesce(completed_at, now()) where id = p_room;
    v_done := true;
  end if;
  update rooms set last_active_at = now() where id = p_room;

  return jsonb_build_object('ok', true, 'gid', p_gid, 'ox', p_ox, 'oy', p_oy, 'locked', v_lock,
                            'merged', to_jsonb(v_ok), 'done', v_done,
                            'snapped', cardinality(v_ok) > 0 or v_lock, 'score', v_score);
end $$;

-- ---------- 방장 전용: 다시 섞기 ----------
create or replace function public.reset_room(p_room uuid, p_offsets jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare r rooms;
begin
  select * into r from rooms where id = p_room and owner = auth.uid() for update;
  if r.id is null then raise exception 'NOT_OWNER'; end if;
  if jsonb_array_length(p_offsets) <> r.cols * r.rows then raise exception 'BAD_OFFSETS'; end if;
  perform public.place_pieces(p_room, p_offsets);
  update members set score = 0 where room_id = p_room;
  update rooms set started_at = now(), completed_at = null, last_active_at = now() where id = p_room;
end $$;

-- ---------- 방장 전용: 방 삭제 ----------
-- 방·조각·참여자·채팅 기록이 모두 지워져요. 이미지 경로를 돌려주면 브라우저가 사진 파일도 지워요.
create or replace function public.delete_room(p_room uuid)
returns text language plpgsql security definer set search_path = public as $$
declare v_path text;
begin
  delete from rooms where id = p_room and owner = auth.uid() returning image_path into v_path;
  if v_path is null then raise exception 'NOT_OWNER'; end if;
  return v_path;
end $$;

-- ---------- 채팅 ----------
drop function if exists public.send_message(uuid, text);
create or replace function public.send_message(p_room uuid, p_body text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_nick text;
  v_body text := left(trim(coalesce(p_body, '')), 300);
  m messages;
begin
  if v_body = '' then return null; end if;
  select nickname into v_nick from members where room_id = p_room and user_id = auth.uid();
  if v_nick is null then raise exception 'NOT_MEMBER'; end if;
  -- 도배 방지: 5초에 5개까지
  if (select count(*) from messages
       where room_id = p_room and user_id = auth.uid() and created_at > now() - interval '5 seconds') >= 5 then
    raise exception 'TOO_FAST';
  end if;
  insert into messages (room_id, user_id, nickname, body)
  values (p_room, auth.uid(), v_nick, v_body) returning * into m;
  update rooms set last_active_at = now() where id = p_room;
  return jsonb_build_object('id', m.id, 'user_id', m.user_id, 'nickname', m.nickname,
                            'body', m.body, 'created_at', m.created_at);
end $$;

-- ---------- 방 음악 (유튜브) ----------
-- 링크 전체가 아니라 영상/플레이리스트 ID만 검사해서 저장해요. 둘 다 null 이면 음악 끄기.
create or replace function public.set_music(p_room uuid, p_video text, p_list text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_nick text;
begin
  select nickname into v_nick from members where room_id = p_room and user_id = auth.uid();
  if v_nick is null then raise exception 'NOT_MEMBER'; end if;
  if p_video is not null and p_video !~ '^[A-Za-z0-9_-]{11}$' then raise exception 'BAD_MUSIC'; end if;
  if p_list  is not null and p_list  !~ '^[A-Za-z0-9_-]{10,64}$' then raise exception 'BAD_MUSIC'; end if;
  update rooms
     set music_video = p_video, music_list = p_list,
         music_by = case when p_video is null and p_list is null then null else v_nick end,
         last_active_at = now()
   where id = p_room;
  return jsonb_build_object('video', p_video, 'list', p_list,
                            'by', case when p_video is null and p_list is null then null else v_nick end);
end $$;

-- =====================================================================
-- 관리자 (GitHub 로그인 + 아래 목록에 있는 GitHub 계정만)
-- GitHub 고유 ID(숫자)로 확인해요. 아이디 이름을 바꿔도 그대로 유지돼요.
-- =====================================================================
create table if not exists public.admins (
  github_id text primary key,
  note      text
);
alter table public.admins enable row level security;
revoke all on public.admins from anon, authenticated;
insert into public.admins (github_id, note) values ('100341600', 'deepdivdiv')
on conflict (github_id) do nothing;

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public, auth as $$
  select exists (
    select 1 from auth.identities i
      join public.admins a on a.github_id = i.provider_id
     where i.user_id = auth.uid() and i.provider = 'github'
  );
$$;

-- 전체 방 목록 (오래 안 쓴 방부터)
create or replace function public.admin_rooms()
returns table (
  id uuid, code text, owner_nick text, created_at timestamptz, last_active_at timestamptz,
  completed_at timestamptz, pieces int, progress int, members int, messages int,
  image_path text, border boolean)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'NOT_ADMIN'; end if;
  return query
  select r.id, r.code,
         (select m.nickname from members m where m.room_id = r.id and m.user_id = r.owner),
         r.created_at, r.last_active_at, r.completed_at,
         r.cols * r.rows,
         (select case when count(*) <= 1 then 100
                      else round((count(*) - count(distinct p.group_id)) * 100.0 / (count(*) - 1))::int end
            from pieces p where p.room_id = r.id),
         (select count(*)::int from members m where m.room_id = r.id),
         (select count(*)::int from messages g where g.room_id = r.id),
         r.image_path, r.border
    from rooms r
   order by r.last_active_at asc;
end $$;

-- 방 여러 개 삭제 → 지운 방들의 사진 경로를 돌려줘요 (브라우저가 사진 파일도 지움)
create or replace function public.admin_delete_rooms(p_ids uuid[])
returns text[] language plpgsql security definer set search_path = public as $$
declare v_paths text[];
begin
  if not public.is_admin() then raise exception 'NOT_ADMIN'; end if;
  with d as (delete from rooms where id = any(p_ids) returning image_path)
  select coalesce(array_agg(image_path), '{}') into v_paths from d;
  return v_paths;
end $$;

-- 어느 방에서도 쓰지 않는 사진 파일 목록
create or replace function public.admin_orphan_images()
returns table (name text, bytes bigint, created_at timestamptz)
language plpgsql stable security definer set search_path = public, storage as $$
begin
  if not public.is_admin() then raise exception 'NOT_ADMIN'; end if;
  return query
  select o.name, coalesce((o.metadata->>'size')::bigint, 0), o.created_at
    from storage.objects o
   where o.bucket_id = 'puzzle-images'
     and not exists (select 1 from public.rooms r where r.image_path = o.name);
end $$;

-- 전체 현황
create or replace function public.admin_stats()
returns jsonb language plpgsql stable security definer set search_path = public, storage as $$
begin
  if not public.is_admin() then raise exception 'NOT_ADMIN'; end if;
  return jsonb_build_object(
    'rooms',    (select count(*) from rooms),
    'pieces',   (select count(*) from pieces),
    'members',  (select count(*) from members),
    'messages', (select count(*) from messages),
    'images',   (select count(*) from storage.objects where bucket_id = 'puzzle-images'),
    'bytes',    (select coalesce(sum((metadata->>'size')::bigint), 0) from storage.objects where bucket_id = 'puzzle-images'),
    'db_bytes', pg_database_size(current_database())
  );
end $$;

-- 함수는 로그인한 사람(익명 포함)만 실행 가능
revoke execute on all functions in schema public from public, anon;
grant  execute on all functions in schema public to authenticated;
-- 내부용 함수는 브라우저에서 직접 못 부르게
revoke execute on function public.place_pieces(uuid, jsonb) from authenticated;

-- ---------- DB 변경 알림은 쓰지 않아요 (브로드캐스트로 대체) ----------
do $$ begin alter publication supabase_realtime drop table public.pieces;   exception when others then null; end $$;
do $$ begin alter publication supabase_realtime drop table public.members;  exception when others then null; end $$;
do $$ begin alter publication supabase_realtime drop table public.messages; exception when others then null; end $$;

-- ---------- 이미지 저장소 ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('puzzle-images', 'puzzle-images', true, 8388608, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update set file_size_limit = excluded.file_size_limit;

drop policy if exists "puzzle: upload to own folder" on storage.objects;
create policy "puzzle: upload to own folder" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'puzzle-images' and (storage.foldername(name))[1] = (select auth.uid()::text));

drop policy if exists "puzzle: read own files" on storage.objects;
create policy "puzzle: read own files" on storage.objects
  for select to authenticated
  using (bucket_id = 'puzzle-images' and owner_id = (select auth.uid()::text));

drop policy if exists "puzzle: delete own files" on storage.objects;
create policy "puzzle: delete own files" on storage.objects
  for delete to authenticated
  using (bucket_id = 'puzzle-images' and owner_id = (select auth.uid()::text));

-- 관리자는 모든 퍼즐 사진을 보고 지울 수 있어요 (안 쓰는 사진 정리용)
drop policy if exists "puzzle: admin read" on storage.objects;
create policy "puzzle: admin read" on storage.objects
  for select to authenticated
  using (bucket_id = 'puzzle-images' and (select public.is_admin()));

drop policy if exists "puzzle: admin delete" on storage.objects;
create policy "puzzle: admin delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'puzzle-images' and (select public.is_admin()));
