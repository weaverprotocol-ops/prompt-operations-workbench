import "server-only";

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "pow_local_session";

function launchSecret(): string {
  const value = process.env.POW_SESSION_SECRET;
  if (!value || value.length < 32) {
    throw new Error("POW must be started with its loopback launcher.");
  }
  return value;
}

function hmac(value: string): string {
  return createHmac("sha256", launchSecret()).update(value).digest("base64url");
}

function equal(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

export function issueSession(): { cookieValue: string; csrfToken: string } {
  const id = randomBytes(24).toString("base64url");
  const cookieValue = `${id}.${hmac(`session:${id}`)}`;
  return { cookieValue, csrfToken: csrfForSession(cookieValue) };
}

export function sessionIsValid(cookieValue: string | undefined): cookieValue is string {
  if (!cookieValue) return false;
  const separator = cookieValue.lastIndexOf(".");
  if (separator < 1) return false;
  const id = cookieValue.slice(0, separator);
  const signature = cookieValue.slice(separator + 1);
  return equal(signature, hmac(`session:${id}`));
}

export function csrfForSession(cookieValue: string): string {
  return hmac(`csrf:${cookieValue}`);
}

export function csrfIsValid(cookieValue: string | undefined, token: string | null): boolean {
  return sessionIsValid(cookieValue) && Boolean(token) && equal(token ?? "", csrfForSession(cookieValue));
}

export function expectedHost(): string {
  return `${process.env.POW_HOST ?? "127.0.0.1"}:${process.env.POW_PORT ?? "3210"}`;
}

export function expectedOrigin(): string {
  return `http://${expectedHost()}`;
}
