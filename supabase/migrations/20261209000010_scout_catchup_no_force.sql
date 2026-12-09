-- Rule read-economy (plain Scout): the catch-up runs (4:30 am and 9:00 am Toronto) re-read sites still missing today's
-- times. They used to send force=true, so Claude re-read a page even when it had not changed since the 3 am read —
-- the same page gives the same answer. Now an unchanged page is skipped (the function answers "unchanged" without
-- calling Claude); a page that has since posted today's times has changed, so it is still read.
create or replace function public.run_scout_missing() returns integer language plpgsql as $f$
declare n int := 0; m record; today date := (now() at time zone 'America/Toronto')::date;
begin
  for m in select id from mosques ms where ms.active and ms.website is not null
      and exists (select 1 from iqama_rows r where r.mosque_id = ms.id and r.date between today - 3 and today - 1)
      and not exists (select 1 from iqama_rows r where r.mosque_id = ms.id and r.date = today)
  loop
    perform net.http_post(
      url := 'https://fbowvnwytutltsdnjcxb.supabase.co/functions/v1/scout',
      headers := jsonb_build_object('Content-Type', 'application/json',
        -- public anon key (the same one the web page ships)
        'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZib3d2bnd5dHV0bHRzZG5qY3hiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTI5MzIzNDEsImV4cCI6MjEwODUwODM0MX0.nLpuv5rDvdka8tfuZ3Ic_T1SdceNtPDTzfhkg6NEYVc'),
      body := jsonb_build_object('mosque_id', m.id),
      timeout_milliseconds := 150000);
    n := n + 1;
  end loop;
  return n;
end $f$;
