// Worker in front of the secretary's Cloudflare Container. Cloudflare Access (set up on this
// Worker's hostname) signs the owner in; this Worker passes each request on to the one container,
// starting it when needed. The secretary checks the Access token again itself, so a request that
// reaches it without a valid token is refused there too. Modeled on the Durable Object container
// example in Cloudflare's Containers docs (get started), which is a beta API: check it against the
// docs before deploying.
import { DurableObject } from "cloudflare:workers";

const PORT = 8080;

export class Secretary extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		const container = ctx.container;
		if (container?.running) {
			void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(this.sleepAfterMs()));
			this.observeExit();
		}
	}

	sleepAfterMs() {
		const min = Number(this.env.SLEEP_AFTER_MINUTES || 30);
		return Math.max(5, Number.isFinite(min) ? min : 30) * 60 * 1000;
	}

	async fetch(request) {
		this.starting ??= this.startAndWaitForPort().finally(() => {
			this.starting = undefined;
		});
		await this.starting;
		const url = new URL(request.url);
		url.protocol = "http:";
		url.host = "container";
		const forwarded = new Request(url, request);
		forwarded.headers.delete("host");
		return this.ctx.container.getTcpPort(PORT).fetch(forwarded);
	}

	async startAndWaitForPort() {
		const container = this.ctx.container;
		if (!container.running) {
			const env = {
				VAULT_GIT_URL: this.env.VAULT_GIT_URL,
				CLAUDE_CODE_OAUTH_TOKEN: this.env.CLAUDE_CODE_OAUTH_TOKEN,
				SECRETARY_PUBLIC_URL: this.env.SECRETARY_PUBLIC_URL,
				SECRETARY_ACCESS_TEAM: this.env.SECRETARY_ACCESS_TEAM,
				SECRETARY_ACCESS_AUD: this.env.SECRETARY_ACCESS_AUD,
			};
			if (this.env.CLOUDFLARE_API_TOKEN) env.CLOUDFLARE_API_TOKEN = this.env.CLOUDFLARE_API_TOKEN;
			container.start({
				image: container.images.base,
				instance: this.env.INSTANCE_TYPE || "standard-1",
				// Claude Code, git and the calendar upload need the internet.
				enableInternet: true,
				env,
			});
		}
		this.observeExit();
		await container.setInactivityTimeout(this.sleepAfterMs());
		// Cloning the vault takes a while on a cold start; wait up to about 2 minutes.
		const port = container.getTcpPort(PORT);
		for (let attempt = 0; attempt < 240; attempt++) {
			try {
				const res = await port.fetch("http://container/healthz", { signal: AbortSignal.timeout(1000) });
				await res.body?.cancel();
				if (res.ok) return;
			} catch {
				// not listening yet
			}
			await scheduler.wait(500);
		}
		throw new Error("The secretary did not start; see the container logs");
	}

	observeExit() {
		if (this.monitoring) return;
		this.monitoring = this.ctx.container
			.monitor()
			.then(() => console.log("secretary container exited"))
			.catch((error) => console.error("secretary container failed:", error))
			.finally(() => {
				this.monitoring = undefined;
			});
		this.ctx.waitUntil(this.monitoring);
	}
}

export default {
	async fetch(request, env) {
		// Only requests Cloudflare Access let through carry this header. Without Access on this
		// hostname nothing gets past here (and the secretary would refuse it anyway).
		if (!request.headers.get("cf-access-jwt-assertion")) {
			return new Response("Sign-in required: put this Worker's hostname behind Cloudflare Access.", { status: 401 });
		}
		return env.SECRETARY.getByName("secretary").fetch(request);
	},
};
