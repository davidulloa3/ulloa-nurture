-- Apply only after 001 and 002, with intake and delivery paused.
-- Preserve historical leads; do not infer eligibility for historical customer messages.
begin;
alter table public.leads
 add column review_state text not null default 'legacy' check(review_state in ('legacy','held','approved','rejected')),
 add column review_reason text;
create index leads_review on public.leads(review_state,created_at desc);
update public.notification_outbox set state='review'
 where kind in ('customer','confirmation') and state in ('pending','processing');

create function public.queue_approved_estimate(target uuid, notify_owner boolean)
returns void language plpgsql set search_path=public,pg_temp as $$
declare l leads%rowtype;
begin
 select * into l from leads where id=target and review_state='approved' and status='active' for update;
 if not found then return; end if;
 if notify_owner then
  insert into notification_outbox(lead_id,kind,channel,step)
   values(target,'owner','email','new') on conflict do nothing;
 end if;
 -- No automatic contact if taken over, opted out, or already suppressed.
 if l.email is null or l.owner_takeover or exists (
  select 1 from communication_suppressions where channel='email' and recipient=lower(l.email)
 ) then return; end if;
 insert into notification_outbox(lead_id,kind,channel,step)
  values(target,'confirmation','email','receipt') on conflict do nothing;
 if l.email_consent_at is not null and l.consent_version='estimate-v1' then
  insert into notification_outbox(lead_id,kind,channel,step,due_at)
   select target,'customer','email',d::text,now()+make_interval(hours=>hours)
   from (values(1,24),(3,72),(7,168),(14,336)) s(d,hours)
   on conflict do nothing;
 end if;
end $$;
revoke execute on function public.queue_approved_estimate(uuid,boolean) from public,anon,authenticated;
grant execute on function public.queue_approved_estimate(uuid,boolean) to service_role;

create or replace function public.store_estimate(p jsonb) returns uuid language plpgsql set search_path=public,pg_temp as $$
declare
 k uuid := (p->>'submission_id')::uuid;
 h text := p->>'submission_hash';
 existing leads%rowtype;
 result uuid;
 decision text := case when p->>'review_state'='approved' then 'approved' else 'held' end;
begin
 perform pg_advisory_xact_lock(hashtextextended(coalesce(k::text,h),0));
 if k is null then
  select * into existing from leads where submission_id is null and submission_hash=h
   and created_at>now()-interval '2 minutes' order by created_at desc limit 1;
 else
  select * into existing from leads where submission_id=k;
 end if;
 if existing.id is not null then
  if existing.submission_hash is distinct from h then raise exception 'conflict' using errcode='PT409'; end if;
  return existing.id;
 end if;
 insert into leads(name,phone,email,service_type,message,city,submission_id,submission_hash,sms_consent_at,email_consent_at,consent_version,review_state,review_reason)
 values(p->>'name',p->>'phone',p->>'email',p->>'service',p->>'message',p->>'city',k,h,
 case when p->>'sms'='true' then now() end, case when p->>'email_opt'='true' then now() end,p->>'version',decision,case when decision='held' then coalesce(p->>'review_reason','unverified_challenge') end)
 returning id into result;
 if decision='approved' then
  perform public.queue_approved_estimate(result, true);
 end if;
 return result;
end $$;

-- An owner can release held inquiries or stop future sends on any lead.
-- Reject is intentionally irreversible in automation; manual contact remains possible.
create function public.review_estimate(target uuid,decision text)
returns boolean language plpgsql set search_path=public,pg_temp as $$
declare l leads%rowtype;
begin
 if decision not in ('approve','reject') then return false; end if;
 select * into l from leads where id=target for update;
 if not found then return false; end if;
 if decision='approve' then
  if l.review_state='approved' then return true; end if;
  if l.review_state<>'held' then return false; end if;
  update leads set review_state='approved', status='active', owner_takeover=true where id=target;
  -- Human follow-up only: don't enroll a delayed campaign or send a receipt.
  return true;
 end if;
 if l.review_state='rejected' then return true; end if;
 update leads set review_state='rejected',status='unqualified',owner_takeover=true where id=target;
 update notification_outbox set state=case when state='processing' then 'review' else 'skipped' end
  where lead_id=target and state in ('pending','processing');
 return true;
end $$;
revoke execute on function public.review_estimate(uuid,text) from public,anon,authenticated;
grant execute on function public.review_estimate(uuid,text) to service_role;

create or replace function public.delivery_target(job uuid) returns jsonb language sql set search_path=public,pg_temp as $$
 select jsonb_build_object('id',l.id,'phone',l.phone,'email',l.email,'service_type',l.service_type,'name',l.name,
 'city',l.city,'message',l.message)
 from notification_outbox o join leads l on l.id=o.lead_id
 where o.id=job and o.channel='email' and o.state='processing'
 and l.review_state in ('approved','legacy')
 and (o.kind in ('owner','reply') or (
   l.review_state='approved' and l.status='active' and not l.owner_takeover and l.email is not null and
   (o.kind='confirmation' or (l.status='active' and not l.owner_takeover and l.email_consent_at is not null))
   and not exists(select 1 from communication_suppressions s
     where s.channel='email' and s.recipient=lower(l.email))
 ));
$$;

commit;
