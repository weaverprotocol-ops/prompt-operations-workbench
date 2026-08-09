import { randomBytes } from "node:crypto";

import { type NextRequest, NextResponse } from "next/server";

import {
  csrfIsValid,
  expectedHost,
  expectedOrigin,
  SESSION_COOKIE,
} from "./server/security";

const SAFE_METHODS = new Set(["GET", "HEAD"]);

function rejected(status: number, code: string, message: string): NextResponse {
  const response = NextResponse.json(
    { error: { code, message } },
    { status },
  );
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function contentSecurityPolicy(nonce: string): string {
  const developmentSocket =
    process.env.NODE_ENV === "development" ? " ws://127.0.0.1:*" : "";
  return [
    "default-src 'self'",
    `script-src 'nonce-${nonce}' 'strict-dynamic'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self'${developmentSocket}`,
    "media-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
}

export function proxy(request: NextRequest): NextResponse {
  if (request.headers.get("host") !== expectedHost()) {
    return rejected(421, "HOST_REJECTED", "This local POW address is not allowed.");
  }

  if (!SAFE_METHODS.has(request.method)) {
    if (request.headers.get("origin") !== expectedOrigin()) {
      return rejected(403, "ORIGIN_REJECTED", "The request did not come from this POW window.");
    }
    if (request.headers.get("sec-fetch-site") === "cross-site") {
      return rejected(403, "CROSS_SITE_REJECTED", "Cross-site requests are not allowed.");
    }
    const cookie = request.cookies.get(SESSION_COOKIE)?.value;
    if (!csrfIsValid(cookie, request.headers.get("x-pow-csrf"))) {
      return rejected(403, "SESSION_REJECTED", "Your local session expired. Reload POW and try again.");
    }
  }

  const nonce = randomBytes(18).toString("base64");
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", contentSecurityPolicy(nonce));
  response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
  response.headers.set("Cross-Origin-Resource-Policy", "same-origin");
  response.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  response.headers.set("Referrer-Policy", "no-referrer");
  response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
}

export const config = {
  matcher: "/:path*",
};
