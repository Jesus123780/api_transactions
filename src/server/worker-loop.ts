export interface WorkerLoopOptions {
  /** One pass; returns how many items it handled. */
  tick: () => Promise<number>
  /** When the next pending work is due; null when nothing is pending. */
  nextDueAt: () => Promise<Date | null>
  onError: (error: unknown) => void
  /** Pause between passes while there is work or recent traffic. */
  intervalMs: number
  /** Longest pause without pending work. Equal to intervalMs: fixed polling. */
  maxIdleMs: number
  now?: () => number
}

export interface WorkerLoop {
  /** A request may have created work: the next pass runs within intervalMs. */
  wake: () => void
  stop: () => void
}

/**
 * Polls only when it is worth it, so a serverless database can suspend between payments. Correctness never
 * depends on wake(): pending work is read from the database and bounded by maxIdleMs.
 */
export const startWorkerLoop = (o: WorkerLoopOptions): WorkerLoop => {
  const now = o.now ?? Date.now
  let timer: NodeJS.Timeout | undefined
  let fireAt = Infinity
  let running = false
  let woken = false
  let stopped = false

  const schedule = (delay: number): void => {
    if (stopped) return
    if (timer !== undefined) clearTimeout(timer)
    fireAt = now() + delay
    timer = setTimeout(() => { void run() }, delay)
  }

  const run = async (): Promise<void> => {
    running = true
    woken = false
    let delay = o.intervalMs
    try {
      const handled = await o.tick()
      if (handled === 0 && o.maxIdleMs > o.intervalMs) {
        const due = await o.nextDueAt()
        const wait = due === null ? o.maxIdleMs : due.getTime() - now()
        delay = Math.min(o.maxIdleMs, Math.max(o.intervalMs, wait))
      }
    } catch (error) {
      o.onError(error)
    } finally {
      running = false
      schedule(woken ? o.intervalMs : delay)
    }
  }

  schedule(o.intervalMs)
  return {
    wake: () => {
      if (running) { woken = true; return }
      if (fireAt - now() > o.intervalMs) schedule(o.intervalMs)
    },
    stop: () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}
