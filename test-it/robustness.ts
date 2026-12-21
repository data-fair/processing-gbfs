import { describe, it } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { run } from '../lib/execute.ts'
import { validateFeed } from '../lib/validate.ts'

const resources = path.join(import.meta.dirname, 'resources', 'v3')
const GBFS_URL = 'https://backend.citiz.fr/public/provider/9/gbfs/v3.0/gbfs.json'
const ROLES = ['system', 'stations', 'vehicles', 'vehicle-types', 'pricing-plans', 'geofencing-zones']

const httpError = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: '' } })
const timeoutError = () => Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' })

/** `failures`: errors thrown one after the other for the urls containing the key, before answering normally. */
const setup = (failures: Record<string, Error[]>, config: any = {}) => {
  const requests: string[] = []
  const logs: { type: string, msg: string }[] = []
  const attempt = (method: string, url: string) => {
    requests.push(`${method} ${url}`)
    const key = Object.keys(failures).find(key => url.includes(key))
    const error = key && failures[key].shift()
    if (error) throw error
  }
  const axios: any = async ({ url, data }: any) => {
    // the upload reads a file of tmpDir, consume it before the directory goes away
    data.resume()
    await new Promise(resolve => data.on('end', resolve))
    attempt('post', url)
    return { data: { name: 'file.json', size: 1 } }
  }
  axios.get = async (url: string) => {
    attempt('get', url)
    if (!url.startsWith('https://')) return { data: { title: url.split('/').pop(), schema: [] } }
    // the fixtures only hold a part of the feeds listed in gbfs.json
    const file = path.join(resources, path.basename(url))
    return { data: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { version: '3.0', data: {} } }
  }
  axios.post = async (url: string) => { attempt('post', url); return { data: { id: 'new', nbErrors: 0 } } }
  axios.patch = async (url: string) => { attempt('patch', url); return { data: {} } }

  const push = (type: string) => async (msg: string) => { logs.push({ type, msg }) }
  const log = Object.fromEntries(['step', 'info', 'debug', 'warning', 'error', 'task', 'progress'].map(type => [type, push(type)]))
  const context: any = {
    processingConfig: {
      url: GBFS_URL,
      validationEnabled: false,
      datasetMode: 'update',
      datasets: ROLES.map(resource => ({ resource, dataset: { id: `ds-${resource}`, title: resource } })),
      ...config
    },
    processingId: 'test',
    tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gbfs-')),
    axios,
    log,
    patchConfig: async () => {}
  }
  return {
    run: async () => { try { await run(context) } finally { fs.rmSync(context.tmpDir, { recursive: true }) } },
    count: (text: string) => requests.filter(request => request.includes(text)).length,
    written: () => ROLES.filter(role => requests.includes(`post api/v1/datasets/ds-${role}/_bulk_lines?drop=true`)),
    messages: (type: string) => logs.filter(log => log.type === type).map(log => log.msg)
  }
}

const DATA_ROLES = ROLES.slice(1)
const times = (count: number, error: () => Error) => Array.from({ length: count }, error)

describe('service failures', () => {
  it('reads gbfs.json once', async () => {
    const test = setup({})
    await test.run()
    assert.equal(test.count('/gbfs.json'), 1)
    assert.deepEqual(test.written(), DATA_ROLES)
  })

  it('tries a feed again after a timeout or a 500', async () => {
    const test = setup({ '/geofencing_zones.json': [timeoutError(), httpError(500)], '/gbfs.json': [httpError(500)] })
    await test.run()
    assert.equal(test.count('/geofencing_zones.json'), 3)
    assert.deepEqual(test.written(), DATA_ROLES)
  })

  it('keeps the datasets that need an unavailable feed and updates the others', async () => {
    const test = setup({ '/system_pricing_plans.json': times(4, () => httpError(500)) })
    await test.run()
    // vehicles and vehicle types take the name of their pricing plan from this feed
    assert.deepEqual(test.written(), ['stations', 'geofencing-zones'])
    assert.ok(test.messages('warning').some(msg => /^pricing plans: previous content kept/.test(msg)))
    assert.deepEqual(test.messages('error'), [])
  })

  it('reports a feed that is wrong as an error, without trying it again', async () => {
    const test = setup({ '/geofencing_zones.json': [httpError(404)] })
    await test.run()
    assert.equal(test.count('/geofencing_zones.json'), 1)
    assert.deepEqual(test.written(), DATA_ROLES.filter(role => role !== 'geofencing-zones'))
    assert.match(test.messages('error')[0], /not found \(HTTP 404\)/)
  })

  it('ends without an error nor a write when the whole service is down', async () => {
    const test = setup({ '/gbfs.json': times(4, timeoutError) })
    await test.run()
    assert.equal(test.count('api/v1/datasets'), 0)
    assert.match(test.messages('warning').at(-1)!, /unavailable/)
  })

  it('fails on a wrong url', async () => {
    await assert.rejects(setup({ '/gbfs.json': [httpError(404)] }).run(), /not found \(HTTP 404\)/)
    const unknownHost = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
    await assert.rejects(setup({ '/gbfs.json': [unknownHost] }).run(), /ENOTFOUND/)
  })

  it('creates nothing when a feed is missing', async () => {
    const test = setup({ '/geofencing_zones.json': times(4, timeoutError) }, { datasetMode: 'create', resources: ROLES })
    await assert.rejects(test.run(), /geofencing_zones/)
    assert.equal(test.count('api/v1/datasets'), 0)
  })
})

describe('data-fair failures', () => {
  it('sends the lines and the attachments again on a 408 or a 500', async () => {
    const test = setup({ 'ds-stations/_bulk_lines': [httpError(500)], 'metadata-attachments': [httpError(408), httpError(500)] })
    await test.run()
    assert.equal(test.count('ds-stations/_bulk_lines'), 2)
    assert.deepEqual(test.messages('error'), [])
    assert.ok(!test.messages('warning').some(msg => /previous version/.test(msg)))
  })

  it('does not fail the run for an attachment', async () => {
    const test = setup({ 'metadata-attachments': times(4, () => httpError(500)) })
    await test.run()
    assert.equal(test.count('metadata-attachments'), 4)
    assert.ok(test.messages('warning').some(msg => /its previous version is kept/.test(msg)))

    const refused = setup({ 'metadata-attachments': [httpError(413)] })
    await refused.run()
    assert.match(refused.messages('error')[0], /its previous version is kept/)
  })

  it('still fails when the lines cannot be written', async () => {
    await assert.rejects(setup({ 'ds-stations/_bulk_lines': times(4, () => httpError(500)) }).run(), /Failed to send the lines/)
    await assert.rejects(setup({ 'ds-stations/_bulk_lines': [httpError(400)] }).run(), /Failed to send the lines/)
  })

  it('never sends a creation twice', async () => {
    const test = setup({ 'api/v1/datasets': [httpError(500)] }, { datasetMode: 'create', resources: ROLES })
    await assert.rejects(test.run(), /status code 500/)
    assert.equal(test.count('post api/v1/datasets'), 1)
  })
})

describe('validation time limit', () => {
  it('gives up on a service that does not answer, and stops its requests', async () => {
    process.env.SSRF_PUBLIC_IPS = '127.0.0.1'
    let requests = 0
    const server = http.createServer(() => { requests++ })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gbfs.json`
      assert.equal(await validateFeed(url, 200), undefined)
      // got waits 1 s before its first retry
      await new Promise(resolve => setTimeout(resolve, 1500))
      assert.equal(requests, 1)
    } finally {
      delete process.env.SSRF_PUBLIC_IPS
      server.closeAllConnections()
      server.close()
    }
  })
})
