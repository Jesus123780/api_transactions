import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createSequelize } from '../../src/shared/db/sequelize'
import { createMigrator } from '../../src/shared/db/migrator'

/**
 * Starts a throw-away PostgreSQL cluster (local binaries, loopback only, trust auth) unless
 * TEST_DATABASE_URL is provided (CI service container). Never points at a shared database.
 */
const STATE = path.join(tmpdir(), 'api-transactions-test-pg.json')

const pgBin = (): string => {
  const candidates = [process.env.PG_BIN, '/opt/homebrew/opt/postgresql@17/bin', '/opt/homebrew/opt/postgresql@16/bin', '/usr/lib/postgresql/17/bin', '/usr/lib/postgresql/16/bin', '/usr/local/bin', '/opt/homebrew/bin']
  for (const c of candidates) if (c !== undefined && existsSync(path.join(c, 'initdb'))) return c
  const r = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' })
  if (r.status === 0) return r.stdout.trim()
  throw new Error('PostgreSQL binaries not found: set TEST_DATABASE_URL or PG_BIN')
}

const freePort = async (): Promise<number> => await new Promise((resolve, reject) => {
  const srv = createServer()
  srv.listen(0, '127.0.0.1', () => {
    const addr = srv.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    srv.close(() => { resolve(port) })
  })
  srv.on('error', reject)
})

export default async (): Promise<void> => {
  let url = process.env.TEST_DATABASE_URL
  if (url === undefined || url === '') {
    const bin = pgBin()
    const dir = mkdtempSync(path.join(tmpdir(), 'api-tx-pg-'))
    const data = path.join(dir, 'data')
    const port = await freePort()
    execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore' })
    execFileSync(path.join(bin, 'pg_ctl'), ['-D', data, '-l', path.join(dir, 'pg.log'), '-w', '-o', `-p ${port} -k ${dir} -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=200`, 'start'], { stdio: 'ignore' })
    execFileSync(path.join(bin, 'createdb'), ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', 'billing_test'], { stdio: 'ignore' })
    url = `postgres://postgres@127.0.0.1:${port}/billing_test`
    writeFileSync(STATE, JSON.stringify({ bin, data, dir }))
  }
  process.env.TEST_DATABASE_URL = url
  const sequelize = createSequelize({ url, ssl: 'disable', poolMax: 2 })
  await createMigrator(sequelize).up()
  await sequelize.close()
}
