// Replace SDK constructors before loading the real provider adapters.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const sms = [],
	email = [];
process.env.TWILIO_PHONE_NUMBER = "+17145550100";
process.env.OWNER_EMAIL = "owner@example.invalid";
process.env.FROM_EMAIL = "Ulloa <sender@example.invalid>";
process.env.RESEND_API_KEY = "fake";
function stub(name, exports) {
	const filename = require.resolve(name);
	require.cache[filename] = { filename, loaded: true, exports };
}
stub("twilio", () => ({
	messages: {
		create: async (args) => {
			sms.push(args);
			return { sid: "simulated" };
		},
	},
}));
stub("resend", {
	Resend: class {
		emails = {
			send: async (args, options) => {
				email.push({ args, options });
				return { data: { id: "simulated" } };
			},
		};
	},
});
(async () => {
	const { sendSMS } = require("../src/services/sms");
	const { sendEmail } = require("../src/services/email");
	const key = randomUUID();
	assert.equal(
		await sendSMS({ to: "+17145550101", body: "sample" }),
		"simulated",
	);
	assert.equal(
		await sendEmail({
			to: "qa@example.invalid",
			subject: "test",
			body: "sample",
			key,
		}),
		"simulated",
	);
	assert.deepEqual(sms, [
		{
			to: "+17145550101",
			from: process.env.TWILIO_PHONE_NUMBER,
			body: "sample",
		},
	]);
	assert.equal(email[0].args.from, process.env.FROM_EMAIL);
	assert.equal(email[0].args.replyTo, process.env.OWNER_EMAIL);
	assert.equal(email[0].args.to, "qa@example.invalid");
	assert.equal(email[0].options.idempotencyKey, key);
	console.log("PASS isolated SMS and email adapter contracts");
})().catch((e) => {
	console.error(e);
	process.exitCode = 1;
});
