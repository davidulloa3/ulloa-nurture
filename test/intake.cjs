const assert = require("node:assert/strict");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { PGlite } = require("@electric-sql/pglite");
const { createApp } = require("../src");
const { drain } = require("../src/services/nurture");
const { reviewReason, verifyTurnstile } = require("../src/intake");
const sql = new PGlite();
async function main() {
  const fake = async body => ({ok:true,json:async()=>body});
  process.env.TURNSTILE_SECRET_KEY="fake";
  assert.equal(await verifyTurnstile("", async()=>{throw Error("unexpected")}),"missing");
  assert.equal(await verifyTurnstile("token",()=>fake({success:true,hostname:"www.ulloa-construction.com",action:"estimate"})),"verified");
  assert.equal(await verifyTurnstile("token",()=>fake({success:true,hostname:"other.example.invalid",action:"estimate"})),"invalid");
  assert.equal(await verifyTurnstile("token",()=>fake({success:true,hostname:"www.ulloa-construction.com",action:"other"})),"invalid");
  assert.equal(await verifyTurnstile("token",()=>fake({success:false,"error-codes":["timeout-or-duplicate"]})),"invalid");
  assert.equal(await verifyTurnstile("token",async()=>{throw Error()}),"unavailable");
  delete process.env.TURNSTILE_SECRET_KEY;
  assert.equal(await verifyTurnstile("token"),"unavailable");
  assert.equal(reviewReason({email:"real@gmail.com",message:"I want to remodel my kitchen and found you on Google."}),null);
  assert.equal(reviewReason({email:"agency@example.invalid",message:"We offer SEO services"}),"promotional_content");
  assert.equal(reviewReason({email:"no-reply@example.invalid",message:"Kitchen"}),"automated_mailbox");
  await sql.exec("create role anon; create role authenticated; create role service_role bypassrls;");
  for(const f of ["schema.sql","migrations/001_delivery.sql","migrations/002_email_delivery.sql","migrations/003_intake_review.sql"])
    await sql.exec(fs.readFileSync("supabase/"+f,"utf8"));
  const q = async (query, params=[]) => (await sql.query(query,params)).rows;
  assert.equal((await q("select has_function_privilege('anon','review_estimate(uuid,text)','EXECUTE') as allowed"))[0].allowed,false);
  await sql.exec("set role service_role");
  const db={
    async rpc(fn,args={}) {
      try {
        const values=Object.values(args);
        return (await q("select "+fn+"("+values.map((_,i)=>"$"+(i+1)).join(",")+") as data",values.map(v=>typeof v==="object"&&v!==null?JSON.stringify(v):v)))[0];
      } catch(error){return {error};}
    }
  };
  Object.assign(process.env,{CRM_USER:"local",CRM_PASSWORD:randomUUID(),OWNER_EMAIL:"owner@example.invalid",DELIVERY_ENABLED:"false"});
  const server=createApp(db,()=>{},async token=>token==="ok"?"verified":token==="bad"?"invalid":token==="outage"?"unavailable":"missing").listen(0,"127.0.0.1");
  await new Promise(r=>server.once("listening",r));
  try {
    const base=process.env.PUBLIC_BASE_URL="http://127.0.0.1:"+server.address().port;
    const auth={Authorization:"Basic "+Buffer.from("local:"+process.env.CRM_PASSWORD).toString("base64"),Origin:base};
    const submit=(fields)=>fetch(base+"/webhook/formspree",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:"Local Test",email:"real@example.invalid",service:"Kitchen",message:"Kitchen remodel",email_consent:true,consent_version:"estimate-v1",submission_id:randomUUID(),...fields})});
    const review=(id,decision,headers=auth)=>fetch(base+"/api/leads/"+id+"/review",{method:"PATCH",headers:{"Content-Type":"application/json",...headers},body:JSON.stringify({decision})});
    assert.equal((await submit({turnstile_token:"bad"})).status,400);
    assert.equal((await submit({website:"bot",turnstile_token:"ok"})).status,400);
    const promo=await (await submit({turnstile_token:"ok",message:"We offer SEO services"})).json();
    const missing=await (await submit({})).json();
    const outage=await (await submit({turnstile_token:"outage"})).json();
    for(const lead of [promo,missing,outage]){
      assert.ok(lead.success);
      assert.equal((await q("select review_state from leads where id=$1",[lead.lead_id]))[0].review_state,"held");
      assert.equal((await q("select id from notification_outbox where lead_id=$1",[lead.lead_id])).length,0);
    }
    assert.equal((await review(promo.lead_id,"reject",{})).status,401);
    assert.equal((await review(promo.lead_id,"reject")).status,200);
    assert.equal((await review(promo.lead_id,"approve")).status,409);
    assert.equal((await review(missing.lead_id,"approve")).status,200);
    assert.equal((await review(missing.lead_id,"approve")).status,200);
    assert.equal((await q("select owner_takeover from leads where id=$1",[missing.lead_id]))[0].owner_takeover,true);
    assert.equal((await q("select id from notification_outbox")).length,0);
    const good=await (await submit({turnstile_token:"ok"})).json();
    assert.equal((await q("select review_state from leads where id=$1",[good.lead_id]))[0].review_state,"approved");
    assert.equal((await q("select id from notification_outbox where lead_id=$1",[good.lead_id])).length,6);
    assert.equal((await review(good.lead_id,"reject")).status,200);
    assert.equal((await q("select id from notification_outbox where state='pending'")).length,0);
    let calls = 0;
    await drain(db,{sendEmail:async()=>{calls++;throw Error("No sends expected");},generateEmailMessage:async()=>{calls++;throw Error("No generation expected");}});
    assert.equal(calls,0);
    assert.equal((await q("select id from notification_outbox where state='sent'")).length,0);
    console.log("PASS verified challenge, promotional and legacy quarantine, authenticated manual review, rejection and no automated spam sends");
  } finally { server.closeAllConnections(); server.close(); }
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>sql.close());
