-- Apply after reconciling schema.sql with the target. No historical sends.
begin;
alter table public.leads
 add column if not exists notes text,
 add column city text,
 add column submission_id uuid unique,
 add column submission_hash text,
 add column sms_consent_at timestamptz,
 add column email_consent_at timestamptz,
 add column consent_version text;
create index leads_retry on public.leads(submission_hash,created_at) where submission_id is null;
alter table public.inbound_messages add column provider_message_id text unique;
create table public.communication_suppressions (
 channel text not null check(channel in ('email','sms')),
 recipient text not null, stopped_at timestamptz not null default now(),
 primary key(channel,recipient)
);
create table public.notification_outbox (
 id uuid primary key default gen_random_uuid(),
 lead_id uuid not null references public.leads on delete cascade,
 kind text not null check(kind in ('owner','reply','customer')),
 channel text not null check(channel in ('sms','email')),
 step text not null,
 due_at timestamptz not null default now(),
 attempts integer not null default 0,
 state text not null default 'pending' check(state in ('pending','processing','sent','failed','review','skipped')),
 claimed_at timestamptz, provider_id text,
 unique(lead_id,kind,channel,step)
);
create index notification_due on public.notification_outbox(state,due_at);
-- Service-only access. Review existing policies and external consumers before rollout.
do $$
declare t text;
begin
 foreach t in array array['leads','inbound_messages','nurture_log','notification_outbox','communication_suppressions','ai_settings'] loop
  if to_regclass('public.'||t) is not null then
   execute format('alter table public.%I enable row level security',t);
   execute format('revoke all on public.%I from public, anon, authenticated',t);
   execute format('grant select, insert, update, delete on public.%I to service_role',t);
  end if;
 end loop;
end $$;

create function public.store_estimate(p jsonb) returns uuid language plpgsql set search_path=public,pg_temp as $$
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
 values(result,'owner','sms','new'),(result,'owner','email','new');
 insert into notification_outbox(lead_id,kind,channel,step,due_at)
 select result,'customer',ch,d::text,now()+make_interval(hours=>hours)
 from (values ('sms',p->>'sms'),('email',p->>'email_opt')) c(ch,opt)
 cross join (values(1,0),(3,72),(7,168),(14,336)) s(d,hours)
 where opt='true';
 return result;
end $$;

create function public.record_reply(sender text, body_text text, sid text, stopped boolean)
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
 insert into notification_outbox(lead_id,kind,channel,step) values(target,'reply','sms',sid);
end $$;

-- Never blindly re-send when the provider may already have accepted a message.
create function public.take_notification() returns jsonb language plpgsql set search_path=public,pg_temp as $$
declare j notification_outbox%rowtype;
begin
 update notification_outbox set state='review' where state='processing' and claimed_at<now()-interval '10 minutes';
 update notification_outbox set state='skipped' where kind='customer' and state='pending' and due_at<now()-interval '48 hours';
 with next_job as (
  select id from notification_outbox where state='pending' and due_at<=now()
  order by (kind='customer'),due_at,id for update skip locked limit 1
 )
 update notification_outbox o set state='processing',claimed_at=now(),attempts=attempts+1
 from next_job where o.id=next_job.id returning o.* into j;
 if j.id is null then return null; end if;
 return to_jsonb(j);
end $$;

create function public.delivery_target(job uuid) returns jsonb language sql set search_path=public,pg_temp as $$
 select jsonb_build_object('id',l.id,'phone',l.phone,'email',l.email,'service_type',l.service_type,'name',l.name)
 from notification_outbox o join leads l on l.id=o.lead_id
 where o.id=job and o.state='processing' and (o.kind<>'customer' or (
 l.status='active' and not l.owner_takeover and
 case o.channel when 'sms' then l.sms_consent_at is not null and l.phone is not null
 else l.email_consent_at is not null and l.email is not null end
 and not exists(select 1 from communication_suppressions s where s.channel=o.channel
 and s.recipient=case o.channel when 'sms' then l.phone else lower(l.email) end)
 ));
$$;

create function public.finish_notification(job uuid, outcome text, receipt text) returns void language plpgsql set search_path=public,pg_temp as $$
declare j notification_outbox%rowtype;
begin
 update notification_outbox set state=case when outcome='retry' then
 case when attempts<3 then 'pending' else 'failed' end else outcome end,
 due_at=case when outcome='retry' then now()+make_interval(mins=>attempts*attempts) else due_at end,
 provider_id=receipt where id=job and state='processing' returning * into j;
 if j.kind='customer' then
  if j.state in ('sent','failed') then
   insert into nurture_log(lead_id,day_number,channel,status) values(j.lead_id,j.step::integer,j.channel,j.state);
  end if;
  if not exists(select 1 from notification_outbox where lead_id=j.lead_id and kind='customer'
    and state not in ('sent','skipped')) then
   update leads set status='completed' where id=j.lead_id and status='active' and not owner_takeover;
  end if;
 end if;
end $$;

do $$
declare f regprocedure;
begin
 foreach f in array array['public.store_estimate(jsonb)'::regprocedure,'public.record_reply(text,text,text,boolean)'::regprocedure,
 'public.take_notification()'::regprocedure,'public.delivery_target(uuid)'::regprocedure,
 'public.finish_notification(uuid,text,text)'::regprocedure] loop
  execute format('revoke execute on function %s from public,anon,authenticated',f);
  execute format('grant execute on function %s to service_role',f);
 end loop;
end $$;
create function public.stop_email(job uuid) returns void language sql set search_path=public,pg_temp as $$
 insert into communication_suppressions(channel,recipient)
 select 'email',lower(l.email) from notification_outbox o join leads l on l.id=o.lead_id
 where o.id=job and o.kind='customer' and o.channel='email' and l.email is not null
 on conflict do nothing;
$$;
revoke execute on function public.stop_email(uuid) from public,anon,authenticated;
grant execute on function public.stop_email(uuid) to service_role;
commit;
