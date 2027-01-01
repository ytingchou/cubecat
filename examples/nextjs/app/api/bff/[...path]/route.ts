/**
 * Streaming proxy to the Spring Boot BFF — path B in docs/arrow-k8s.md.
 *
 * In k8s the browser cannot resolve cluster-internal DNS
 * (bff-svc.<namespace>.svc.cluster.local), so Arrow/NDJSON payloads
 * reach it one of two ways:
 *
 *   A. Ingress path straight to the BFF (recommended): the payload
 *      never touches Next.js; one less hop, one less copy.
 *   B. This route handler: Next.js streams the BFF response through.
 *
 * The one rule that matters: return `upstream.body` as a
 * ReadableStream, never `await upstream.arrayBuffer()` / `.json()`.
 * Buffering a 100 MB extract in the Next.js pod recreates exactly
 * the memory blow-up the bulk-extract architecture exists to avoid.
 *
 * BFF_BASE_URL is the cluster-internal service DNS name, e.g.
 *   http://bff-svc:8080
 *   http://bff-svc.production.svc.cluster.local:8080
 */
export const runtime = "nodejs"; // Edge runtime cannot reach cluster DNS reliably
// NOTE: the GitHub Pages demo is a static export and cannot include
// this dynamic route. Use scripts/build-pages.sh for that build; it
// moves app/api aside temporarily. The k8s build uses this as-is.
export const dynamic = "force-dynamic";

const BFF_BASE_URL = process.env.BFF_BASE_URL ?? "http://bff-svc:8080";

async function proxy(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const { path } = await context.params;
  const url = new URL(request.url);
  const target = `${BFF_BASE_URL}/api/${path.join("/")}${url.search}`;

  const headers = new Headers();
  const authorization = request.headers.get("authorization");
  if (authorization) headers.set("authorization", authorization);
  const cookie = request.headers.get("cookie");
  if (cookie) headers.set("cookie", cookie);
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  const acceptEncoding = request.headers.get("accept-encoding");
  if (acceptEncoding) headers.set("accept-encoding", acceptEncoding);

  const upstream = await fetch(target, {
    method: request.method,
    headers,
    body:
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : request.body,
    // Required by undici when forwarding a streaming request body.
    // @ts-expect-error duplex is not in the DOM lib types yet
    duplex: "half",
    redirect: "manual",
  });

  const responseHeaders = new Headers();
  for (const name of [
    "content-type", // application/vnd.apache.arrow.stream passes through
    "content-encoding",
    "content-disposition",
    "x-row-count",
    "x-cached",
  ]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  // Deliberately no content-length: the body streams chunk by chunk
  // and the ingress must not buffer it (see docs/arrow-k8s.md).

  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

export const GET = proxy;
export const POST = proxy;
