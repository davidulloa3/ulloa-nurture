-- After 001, with all previous workers stopped. Preserve history and consent.
begin;
alter table public.notification_outbox drop constraint notification_outbox_kind_check,
 add constraint notification_outbox_kind_check check(kind in ('owner','reply','confirmation','customer'));
update public.notification_outbox set state='skipped' where channel='sms' and state='pending';
update public.notification_outbox set state='review' where channel='sms' and state='processing';

-- Replace existing signatures in place to retain the service-only grants from 001.
create or replace function public.store_estimate(p jsonb) returns uuid language plpgsql set search_path=public,pg_temp as $$
declare
 k uuid := (p->>'submission_id')::uuid;
 h text := p->>'submission_hash';
 existing leads%rowtype;
 result uuid;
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
 insert into leads(name,phone,email,service_type,message,city,submission_id,submission_hash,sms_consent_at,email_consent_at,consent_version)
 values(p->>'name',p->>'phone',p->>'email',p->>'service',p->>'message',p->>'city',k,h,
 case when p->>'sms'='true' then now() end, case when p->>'email_opt'='true' then now() end,p->>'version')
 returning id into result;
 insert into notification_outbox(lead_id,kind,channel,step)
 values(result,'owner','email','new');
 if p->>'email' is not null then
  insert into notification_outbox(lead_id,kind,channel,step)
  values(result,'confirmation','email','receipt');
  if p->>'email_opt'='true' then
   insert into notification_outbox(lead_id,kind,channel,step,due_at)
   select result,'customer','email',d::text,now()+make_interval(hours=>hours)
   from (values(1,24),(3,72),(7,168),(14,336)) s(d,hours);
  end if;
 end if;
 return result;
end $$;

create or replace function public.record_reply(sender text, body_text text, sid text, stopped boolean)
returns void language plpgsql set search_path=public,pg_temp as $$
declare target uuid;
begin
 if stopped then
  insert into communication_suppressions(channel,recipient) values('sms',sender) on conflict do nothing;
 end if;
 select id into target from leads where phone=sender order by created_at desc,id desc limit 1;
 if target is null then return; end if;
 insert into inbound_messages(lead_id,from_number,body,provider_message_id)
 values(target,sender,body_text,sid) on conflict(provider_message_id) do nothing;
 if not found then return; end if;
 update leads set owner_takeover=true where phone=sender and status='active';
 insert into notification_outbox(lead_id,kind,channel,step) values(target,'reply','email',sid);
end $$;

-- Never blindly re-send when the provider may already have accepted a message.
create or replace function public.take_notification() returns jsonb language plpgsql set search_path=public,pg_temp as $$
declare j notification_outbox%rowtype;
begin
 update notification_outbox set state='review' where state='processing' and claimed_at<now()-interval '10 minutes';
 update notification_outbox set state='skipped' where kind in ('customer','confirmation') and state='pending' and due_at<now()-interval '48 hours';
 with next_job as (
  select id from notification_outbox where channel='email' and state='pending' and due_at<=now()
  order by case kind when 'owner' then 0 when 'customer' then 2 else 1 end,due_at,id for update skip locked limit 1
 )
 update notification_outbox o set state='processing',claimed_at=now(),attempts=attempts+1
 from next_job where o.id=next_job.id returning o.* into j;
 if j.id is null then return null; end if;
 return to_jsonb(j);
end $$;

create or replace function public.delivery_target(job uuid) returns jsonb language sql set search_path=public,pg_temp as $$
 select jsonb_build_object('id',l.id,'phone',l.phone,'email',l.email,'service_type',l.service_type,'name',l.name,
 'city',l.city,'message',l.message)
 from notification_outbox o join leads l on l.id=o.lead_id
 where o.id=job and o.channel='email' and o.state='processing'
 and (o.kind in ('owner','reply') or (
   l.email is not null and
   (o.kind='confirmation' or (l.status='active' and not l.owner_takeover and l.email_consent_at is not null))
   and not exists(select 1 from communication_suppressions s
     where s.channel='email' and s.recipient=lower(l.email))
 ));
$$;

create or replace function public.stop_email(job uuid) returns void language sql set search_path=public,pg_temp as $$
 insert into communication_suppressions(channel,recipient)
 select 'email',lower(l.email) from notification_outbox o join leads l on l.id=o.lead_id
 where o.id=job and o.kind in ('customer','confirmation') and o.channel='email' and l.email is not null
 on conflict do nothing;
$$;
commit;
