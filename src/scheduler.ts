import type { PluginConfig } from './config.js'
import type { ContestTrackerService } from './contests/service.js'
import type { DailyProblemEngine } from './problems/daily.js'
import type { AcmStateStore } from './state/store.js'
import type {
  ContestFetchResult,
  ContestPlatform,
  DailyProblemRecord,
  GroupAcmSettings,
  PluginLogger,
} from './types.js'
import { runWithConcurrency } from './utils/concurrency.js'
import { formatErrorMessage } from './utils/text.js'
import {
  DAILY_PROBLEM_GRACE_MINUTES,
  getDailyPushCycle,
  getZonedDateParts,
  isSameZonedDay,
  isWithinDailyScheduleWindow,
  type DailyPushCycle,
} from './utils/time.js'

const DAILY_PROBLEM_CONCURRENCY = 3
const CONTEST_GRACE_MINUTES = 15

export interface SchedulerDeliverer {
  sendGroupMessage(groupId: string, text: string, preferredBotSid?: string): Promise<boolean>
  /** Optional singleflight-coordinated daily problem generator shared with interactive commands. */
  getOrGenerateDailyRecord?(
    group: GroupAcmSettings,
    dateKey: string,
    nowMs: number,
  ): Promise<{ record: DailyProblemRecord; isNewlyGenerated: boolean }>
}

export interface SchedulerTickSummary {
  checkedAtMs: number
  dailyContestsSent: number
  preAlertsSent: number
  dailyProblemsSent: number
  errors: string[]
}

/**
 * Minute-level two-phase scheduler driving:
 * Phase 1 (Fast): Shared contest fetch + per-group daily contest reminders & pre-contest countdown alerts
 * Phase 2 (Bounded Concurrency): Daily problem pushes (OJ random search or AI generation) per group
 * Decoupling Phase 1 and Phase 2 prevents slow AI calls from delaying time-critical pre-contest alerts
 * or causing downstream groups to miss their daily trigger window.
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

      // Phase 1: Collect the union of contest platforms needed in this tick and fetch ONCE
      const neededPlatforms = new Set<ContestPlatform>()
      const contestCandidateGroups: GroupAcmSettings[] = []
      const dailyProblemDueGroups: Array<{ group: GroupAcmSettings; cycle: DailyPushCycle }> = []

      for (const group of groups) {
        const cr = group.contestReminder
        const needsDailyContest =
          cr.enabled &&
          cr.lastDailyDate !== zoned.dateKey &&
          isWithinDailyScheduleWindow(zoned.hm, cr.pushTime, CONTEST_GRACE_MINUTES)
        const needsPreAlert = cr.enabled && cr.preAlertMinutes > 0
        if (needsDailyContest || needsPreAlert) {
          contestCandidateGroups.push(group)
          for (const p of cr.platforms) neededPlatforms.add(p)
        }

        const dp = group.dailyProblem
        if (dp.enabled) {
          const cycle = getDailyPushCycle(nowMs, dp.pushTime, cfg.timezone)
          const elapsedMs = nowMs - cycle.startAtMs
          if (
            dp.lastPushedDate !== cycle.dateKey &&
            elapsedMs >= 0 &&
            elapsedMs <= DAILY_PROBLEM_GRACE_MINUTES * 60_000
          ) {
            dailyProblemDueGroups.push({ group, cycle })
          }
        }
      }

      if (contestCandidateGroups.length > 0 && neededPlatforms.size > 0) {
        let sharedContestFetch: ContestFetchResult | null = null
        try {
          sharedContestFetch = await this.contests.fetchContests([...neededPlatforms], { nowMs })
        } catch (err) {
          const msg = `批量拉取比赛日程失败：${formatErrorMessage(err)}`
          summary.errors.push(msg)
          this.logger?.warn(msg)
        }

        if (sharedContestFetch) {
          for (const group of contestCandidateGroups) {
            await this.processContestReminder(
              group,
              zoned.dateKey,
              zoned.hm,
              nowMs,
              nowSec,
              sharedContestFetch,
              summary,
            )
          }
        }
      }

      // Phase 2: Process slower daily-problem pushes with bounded concurrency
      if (dailyProblemDueGroups.length > 0) {
        await runWithConcurrency(dailyProblemDueGroups, DAILY_PROBLEM_CONCURRENCY, async ({ group, cycle }) => {
          await this.processDailyProblem(group, cycle, nowMs, summary)
        })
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
    sharedFetch: ContestFetchResult,
    summary: SchedulerTickSummary,
  ): Promise<void> {
    const cr = group.contestReminder
    if (!cr.enabled) return
    const cfg = this.getConfig()
    const allowedPlatforms = new Set<ContestPlatform>(cr.platforms)
    const groupContests = sharedFetch.contests.filter((c) => allowedPlatforms.has(c.platform))
    const groupWarnings = sharedFetch.warnings.filter((w) => allowedPlatforms.has(w.platform))

    // 1. Daily morning/configured schedule push
    if (
      cr.lastDailyDate !== dateKey &&
      isWithinDailyScheduleWindow(currentHm, cr.pushTime, CONTEST_GRACE_MINUTES)
    ) {
      try {
        const todayContests = groupContests.filter(
          (c) => c.phase === 'running' || isSameZonedDay(c.startTimeSec, nowMs, cfg.timezone),
        )
        if (todayContests.length > 0 || cr.notifyWhenEmpty) {
          const message = this.contests.formatContestMessage(todayContests, {
            warnings: groupWarnings,
            timeZone: cfg.timezone,
            nowMs,
          })
          const sent = await this.deliverer.sendGroupMessage(group.groupId, message, group.botSid)
          if (sent) {
            await this.store.markContestDailySent(group.groupId, dateKey)
            summary.dailyContestsSent += 1
            this.logger?.info(
              `已向群 ${group.groupId} 推送每日比赛提醒（共 ${todayContests.length} 场）`,
            )
          }
        } else {
          // Quiet day: mark sent so we don't re-check every minute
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
        const windowSec = cr.preAlertMinutes * 60
        for (const contest of groupContests) {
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
    cycle: DailyPushCycle,
    nowMs: number,
    summary: SchedulerTickSummary,
  ): Promise<void> {
    const dp = group.dailyProblem
    if (!dp.enabled) return
    if (dp.lastPushedDate === cycle.dateKey) return

    const cfg = this.getConfig()
    const hideTags = dp.hideTags ?? cfg.dailyProblem.hideTags
    try {
      let record: DailyProblemRecord
      let isNewlyGenerated = false

      if (this.deliverer.getOrGenerateDailyRecord) {
        const res = await this.deliverer.getOrGenerateDailyRecord(group, cycle.cycleKey, nowMs)
        record = res.record
        isNewlyGenerated = res.isNewlyGenerated
      } else {
        const existing = this.store.getCurrentDailyProblem(group.groupId, {
          nowMs,
          pushTime: dp.pushTime,
          timeZone: cfg.timezone,
          deferToPendingScheduledPush: false,
        })
        if (existing) {
          record = existing
        } else {
          const history = this.store.getDailyHistory(group.groupId)
          record = await this.dailyEngine.generateForGroup(dp, history, {
            useAiSummary: cfg.dailyProblem.useAiProblemSummary,
            hideTags,
            maxStatementChars: cfg.judge.maxStatementChars,
            timeZone: cfg.timezone,
            nowMs,
            cycle,
          })
          isNewlyGenerated = true
        }
      }

      const message = this.dailyEngine.formatDailyProblemMessage(record, dp, {
        hideTags,
        timeZone: cfg.timezone,
      })
      const sent = await this.deliverer.sendGroupMessage(group.groupId, message, group.botSid)
      if (sent) {
        if (isNewlyGenerated) {
          await this.store.recordDailyProblem(group.groupId, record, { markScheduledPush: true })
        } else {
          await this.store.markDailyScheduledSent(group.groupId, cycle.dateKey, cycle.cycleKey)
        }
        summary.dailyProblemsSent += 1
        this.logger?.info(
          `已向群 ${group.groupId} 推送本周期每日一题（${record.cycleKey ?? record.dateKey}）：${record.problem.problemId} (${record.mode})`,
        )
      }
    } catch (err) {
      const msg = `群 ${group.groupId} 每日一题推送失败：${formatErrorMessage(err)}`
      summary.errors.push(msg)
      this.logger?.warn(msg)
    }
  }
}
