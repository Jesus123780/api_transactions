import { addSeconds } from '../../domain/calendar'
import { deriveAccess } from '../../domain/subscription'
import { type BillingDeps } from '../context'
import { type DueTask, type OutboxEvent } from '../ports/repositories'
import { type PaymentProcessor } from './payments'
import { scheduleLifecycleTasks } from './subscriptions'

export type OutboxHandler = (e: OutboxEvent) => Promise<void>

const MAX_TASK_ATTEMPTS = 20
const backoffSeconds = (attempts: number): number => Math.min(3600, 30 * 2 ** Math.min(attempts, 7))

/**
 * Background work driven by indexed due dates (never a scan of all subscriptions):
 * tasks are written in the same transaction as the state change that requires them and claimed in
 * batches with FOR UPDATE SKIP LOCKED + lease, so several workers can run and crashed ones are recovered.
 */
export class Scheduler {
  private readonly outboxHandlers = new Map<string, OutboxHandler[]>()

  constructor (private readonly d: BillingDeps, private readonly payments: PaymentProcessor) {}

  onOutbox (type: string, handler: OutboxHandler): this {
    this.outboxHandlers.set(type, [...(this.outboxHandlers.get(type) ?? []), handler])
    return this
  }

  async runOnce (batchSize = 200): Promise<{ tasks: number, failed: number, outbox: number }> {
    const now = this.d.clock.now()
    const tasks = await this.d.repo.claimDueTasks(now, batchSize, 120)
    let failed = 0
    for (const task of tasks) {
      try {
        await this.handle(task)
        await this.d.repo.completeTask(task.id)
      } catch (e) {
        failed++
        const attempts = task.attempts + 1
        const retryAt = attempts >= MAX_TASK_ATTEMPTS ? null : addSeconds(this.d.clock.now(), backoffSeconds(attempts))
        this.d.logger.error('task failed', { taskId: task.id, kind: task.kind, attempts, error: e })
        await this.d.repo.failTask(task.id, (e as Error).message.slice(0, 500), retryAt)
        if (retryAt === null) {
          // Abandoned after MAX_TASK_ATTEMPTS: leave a durable trace for operations (inbox events stay unprocessed and can be replayed).
          this.d.logger.error('task abandoned', { taskId: task.id, kind: task.kind, subjectId: task.subjectId })
          await this.d.repo.audit({ actorType: 'SYSTEM', actorId: null, action: 'task.abandoned', subjectType: 'task', subjectId: task.id, data: { kind: task.kind, subjectId: task.subjectId, error: (e as Error).message.slice(0, 200) } }).catch(() => {})
        }
      }
    }
    const outbox = await this.dispatchOutbox(batchSize)
    return { tasks: tasks.length, failed, outbox }
  }

  private async handle (task: DueTask): Promise<void> {
    switch (task.kind) {
      case 'SUBSCRIPTION_STATUS': await this.refreshStatus(task.subjectId); return
      case 'REMINDER': await this.remind(task); return
      case 'PROCESS_EVENT': await this.payments.processInboxEvent(task.subjectId); return
      case 'RECONCILE_ATTEMPT': {
        const next = await this.payments.reconcileAttempt(task.subjectId)
        if (next !== null) await this.d.repo.scheduleTask({ kind: 'RECONCILE_ATTEMPT', subjectId: task.subjectId, runAt: next })
      }
    }
  }

  /** Materializes the derived status (TRIAL_EXPIRED, SUSPENDED, CANCELED…). Access itself never depends on this running on time. */
  async refreshStatus (storeId: string): Promise<void> {
    const now = this.d.clock.now()
    await this.d.uow.run(async tx => {
      const store = await this.d.repo.findStore(storeId, tx, true)
      const sub = await this.d.repo.findSubscriptionByStore(storeId, tx, true)
      if (store === null || sub === null) return
      const [settings, trial] = await Promise.all([this.d.repo.getSettings(tx), this.d.repo.findTrial(storeId, tx)])
      const access = deriveAccess({ now, trial, sub, adminHold: false, zone: settings.timezone })
      if (access.status !== sub.status) {
        const saved = await this.d.repo.saveSubscription({ ...sub, status: access.status }, tx)
        await this.d.repo.bumpEntitlementSeq(storeId, tx)
        await this.d.repo.appendOutbox({ type: 'SUBSCRIPTION_STATUS_CHANGED', aggregateId: storeId, payload: { storeId, from: sub.status, to: access.status, reason: access.reason } }, tx)
        await this.d.repo.audit({ actorType: 'SYSTEM', actorId: null, action: 'subscription.status_changed', subjectType: 'store', subjectId: storeId, data: { from: sub.status, to: access.status, reason: access.reason } }, tx)
        await scheduleLifecycleTasks(this.d, storeId, settings, trial, saved, now, tx)
      }
    })
  }

  private async remind (task: DueTask): Promise<void> {
    const type = task.payload.type as string
    const dueAt = task.payload.dueAt as string
    const [trial, sub] = await Promise.all([this.d.repo.findTrial(task.subjectId), this.d.repo.findSubscriptionByStore(task.subjectId)])
    // Re-check relevance: the owner may have paid or cancelled since the reminder was scheduled.
    const stillRelevant = type === 'TRIAL_ENDING'
      ? trial !== null && trial.endsAt.toISOString() === dueAt && (sub === null || sub.paidSeq === 0)
      : sub !== null && !sub.cancelAtPeriodEnd && sub.coverageEndsAt?.toISOString() === dueAt
    if (!stillRelevant) return
    await this.d.notifier.notify({ type, storeId: task.subjectId, data: { dueAt, days: task.payload.days } })
  }

  private async dispatchOutbox (limit: number): Promise<number> {
    const events = await this.d.repo.claimOutbox(limit, 120)
    for (const e of events) {
      try {
        for (const h of this.outboxHandlers.get(e.type) ?? []) await h(e)
        await this.d.repo.completeOutbox(e.id)
      } catch (err) {
        this.d.logger.error('outbox handler failed', { eventId: e.id, type: e.type, error: err })
        await this.d.repo.failOutbox(e.id, (err as Error).message.slice(0, 500), addSeconds(this.d.clock.now(), backoffSeconds(e.attempts + 1)))
      }
    }
    return events.length
  }
}
