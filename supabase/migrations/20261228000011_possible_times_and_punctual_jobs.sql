-- Rule possible-times: a time the sun makes impossible is never shown.
--   Some mosques' sites still carry an undated list from another season (Asr 6:00 pm in December, Fajr before dawn).
--   Such a list also kept the Scout away, because the mosque looked covered. Now the database itself refuses it:
--   dated rows are quarantined, standing rules are ended (and noted in iqama_held), and the mosque is read again.
-- Rule punctual-jobs: GitHub starts scheduled workflows hours late, so this database starts them, on Toronto time.

-- Minutes after local midnight. fajr18 is the earliest dawn any community uses, asr the earlier (standard) one.
create or replace function sun_minutes(lat float8, lng float8, d date, tz text,
  out fajr18 int, out sunrise int, out noon int, out asr int, out sunset int) language plpgsql stable as $$
declare n float8 := (d - date '2000-01-01') + 0.5 - lng / 360.0; g float8; q float8; l float8; e float8; decl float8; ra float8; eqt float8; mid float8; off int;
  a float8; h0 float8;
begin
  g := radians(357.529 + 0.98560028 * n); q := 280.459 + 0.98564736 * n; l := radians(q + 1.915 * sin(g) + 0.020 * sin(2 * g)); e := radians(23.439);
  decl := asin(sin(e) * sin(l)); ra := degrees(atan2(cos(e) * sin(l), cos(l))) / 15.0;
  eqt := q / 15.0 - ra; eqt := eqt - 24 * round(eqt / 24.0);
  off := extract(epoch from ((d + time '12:00') - ((d + time '12:00') at time zone tz at time zone 'UTC'))) / 60;
  mid := (12 - eqt - lng / 15.0) * 60 + off; noon := round(mid);
  h0 := degrees(acos((sin(radians(-0.833)) - sin(radians(lat)) * sin(decl)) / (cos(radians(lat)) * cos(decl)))) * 4; sunrise := round(mid - h0); sunset := round(mid + h0);
  h0 := (sin(radians(-18)) - sin(radians(lat)) * sin(decl)) / (cos(radians(lat)) * cos(decl)); fajr18 := case when h0 < -1 then 60 else round(mid - degrees(acos(h0)) * 4) end;
  a := atan(1 / (1 + tan(abs(radians(lat) - decl)))); asr := round(mid + degrees(acos((sin(a) - sin(radians(lat)) * sin(decl)) / (cos(radians(lat)) * cos(decl)))) * 4);
end $$;

-- Wide margins on purpose: only what cannot be right for any community is refused.
create or replace function impossible_iqama(prayer text, t time, lat float8, lng float8, d date, tz text) returns boolean language plpgsql stable as $$
declare m int := extract(hour from t) * 60 + extract(minute from t); s record;
begin
  if t is null then return false; end if;
  select * into s from sun_minutes(lat, lng, d, tz);
  return case prayer
    when 'fajr' then m < s.fajr18 - 5 or m >= s.sunrise
    when 'dhuhr' then m < s.noon - 10 or m >= s.sunset
    when 'asr' then m < s.asr - 10 or m >= s.sunset
    when 'maghrib' then m < s.sunset - 5 or m > s.sunset + 60
    when 'isha' then m < s.sunset + 30 and m >= 120          -- after midnight is possible in June
    else false end;
end $$;

create or replace function quarantine_impossible_row() returns trigger language plpgsql security definer set search_path = public, extensions as $$
declare m record;
begin
  if new.quarantined then return new; end if;
  select st_y(geom::geometry) lat, st_x(geom::geometry) lng, coalesce(tz, 'America/Toronto') tz into m from mosques where id = new.mosque_id;
  if found and m.lat is not null and impossible_iqama(new.prayer::text, new.iqama_time, m.lat, m.lng, new.date, m.tz) then new.quarantined := true; end if;
  return new;
end $$;
drop trigger if exists possible_times_rows on iqama_rows;
create trigger possible_times_rows before insert or update of iqama_time, quarantined on iqama_rows for each row execute function quarantine_impossible_row();

create table if not exists iqama_held (id bigint generated always as identity primary key, mosque_id uuid not null references mosques(id) on delete cascade,
  prayer text not null, fixed_time time, valid_from date, source_id uuid, reason text not null, held_at timestamptz not null default now());
alter table iqama_held enable row level security;            -- no policies: service role only
revoke all on iqama_held from anon, authenticated;

-- A wrong Fajr alone ends only Fajr. Any other impossible time shows the whole list is from another season, so all of it ends.
create or replace function retire_impossible_rules(only_mosque uuid default null) returns int language plpgsql security definer set search_path = public, extensions as $$
declare b record; n int := 0; k int;
begin
  for b in
    select r.mosque_id, r.source_id, (now() at time zone coalesce(m.tz, 'America/Toronto'))::date as today,
      bool_or(r.prayer::text <> 'fajr') as whole, string_agg(r.prayer::text || ' ' || to_char(r.fixed_time, 'HH24:MI'), ', ') as what
    from iqama_rules r join mosques m on m.id = r.mosque_id
    where r.kind::text = 'fixed' and (only_mosque is null or r.mosque_id = only_mosque)
      and r.valid_from <= (now() at time zone coalesce(m.tz, 'America/Toronto'))::date and (r.valid_to is null or r.valid_to >= (now() at time zone coalesce(m.tz, 'America/Toronto'))::date)
      and impossible_iqama(r.prayer::text, r.fixed_time, st_y(m.geom::geometry), st_x(m.geom::geometry), (now() at time zone coalesce(m.tz, 'America/Toronto'))::date, coalesce(m.tz, 'America/Toronto'))
    group by 1, 2, 3
  loop
    with ended as (update iqama_rules r set valid_to = b.today - 1
      where r.mosque_id = b.mosque_id and r.source_id is not distinct from b.source_id and r.valid_from <= b.today and (r.valid_to is null or r.valid_to >= b.today)
        and (b.whole or r.prayer::text = 'fajr') returning r.*)
    insert into iqama_held (mosque_id, prayer, fixed_time, valid_from, source_id, reason) select mosque_id, prayer::text, fixed_time, valid_from, source_id, 'impossible on ' || b.today || ': ' || b.what from ended;
    get diagnostics k = row_count; n := n + k;
  end loop;
  return n;
end $$;
create or replace function retire_after_rules() returns trigger language plpgsql security definer set search_path = public, extensions as $$
begin if pg_trigger_depth() = 1 then perform retire_impossible_rules(new.mosque_id); end if; return null; end $$;
drop trigger if exists possible_times_rules on iqama_rules;
create trigger possible_times_rules after insert or update on iqama_rules for each row execute function retire_after_rules();
select cron.schedule('possible-times', '1 */4 * * *', 'select retire_impossible_rules()');   -- the sun moves: a list that was right in October can be wrong in December

-- Starting the GitHub workflows. The key is kept in Supabase Vault under the name github_start_key and can do one thing: run this repository's actions.
create table if not exists job_starts (id bigint generated always as identity primary key, workflow text not null, due timestamp not null, started_at timestamptz not null default now(), request_id bigint, unique (workflow, due));
alter table job_starts enable row level security;
revoke all on job_starts from anon, authenticated;
create or replace function start_due_jobs() returns int language plpgsql security definer set search_path = public, extensions as $$
declare key text; j record; r bigint; here timestamp := now() at time zone 'America/Toronto'; n int := 0;
begin
  select decrypted_secret into key from vault.decrypted_secrets where name = 'github_start_key' limit 1;
  if key is null then return 0; end if;                      -- until the key is there, GitHub's own (late) schedule carries on
  for j in select w.workflow, here::date + w.at as due from (values
      ('times-file.yml', time '00:02'), ('direct-reader.yml', '00:15'), ('direct-reader.yml', '05:30'), ('direct-reader.yml', '10:30'), ('direct-reader.yml', '15:30'),
      ('browser-scout.yml', '05:45'), ('browser-scout.yml', '10:45'), ('times-file.yml', '08:30'), ('times-file.yml', '20:30')) as w(workflow, at)
    where here >= here::date + w.at and here < here::date + w.at + interval '20 minutes'
  loop
    insert into job_starts (workflow, due) values (j.workflow, j.due) on conflict do nothing;
    if found then
      select net.http_post(url := 'https://api.github.com/repos/wradwan/adrik/actions/workflows/' || j.workflow || '/dispatches', body := '{"ref":"main"}'::jsonb,
        headers := jsonb_build_object('Authorization', 'Bearer ' || trim(key), 'Accept', 'application/vnd.github+json', 'X-GitHub-Api-Version', '2022-11-28', 'User-Agent', 'adrik-timer', 'Content-Type', 'application/json')) into r;
      update job_starts set request_id = r where workflow = j.workflow and due = j.due; n := n + 1;
    end if;
  end loop;
  return n;
end $$;
revoke execute on function start_due_jobs(), retire_impossible_rules(uuid) from public, anon, authenticated;
select cron.schedule('start-due-jobs', '*/5 * * * *', 'select start_due_jobs()');
