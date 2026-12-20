import type {
  MedalKind,
  PenaltyCalculationMode,
  ScoreboardQueryResult,
  ScoreboardTheme,
  XcpcioBoardSnapshot,
  XcpcioProblemStatus,
  XcpcioTeamStanding,
} from '../types.js'
import { formatShortDateTime } from '../utils/time.js'
import { orderTeamHiddenProblemsCcpc, sanitizeCssColor } from './xcpcio.js'

export interface RenderScoreboardHtmlOptions {
  theme?: ScoreboardTheme
  timeZone?: string
  generatedAtMs?: number
}

export interface RenderedScoreboardHtml {
  html: string
  suggestedWidth: number
}

/**
 * Compact portrait-friendly width optimized for QQ mobile & desktop viewing:
 * keeps typography large and crisp even in QQ's 720px compressed preview while
 * exporting at 2.5x–3x Retina DPI (~2100px+ wide) for sharp full-size inspection.
 */
const CANVAS_WIDTH = 840

const MEDAL_LABEL: Record<MedalKind, { icon: string; name: string }> = {
  gold: { icon: '🥇', name: '金' },
  silver: { icon: '🥈', name: '银' },
  bronze: { icon: '🥉', name: '铜' },
}

export function escapeHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatDurationHm(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec))
  const hours = Math.floor(safe / 3600)
  const minutes = Math.floor((safe % 3600) / 60)
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}

function formatPenaltyDisplay(
  team: XcpcioTeamStanding,
  mode: PenaltyCalculationMode,
): string {
  if (mode === 'in_seconds') {
    const safe = Math.max(0, Math.floor(team.penaltySec))
    const hh = Math.floor(safe / 3600)
    const mm = Math.floor((safe % 3600) / 60)
    const ss = safe % 60
    return `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
  }
  return `${team.penaltyMin} 分`
}

function describePenaltyRule(snapshot: XcpcioBoardSnapshot): string {
  const wrongMin = Math.round(snapshot.penaltyPerWrongSec / 60)
  if (snapshot.penaltyMode === 'accumulate_in_seconds_and_finally_to_the_minute') {
    return `${wrongMin}分/次 · 秒级累加取整`
  }
  if (snapshot.penaltyMode === 'in_seconds') {
    return `${wrongMin}分/次 · 精确到秒`
  }
  return `${wrongMin}分/次 · 逐题取整`
}

function renderStatusBadge(snapshot: XcpcioBoardSnapshot): string {
  if (snapshot.contest.status === 'running') {
    if (snapshot.isFrozen) {
      return '<span class="pill pill-frozen">❄ 封榜进行中</span>'
    }
    return '<span class="pill pill-live"><span class="live-dot"></span>实时进行中</span>'
  }
  if (snapshot.contest.status === 'upcoming') {
    return '<span class="pill pill-upcoming">⏳ 未开始</span>'
  }
  if (snapshot.isFrozen) {
    return '<span class="pill pill-frozen">❄ 已结束 · 待滚榜</span>'
  }
  return '<span class="pill pill-finished">🏁 已结束</span>'
}

function renderRulesetBadge(result: ScoreboardQueryResult): string {
  const { snapshot, view } = result
  if (view.ccpcNewActive) {
    return '<span class="pill pill-ccpc-new">CCPC 新赛制 · 动态揭榜</span>'
  }
  if (view.isFrozenClassicFallback) {
    return '<span class="pill pill-ccpc-frozen">CCPC 新赛制 · 封榜全显</span>'
  }
  if (view.effectiveRuleset === 'ccpc-new' || snapshot.contestSeries === 'ccpc') {
    return snapshot.contest.status === 'finished'
      ? '<span class="pill pill-ccpc">CCPC 赛制 · 终榜</span>'
      : '<span class="pill pill-ccpc">CCPC 赛制</span>'
  }
  return '<span class="pill pill-icpc">ICPC 赛制</span>'
}

function renderSeriesBadge(snapshot: XcpcioBoardSnapshot): string {
  if (snapshot.contestSeries === 'ccpc') {
    return '<span class="series-tag series-ccpc">CCPC</span>'
  }
  if (snapshot.contestSeries === 'icpc') {
    return '<span class="series-tag series-icpc">ICPC</span>'
  }
  return '<span class="series-tag series-other">XCPCIO</span>'
}

function renderProgressBar(snapshot: XcpcioBoardSnapshot): string {
  const { startTimeSec, endTimeSec, status } = snapshot.contest
  if (startTimeSec <= 0 || endTimeSec <= startTimeSec) return ''
  const durationSec = endTimeSec - startTimeSec
  const nowSec = Math.floor(snapshot.fetchedAtMs / 1000)
  const elapsedSec =
    status === 'upcoming'
      ? 0
      : status === 'finished'
        ? durationSec
        : Math.max(0, Math.min(durationSec, nowSec - startTimeSec))
  const progressPct = Math.min(100, Math.max(0, (elapsedSec / durationSec) * 100))
  const freezePct =
    snapshot.frozenTimeSec > 0
      ? Math.min(100, Math.max(0, (snapshot.frozenTimeSec / durationSec) * 100))
      : 0

  return `
    <div class="progress-wrap">
      <div class="progress-meta">
        <span>赛程进度 ${escapeHtml(formatDurationHm(elapsedSec))} / ${escapeHtml(formatDurationHm(durationSec))}</span>
        <span>${freezePct > 0 ? `封榜时段：最后 ${Math.round(snapshot.frozenTimeSec / 60)} 分钟` : '无封榜时段'}</span>
      </div>
      <div class="progress-track">
        ${freezePct > 0 ? `<div class="progress-freeze-zone" style="width:${freezePct.toFixed(1)}%"></div>` : ''}
        <div class="progress-fill ${snapshot.isFrozen ? 'is-frozen' : ''}" style="width:${progressPct.toFixed(1)}%"></div>
      </div>
    </div>
  `
}

function renderProblemOverviewBar(result: ScoreboardQueryResult): string {
  const { snapshot, view } = result
  if (snapshot.problems.length === 0) return ''

  const isCcpcNew = view.ccpcNewActive
  const revealedSet = new Set(view.revealedIndices)
  const denom = Math.max(1, snapshot.totalTeams)
  const order = isCcpcNew ? view.topBarOrder : snapshot.problems.map((_, i) => i)

  const chips = order
    .map((pIdx) => {
      const p = snapshot.problems[pIdx]
      const isMasked = p.label === '?' || p.label === ''
      const isRevealed = isCcpcNew ? revealedSet.has(pIdx) : !isMasked
      const safeBg = isRevealed ? sanitizeCssColor(p.balloonBg) : undefined
      const safeFg = isRevealed ? sanitizeCssColor(p.balloonFg) : undefined
      const ratioPct = Math.min(100, Math.round((p.solvedTeams / denom) * 100))
      const revealPct = Math.min(100, Math.round((p.solvedTeams / Math.max(1, view.revealThreshold)) * 100))

      if (isRevealed) {
        const badgeStyle = safeBg
          ? `background:${safeBg};color:${safeFg ?? '#0f172a'};`
          : ''
        return `
          <div class="ov-chip ov-revealed">
            <div class="ov-head">
              <span class="ov-label" style="${badgeStyle}">${escapeHtml(p.label)}</span>
              <span class="ov-stat">${p.solvedTeams}/${p.totalSubmissions}</span>
            </div>
            <div class="ov-bar"><span style="width:${ratioPct}%"></span></div>
          </div>
        `
      }

      return `
        <div class="ov-chip ov-hidden">
          <div class="ov-head">
            <span class="ov-label ov-label-hidden">?</span>
            <span class="ov-stat">${p.solvedTeams}/${p.totalSubmissions}</span>
          </div>
          <div class="ov-bar ov-bar-hidden"><span style="width:${revealPct}%"></span></div>
        </div>
      `
    })
    .join('')

  const titleText = isCcpcNew
    ? '📊 CCPC 新赛制 · 顶部题号动态栏'
    : '📊 各题过题概览（过题队数 / 有效提交数）'
  const hintText = isCcpcNew
    ? `按实时过题数降序 · 达 ${view.revealThreshold} 队 AC 揭示题号与气球色（已揭示 ${view.revealedIndices.length}/${snapshot.problems.length}）`
    : `共 ${snapshot.problems.length} 题`

  return `
    <div class="overview-bar ${isCcpcNew ? 'overview-ccpc' : ''}">
      <div class="overview-title">
        <span>${titleText}</span>
        <span class="overview-hint">${escapeHtml(hintText)}</span>
      </div>
      <div class="overview-grid">${chips}</div>
    </div>
  `
}

function renderTile(
  cell: XcpcioProblemStatus | undefined,
  options: {
    displayLabel: string
    balloonBg?: string
    balloonFg?: string
    isHidden?: boolean
  },
): string {
  const safeBg = !options.isHidden ? sanitizeCssColor(options.balloonBg) : undefined
  const safeFg = !options.isHidden ? sanitizeCssColor(options.balloonFg) : undefined
  const badgeStyle = safeBg ? `background:${safeBg};color:${safeFg ?? '#0f172a'};` : ''
  const labelBadge = `<span class="pt-badge ${options.isHidden ? 'pt-badge-hidden' : ''}" style="${badgeStyle}">${escapeHtml(options.displayLabel)}</span>`

  if (!cell || (!cell.solved && cell.pendingAttempts === 0 && cell.wrongAttempts === 0)) {
    return `
      <div class="ptile pt-empty${options.isHidden ? ' pt-hidden' : ''}">
        ${labelBadge}
        <div class="pt-body"><span class="pt-dash">—</span></div>
      </div>
    `
  }

  if (cell.solved) {
    const triesText = cell.wrongAttempts > 0 ? `+${cell.wrongAttempts}` : '+'
    const fbClass = cell.isFirstBlood ? 'pt-fb' : 'pt-ac'
    const fbStar = cell.isFirstBlood ? '<span class="fb-star">★</span>' : ''
    const timeText = cell.solvedTimeMin !== null ? `${cell.solvedTimeMin}` : ''
    return `
      <div class="ptile ${fbClass}${options.isHidden ? ' pt-hidden' : ''}">
        ${labelBadge}
        <div class="pt-body">
          <div class="pt-main">${escapeHtml(triesText)}${fbStar}</div>
          <div class="pt-sub">${escapeHtml(timeText)}m</div>
        </div>
      </div>
    `
  }

  if (cell.pendingAttempts > 0) {
    const label =
      cell.wrongAttempts > 0
        ? `-${cell.wrongAttempts}?${cell.pendingAttempts}`
        : `?${cell.pendingAttempts}`
    return `
      <div class="ptile pt-pending${options.isHidden ? ' pt-hidden' : ''}">
        ${labelBadge}
        <div class="pt-body">
          <div class="pt-main">${escapeHtml(label)}</div>
          <div class="pt-sub">待测</div>
        </div>
      </div>
    `
  }

  return `
    <div class="ptile pt-wa${options.isHidden ? ' pt-hidden' : ''}">
      ${labelBadge}
      <div class="pt-body">
        <div class="pt-main">-${escapeHtml(cell.wrongAttempts)}</div>
      </div>
    </div>
  `
}

function renderTeamCard(
  team: XcpcioTeamStanding,
  result: ScoreboardQueryResult,
): string {
  const { snapshot, view } = result
  const medalInfo = team.medal ? MEDAL_LABEL[team.medal] : null
  const medalClass = team.medal ? `tc-medal-${team.medal}` : ''

  const primaryRank =
    team.officialRank !== null
      ? `<span class="rank-num">#${team.officialRank}</span>`
      : '<span class="rank-star">★</span>'

  const rankBadges: string[] = []
  if (medalInfo) {
    rankBadges.push(`<span class="mini-badge badge-${team.medal}">${medalInfo.icon}${medalInfo.name}</span>`)
  }
  if (!team.isOfficial) {
    rankBadges.push('<span class="mini-badge badge-star">打星</span>')
    rankBadges.push(`<span class="mini-badge badge-neutral">总#${team.rank}</span>`)
  } else if (team.officialRank !== null && team.rank !== team.officialRank) {
    rankBadges.push(`<span class="mini-badge badge-neutral">总#${team.rank}</span>`)
  }
  if (team.schoolRank !== null) {
    rankBadges.push(`<span class="mini-badge badge-school">校#${team.schoolRank}</span>`)
  }

  const teamFlags = team.isGirl ? '<span class="team-flag flag-girl">女队</span>' : ''
  const orgHtml = team.organization
    ? `<span class="team-org">${escapeHtml(team.organization)}</span>`
    : ''
  const membersHtml =
    team.members.length > 0
      ? `<span class="team-members">${escapeHtml(team.members.join(' · '))}</span>`
      : ''
  const metaSubRow =
    orgHtml || membersHtml
      ? `<div class="team-subline">${orgHtml}${orgHtml && membersHtml ? '<span class="sub-sep">·</span>' : ''}${membersHtml}</div>`
      : ''

  const pendingPill =
    team.pendingCount > 0 ? `<span class="pen-pending">?${team.pendingCount} 待测</span>` : ''

  let problemsHtml = ''
  if (snapshot.problems.length > 0) {
    if (!view.ccpcNewActive) {
      const tiles = snapshot.problems
        .map((p, idx) => {
          const isMasked = p.label === '?' || p.label === ''
          return renderTile(team.problems[idx], {
            displayLabel: isMasked ? '?' : p.label,
            balloonBg: isMasked ? undefined : p.balloonBg,
            balloonFg: isMasked ? undefined : p.balloonFg,
            isHidden: isMasked,
          })
        })
        .join('')
      problemsHtml = `<div class="pt-grid">${tiles}</div>`
    } else {
      // CCPC new format:
      // 1) Revealed problems in ascending label order
      const revealedTiles = view.revealedIndices
        .map((pIdx) => {
          const p = snapshot.problems[pIdx]
          return renderTile(team.problems[pIdx], {
            displayLabel: p.label,
            balloonBg: p.balloonBg,
            balloonFg: p.balloonFg,
            isHidden: false,
          })
        })
        .join('')

      // 2) Unrevealed problems in strict per-team Rule 3 order (AC time ASC -> last submit ASC -> untouched)
      const orderedHidden = orderTeamHiddenProblemsCcpc(team, view.unrevealedIndices)
      const activeHidden = orderedHidden.filter(
        (item) =>
          item.status.solved ||
          item.status.pendingAttempts > 0 ||
          item.status.wrongAttempts > 0,
      )
      const untouchedHiddenCount = orderedHidden.length - activeHidden.length
      const hiddenTiles = activeHidden
        .map((item) =>
          renderTile(item.status, {
            displayLabel: '?',
            isHidden: true,
          }),
        )
        .join('')

      const revealedGridClass = view.revealedIndices.length === 8 ? 'pt-grid pt-cols-8' : 'pt-grid'
      const revealedSection =
        view.revealedIndices.length > 0
          ? `<div class="ccpc-sec">
              <div class="ccpc-sec-label">已揭示题</div>
              <div class="${revealedGridClass}">${revealedTiles}</div>
            </div>`
          : ''

      const hiddenGridClass = activeHidden.length === 8 ? 'pt-grid pt-cols-8' : 'pt-grid'
      const hiddenSection =
        view.unrevealedIndices.length > 0
          ? `<div class="ccpc-sec ccpc-sec-hidden">
              <div class="ccpc-sec-label ccpc-sec-label-hidden">
                <span>未揭示题（按 AC 时刻 → 最近提交序）</span>
                ${untouchedHiddenCount > 0 ? `<span class="untouched-note">${activeHidden.length > 0 ? `其余 ${untouchedHiddenCount} 题未提交` : `${untouchedHiddenCount} 题均未提交`}</span>` : ''}
              </div>
              ${activeHidden.length > 0 ? `<div class="${hiddenGridClass}">${hiddenTiles}</div>` : ''}
            </div>`
          : ''

      problemsHtml = `<div class="ccpc-team-sections">${revealedSection}${hiddenSection}</div>`
    }
  }

  return `
    <article class="team-card ${medalClass}${!team.isOfficial ? ' tc-unofficial' : ''}">
      <div class="tc-top">
        <div class="tc-rank">
          <div class="rank-top">${primaryRank}</div>
          ${rankBadges.length > 0 ? `<div class="rank-badges">${rankBadges.join('')}</div>` : ''}
        </div>
        <div class="tc-info">
          <div class="team-name-row">
            <span class="team-name">${escapeHtml(team.name)}</span>
            ${teamFlags}
          </div>
          ${metaSubRow}
        </div>
        <div class="tc-score">
          <div class="score-solved">
            <span class="solved-num">${team.solved}</span>
            <span class="solved-unit">题</span>
          </div>
          <div class="score-penalty">
            <span class="pen-val">${escapeHtml(formatPenaltyDisplay(team, snapshot.penaltyMode))}</span>
            ${pendingPill}
          </div>
        </div>
      </div>
      ${problemsHtml}
    </article>
  `
}

function renderContestCard(
  result: ScoreboardQueryResult,
  timeZone: string,
): string {
  const { snapshot, matchedTeams, totalMatched, keyword, officialOnly, view } = result
  const seriesClass =
    snapshot.contestSeries === 'ccpc'
      ? 'card-ccpc'
      : snapshot.contestSeries === 'icpc'
        ? 'card-icpc'
        : 'card-other'

  const metaItems: string[] = [
    `<span class="meta-chip">正式/总队 <b>${snapshot.officialTeams}/${snapshot.totalTeams}</b></span>`,
    `<span class="meta-chip">提交 <b>${snapshot.totalRuns}</b></span>`,
    `<span class="meta-chip">罚时 <b>${escapeHtml(describePenaltyRule(snapshot))}</b></span>`,
  ]
  if (snapshot.medalThresholds) {
    const m = snapshot.medalThresholds
    metaItems.push(
      `<span class="meta-chip">奖牌线 <b>金${m.gold} / 银${m.silver} / 铜${m.bronze}</b></span>`,
    )
  }
  if (view.ccpcNewActive) {
    metaItems.push(
      `<span class="meta-chip meta-chip-ccpc">揭示门限 <b>≥${view.revealThreshold}队</b>（${view.revealScope === 'official' ? '正式队' : '全部队'}）</span>`,
    )
  }
  if (snapshot.contest.startTimeSec > 0 && snapshot.contest.endTimeSec > 0) {
    metaItems.push(
      `<span class="meta-chip">赛时 <b>${escapeHtml(formatShortDateTime(snapshot.contest.startTimeSec, timeZone))} ~ ${escapeHtml(formatShortDateTime(snapshot.contest.endTimeSec, timeZone))}</b></span>`,
    )
  }

  let filterBanner = ''
  if (keyword || officialOnly) {
    const parts: string[] = []
    if (keyword) {
      parts.push(`🔍 关键词「<b>${escapeHtml(keyword)}</b>」共匹配 <b>${totalMatched}</b> 支队伍（展示前 ${matchedTeams.length} 支）`)
    } else {
      parts.push(`📊 当前展示前 <b>${matchedTeams.length}</b> 支队伍（共 ${totalMatched} 支）`)
    }
    if (officialOnly) {
      parts.push('<span class="filter-pill">仅正式队伍</span>')
    }
    filterBanner = `<div class="filter-bar">${parts.join(' ')}</div>`
  }

  const bodyHtml =
    matchedTeams.length === 0
      ? `
        <div class="empty-state">
          <div class="empty-title">未找到匹配的队伍</div>
          <div class="empty-desc">${keyword ? `当前榜单中没有匹配「${escapeHtml(keyword)}」的队伍、学校或选手。` : '当前榜单暂无队伍记录。'}</div>
        </div>
      `
      : `<div class="team-list">${matchedTeams.map((team) => renderTeamCard(team, result)).join('')}</div>`

  const truncationNote =
    totalMatched > matchedTeams.length
      ? `<div class="truncation-bar">另有 ${totalMatched - matchedTeams.length} 支匹配队伍未展开，可使用 <code>-n 数量</code> 或补充更精确关键词筛选</div>`
      : ''

  const updatedLabel = formatShortDateTime(Math.floor(snapshot.fetchedAtMs / 1000), timeZone)

  return `
    <section class="contest-card ${seriesClass}">
      <div class="accent-bar"></div>
      <header class="card-header">
        <div class="header-badges">
          ${renderSeriesBadge(snapshot)}
          ${renderRulesetBadge(result)}
          ${renderStatusBadge(snapshot)}
        </div>
        <h1 class="contest-title">${escapeHtml(snapshot.contest.name)}</h1>
        <div class="meta-strip">${metaItems.join('')}</div>
        ${renderProgressBar(snapshot)}
        ${filterBanner}
      </header>
      ${renderProblemOverviewBar(result)}
      <div class="board-body">${bodyHtml}</div>
      ${truncationNote}
      <footer class="card-footer">
        <div class="legend">
          <span class="leg-item"><i class="swatch sw-fb"></i>首杀(FB)</span>
          <span class="leg-item"><i class="swatch sw-ac"></i>通过(AC)</span>
          <span class="leg-item"><i class="swatch sw-pending"></i>封榜待测(?)</span>
          <span class="leg-item"><i class="swatch sw-wa"></i>未通过(-)</span>
          ${view.ccpcNewActive ? '<span class="leg-item"><i class="swatch sw-hidden"></i>未揭示题(?)</span>' : ''}
        </div>
        <div class="footer-right">
          <span>更新 ${escapeHtml(updatedLabel)}</span>
          <span class="sep">·</span>
          <span>${escapeHtml(snapshot.contest.boardUrl)}</span>
        </div>
      </footer>
    </section>
  `
}

function buildStyles(theme: ScoreboardTheme, canvasWidth: number): string {
  const isDark = theme === 'dark'
  return `
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      margin: 0;
      padding: 0;
      background: ${isDark ? '#090e1a' : '#eaf0f6'};
      color: ${isDark ? '#f1f5f9' : '#0f172a'};
      font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", "Segoe UI", system-ui, -apple-system, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    #board-root {
      width: ${canvasWidth}px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .contest-card {
      background: ${isDark ? '#111827' : '#ffffff'};
      border: 1px solid ${isDark ? '#1f2937' : '#d5dfec'};
      border-radius: 16px;
      overflow: hidden;
      box-shadow: ${isDark ? '0 10px 28px rgba(0,0,0,0.45)' : '0 8px 24px rgba(15,23,42,0.08)'};
    }
    .accent-bar { height: 6px; width: 100%; background: linear-gradient(90deg, #4f46e5, #0ea5e9); }
    .card-icpc .accent-bar { background: linear-gradient(90deg, #1d4ed8, #0284c7, #38bdf8); }
    .card-ccpc .accent-bar { background: linear-gradient(90deg, #b91c1c, #ea580c, #eab308); }

    .card-header {
      padding: 18px 20px 16px;
      background: ${isDark ? 'linear-gradient(180deg, #162033 0%, #111827 100%)' : 'linear-gradient(180deg, #f8fafc 0%, #ffffff 100%)'};
      border-bottom: 1px solid ${isDark ? '#1f2937' : '#e2e8f0'};
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .header-badges {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .series-tag {
      font-size: 13px;
      font-weight: 800;
      letter-spacing: 0.05em;
      padding: 3px 10px;
      border-radius: 7px;
      color: #ffffff;
    }
    .series-icpc { background: #1d4ed8; }
    .series-ccpc { background: #b91c1c; }
    .series-other { background: #475569; }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      font-weight: 700;
      padding: 3px 11px;
      border-radius: 999px;
    }
    .pill-icpc { background: ${isDark ? 'rgba(37,99,235,0.25)' : '#dbeafe'}; color: ${isDark ? '#93c5fd' : '#1d4ed8'}; }
    .pill-ccpc { background: ${isDark ? 'rgba(234,88,12,0.26)' : '#ffedd5'}; color: ${isDark ? '#fdba74' : '#c2410c'}; }
    .pill-ccpc-new { background: ${isDark ? 'rgba(217,119,6,0.28)' : '#fef3c7'}; color: ${isDark ? '#fcd34d' : '#b45309'}; border: 1px solid ${isDark ? 'rgba(251,191,36,0.4)' : '#f59e0b'}; }
    .pill-ccpc-frozen { background: ${isDark ? 'rgba(14,165,233,0.24)' : '#e0f2fe'}; color: ${isDark ? '#7dd3fc' : '#0369a1'}; }
    .pill-live { background: ${isDark ? 'rgba(16,185,129,0.24)' : '#dcfce7'}; color: ${isDark ? '#6ee7b7' : '#15803d'}; }
    .pill-frozen { background: ${isDark ? 'rgba(59,130,246,0.26)' : '#dbeafe'}; color: ${isDark ? '#93c5fd' : '#1d4ed8'}; }
    .pill-upcoming { background: ${isDark ? 'rgba(245,158,11,0.22)' : '#fef3c7'}; color: ${isDark ? '#fcd34d' : '#b45309'}; }
    .pill-finished { background: ${isDark ? 'rgba(148,163,184,0.22)' : '#e2e8f0'}; color: ${isDark ? '#cbd5e1' : '#334155'}; }
    .live-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #10b981;
      display: inline-block;
    }

    .contest-title {
      font-size: 23px;
      font-weight: 800;
      line-height: 1.32;
      color: ${isDark ? '#f8fafc' : '#0f172a'};
    }
    .meta-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .meta-chip {
      font-size: 13.5px;
      color: ${isDark ? '#cbd5e1' : '#475569'};
      background: ${isDark ? 'rgba(30,41,59,0.9)' : '#f1f5f9'};
      border: 1px solid ${isDark ? '#334155' : '#dce4ef'};
      border-radius: 8px;
      padding: 4px 10px;
    }
    .meta-chip b { color: ${isDark ? '#f8fafc' : '#0f172a'}; font-weight: 700; }
    .meta-chip-ccpc {
      background: ${isDark ? 'rgba(180,83,9,0.22)' : '#fffbeb'};
      border-color: ${isDark ? 'rgba(245,158,11,0.4)' : '#fcd34d'};
    }

    .progress-wrap { display: flex; flex-direction: column; gap: 5px; margin-top: 2px; }
    .progress-meta {
      display: flex;
      justify-content: space-between;
      font-size: 12.5px;
      font-weight: 600;
      color: ${isDark ? '#94a3b8' : '#64748b'};
      font-variant-numeric: tabular-nums;
    }
    .progress-track {
      position: relative;
      height: 8px;
      border-radius: 999px;
      background: ${isDark ? '#1e293b' : '#e2e8f0'};
      overflow: hidden;
    }
    .progress-freeze-zone {
      position: absolute;
      right: 0;
      top: 0;
      bottom: 0;
      background: ${isDark ? 'rgba(56,189,248,0.3)' : 'rgba(59,130,246,0.25)'};
    }
    .progress-fill {
      position: relative;
      height: 100%;
      border-radius: 999px;
      background: linear-gradient(90deg, #10b981, #0ea5e9);
    }
    .progress-fill.is-frozen {
      background: linear-gradient(90deg, #3b82f6, #06b6d4);
    }

    .filter-bar {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 14px;
      color: ${isDark ? '#e2e8f0' : '#1e293b'};
      background: ${isDark ? 'rgba(59,130,246,0.16)' : '#eff6ff'};
      border: 1px solid ${isDark ? 'rgba(59,130,246,0.36)' : '#bfdbfe'};
      border-radius: 9px;
      padding: 7px 12px;
    }
    .filter-pill {
      font-size: 12px;
      font-weight: 700;
      padding: 2px 9px;
      border-radius: 999px;
      background: ${isDark ? '#1d4ed8' : '#2563eb'};
      color: #ffffff;
    }

    .overview-bar {
      padding: 13px 20px;
      background: ${isDark ? '#0f172a' : '#f8fafc'};
      border-bottom: 1px solid ${isDark ? '#1f2937' : '#e2e8f0'};
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .overview-ccpc {
      background: ${isDark ? '#131b2c' : '#fffaf3'};
      border-bottom-color: ${isDark ? '#334155' : '#fde68a'};
    }
    .overview-title {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 13.5px;
      font-weight: 700;
      color: ${isDark ? '#e2e8f0' : '#334155'};
    }
    .overview-ccpc .overview-title {
      color: ${isDark ? '#fcd34d' : '#9a3412'};
    }
    .overview-hint {
      font-size: 12px;
      font-weight: 500;
      color: ${isDark ? '#94a3b8' : '#64748b'};
    }
    .overview-grid {
      display: grid;
      grid-template-columns: repeat(7, minmax(0, 1fr));
      gap: 7px;
    }
    .ov-chip {
      padding: 6px 8px;
      border-radius: 8px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .ov-revealed {
      background: ${isDark ? '#1e293b' : '#ffffff'};
      border: 1px solid ${isDark ? '#334155' : '#dbe3ee'};
    }
    .ov-hidden {
      background: ${isDark ? 'rgba(30,41,59,0.55)' : '#f8fafc'};
      border: 1.5px dashed ${isDark ? '#475569' : '#cbd5e1'};
    }
    .ov-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
    }
    .ov-label {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 24px;
      height: 22px;
      padding: 0 5px;
      border-radius: 5px;
      font-size: 13px;
      font-weight: 800;
      background: ${isDark ? '#334155' : '#e2e8f0'};
      color: ${isDark ? '#f8fafc' : '#0f172a'};
      border: 1px solid rgba(15,23,42,0.12);
    }
    .ov-label-hidden {
      background: ${isDark ? '#334155' : '#e2e8f0'};
      color: ${isDark ? '#94a3b8' : '#64748b'};
      border-style: dashed;
    }
    .ov-stat {
      font-size: 12px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: ${isDark ? '#e2e8f0' : '#334155'};
    }
    .ov-bar {
      height: 4px;
      border-radius: 999px;
      background: ${isDark ? '#334155' : '#e2e8f0'};
      overflow: hidden;
    }
    .ov-bar span {
      display: block;
      height: 100%;
      background: #10b981;
      border-radius: 999px;
    }
    .ov-bar-hidden span {
      background: #f59e0b;
    }

    .board-body {
      padding: 14px 18px 16px;
      background: ${isDark ? '#0d1424' : '#f4f7fb'};
    }
    .team-list {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .team-card {
      background: ${isDark ? '#141e30' : '#ffffff'};
      border: 1px solid ${isDark ? '#243247' : '#d8e1ed'};
      border-left: 5px solid ${isDark ? '#334155' : '#cbd5e1'};
      border-radius: 12px;
      padding: 12px 14px 13px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .tc-medal-gold {
      border-left-color: #eab308;
      background: ${isDark ? 'linear-gradient(90deg, rgba(234,179,8,0.12) 0%, #141e30 22%)' : 'linear-gradient(90deg, #fefce8 0%, #ffffff 18%)'};
    }
    .tc-medal-silver {
      border-left-color: #94a3b8;
      background: ${isDark ? 'linear-gradient(90deg, rgba(148,163,184,0.12) 0%, #141e30 22%)' : 'linear-gradient(90deg, #f8fafc 0%, #ffffff 18%)'};
    }
    .tc-medal-bronze {
      border-left-color: #ea580c;
      background: ${isDark ? 'linear-gradient(90deg, rgba(234,88,12,0.12) 0%, #141e30 22%)' : 'linear-gradient(90deg, #fff7ed 0%, #ffffff 18%)'};
    }
    .tc-unofficial {
      border-left-color: ${isDark ? '#64748b' : '#94a3b8'};
    }

    .tc-top {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .tc-rank {
      min-width: 86px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .rank-top { line-height: 1.05; }
    .rank-num {
      font-size: 24px;
      font-weight: 800;
      font-variant-numeric: tabular-nums;
      color: ${isDark ? '#f8fafc' : '#0f172a'};
    }
    .rank-star {
      font-size: 22px;
      font-weight: 800;
      color: ${isDark ? '#94a3b8' : '#64748b'};
    }
    .rank-badges {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 4px;
    }
    .mini-badge {
      font-size: 11.5px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 5px;
      line-height: 1.35;
    }
    .badge-gold { background: ${isDark ? 'rgba(234,179,8,0.28)' : '#fef08a'}; color: ${isDark ? '#fde047' : '#854d0e'}; }
    .badge-silver { background: ${isDark ? 'rgba(148,163,184,0.28)' : '#e2e8f0'}; color: ${isDark ? '#f1f5f9' : '#334155'}; }
    .badge-bronze { background: ${isDark ? 'rgba(234,88,12,0.28)' : '#fed7aa'}; color: ${isDark ? '#fdba74' : '#9a3412'}; }
    .badge-school { background: ${isDark ? 'rgba(99,102,241,0.28)' : '#e0e7ff'}; color: ${isDark ? '#c7d2fe' : '#3730a3'}; }
    .badge-star { background: ${isDark ? 'rgba(100,116,139,0.32)' : '#e2e8f0'}; color: ${isDark ? '#e2e8f0' : '#475569'}; }
    .badge-neutral { background: ${isDark ? 'rgba(51,65,85,0.75)' : '#f1f5f9'}; color: ${isDark ? '#cbd5e1' : '#475569'}; }

    .tc-info {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .team-name-row {
      display: flex;
      align-items: center;
      gap: 7px;
      flex-wrap: wrap;
    }
    .team-name {
      font-size: 19px;
      font-weight: 800;
      color: ${isDark ? '#f8fafc' : '#0f172a'};
      line-height: 1.25;
      word-break: break-word;
    }
    .team-flag {
      font-size: 12px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 5px;
      flex-shrink: 0;
    }
    .flag-girl { background: ${isDark ? 'rgba(236,72,153,0.28)' : '#fce7f3'}; color: ${isDark ? '#f9a8d4' : '#be185d'}; }
    .team-subline {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      line-height: 1.35;
    }
    .team-org {
      font-size: 14.5px;
      font-weight: 600;
      color: ${isDark ? '#cbd5e1' : '#334155'};
    }
    .sub-sep {
      color: ${isDark ? '#475569' : '#94a3b8'};
      font-weight: 700;
    }
    .team-members {
      font-size: 13.5px;
      color: ${isDark ? '#94a3b8' : '#64748b'};
    }

    .tc-score {
      min-width: 112px;
      text-align: right;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 3px;
      flex-shrink: 0;
      padding-left: 12px;
      border-left: 1px solid ${isDark ? '#243247' : '#e2e8f0'};
    }
    .score-solved {
      display: inline-flex;
      align-items: baseline;
      gap: 3px;
      line-height: 1;
    }
    .solved-num {
      font-size: 26px;
      font-weight: 800;
      font-variant-numeric: tabular-nums;
      color: ${isDark ? '#f8fafc' : '#0f172a'};
    }
    .solved-unit {
      font-size: 13px;
      font-weight: 700;
      color: ${isDark ? '#94a3b8' : '#64748b'};
    }
    .score-penalty {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      justify-content: flex-end;
    }
    .pen-val {
      font-family: "JetBrains Mono", "Cascadia Code", "Consolas", ui-monospace, monospace;
      font-size: 14.5px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: ${isDark ? '#cbd5e1' : '#334155'};
    }
    .pen-pending {
      font-size: 11.5px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 5px;
      background: ${isDark ? 'rgba(59,130,246,0.28)' : '#dbeafe'};
      color: ${isDark ? '#93c5fd' : '#1d4ed8'};
    }

    .pt-grid {
      display: grid;
      grid-template-columns: repeat(7, minmax(0, 1fr));
      gap: 6px;
    }
    .pt-grid.pt-cols-8 {
      grid-template-columns: repeat(8, minmax(0, 1fr));
      gap: 5px;
    }
    .pt-grid.pt-cols-8 .ptile {
      padding: 5px 5px;
      gap: 4px;
    }
    .pt-grid.pt-cols-8 .pt-badge {
      width: 23px;
      height: 23px;
      font-size: 13px;
    }
    .pt-grid.pt-cols-8 .pt-main {
      font-size: 14px;
    }
    .pt-grid.pt-cols-8 .pt-sub {
      font-size: 11.5px;
    }
    .ptile {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 7px;
      min-height: 44px;
      border-radius: 8px;
      border: 1px solid ${isDark ? '#243247' : '#e2e8f0'};
      font-variant-numeric: tabular-nums;
    }
    .pt-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 26px;
      height: 26px;
      border-radius: 6px;
      font-size: 14px;
      font-weight: 800;
      flex-shrink: 0;
      background: ${isDark ? '#334155' : '#e2e8f0'};
      color: ${isDark ? '#f8fafc' : '#0f172a'};
      border: 1px solid rgba(15,23,42,0.14);
    }
    .pt-badge-hidden {
      background: ${isDark ? '#1e293b' : '#f1f5f9'} !important;
      color: ${isDark ? '#94a3b8' : '#64748b'} !important;
      border: 1.5px dashed ${isDark ? '#64748b' : '#94a3b8'};
    }
    .pt-body {
      flex: 1;
      min-width: 0;
      text-align: center;
      line-height: 1.15;
    }
    .pt-main {
      font-size: 15px;
      font-weight: 800;
    }
    .pt-sub {
      margin-top: 2px;
      font-size: 12px;
      font-weight: 700;
      opacity: 0.9;
    }
    .pt-fb {
      background: #059669;
      border-color: #047857;
      color: #ffffff;
    }
    .fb-star {
      font-size: 12px;
      margin-left: 1px;
      color: #fef08a;
    }
    .pt-ac {
      background: ${isDark ? 'rgba(16,185,129,0.22)' : '#dcfce7'};
      border-color: ${isDark ? 'rgba(16,185,129,0.42)' : '#86efac'};
      color: ${isDark ? '#6ee7b7' : '#166534'};
    }
    .pt-pending {
      background: ${isDark ? 'rgba(59,130,246,0.26)' : '#dbeafe'};
      border-color: ${isDark ? 'rgba(59,130,246,0.48)' : '#93c5fd'};
      color: ${isDark ? '#93c5fd' : '#1d4ed8'};
    }
    .pt-wa {
      background: ${isDark ? 'rgba(239,68,68,0.22)' : '#fee2e2'};
      border-color: ${isDark ? 'rgba(239,68,68,0.42)' : '#fca5a5'};
      color: ${isDark ? '#fca5a5' : '#b91c1c'};
    }
    .pt-empty {
      background: ${isDark ? 'rgba(15,23,42,0.5)' : '#f8fafc'};
      border-color: ${isDark ? '#1e293b' : '#e9eef5'};
    }
    .pt-dash {
      font-size: 14px;
      color: ${isDark ? '#475569' : '#cbd5e1'};
    }

    .ccpc-team-sections {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .ccpc-sec {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .ccpc-sec-hidden {
      padding-top: 8px;
      border-top: 1.5px dashed ${isDark ? '#334155' : '#cbd5e1'};
    }
    .ccpc-sec-label {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 12px;
      font-weight: 700;
      color: ${isDark ? '#94a3b8' : '#475569'};
    }
    .ccpc-sec-label-hidden {
      color: ${isDark ? '#fcd34d' : '#b45309'};
    }
    .untouched-note {
      font-size: 12px;
      font-weight: 600;
      color: ${isDark ? '#94a3b8' : '#64748b'};
    }

    .empty-state {
      padding: 40px 20px;
      text-align: center;
      background: ${isDark ? '#141e30' : '#ffffff'};
      border-radius: 12px;
    }
    .empty-title {
      font-size: 18px;
      font-weight: 700;
      color: ${isDark ? '#f1f5f9' : '#1e293b'};
    }
    .empty-desc {
      margin-top: 8px;
      font-size: 14px;
      color: ${isDark ? '#94a3b8' : '#64748b'};
    }

    .truncation-bar {
      padding: 10px 20px;
      font-size: 13px;
      font-weight: 600;
      text-align: center;
      color: ${isDark ? '#cbd5e1' : '#475569'};
      background: ${isDark ? '#0f172a' : '#f8fafc'};
      border-top: 1px solid ${isDark ? '#1f2937' : '#e2e8f0'};
    }
    .truncation-bar code {
      font-family: "JetBrains Mono", Consolas, monospace;
      background: ${isDark ? '#1e293b' : '#e2e8f0'};
      padding: 2px 6px;
      border-radius: 4px;
      color: ${isDark ? '#f8fafc' : '#0f172a'};
    }

    .card-footer {
      padding: 12px 20px;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      font-size: 12.5px;
      color: ${isDark ? '#94a3b8' : '#64748b'};
      background: ${isDark ? '#0d1424' : '#f8fafc'};
      border-top: 1px solid ${isDark ? '#1f2937' : '#e2e8f0'};
    }
    .legend {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 12px;
    }
    .leg-item {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-weight: 600;
    }
    .swatch {
      display: inline-block;
      width: 12px;
      height: 12px;
      border-radius: 3px;
    }
    .sw-fb { background: #059669; }
    .sw-ac { background: ${isDark ? 'rgba(16,185,129,0.5)' : '#86efac'}; }
    .sw-pending { background: ${isDark ? 'rgba(59,130,246,0.6)' : '#93c5fd'}; }
    .sw-wa { background: ${isDark ? 'rgba(239,68,68,0.5)' : '#fca5a5'}; }
    .sw-hidden { background: transparent; border: 1.5px dashed ${isDark ? '#64748b' : '#94a3b8'}; }
    .footer-right {
      display: flex;
      align-items: center;
      gap: 6px;
      font-variant-numeric: tabular-nums;
      word-break: break-all;
    }
    .sep { opacity: 0.5; }
  `
}

/**
 * Renders one or more ICPC / CCPC scoreboard query results into a self-contained,
 * CSP-hardened portrait-friendly HTML document ready for high-DPI PNG export.
 */
export function renderScoreboardHtml(
  results: ScoreboardQueryResult[],
  options: RenderScoreboardHtmlOptions = {},
): RenderedScoreboardHtml {
  const theme: ScoreboardTheme = options.theme === 'dark' ? 'dark' : 'light'
  const timeZone = options.timeZone ?? 'Asia/Shanghai'
  const suggestedWidth = CANVAS_WIDTH

  const cardsHtml =
    results.length > 0
      ? results.map((res) => renderContestCard(res, timeZone)).join('')
      : `
        <section class="contest-card card-other">
          <div class="accent-bar"></div>
          <div class="empty-state">
            <div class="empty-title">📊 当前暂无进行中的 ICPC / CCPC 实时外榜</div>
            <div class="empty-desc">可使用「外榜 列表」查看近期赛事，或「绑定外榜 &lt;赛事路径或链接&gt;」绑定指定榜单。</div>
          </div>
        </section>
      `

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;" />
  <title>LuckyACM Scoreboard</title>
  <style>${buildStyles(theme, suggestedWidth)}</style>
</head>
<body>
  <main id="board-root">${cardsHtml}</main>
</body>
</html>`

  return { html, suggestedWidth }
}
