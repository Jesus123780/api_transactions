import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const STATE = path.join(tmpdir(), 'api-transactions-test-pg.json')

export default async (): Promise<void> => {
  if (!existsSync(STATE)) return
  const { bin, data, dir } = JSON.parse(readFileSync(STATE, 'utf8')) as { bin: string, data: string, dir: string }
  try { execFileSync(path.join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', 'stop'], { stdio: 'ignore' }) } catch { /* already stopped */ }
  rmSync(dir, { recursive: true, force: true })
  rmSync(STATE, { force: true })
}
