import type { PluginConfig } from './config.js'
import type { ContestTrackerService } from './contests/service.js'
import type { DailyProblemEngine } from './problems/daily.js'
import type { AcmStateStore } from './state/store.js'
import type { GroupAcmSettings, PluginLogger } from './types.js'
import { formatErrorMessage } from './utils/text.js'
import { getZonedDateParts, isWithinDailyScheduleWindow } from './utils/time.js'

export interface SchedulerDeliverer {
  sendGroupMessage(groupId: string, text: string, preferredBotSid?: string): Promise<boolean>
}

export interface SchedulerTickSummary {
  checkedAtMs: number
  dailyContestsSent: number
  preAlertsSent: number
  dailyProblemsSent: number
  errors: string[]
}

/**
 * Minute-level scheduler driving:
 * 1) Daily online contest reminders per group
 * 2) Pre-contest countdown alerts
 * 3) Daily problem pushes (OJ random search or AI generation) per group
 */
export class AcmScheduler {
  private isRunningTick = false

  constructor(
    private readonly getConfig: () => PluginConfig,
    private readonly store: AcmStateStore,
    private readonly contests: ContestTrackerService,
    private readonly dailyEngine: DailyProblemEngine,
    private readonly deliverer: SchedulerDeliverer,
    private readonly logger?: PluginLogger,
  ) {}

  /** Evaluates all group schedules at `nowMs` and dispatches due reminders safely with deduplication. */
  async tick(nowMs = Date.now()): Promise<SchedulerTickSummary> {
    const summary: SchedulerTickSummary = {
      checkedAtMs: nowMs,
      dailyContestsSent: 0,
      preAlertsSent: 0,
      dailyProblemsSent: 0,
      errors: [],
    }
    if (this.isRunningTick) return summary
    this.isRunningTick = true

    try {
      const cfg = this.getConfig()
      if (!cfg.enabled) return summary

      const groups = this.store.listGroups()
      if (groups.length === 0) return summary

      const zoned = getZonedDateParts(nowMs, cfg.timezone)
      const nowSec = Math.floor(nowMs / 1000)

      for (const group of groups) {
        await this.processContestReminder(group, zoned.dateKey, zoned.hm, nowMs, nowSec, summary)
        await this.processDailyProblem(group, zoned.dateKey, zoned.hm, nowMs, summary)
      }
    } finally {
      this.isRunningTick = false
    }

    return summary
  }

  private async processContestReminder(
    group: GroupAcmSettings,
    dateKey: string,
    currentHm: string,
    nowMs: number,
    nowSec: number,
    summary: SchedulerTickSummary,
  ): Promise<void> {
    const cr = group.contestReminder
    if (!cr.enabled) return
    const cfg = this.getConfig()

    // 1. Daily morning/configured schedule push
    if (cr.lastDailyDate !== dateKey && isWithinDailyScheduleWindow(currentHm, cr.pushTime, 10)) {
      try {
        const result = await this.contests.getTodayContests(cr.platforms, { nowMs })
        if (result.contests.length > 0 || cr.notifyWhenEmpty) {
          const message = this.contests.formatContestMessage(result.contests, {
            warnings: result.warnings,
            timeZone: cfg.timezone,
            nowMs,
          })
          const sent = await this.deliverer.sendGroupMessage(group.groupId, message, group.botSid)
          if (sent) {
            await this.store.markContestDailySent(group.groupId, dateKey)
            summary.dailyContestsSent += 1
            this.logger?.info(
              `已向群 ${group.groupId} 推送每日比赛提醒（共 ${result.contests.length} 场）`,
            )
          }
        } else {
          // Quiet day: mark sent so we don't re-fetch every minute
          await this.store.markContestDailySent(group.groupId, dateKey)
        }
      } catch (err) {
        const msg = `群 ${group.groupId} 每日比赛提醒发送失败：${formatErrorMessage(err)}`
        summary.errors.push(msg)
        this.logger?.warn(msg)
      }
    }

    // 2. Pre-contest alert (N minutes before start)
    if (cr.preAlertMinutes > 0) {
      try {
        const fetched = await this.contests.fetchContests(cr.platforms, { nowMs })
        const windowSec = cr.preAlertMinutes * 60
        for (const contest of fetched.contests) {
          const remainingSec = contest.startTimeSec - nowSec
          if (remainingSec <= 0 || remainingSec > windowSec) continue
          const contestKey = `${contest.id}@${contest.startTimeSec}`
          if (cr.alertedContestKeys.includes(contestKey)) continue

          const minsLeft = Math.max(1, Math.round(remainingSec / 60))
          const message = this.contests.formatPreAlertMessage(contest, minsLeft, cfg.timezone)
          const sent = await this.deliverer.sendGroupMessage(group.groupId, message, group.botSid)
          if (sent) {
            await this.store.markContestPreAlertSent(group.groupId, contestKey)
            summary.preAlertsSent += 1
            this.logger?.info(`已向群 ${group.groupId} 发送赛前提醒：${contest.name}`)
          }
        }
      } catch (err) {
        const msg = `群 ${group.groupId} 赛前提醒检查失败：${formatErrorMessage(err)}`
        summary.errors.push(msg)
        this.logger?.warn(msg)
      }
    }
  }

  private async processDailyProblem(
    group: GroupAcmSettings,
    dateKey: string,
    currentHm: string,
    nowMs: number,
    summary: SchedulerTickSummary,
  ): Promise<void> {
    const dp = group.dailyProblem
    if (!dp.enabled) return
    if (dp.lastPushedDate === dateKey) return
    if (!isWithinDailyScheduleWindow(currentHm, dp.pushTime, 10)) return

    const cfg = this.getConfig()
    try {
      // Reuse today's already-pinned daily problem if someone queried it earlier today
      let record = this.store.getDailyProblemByDate(group.groupId, dateKey)
      let isNewlyGenerated = false
      if (!record) {
        const history = this.store.getDailyHistory(group.groupId)
        record = await this.dailyEngine.generateForGroup(dp, history, {
          useAiSummary: cfg.dailyProblem.useAiProblemSummary,
          maxStatementChars: cfg.judge.maxStatementChars,
          timeZone: cfg.timezone,
          nowMs,
        })
        isNewlyGenerated = true
      }
      const message = this.dailyEngine.formatDailyProblemMessage(record, dp)
      const sent = await this.deliverer.sendGroupMessage(group.groupId, message, group.botSid)
      if (sent) {
        if (isNewlyGenerated) {
          await this.store.recordDailyProblem(group.groupId, record, { markScheduledPush: true })
        } else {
          await this.store.markDailyScheduledSent(group.groupId, dateKey)
        }
        summary.dailyProblemsSent += 1
        this.logger?.info(
          `已向群 ${group.groupId} 推送今日每日一题：${record.problem.problemId} (${record.mode})`,
        )
      }
    } catch (err) {
      const msg = `群 ${group.groupId} 每日一题推送失败：${formatErrorMessage(err)}`
      summary.errors.push(msg)
      this.logger?.warn(msg)
    }
  }
}
