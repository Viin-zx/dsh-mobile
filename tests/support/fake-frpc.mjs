// Stand-in for frpc: records each start with its generated config, exposes the
// loopback status API on the configured admin port, and can fail once on demand.
import { createServer } from 'node:http'
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs'

const metaPath = process.argv[2]
const configIndex = process.argv.indexOf('-c')
const configPath = configIndex === -1 ? undefined : process.argv[configIndex + 1]
if (metaPath === undefined || configPath === undefined) {
  console.error('usage: fake-frpc <meta.json> -c <frpc.toml>')
  process.exit(2)
}

const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
const config = readFileSync(configPath, 'utf8')
appendFileSync(meta.log, `${JSON.stringify({ event: 'start', config })}\n`)

if (typeof meta.crashFile === 'string' && existsSync(meta.crashFile)) {
  rmSync(meta.crashFile)
  appendFileSync(meta.log, `${JSON.stringify({ event: 'crash' })}\n`)
  process.exit(1)
}

const webServer = config.split('[webServer]')[1] ?? ''
const adminPort = Number(/port = (\d+)/u.exec(webServer)?.[1])
if (!Number.isSafeInteger(adminPort) || adminPort < 1) {
  console.error('fake-frpc: no webServer.port in config')
  process.exit(3)
}

const status = typeof meta.status === 'string' ? meta.status : 'running'
const reloadStatus = Number.isSafeInteger(meta.reloadStatus) ? meta.reloadStatus : 200
// Tests rewrite status in the meta file to exercise status transitions. Each
// read is recorded so a test can wait for a poll instead of sleeping.
const statusLog = `${meta.log}.status`
function currentStatus() {
  let current = status
  try {
    const fresh = JSON.parse(readFileSync(metaPath, 'utf8'))
    if (typeof fresh.status === 'string') current = fresh.status
  } catch {
    // Fall back to the startup status while the test rewrites the file.
  }
  try {
    appendFileSync(statusLog, `${current}\n`)
  } catch {
    // A failed log write must not change the served status.
  }
  return current
}
const server = createServer((request, response) => {
  if (request.url === '/api/status') {
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ https: [{ name: 'desktop', status: currentStatus() }] }))
    return
  }
  if (request.url === '/api/reload') {
    appendFileSync(meta.log, `${JSON.stringify({ event: 'reload' })}\n`)
    response.statusCode = reloadStatus
    response.end()
    return
  }
  response.statusCode = 404
  response.end()
})
server.listen(adminPort, '127.0.0.1')

function shutdown() {
  server.close(() => { process.exit(0) })
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
