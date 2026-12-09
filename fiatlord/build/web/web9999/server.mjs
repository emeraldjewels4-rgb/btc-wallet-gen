import { serve } from "bun";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Git Bash and MSYS hand out paths like /c/Users/...; Windows cannot open that
// form, and Bun.file() reports it as missing. Convert it to C:\Users\... .
// Everything else goes through resolve(), which gives the platform's own form.
function nativePath(input) {
  const text = String(input);
  const drive = process.platform === "win32" ? /^\/([A-Za-z])(?=\/)/.exec(text) : null;
  return resolve(drive ? `${drive[1].toUpperCase()}:${text.slice(2)}` : text);
}

// The folder that holds index.html and chains.json. Derive it from this
// script's own file URL, so no machine-specific path is baked in. WEB9999_ROOT
// can point at another copy, including in /c/Users/... form. A file path is
// opened through a file:// URL below because Bun reads that the same way on
// every platform.
const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = nativePath(process.env.WEB9999_ROOT?.trim() || HERE);
// These files live beside the public pages but are server internals.
const PRIVATE_FILES = new Set(["server.mjs", "server_local.py"]);
if (WEB_DIR.endsWith(sep)) {
  // A filesystem root would put every file on the drive behind this server, and
  // its trailing separator also breaks the containment check below.
  console.error("WEB9999_ROOT must name a folder, not a filesystem root");
  process.exit(1);
}

// The host side of web9999 reads public providers, so this local server reads one
// too. Tatum's Dogecoin mainnet gateway speaks JSON-RPC. Set
// TATUM_DOGE_RPC_URL to the gateway URL; no token is stored in this file.
const DOGE_RPC_URL = process.env.TATUM_DOGE_RPC_URL?.trim();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// getblockcount, not Tatum's doge_getBlockCount: the gateway answers the
// Bitcoin-style method and rejects the doge_ one as unknown.
async function dogeBlockCount() {
  if (!DOGE_RPC_URL) {
    throw new Error("TATUM_DOGE_RPC_URL is not set");
  }
  const started = Date.now();
  const response = await fetch(DOGE_RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getblockcount", params: [] }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json().catch(() => null);
  const height = Number(body?.result);
  if (!response.ok || body?.error || !Number.isFinite(height)) {
    throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
  }
  return { height, latencyMs: Date.now() - started };
}

// Tatum's free plan refuses bursts with HTTP 429, and one page load reads
// chains.json and /api/web9999/ at the same time. Share one reading for a
// minute, coalesce parallel callers, and back off for a few seconds after a
// refusal instead of retrying every request.
const READING_MS = 60_000;
const BACKOFF_MS = 15_000;
let dogeState = { reading: null, at: 0, error: null, errorAt: 0 };
let dogePending = null;

function dogeReading() {
  const now = Date.now();
  if (dogeState.reading && now - dogeState.at < READING_MS) {
    return Promise.resolve({ reading: dogeState.reading, error: null, at: dogeState.at });
  }
  if (dogeState.error && now - dogeState.errorAt < BACKOFF_MS) {
    return Promise.resolve({ reading: null, error: dogeState.error, at: now });
  }
  if (!dogePending) {
    dogePending = dogeBlockCount()
      .then((reading) => {
        dogeState = { reading, at: Date.now(), error: null, errorAt: 0 };
        console.log(`doge getblockcount -> ${reading.height} in ${reading.latencyMs} ms`);
        return { reading, error: null, at: dogeState.at };
      })
      .catch((error) => {
        const message = error.message ?? String(error);
        dogeState = { ...dogeState, error: message, errorAt: Date.now() };
        console.log(`doge getblockcount FAILED: ${message}`);
        return { reading: null, error: message, at: Date.now() };
      })
      .finally(() => {
        dogePending = null;
      });
  }
  return dogePending;
}

const options = {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    // chains.json stays the shipped deploy-time file: the table measures the
    // host's providers, not the Dogecoin gateway. Tatum feeds the head card
    // only, at /api/web9999/ below.

    // The summary card reads its chain and head from here.
    if (path === "/api/web9999/") {
      const { reading, error: upstreamError } = await dogeReading();
      if (!reading) {
        // ok:false, not a blank head under ok:true: the page's banner keys on
        // this, and a refused gateway must not render as a healthy chain.
        console.log(`API /api/web9999/ -> 200 (doge FAILED: ${upstreamError})`);
        return json({ ok: false, error: `Tatum Dogecoin gateway: ${upstreamError}` });
      }
      console.log(`API /api/web9999/ -> 200 (doge head ${reading.height})`);
      return json({
        ok: true,
        chain: { name: "Dogecoin", id: "0", head: reading.height },
        databases: [],
        index_lag_blocks: null,
        source: "Tatum Dogecoin gateway",
      });
    }

    // The rest of the routes stay as they were: small sample answers so the page
    // renders without the host.
    if (path === "/api/markets") {
      console.log(`API ${path} -> 200`);
      return json({ ok: true, coins: [] });
    }
    if (path === "/api/monero/stats.php") {
      console.log(`API ${path} -> 200`);
      return json({ ok: true, stale: true, ts: 0, chain: {}, coin: {} });
    }
    if (path === "/api/web9999/coins") {
      console.log(`API ${path} -> 200`);
      return json({ ok: true, coins: [], source: "market API" });
    }

    // Serve static files
    try {
      // Map the URL path to a file under WEB_DIR. resolve() both joins and
      // normalizes, so the result is in the platform's own form (backslashes
      // on Windows) and Bun.file() opens it. The containment check runs on
      // that resolved path, so ".." cannot climb out of WEB_DIR.
      const relPath = path === "/" ? "/index.html" : path;
      // Never serve the server's own source or a dotfile, even though both
      // sit inside WEB_DIR. Return 404 so the file list stays private.
      const parts = relPath.split("/").filter(Boolean);
      const name = (parts.at(-1) ?? "").toLowerCase();
      if (PRIVATE_FILES.has(name) || parts.some((part) => part.startsWith("."))) {
        console.log(`Blocked private file: ${relPath}`);
        return new Response("Not Found", { status: 404 });
      }
      const fullPath = resolve(WEB_DIR, "." + relPath);
      if (!fullPath.startsWith(WEB_DIR + sep)) {
        console.log(`Security block: ${relPath}`);
        return new Response("Forbidden", { status: 403 });
      }
      console.log(`Serving static: ${relPath} -> ${fullPath}`);

      const file = await Bun.file(pathToFileURL(fullPath));
      if (await file.exists()) {
        const mime = file.type || "text/html";
        console.log(`Served ${relPath} as ${mime}`);
        return new Response(file, { headers: { "Content-Type": mime } });
      }
      console.log(`${relPath} not found on disk -> 404`);
    } catch (e) {
      console.error(`Error serving ${path}:`, e);
    }

    // 404 fallback
    return new Response("Not Found", { status: 404 });
  },
};

// Serve both ports this stub has been opened on, from one process, so either
// link works and the Dogecoin reading is shared. WEB9999_PORTS overrides,
// comma-separated; it is not PORT because this machine exports PORT=0.
const ports = (process.env.WEB9999_PORTS ?? "8001,8005")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
if (!ports.length) {
  console.error("WEB9999_PORTS has no usable port");
  process.exit(1);
}

// A busy port must not take the other one down: 8001 may already be held by an
// older copy, and then 8005 still has to answer.
let started = 0;
for (const port of ports) {
  try {
    serve({ ...options, hostname: "127.0.0.1", port });
    started += 1;
    console.log(`web9999 on http://127.0.0.1:${port}/index.html`);
  } catch (error) {
    console.error(`web9999 cannot listen on ${port}: ${error?.message ?? error}`);
  }
}
if (!started) {
  console.error("web9999 could not listen on any port");
  process.exit(1);
}
