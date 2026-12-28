// No .env, production client or live transport. Use a disposable PGlite database.
const fs = require("node:fs"),
  assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { PGlite } = require("@electric-sql/pglite");
const twilio = require("twilio");
const { drain } = require("../src/services/nurture");
const { createApp } = require("../src");
const sql = new PGlite();
const db = {
  async rpc(fn, args = {}) {
    const params = Object.values(args);
    try {
      const { rows } = await sql.query(
        "select " +
          fn +
          "(" +
          params.map((_, i) => "$" + (i + 1)).join(",") +
          ") as data",
        params.map((v) =>
          typeof v === "object" && v !== null ? JSON.stringify(v) : v,
        ),
      );
      return rows[0];
    } catch (error) {
      if (error.code !== "PT409" && error.code !== "23514")
        console.error(error.code, error.message);
      return { error };
    }
  },
};
const rows = async (q) => (await sql.query(q)).rows;
async function test() {
  await sql.exec(
    "create role anon; create role authenticated; create role service_role bypassrls;",
  );
  for (const f of ["schema.sql", "migrations/001_delivery.sql"])
    await sql.exec(fs.readFileSync("supabase/" + f, "utf8"));
  await sql.exec(`
    insert into leads(name,sms_consent_at) values ('Existing',now());
    insert into notification_outbox(lead_id,kind,channel,step,attempts)
      select id,'owner','sms','new',1 from leads;
  `);
  await sql.exec(fs.readFileSync("supabase/migrations/002_email_delivery.sql", "utf8"));
  assert.equal((await rows("select * from leads where sms_consent_at is not null")).length, 1);
  assert.deepEqual(await rows("select state,attempts from notification_outbox"), [{state:'skipped',attempts:1}]);
  await sql.exec("delete from leads where name='Existing'");
  await sql.exec(fs.readFileSync("supabase/migrations/003_intake_review.sql", "utf8"));
  assert.equal(
    (
      await rows(
        "select has_table_privilege('anon','leads','SELECT') as a,has_function_privilege('authenticated','store_estimate(jsonb)','EXECUTE') as b",
      )
    )[0].a,
    false,
  );
  assert.equal(
    (
      await rows(
        "select has_function_privilege('authenticated','store_estimate(jsonb)','EXECUTE') as b",
      )
    )[0].b,
    false,
  );
  await sql.exec("set role service_role");
  Object.assign(process.env, {
    CRM_USER: "local",
    CRM_PASSWORD: randomUUID(),
    TWILIO_AUTH_TOKEN: randomUUID(),
    TWILIO_ACCOUNT_SID: "local",
    TWILIO_PHONE_NUMBER: "+17145550101",
    OWNER_EMAIL: "owner@example.invalid",
    OWNER_PHONE_NUMBER: "+17145550102",
    DELIVERY_ENABLED: "false",
  });
  const server = createApp(db, () => {}, async token => token === "mock-verified" ? "verified" : "missing").listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const base = (process.env.PUBLIC_BASE_URL =
      "http://127.0.0.1:" + server.address().port);
    const post = (url, body, headers = {}) =>
      fetch(base + url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    const submit = (b) => post("/webhook/formspree", {...b, turnstile_token:"mock-verified"});
    const auth = {
      Authorization:
        "Basic " +
        Buffer.from("local:" + process.env.CRM_PASSWORD).toString("base64"),
    };
    for (const path of [
      "/",
      "/index.html",
      "/api/leads",
      "/api/leads/settings/ai",
    ])
      assert.equal((await fetch(base + path)).status, 401);
    assert.equal((await fetch(base, { headers: auth })).status, 200);
    assert.equal((await post("/api/leads", {}, auth)).status, 403);
    assert.equal((await post("/webhook/twilio/inbound", {})).status, 403);
    console.log(
      "PASS access controls, cross-origin write denial, unsigned SMS rejection",
    );
    const legacy = {
      name: "Local QA",
      email: "qa@example.invalid",
      phone: "714-555-0100",
      service: "Kitchen",
      message: "Sample",
    };
    const lead = {
      ...legacy,
      city: "Anaheim",
      sms_consent: true,
      email_consent: true,
      consent_version: "estimate-v1",
      submission_id: randomUUID(),
    };
    assert.equal((await submit({ ...lead, phone: "12345" })).status, 400);
    await sql.exec(
      "reset role; alter table notification_outbox add constraint simulate_failure check (channel <> 'email'); set role service_role",
    );
    assert.equal((await submit(lead)).status, 503);
    assert.equal((await rows("select id from leads")).length, 0);
    await sql.exec(
      "reset role; alter table notification_outbox drop constraint simulate_failure; set role service_role",
    );
    const [a, b] = await Promise.all([submit(lead), submit(lead)]).then((r) =>
      Promise.all(r.map((x) => x.json())),
    );
    assert.ok(a.success && a.lead_id);
    assert.deepEqual(a, b);
    assert.equal((await submit({ ...lead, city: "Orange" })).status, 409);
    const c = await (await submit(legacy)).json();
    assert.ok(c.success);
    assert.deepEqual(await (await submit(legacy)).json(), c);
    assert.equal((await rows("select * from leads")).length, 2);
    assert.equal(
      (await rows("select city from leads where submission_id is not null"))[0]
        .city,
      "Anaheim",
    );
    assert.equal((await rows("select * from notification_outbox")).length, 8);
    console.log(
      "PASS transaction rollback, idempotency, conflict, legacy, consent, city and phone",
    );
    assert.equal((await rows("select * from notification_outbox where channel='sms'")).length,0);
    assert.equal((await rows("select * from notification_outbox where kind='customer' and due_at>now()")).length,4);
    const sent = [];
    const provider = {
      generateSMSMessage: async () => "Sample",
      generateEmailMessage: async () => ({ subject: "Sample", body: "Sample" }),
      sendSMS: async (x) => {
        sent.push(x);
        return randomUUID();
      },
      sendEmail: async (x) => {
        sent.push(x);
        return randomUUID();
      },
    };
    const run = () => drain(db, provider);
    await Promise.all([run(), run()]);
    assert.equal(sent.length, 4);
    assert.equal(
      sent.filter((x) => x.to === process.env.OWNER_EMAIL).length,
      2,
    );
    assert.equal(
      sent.filter((x) => x.to === lead.email && x.subject.includes("received")).length,
      2,
    );
    assert.ok(sent.some(x => x.to === process.env.OWNER_EMAIL && x.body.includes("Anaheim") && x.body.includes("Sample")));
    await sql.exec("update notification_outbox set due_at=now() where kind='customer' and step='1'");
    await run();
    assert.equal(sent.filter(x => x.subject === "Sample").length, 1);
    const link = sent.find((x) => x.to === lead.email).body.split(base)[1];
    assert.equal((await post(link, {})).status, 200);
    const sms = "/webhook/twilio/inbound",
      form = {
        From: "+17145550100",
        To: process.env.TWILIO_PHONE_NUMBER,
        AccountSid: "local",
        MessageSid: "SMlocal",
        Body: "STOP",
      };
    const signature = twilio.getExpectedTwilioSignature(
      process.env.TWILIO_AUTH_TOKEN,
      base + sms,
      form,
    );
    for (let i = 0; i < 2; i++)
      assert.equal(
        (
          await fetch(base + sms, {
            method: "POST",
            headers: { "X-Twilio-Signature": signature },
            body: new URLSearchParams(form),
          })
        ).status,
        200,
      );
    assert.equal((await rows("select * from inbound_messages")).length, 1);
    assert.equal(
      (await rows("select * from communication_suppressions")).length,
      2,
    );
    assert.equal(
      (await rows("select * from leads where not owner_takeover")).length,
      0,
    );
    assert.equal(
      (await submit({ ...lead, submission_id: randomUUID() })).status,
      200,
    );
    await run();
    await sql.exec("update notification_outbox set due_at=now() where kind='customer' and state='pending'");
    await run();
    assert.equal(sent.length, 7);
    assert.ok(sent.slice(5).every(x => x.to === process.env.OWNER_EMAIL));
    assert.equal((await rows("select * from leads")).length, 3);
    console.log(
      "PASS duplicate workers, email-only receipts, consent, owner alerts, signed reply replay, persistent opt-outs across repeat inquiries",
    );
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_PHONE_NUMBER;
    delete process.env.OWNER_PHONE_NUMBER;
    assert.equal((await submit({...legacy,email:"",phone:"7145550199"})).status,200);
    await run();
    assert.equal(sent.length,8);
    assert.equal(sent[7].to, process.env.OWNER_EMAIL);
    assert.match(sent[7].body,/Local QA[\s\S]*7145550199[\s\S]*Kitchen[\s\S]*Sample/);
    console.log("PASS phone-only owner email without SMS configuration");
    const failing = {
      ...provider,
      sendEmail: async ({to}) => {
        if (to === process.env.OWNER_EMAIL) throw Object.assign(Error(), { status: 429 });
        throw Error();
      },
    };
    await submit({ ...legacy, email:"other@example.invalid", submission_id: randomUUID() });
    for (let i = 0; i < 4; i++) {
      await sql.exec(
        "update notification_outbox set due_at=now() where kind='owner' and state='pending'",
      );
      await drain(db, failing);
    }
    assert.equal(
      (
        await rows(
          "select * from notification_outbox where state='failed' and attempts=3",
        )
      ).length,
      1,
    );
    assert.equal(
      (
        await rows(
          "select * from notification_outbox where state='review' and attempts=1",
        )
      ).length,
      1,
    );
    for (let i = 0; i < 6; i++) await submit(legacy);
    assert.equal((await submit(legacy)).status, 429);
    console.log("PASS bounded retries, ambiguous result held, intake limit");
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
test()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => sql.close());
