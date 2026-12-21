import type { LogFunctions } from '@data-fair/lib-common-types/processings.js'

/** Status of an axios error, whatever its shape (worker: err.response, processing-dev: err.status). */
export const errorStatus = (err: any): number | undefined => err?.status ?? err?.response?.status

/** Delay asked by the server, 0 when it asks for none (the HTTP date form is ignored). */
export const retryAfterMs = (err: any): number => {
  const seconds = Number((err?.response?.headers ?? err?.headers)?.['retry-after'])
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0
}

/** Left out on purpose: ENOTFOUND, certificate errors and ERR_SSRF_BLOCKED come from the configuration. */
const TRANSIENT_CODES = new Set([
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
  'ERR_BAD_RESPONSE', 'ERR_NETWORK', 'ERR_SOCKET_TIMEOUT', 'ETIMEDOUT'
])

/** A failure of the server or of the network, that the same request may not meet a moment later. */
export const isTransient = (err: any): boolean => {
  const status = errorStatus(err)
  if (status !== undefined && status >= 400) return status === 408 || status === 429 || status >= 500
  return TRANSIENT_CODES.has(err?.code)
}

export const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export interface RetryOptions {
  /** what is being sent, for the warning logged before each new attempt */
  label: string
  /** a creation is only sent again on 429: any other failure may hide one that went through */
  creates?: boolean
  retries?: number
  delayMs?: number
}

/**
 * The worker's axios never retries POST and PATCH. Every write of this plugin but the
 * creation of a dataset gives the same result when sent twice: lines carry an `_id`,
 * an attachment replaces the one of the same name, a PATCH sends whole values.
 *
 * `fn` rebuilds the request on each attempt: a form body can only be read once.
 */
export const dfRetry = async <T>(fn: () => Promise<T>, log: LogFunctions, opts: RetryOptions): Promise<T> => {
  const { label, creates = false, retries = 3, delayMs = process.env.NODE_ENV === 'test' ? 1 : 10000 } = opts
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (err: any) {
      const status = errorStatus(err)
      const retryable = creates ? status === 429 : isTransient(err)
      if (!retryable || attempt > retries) throw err
      const delay = retryAfterMs(err) || delayMs * attempt
      await log.warning(`${label}: ${status ? `Data Fair answered ${status}` : err.message}, retrying in ${Math.round(delay / 1000)} s (attempt ${attempt}/${retries})`)
      await wait(delay)
    }
  }
}
