-- Rule maghrib-follows-sunset: Maghrib moves every day, so it is never kept as one fixed clock time.
--   NAMF's site shows the day's own Maghrib (4:45 pm on 23 Dec, 4:49 pm on 29 Dec); kept as a fixed time it was
--   before sunset within days. A fixed Maghrib is now stored as minutes after that day's sunset, or as sunset itself.
create or replace function maghrib_follows_sunset() returns trigger language plpgsql security definer set search_path = public, extensions as $$
declare m record; k int;
begin
  if new.prayer::text <> 'maghrib' or new.kind::text <> 'fixed' or new.fixed_time is null then return new; end if;
  select st_y(geom::geometry) lat, st_x(geom::geometry) lng, coalesce(tz, 'America/Toronto') tz into m from mosques where id = new.mosque_id;
  if not found or m.lat is null then return new; end if;
  k := extract(hour from new.fixed_time) * 60 + extract(minute from new.fixed_time) - (sun_minutes(m.lat, m.lng, new.valid_from, m.tz)).sunset;
  new.fixed_time := null;
  if k between 1 and 15 then new.kind := 'sunset_offset'; new.minutes := k; else new.kind := 'sunset'; new.minutes := null; end if;
  return new;
end $$;
drop trigger if exists maghrib_follows_sunset on iqama_rules;
create trigger maghrib_follows_sunset before insert or update on iqama_rules for each row execute function maghrib_follows_sunset();

-- Rule possible-times, tightened: a Maghrib before sunset is refused (1 minute is left for rounding); the app then uses sunset.
create or replace function impossible_iqama(prayer text, t time, lat float8, lng float8, d date, tz text) returns boolean language plpgsql stable as $$
declare m int := extract(hour from t) * 60 + extract(minute from t); s record;
begin
  if t is null then return false; end if;
  select * into s from sun_minutes(lat, lng, d, tz);
  return case prayer
    when 'fajr' then m < s.fajr18 - 5 or m >= s.sunrise
    when 'dhuhr' then m < s.noon - 10 or m >= s.sunset
    when 'asr' then m < s.asr - 10 or m >= s.sunset
    when 'maghrib' then m < s.sunset - 1 or m > s.sunset + 60
    when 'isha' then m < s.sunset + 30 and m >= 120          -- after midnight is possible in June
    else false end;
end $$;

-- What is stored now: the fixed Maghribs in force, and the dated ones from today on.
update iqama_rules set kind = kind where prayer::text = 'maghrib' and kind::text = 'fixed'
  and (valid_to is null or valid_to >= (now() at time zone 'America/Toronto')::date);
update iqama_rows set quarantined = false where prayer::text = 'maghrib' and not quarantined
  and date >= (now() at time zone 'America/Toronto')::date;        -- the trigger looks at each one again
