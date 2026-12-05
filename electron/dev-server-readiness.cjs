// Both desktop server modes can listen before Next is ready to answer.
const http = require("node:http");
const https = require("node:https");

/**
 * Any complete HTTP response is ready, including a Next development error page.
 * A single total deadline bounds both headers and response body.
 * @param {string} url
 * @param {{signal?: AbortSignal, timeoutMs?: number, retryMs?: number}} [options]
 * @param {string} [label]
 * @returns {Promise<void>}
 */
async function waitForServer(url, { signal, timeoutMs = 30000, retryMs = 200 } = {}, label = "Development server") {
	const target = new URL(url);
	const transport = target.protocol === "http:" ? http : target.protocol === "https:" ? https : null;
	if (!transport) throw new Error(label + " URL must use HTTP or HTTPS");
	return new Promise((resolve, reject) => {
		let settled = false;
		let activeRequest;
		let retryTimer;
		let lastError;
		const finish = (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			clearTimeout(retryTimer);
			signal?.removeEventListener("abort", abort);
			if (error) {
				activeRequest?.destroy();
				reject(error);
			} else resolve();
		};
		const abort = () => finish(signal.reason instanceof Error ? signal.reason : new Error(label + " startup cancelled"));
		const deadline = setTimeout(() => finish(new Error(
			`${label} ${url} did not respond within ${timeoutMs}ms`, { cause: lastError },
		)), timeoutMs);
		const attempt = () => {
			if (settled) return;
			const retry = error => {
				if (settled || activeRequest !== request) return;
				lastError = error;
				activeRequest = undefined;
				request.destroy();
				retryTimer = setTimeout(attempt, retryMs);
			};
			const request = transport.get(target, { agent: false }, response => {
				response.once("end", () => { if (activeRequest === request) finish(); });
				response.once("error", retry);
				response.resume();
			});
			activeRequest = request;
			request.once("error", retry);
		};
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
		else attempt();
	});
}
module.exports = {
	waitForDevServer: waitForServer,
	waitForOwnedServer: (url, options) => waitForServer(url, options, "Learning server"),
};
