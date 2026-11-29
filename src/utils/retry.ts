import { Effect, Schedule } from "effect";

const transientNetworkCodes = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);

/** Detect a failure that a short retry can fix: rate limits, server errors and dropped connections */
export const isTransientFailure = (cause: unknown): boolean => {
  if (typeof cause !== "object" || cause === null) return false;

  // Read the HTTP status exposed by the SDK error:
  const status = "status" in cause ? cause.status : "statusCode" in cause ? cause.statusCode : undefined;
  if (typeof status === "number") return status === 429 || status >= 500;

  // Detect network failures, including those wrapped by fetch:
  if ("code" in cause && typeof cause.code === "string" && transientNetworkCodes.has(cause.code)) return true;
  if (cause instanceof TypeError && cause.message === "fetch failed") return true;
  return "cause" in cause && cause.cause !== cause && isTransientFailure(cause.cause);
};

/** Retry an idempotent read twice with a short exponential backoff when its failure is transient */
export const retryTransient = <A, E extends { readonly retryable: boolean }, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.retry({
  schedule: Schedule.exponential("500 millis").pipe(Schedule.jittered),
  times: 2,
  while: (error) => error.retryable,
}));
