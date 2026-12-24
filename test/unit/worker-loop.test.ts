import { startWorkerLoop, type WorkerLoop } from '../../src/server/worker-loop'

const INTERVAL = 15_000
const IDLE = 3_600_000

describe('worker loop', () => {
  let loop: WorkerLoop | undefined
  beforeEach(() => { jest.useFakeTimers() })
  afterEach(() => { loop?.stop(); jest.useRealTimers() })

  const start = (o: { handled?: number, due?: () => Date | null, maxIdleMs?: number, tick?: () => Promise<number> } = {}): { tick: jest.Mock, nextDueAt: jest.Mock, onError: jest.Mock } => {
    const tick = jest.fn(o.tick ?? (async () => o.handled ?? 0))
    const nextDueAt = jest.fn(async () => o.due?.() ?? null)
    const onError = jest.fn()
    loop = startWorkerLoop({ tick, nextDueAt, onError, intervalMs: INTERVAL, maxIdleMs: o.maxIdleMs ?? IDLE })
    return { tick, nextDueAt, onError }
  }

  it('without pending work it waits the idle limit, not every interval', async () => {
    const { tick } = start()
    await jest.advanceTimersByTimeAsync(INTERVAL)
    expect(tick).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(IDLE - 1)
    expect(tick).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(1)
    expect(tick).toHaveBeenCalledTimes(2)
  })

  it('wakes up on time for the next due task', async () => {
    const due = new Date(Date.now() + INTERVAL + 60_000)
    const { tick } = start({ due: () => due })
    await jest.advanceTimersByTimeAsync(INTERVAL + 60_000)
    expect(tick).toHaveBeenCalledTimes(2)
  })

  it('keeps the interval while it handles work, with overdue work and after an error', async () => {
    const busy = start({ handled: 1 })
    await jest.advanceTimersByTimeAsync(INTERVAL * 3)
    expect(busy.tick).toHaveBeenCalledTimes(3)
    loop?.stop()
    const overdue = start({ due: () => new Date(0) })
    await jest.advanceTimersByTimeAsync(INTERVAL * 3)
    expect(overdue.tick).toHaveBeenCalledTimes(3)
    loop?.stop()
    const broken = start({ tick: async () => { throw new Error('db') } })
    await jest.advanceTimersByTimeAsync(INTERVAL * 3)
    expect(broken.onError).toHaveBeenCalledTimes(3)
  })

  it('a request brings the next pass forward; repeated requests never postpone it', async () => {
    const { tick } = start()
    await jest.advanceTimersByTimeAsync(INTERVAL)
    loop?.wake()
    await jest.advanceTimersByTimeAsync(INTERVAL - 1)
    loop?.wake()
    await jest.advanceTimersByTimeAsync(1)
    expect(tick).toHaveBeenCalledTimes(2)
  })

  it('a request during a pass is not lost and passes never overlap', async () => {
    let finish: () => void = () => {}
    const { tick } = start({ tick: async () => await new Promise<number>(resolve => { finish = () => { resolve(0) } }) })
    await jest.advanceTimersByTimeAsync(INTERVAL)
    loop?.wake()
    await jest.advanceTimersByTimeAsync(INTERVAL * 5)
    expect(tick).toHaveBeenCalledTimes(1)
    finish()
    await jest.advanceTimersByTimeAsync(INTERVAL)
    expect(tick).toHaveBeenCalledTimes(2)
  })

  it('same limits: fixed polling without the extra query', async () => {
    const { tick, nextDueAt } = start({ maxIdleMs: INTERVAL })
    await jest.advanceTimersByTimeAsync(INTERVAL * 4)
    expect(tick).toHaveBeenCalledTimes(4)
    expect(nextDueAt).not.toHaveBeenCalled()
  })
})
