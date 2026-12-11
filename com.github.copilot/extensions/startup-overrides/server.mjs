import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";

const assets = new Map([
    ["/", ["ui.html", "text/html; charset=utf-8"]],
    ["/ui.js", ["ui.js", "text/javascript; charset=utf-8"]],
    ["/ui.css", ["ui.css", "text/css; charset=utf-8"]],
]);

export async function startServer(api, inlineAssets) {
    const token = randomBytes(32).toString("hex");
    const server = createServer(async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'");
        const json = (status, value) => {
            res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(value));
        };
        try {
            const origin = `http://127.0.0.1:${server.address().port}`;
            if (req.headers.host !== new URL(origin).host ||
                (req.headers.origin && req.headers.origin !== origin)) {
                return json(403, { error: "Origin is not allowed." });
            }
            const url = new URL(req.url, origin);
            if (req.method === "GET" && assets.has(url.pathname)) {
                const [file, type] = assets.get(url.pathname);
                res.writeHead(200, { "Content-Type": type });
                const content = inlineAssets && Object.hasOwn(inlineAssets, file)
                    ? inlineAssets[file]
                    : await readFile(new URL(file, import.meta.url));
                return res.end(content);
            }
            const auth = Buffer.from(req.headers.authorization || "");
            const expected = Buffer.from(`Bearer ${token}`);
            if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
                return json(403, { error: "Invalid canvas token." });
            }
            if (req.method === "GET" && url.pathname === "/state") {
                const state = await api.state();
                const acceptLanguage = req.headers["accept-language"];
                return json(200, acceptLanguage ? { ...state, acceptLanguage } : state);
            }
            if (req.method === "GET" && url.pathname === "/models") {
                return json(200, await api.models({ refresh: url.searchParams.get("refresh") === "1" }));
            }
            if (req.method === "POST" && url.pathname === "/models/refresh") {
                return json(200, await api.models({ refresh: true }));
            }
            if (req.method === "POST" && url.pathname === "/apply") return json(200, await api.apply());
            if (req.method === "POST" && (url.pathname === "/config" || url.pathname === "/language")) {
                if (req.headers["content-type"] !== "application/json") return json(415, { error: "Expected application/json." });
                let body = "";
                for await (const chunk of req) {
                    body += chunk;
                    if (Buffer.byteLength(body) > 32768) return json(413, { error: "Request too large." });
                }
                const parsed = JSON.parse(body);
                if (url.pathname === "/language") {
                    if (typeof api.setLanguage !== "function") return json(404, { error: "Not found." });
                    return json(200, await api.setLanguage(parsed.language, parsed.revision));
                }
                return json(200, await api.save(parsed.config, parsed.revision));
            }
            return json(404, { error: "Not found." });
        } catch (error) {
            if (!res.headersSent) json(400, { error: error.message });
            else res.destroy(error);
        }
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    return { server, url: `http://127.0.0.1:${server.address().port}/#${token}` };
}
