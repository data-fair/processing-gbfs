import type { AxiosInstance } from 'axios'
import type { LogFunctions } from '@data-fair/lib-common-types/processings.js'
import { errorStatus, isTransient, retryAfterMs, wait } from '../retry.ts'
import { discoverFeeds, readDocument, type GbfsDocument } from './normalize.ts'

const REQUEST_TIMEOUT = 60000
const RETRIES = 3
/** Citiz holds a second request of the same URL for about 5 s: retrying sooner only waits longer. */
const RETRY_DELAY = process.env.NODE_ENV === 'test' ? 1 : 6000

export interface GbfsService {
  /** version announced by gbfs.json */
  version: string
  /** feed name (3.0 naming) to URL */
  feedUrls: Record<string, string>
  /** gbfs.json itself, kept to be attached untouched */
  discovery: any
}

export interface ReadOptions {
  /** timestamp after which no request is sent, so that a run never lasts as long as an outage */
  deadline: number
  /** called before each request, throws when the run is interrupted */
  checkStopped?: () => void
}

/** A feed that could not be read. */
export class FeedError extends Error {
  /** false when the feed itself is wrong (404, not JSON): the next run would fail the same way */
  transient: boolean
  retryAfter: number

  constructor (message: string, transient: boolean, retryAfter = 0) {
    super(message)
    this.name = 'FeedError'
    this.transient = transient
    this.retryAfter = retryAfter
  }
}

const fetchDocument = async (url: string, axios: AxiosInstance, source: string, deadline: number): Promise<GbfsDocument> => {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new FeedError(`The ${source} feed was not read: the service took too long to answer (${url})`, true)

  // the worker's axios stops at the first 302 and retries on its own, never on a timeout
  const options = { maxRedirects: 4, timeout: Math.min(REQUEST_TIMEOUT, remaining), responseType: 'json' as const, 'axios-retry': { retries: 0 } }
  let data: any
  try {
    data = (await axios.get(url, options)).data
  } catch (err: any) {
    const httpStatus = errorStatus(err)
    if (httpStatus === 404) throw new FeedError(`The ${source} feed was not found (HTTP 404): ${url}`, false)
    const status = httpStatus ? ` (HTTP ${httpStatus})` : ''
    throw new FeedError(`Failed to fetch the ${source} feed${status}: ${err.message} (${url})`, isTransient(err), retryAfterMs(err))
  }
  // a server answering with the wrong content-type leaves axios with a raw string
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data)
    } catch {
      throw new FeedError(`The ${source} feed is not valid JSON: ${url}`, false)
    }
  }
  try {
    return readDocument(data, source)
  } catch (err: any) {
    throw new FeedError(err.message, false)
  }
}

/**
 * Read several feeds, those that failed being tried again once all the others have been
 * read: a feed that hangs must not use up the time of the ones that answer.
 */
const readFeeds = async (
  urls: Record<string, string>,
  axios: AxiosInstance,
  log: LogFunctions,
  { deadline, checkStopped }: ReadOptions
): Promise<{ documents: Record<string, GbfsDocument>, failures: Map<string, FeedError> }> => {
  const documents: Record<string, GbfsDocument> = {}
  const failures = new Map<string, FeedError>()
  let pending = Object.keys(urls)
  for (let attempt = 1; ; attempt++) {
    for (const name of pending) {
      checkStopped?.()
      try {
        documents[name] = await fetchDocument(urls[name], axios, name, deadline)
        failures.delete(name)
        await log.debug(`Feed ${name} loaded (generated at ${documents[name].lastUpdated ?? 'unknown date'})`)
      } catch (err: any) {
        if (!(err instanceof FeedError)) throw err
        failures.set(name, err)
      }
    }
    pending = pending.filter(name => failures.get(name)?.transient)
    const delay = Math.max(RETRY_DELAY * attempt, ...pending.map(name => failures.get(name)!.retryAfter))
    if (!pending.length || attempt > RETRIES || Date.now() + delay >= deadline) return { documents, failures }
    for (const name of pending) await log.warning(`${failures.get(name)!.message}, retrying in ${Math.round(delay / 1000)} s (attempt ${attempt}/${RETRIES})`)
    await wait(delay)
  }
}

/**
 * Read gbfs.json and resolve the URL of every feed the service publishes.
 */
export const discover = async (
  url: string,
  language: string | undefined,
  axios: AxiosInstance,
  log: LogFunctions,
  options: ReadOptions
): Promise<GbfsService> => {
  await log.step('GBFS service discovery')
  await log.info(`Discovery file: ${url}`)

  const { documents, failures } = await readFeeds({ 'gbfs.json': url }, axios, log, options)
  const failure = failures.get('gbfs.json')
  if (failure) throw failure
  const { version, raw } = documents['gbfs.json']
  const feedUrls = discoverFeeds(raw, language)

  const names = Object.keys(feedUrls).sort()
  if (!names.length) throw new Error('The gbfs.json file declares no usable feed')
  await log.info(`GBFS version ${version}, ${names.length} published feed(s): ${names.join(', ')}`)
  if (Number(version.split('.')[0]) > 3) {
    await log.warning(`Version ${version} is newer than the ones this processing knows (2.x and 3.0): the data may be incomplete`)
  }

  return { version, feedUrls, discovery: raw }
}

/**
 * Fetch the requested feeds, skipping those the service does not publish.
 * A feed that is declared but fails to load comes back in `failures`: the caller must not
 * produce a dataset with a missing half, it would look like the service is empty.
 */
export const loadFeeds = async (
  service: GbfsService,
  names: string[],
  axios: AxiosInstance,
  log: LogFunctions,
  options: ReadOptions
) => {
  // gbfs.json lists itself among the feeds, and discover has just read it
  const published = names.filter(name => name !== 'gbfs' && service.feedUrls[name])
  return await readFeeds(Object.fromEntries(published.map(name => [name, service.feedUrls[name]])), axios, log, options)
}
