import { ZodError } from "zod";
import { i18n } from "@/i18n/i18next";
import { HubUnreachableError } from "./transport/request-deadline";

const MAX_ACCOUNT_QUERY_RETRIES = 2;
const ACCOUNT_QUERY_RETRY_BASE_DELAY_MS = 250;

export function isHubTimeoutError(error: unknown): boolean {
  if (error instanceof HubUnreachableError) return error.timedOut;
  if (typeof error !== "object" || error === null) return false;
  const name: unknown = Reflect.get(error, "name");
  if (name === "TimeoutError" || name === "AbortError") return true;
  if (name !== "HubDeviceTransportError") return false;
  const message: unknown = Reflect.get(error, "message");
  return typeof message === "string" && /timed out/i.test(message);
}

/**
 * Bounded retry for fast transient Hub account and capability failures (network hiccups, 429,
 * 5xx). Timeouts, definitive 4xx/auth answers, and schema validation failures settle immediately.
 */
export function shouldRetryHubAccountQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= MAX_ACCOUNT_QUERY_RETRIES) return false;
  if (error instanceof ZodError || isHubTimeoutError(error)) return false;
  const status = errorStatus(error);
  if (status !== null) return status === 429 || status >= 500;
  return true;
}

export function hubAccountRetryDelay(attemptIndex: number): number {
  return ACCOUNT_QUERY_RETRY_BASE_DELAY_MS * 2 ** attemptIndex;
}

export function accountErrorMessage(error: unknown, isError: boolean): string | null {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return isError ? i18n.t("hub.account.errors.unavailable") : null;
}

function errorStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const status: unknown = Reflect.get(error, "status");
  return typeof status === "number" ? status : null;
}
