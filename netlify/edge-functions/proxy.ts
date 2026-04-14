/**
 * Netlify CDN Worker – Reverse Proxy Edge Function
 *
 * Forwards all incoming requests (HTTP, WebSocket, gRPC-web, xHTTP/SplitHTTP)
 * to a configured VPS backend.  Deploy this to Netlify and point an Xray / 3x-ui
 * client at your Netlify domain to use Netlify as a CDN-fronting layer (similar
 * to the way Cloudflare Workers are used for DPI bypass).
 *
 * Environment variables (set in the Netlify dashboard → Site settings → Env vars):
 *
 *   TARGET_HOST   (required) VPS hostname or IP, e.g. "1.2.3.4" or "vps.example.com"
 *   TARGET_PORT   (optional) Backend port, default "443"
 *   TARGET_HTTPS  (optional) "false" to use plain HTTP/WS to the backend, default "true"
 *
 * The full request path + query string is forwarded unchanged so your Xray client
 * path (e.g. /ws, /grpc, /xhttp) must match what the server is listening on.
 */

import type { Config, Context } from "@netlify/edge-functions";

// ---------------------------------------------------------------------------
// Hop-by-hop headers that must NOT be forwarded end-to-end (RFC 7230 §6.1)
// ---------------------------------------------------------------------------
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

// ---------------------------------------------------------------------------
// Configuration helpers
// ---------------------------------------------------------------------------

interface ProxyConfig {
  targetHost: string;
  targetPort: string;
  useHttps: boolean;
}

function getConfig(): ProxyConfig {
  return {
    targetHost: Deno.env.get("TARGET_HOST") ?? "",
    targetPort: Deno.env.get("TARGET_PORT") ?? "443",
    useHttps: Deno.env.get("TARGET_HTTPS") !== "false",
  };
}

/** Build the URL that should be fetched on the backend. */
function buildTargetUrl(reqUrl: URL, cfg: ProxyConfig): URL {
  const protocol = cfg.useHttps ? "https" : "http";
  const defaultPort = cfg.useHttps ? "443" : "80";
  const portPart = cfg.targetPort === defaultPort ? "" : `:${cfg.targetPort}`;
  return new URL(
    `${protocol}://${cfg.targetHost}${portPart}${reqUrl.pathname}${reqUrl.search}`,
  );
}

/** Copy headers, omitting hop-by-hop ones. */
function filterHeaders(src: Headers, exclude: Set<string>): Headers {
  const out = new Headers();
  for (const [k, v] of src) {
    if (!exclude.has(k.toLowerCase())) out.set(k, v);
  }
  return out;
}

// ---------------------------------------------------------------------------
// WebSocket proxy  (ws / wss)
// ---------------------------------------------------------------------------

function proxyWebSocket(req: Request, targetUrl: URL): Response {
  // Upgrade the inbound request to a server-side WebSocket
  const { socket: client, response } = Deno.upgradeWebSocket(req);

  // Convert http(s) scheme to ws(s) for the backend connection
  const wsUrl = new URL(targetUrl.href);
  wsUrl.protocol = targetUrl.protocol === "https:" ? "wss:" : "ws:";

  // Messages that arrive from the client before the server connection is open
  const queue: (string | ArrayBuffer)[] = [];

  const server = new WebSocket(wsUrl.href);
  server.binaryType = "arraybuffer";

  // --- server → client ---
  server.addEventListener("open", () => {
    // Drain any messages queued before the server was ready
    for (const msg of queue.splice(0)) server.send(msg);
  });

  server.addEventListener("message", (ev: MessageEvent) => {
    if (client.readyState === WebSocket.OPEN) client.send(ev.data as string | ArrayBuffer);
  });

  server.addEventListener("close", (ev: CloseEvent) => {
    if (client.readyState < WebSocket.CLOSING) client.close(ev.code, ev.reason);
  });

  server.addEventListener("error", () => {
    if (client.readyState === WebSocket.OPEN) {
      client.close(1011, "Backend connection error");
    }
  });

  // --- client → server ---
  client.addEventListener("message", (ev: MessageEvent) => {
    if (server.readyState === WebSocket.OPEN) {
      server.send(ev.data as string | ArrayBuffer);
    } else if (server.readyState === WebSocket.CONNECTING) {
      queue.push(ev.data as string | ArrayBuffer);
    }
  });

  client.addEventListener("close", (ev: CloseEvent) => {
    if (server.readyState < WebSocket.CLOSING) server.close(ev.code, ev.reason);
  });

  client.addEventListener("error", () => {
    if (server.readyState === WebSocket.OPEN) {
      server.close(1011, "Client connection error");
    }
  });

  return response;
}

// ---------------------------------------------------------------------------
// HTTP proxy  (plain HTTP, gRPC-web, xHTTP/SplitHTTP)
// ---------------------------------------------------------------------------

async function proxyHttp(req: Request, targetUrl: URL): Promise<Response> {
  const headers = filterHeaders(req.headers, HOP_BY_HOP);
  headers.set("Host", targetUrl.host);

  // deno-lint-ignore no-explicit-any
  const init: any = {
    method: req.method,
    headers,
    redirect: "manual",
  };

  // Attach a streaming body for methods that carry one (POST / PUT / PATCH …).
  // The "duplex: half" option is required by Deno when request body is a stream.
  if (req.body !== null && req.method !== "GET" && req.method !== "HEAD") {
    init.body = req.body;
    init.duplex = "half";
  }

  let upstream: globalThis.Response;
  try {
    upstream = await fetch(targetUrl.href, init);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return new Response(`502 Bad Gateway – ${msg}`, {
      status: 502,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  // Forward the response, stripping hop-by-hop headers.
  // Keeping upstream.body as a ReadableStream preserves chunked / streaming
  // responses needed by xHTTP (SplitHTTP) and gRPC-web.
  const responseHeaders = filterHeaders(upstream.headers, HOP_BY_HOP);

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export default async function handler(
  req: Request,
  _ctx: Context,
): Promise<Response> {
  const cfg = getConfig();

  if (!cfg.targetHost) {
    return new Response(
      [
        "503 Service Unavailable",
        "",
        "The proxy is not configured.",
        "Set the TARGET_HOST environment variable in your Netlify dashboard.",
        "  Site settings → Environment variables → Add a variable",
      ].join("\n"),
      {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      },
    );
  }

  const reqUrl = new URL(req.url);
  const targetUrl = buildTargetUrl(reqUrl, cfg);

  // WebSocket upgrade (ws / wss transport)
  if (req.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    return proxyWebSocket(req, targetUrl);
  }

  // Everything else: plain HTTP, gRPC-web (application/grpc-web*),
  // xHTTP / SplitHTTP (chunked POST + GET), HTTP-upgrade headers, …
  return proxyHttp(req, targetUrl);
}

// Catch every path so the edge function acts as a full reverse proxy.
export const config: Config = {
  path: "/*",
};
