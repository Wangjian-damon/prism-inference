#!/usr/bin/env node
import { loadConfig } from './config.mjs'
import { createPrismGateway } from './server.mjs'

const config = loadConfig()
const gateway = createPrismGateway(config)

const info = await gateway.start()
console.log(
  `[prism-inference] Listening on ${info.origin} (asr=${config.asr.backend}, asrConcurrency=${config.asr.maxConcurrency}, auth=${config.apiKeys.length > 0 ? `${config.apiKeys.length} key(s)` : config.devOpenAuth ? 'dev-open' : 'unconfigured'})`,
)

const shutdown = async () => {
  await gateway.stop()
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
