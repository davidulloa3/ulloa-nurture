const { drain } = require("./services/nurture");
let running = false,
	pending = false;
async function wake() {
	if (process.env.DELIVERY_ENABLED !== "true") return;
	if (running) {
		pending = true;
		return;
	}
	running = true;
	try {
		const providers = {
			generateEmailMessage: (args) =>
				require("./services/ai").generateEmailMessage(args),
			sendEmail: (args) => require("./services/email").sendEmail(args),
		};
		do {
			pending = false;
			await drain(require("./db/supabase"), providers);
		} while (pending);
	} catch {
		console.error("delivery_worker_failed");
	} finally {
		running = false;
	}
}
function startScheduler() {
	if (process.env.DELIVERY_ENABLED === "true") {
		setInterval(wake, 60000);
		wake();
	}
}
module.exports = { wake, startScheduler };
