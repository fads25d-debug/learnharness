"use strict";

const http = require("node:http");

// The packaged Next standalone server constructs one Node HTTP server with
// a single async request listener. Its returned promise outlives even an
// early client disconnect. A socket's close/finish event is not settlement.
function createProgressIngress() {
	let server, wrapped, acquire;
	const pending = new Set();
	function ready() {
		const listeners = server?.listeners("request");
		return Boolean(server?.listening && listeners.length === 1 && listeners[0] === wrapped);
	}
	function bind(candidate, port) {
		const address = candidate.address();
		const listeners = candidate.listeners("request");
		if (server || address?.address !== "127.0.0.1" || address.port !== port ||
			listeners.length !== 1 || listeners[0].constructor.name !== "AsyncFunction") return false;
		server = candidate;
		const original = listeners[0];
		wrapped = async function (req, res) {
			const path = req.url?.split("?", 1)[0];
			const cancel = () => {
				// These existing GETs only attach a reader. Destroying their
				// responses detaches the view; writer leases own the actual work.
				if (req.method === "GET" && (path === "/api/events" || /^\/api\/chats\/[^/]+\/stream\/?$/.test(path)))
					res.destroy();
			};
			const entry = { cancel, release: acquire?.(cancel) };
			if (acquire && !entry.release) {
				res.writeHead(503, { Connection: "close", "Cache-Control": "no-store" });
				res.end("The learning server is shutting down.");
				return;
			}
			pending.add(entry);
			try { await original.call(this, req, res); }
			finally { pending.delete(entry); entry.release?.(); }
		};
		server.removeListener("request", original);
		server.on("request", wrapped);
		return ready();
	}
	function attach(admit) {
		if (!ready()) return false;
		if (!acquire) {
			acquire = admit;
			for (const entry of pending) entry.release = acquire(entry.cancel);
		}
		return true;
	}
	return { bind, attach, ready };
}

if (process.env.LH_PROGRESS_SYNC_DESKTOP === "1" && process.send && process.channel) {
	const ingress = createProgressIngress();
	globalThis.__lhProgressIngress = ingress;
	const originalCreate = http.createServer;
	http.createServer = function (...args) {
		const server = originalCreate.apply(this, args);
		server.once("listening", () => {
			if (ingress.bind(server, Number(process.env.PORT))) http.createServer = originalCreate;
		});
		return server;
	};
}

module.exports = { createProgressIngress };
