/**
 * GBFS validation with gbfs-validator, the reference validator of the GBFS community
 * (https://github.com/MobilityData/gbfs-validator), the one behind
 * https://gbfs-validator.mobilitydata.org.
 *
 * Where the GTFS plugin posts its archive to a transport-validator daemon, this one
 * runs in the processing: nothing is sent to a third party. The price is that the
 * validator refetches the service's files with its own HTTP client, so a validated
 * run downloads the feeds twice.
 */
import GBFS, { type GbfsFileResult, type GbfsSchemaError, type GbfsValidationResult } from 'gbfs-validator'
import { SsrfHttpAgent, SsrfHttpsAgent, getSsrfRules } from '@data-fair/lib-node/ssrf.js'
import type { LogFunctions } from '@data-fair/lib-common-types/processings.js'

export type { GbfsFileResult, GbfsValidationResult }

export interface FileSummary {
  file: string
  required: boolean
  exists: boolean
  errorsCount: number
}

export interface ValidationSummary {
  /** version of gbfs-validator itself, worth logging: the rules move with it */
  validatorVersion?: string
  /** version announced by the service, and the one the validation ran against */
  detectedVersion?: string
  validatedVersion?: string
  /** true when the validator has no schema for the announced version */
  versionUnimplemented: boolean
  errorsCount: number
  files: FileSummary[]
  /**
   * Files the standard makes mandatory that are missing or invalid. A feed with only
   * optional files in error stays exploitable, so only these block an import.
   */
  blockingFiles: string[]
}

const VALIDATION_TIMEOUT = 120000

/**
 * Run the validator against a discovery URL, undefined when it takes longer than `timeout`:
 * its requests have no timeout of their own and once blocked a run for 14 minutes.
 */
export const validateFeed = async (url: string, timeout = VALIDATION_TIMEOUT): Promise<GbfsValidationResult | undefined> => {
  const validator = new GBFS(url, { version: null })
  // the validator fetches the discovery URL and the feed URLs it declares with its own got client:
  // give it the public agents of lib-node, they refuse non public addresses (SSRF protection)
  // (built from ssrf.js: http-agents.js needs the prom-client peer dependency)
  const rules = getSsrfRules()
  const agent = { http: new SsrfHttpAgent({}, rules), https: new SsrfHttpsAgent({}, rules) }
  validator.gotOptions.agent = agent
  let expired = false
  // 0 means no retry: requests cut below must not start again behind the import
  validator.gotOptions.retry = { calculateDelay: ({ computedValue }) => expired ? 0 : computedValue }

  let timer: NodeJS.Timeout | undefined
  const expiration = new Promise<undefined>(resolve => {
    timer = setTimeout(() => {
      expired = true
      resolve(undefined)
      agent.http.destroy()
      agent.https.destroy()
    }, timeout)
  })
  try {
    return await Promise.race([validator.validation(), expiration])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Flatten the validator's result: one entry per file with its exhaustive error count,
 * and the list of mandatory files that came out missing or invalid.
 *
 * A file published per language carries its errors under `languages` rather than
 * `errors`; `errorsCount` is already the total across languages either way.
 */
export const summarize = (result: GbfsValidationResult): ValidationSummary => {
  const files: FileSummary[] = (result.files ?? []).map(file => ({
    file: file.file ?? '?',
    required: !!file.required,
    exists: !!file.exists,
    errorsCount: file.errorsCount ?? 0
  }))
  return {
    validatorVersion: result.summary?.validatorVersion,
    detectedVersion: result.summary?.version?.detected,
    validatedVersion: result.summary?.version?.validated,
    versionUnimplemented: !!result.summary?.versionUnimplemented,
    errorsCount: result.summary?.errorsCount ?? files.reduce((total, file) => total + file.errorsCount, 0),
    files,
    blockingFiles: files.filter(file => file.required && (!file.exists || file.errorsCount > 0)).map(file => file.file)
  }
}

/** The Ajv errors of a file, whichever shape the validator used for it. */
const errorsOf = (file: GbfsFileResult): { error: GbfsSchemaError, lang?: string }[] => {
  if (file.errors?.length) return file.errors.map(error => ({ error }))
  return (file.languages ?? []).flatMap(language => (language.errors ?? []).map(error => ({ error, lang: language.lang })))
}

/**
 * Write the validation result to the run's log: one line per file in error with its
 * exhaustive count, then the first anomalies of each in detail. `maxIssues` caps the
 * detail only, so the counts stay true whatever the limit.
 */
export const logValidation = async (
  result: GbfsValidationResult,
  summary: ValidationSummary,
  maxIssues: number,
  log: LogFunctions
) => {
  const validator = summary.validatorVersion ? ` (gbfs-validator ${summary.validatorVersion})` : ''

  if (summary.versionUnimplemented) {
    await log.warning(`The validator does not know the version announced by this service${validator}: validation skipped`)
    return
  }

  if (summary.detectedVersion && summary.detectedVersion !== summary.validatedVersion) {
    await log.info(`Detected version ${summary.detectedVersion}, validated against ${summary.validatedVersion}${validator}`)
  } else {
    await log.info(`GBFS version ${summary.detectedVersion ?? '?'}${validator}`)
  }

  const missing = summary.files.filter(file => !file.exists)
  if (missing.length) {
    await log.info(`Missing files: ${missing.map(file => `${file.file}${file.required ? ' (mandatory)' : ''}`).join(', ')}`)
  }

  if (!summary.errorsCount) {
    await log.info('No issue found')
    return
  }
  await log.info(`${summary.errorsCount} issue(s) found in ${summary.files.filter(file => file.errorsCount).length} file(s)`)

  // mandatory files first, then the noisiest: what a publisher has to fix comes on top
  const inError = (result.files ?? [])
    .filter(file => (file.errorsCount ?? 0) > 0)
    .sort((a, b) => (Number(!!b.required) - Number(!!a.required)) || ((b.errorsCount ?? 0) - (a.errorsCount ?? 0)))

  for (const file of inError) {
    const label = `${file.file ?? '?'}${file.required ? ' (mandatory)' : ''}`
    await log.info(`${label}: ${file.errorsCount} issue(s)`)
    const errors = errorsOf(file)
    for (const { error, lang } of errors.slice(0, maxIssues)) {
      const where = [lang && `[${lang}]`, error.instancePath || undefined].filter(Boolean).join(' ')
      await log.debug(`${file.file ?? '?'}${where ? ` ${where}` : ''}: ${error.message ?? 'issue'}`)
    }
    if (errors.length > maxIssues) {
      await log.debug(`${file.file ?? '?'}: ${errors.length - maxIssues} more issue(s) not detailed`)
    }
  }
}
