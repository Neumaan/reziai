import { createConfiguredApiServer } from './runtime-server.ts'

async function start() {
  const { app } = await createConfiguredApiServer(process.env)
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void app.close().catch(() => { process.exitCode = 1 })
    })
  }
}

void start().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'API startup failed')
  process.exitCode = 1
})
