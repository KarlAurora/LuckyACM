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
  return String(team.penaltyMin)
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

function renderProblemCell(
  cell: XcpcioProblemStatus | undefined,
  options: { isHiddenSlot?: boolean } = {},
): string {
  if (!cell) {
    return '<td class="pcell pcell-empty"><span class="empty-dot">·</span></td>'
  }
  const hiddenTag = options.isHiddenSlot ? '<span class="hidden-q">?</span>' : ''

  if (cell.solved) {
    const triesText = cell.wrongAttempts > 0 ? `+${cell.wrongAttempts}` : '+'
    const fbClass = cell.isFirstBlood ? 'pcell-fb' : 'pcell-ac'
    const fbStar = cell.isFirstBlood ? '<span class="fb-star">★</span>' : ''
    const timeText = cell.solvedTimeMin !== null ? String(cell.solvedTimeMin) : ''
    return `
      <td class="pcell ${fbClass}${options.isHiddenSlot ? ' pcell-hidden' : ''}">
        ${hiddenTag}
        <div class="pcell-main">${escapeHtml(triesText)}${fbStar}</div>
        <div class="pcell-sub">${escapeHtml(timeText)}</div>
      </td>
    `
  }

  if (cell.pendingAttempts > 0) {
    const label =
      cell.wrongAttempts > 0
        ? `-${cell.wrongAttempts}?${cell.pendingAttempts}`
        : `?${cell.pendingAttempts}`
    return `
      <td class="pcell pcell-pending${options.isHiddenSlot ? ' pcell-hidden' : ''}">
        ${hiddenTag}
        <div class="pcell-main">${escapeHtml(label)}</div>
        <div class="pcell-sub">待测</div>
      </td>
    `
  }

  if (cell.wrongAttempts > 0) {
    return `
      <td class="pcell pcell-wa${options.isHiddenSlot ? ' pcell-hidden' : ''}">
        ${hiddenTag}
        <div class="pcell-main">-${escapeHtml(cell.wrongAttempts)}</div>
      </td>
    `
  }

  return `<td class="pcell pcell-empty${options.isHiddenSlot ? ' pcell-hidden' : ''}"><span class="empty-dot">·</span></td>`
}

function renderCcpcTopBar(result: ScoreboardQueryResult): string {
  const { snapshot, view } = result
  if (!view.ccpcNewActive || snapshot.problems.length === 0) return ''

  const revealedSet = new Set(view.revealedIndices)
  const denom = Math.max(1, snapshot.totalTeams)

  const chips = view.topBarOrder
    .map((pIdx) => {
      const p = snapshot.problems[pIdx]
      const isRevealed = revealedSet.has(pIdx)
      const safeBg = isRevealed ? sanitizeCssColor(p.balloonBg) : undefined
      const safeFg = isRevealed ? sanitizeCssColor(p.balloonFg) : undefined
      const ratioPct = Math.min(100, Math.round((p.solvedTeams / denom) * 100))
      const revealPct = Math.min(100, Math.round((p.solvedTeams / Math.max(1, view.revealThreshold)) * 100))

      if (isRevealed) {
        const badgeStyle = safeBg
          ? `background:${safeBg};color:${safeFg ?? '#0f172a'};`
          : ''
        return `
          <div class="top-chip chip-revealed">
            <div class="chip-head">
              <span class="chip-label" style="${badgeStyle}">${escapeHtml(p.label)}</span>
              <span class="chip-stat">${p.solvedTeams}/${p.totalSubmissions}</span>
            </div>
            <div class="chip-bar"><span style="width:${ratioPct}%"></span></div>
          </div>
        `
      }

      return `
        <div class="top-chip chip-hidden">
          <div class="chip-head">
            <span class="chip-label chip-label-hidden">?</span>
            <span class="chip-stat">${p.solvedTeams}/${p.totalSubmissions}</span>
          </div>
          <div class="chip-bar chip-bar-hidden"><span style="width:${revealPct}%"></span></div>
        </div>
      `
    })
    .join('')

  return `
    <div class="ccpc-topbar">
      <div class="ccpc-topbar-title">
        <span>📊 CCPC 新赛制 · 顶部题号动态栏</span>
        <span class="ccpc-topbar-hint">按实时过题数降序 · 达 ${view.revealThreshold} 队 AC 揭示题号与气球色（已揭示 ${view.revealedIndices.length}/${snapshot.problems.length}）</span>
      </div>
      <div class="ccpc-topbar-grid">${chips}</div>
    </div>
  `
}

function renderRankCell(team: XcpcioTeamStanding): string {
  const medalInfo = team.medal ? MEDAL_LABEL[team.medal] : null
  const medalClass = team.medal ? `medal-${team.medal}` : ''

  const primaryRank =
    team.officialRank !== null
      ? `<span class="rank-num">${team.officialRank}</span>`
      : '<span class="rank-star">★</span>'

  const badges: string[] = []
  if (medalInfo) {
    badges.push(`<span class="mini-badge badge-${team.medal}">${medalInfo.icon}${medalInfo.name}</span>`)
  }
  if (!team.isOfficial) {
    badges.push('<span class="mini-badge badge-star">打星</span>')
    badges.push(`<span class="mini-badge badge-neutral">总#${team.rank}</span>`)
  } else if (team.officialRank !== null && team.rank !== team.officialRank) {
    badges.push(`<span class="mini-badge badge-neutral">总#${team.rank}</span>`)
  }
  if (team.schoolRank !== null) {
    badges.push(`<span class="mini-badge badge-school">校#${team.schoolRank}</span>`)
  }

  return `
    <td class="col-rank ${medalClass}">
      <div class="rank-top">${primaryRank}</div>
      ${badges.length > 0 ? `<div class="rank-badges">${badges.join('')}</div>` : ''}
    </td>
  `
}

function renderTeamCell(team: XcpcioTeamStanding): string {
  const flags: string[] = []
  if (team.isGirl) {
    flags.push('<span class="team-flag flag-girl">女队</span>')
  }
  const orgLine = team.organization
    ? `<div class="team-org">${escapeHtml(team.organization)}</div>`
    : ''
  const memberLine =
    team.members.length > 0
      ? `<div class="team-members">${escapeHtml(team.members.join(' · '))}</div>`
      : ''

  return `
    <td class="col-team">
      <div class="team-name-row">
        <span class="team-name">${escapeHtml(team.name)}</span>
        ${flags.join('')}
      </div>
      ${orgLine}
      ${memberLine}
    </td>
  `
}

function renderClassicTable(result: ScoreboardQueryResult): string {
  const { snapshot, matchedTeams } = result
  const denom = Math.max(1, snapshot.totalTeams)

  const problemHeaders = snapshot.problems
    .map((p) => {
      const isMasked = p.label === '?' || p.label === ''
      const safeBg = !isMasked ? sanitizeCssColor(p.balloonBg) : undefined
      const safeFg = !isMasked ? sanitizeCssColor(p.balloonFg) : undefined
      const acPct = Math.min(100, Math.round((p.solvedTeams / denom) * 100))
      const swatchStyle = safeBg
        ? `background:${safeBg};color:${safeFg ?? '#0f172a'};`
        : ''
      return `
        <th class="col-prob">
          <div class="prob-head-badge ${isMasked ? 'prob-head-masked' : ''}" style="${swatchStyle}">${escapeHtml(isMasked ? '?' : p.label)}</div>
          <div class="prob-head-stat">${p.solvedTeams}/${p.totalSubmissions}</div>
          <div class="prob-head-bar"><span style="width:${acPct}%"></span></div>
        </th>
      `
    })
    .join('')

  const rows = matchedTeams
    .map((team, idx) => {
      const cells = snapshot.problems
        .map((_, pIdx) => renderProblemCell(team.problems[pIdx]))
        .join('')
      const rowClass = [
        idx % 2 === 1 ? 'row-alt' : '',
        !team.isOfficial ? 'row-unofficial' : '',
      ]
        .filter(Boolean)
        .join(' ')
      const pendingPill =
        team.pendingCount > 0 ? `<div class="pen-pending">?${team.pendingCount} 待测</div>` : ''
      return `
        <tr class="${rowClass}">
          ${renderRankCell(team)}
          ${renderTeamCell(team)}
          <td class="col-solved">${team.solved}</td>
          <td class="col-penalty">
            <div class="pen-val">${escapeHtml(formatPenaltyDisplay(team, snapshot.penaltyMode))}</div>
            ${pendingPill}
          </td>
          ${cells}
        </tr>
      `
    })
    .join('')

  return `
    <table class="board-table">
      <thead>
        <tr>
          <th class="col-rank-h">名次</th>
          <th class="col-team-h">队伍 / 学校</th>
          <th class="col-solved-h">过题</th>
          <th class="col-penalty-h">罚时</th>
          ${problemHeaders}
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `
}

function renderCcpcSplitTable(result: ScoreboardQueryResult): string {
  const { snapshot, matchedTeams, view } = result
  const denom = Math.max(1, snapshot.totalTeams)
  const revealed = view.revealedIndices
  const unrevealed = view.unrevealedIndices

  // Determine how many hidden columns to show (show all if <= 14 total, else fit active hidden + 1)
  let hiddenSlotCount = unrevealed.length
  if (revealed.length + unrevealed.length > 15) {
    let maxActive = 0
    for (const team of matchedTeams) {
      let active = 0
      for (const idx of unrevealed) {
        const cell = team.problems[idx]
        if (cell && (cell.solved || cell.attempts > 0 || cell.wrongAttempts > 0 || cell.pendingAttempts > 0)) {
          active += 1
        }
      }
      if (active > maxActive) maxActive = active
    }
    hiddenSlotCount = Math.min(unrevealed.length, Math.max(4, maxActive + 1))
  }

  const revealedHeaders = revealed
    .map((pIdx) => {
      const p = snapshot.problems[pIdx]
      const safeBg = sanitizeCssColor(p.balloonBg)
      const safeFg = sanitizeCssColor(p.balloonFg)
      const acPct = Math.min(100, Math.round((p.solvedTeams / denom) * 100))
      const swatchStyle = safeBg
        ? `background:${safeBg};color:${safeFg ?? '#0f172a'};`
        : ''
      return `
        <th class="col-prob">
          <div class="prob-head-badge" style="${swatchStyle}">${escapeHtml(p.label)}</div>
          <div class="prob-head-stat">${p.solvedTeams}/${p.totalSubmissions}</div>
          <div class="prob-head-bar"><span style="width:${acPct}%"></span></div>
        </th>
      `
    })
    .join('')

  const hiddenHeader =
    hiddenSlotCount > 0
      ? `<th class="col-hidden-group" colspan="${hiddenSlotCount}">
          <div class="hidden-group-title">未揭示题（共 ${unrevealed.length} 题 · 按各队 AC 时刻 → 最近提交序排列）</div>
        </th>`
      : ''

  const rows = matchedTeams
    .map((team, idx) => {
      const revealedCells = revealed
        .map((pIdx) => renderProblemCell(team.problems[pIdx]))
        .join('')

      const orderedHidden = orderTeamHiddenProblemsCcpc(team, unrevealed).slice(0, hiddenSlotCount)
      const hiddenCells = orderedHidden
        .map((item, hIdx) => {
          const rendered = renderProblemCell(item.status, { isHiddenSlot: true })
          return hIdx === 0 && revealed.length > 0
            ? rendered.replace('class="pcell ', 'class="pcell hidden-divider ')
            : rendered
        })
        .join('')

      const rowClass = [
        idx % 2 === 1 ? 'row-alt' : '',
        !team.isOfficial ? 'row-unofficial' : '',
      ]
        .filter(Boolean)
        .join(' ')
      const pendingPill =
        team.pendingCount > 0 ? `<div class="pen-pending">?${team.pendingCount} 待测</div>` : ''

      return `
        <tr class="${rowClass}">
          ${renderRankCell(team)}
          ${renderTeamCell(team)}
          <td class="col-solved">${team.solved}</td>
          <td class="col-penalty">
            <div class="pen-val">${escapeHtml(formatPenaltyDisplay(team, snapshot.penaltyMode))}</div>
            ${pendingPill}
          </td>
          ${revealedCells}
          ${hiddenCells}
        </tr>
      `
    })
    .join('')

  return `
    <table class="board-table">
      <thead>
        <tr>
          <th class="col-rank-h">名次</th>
          <th class="col-team-h">队伍 / 学校</th>
          <th class="col-solved-h">过题</th>
          <th class="col-penalty-h">罚时</th>
          ${revealedHeaders}
          ${hiddenHeader}
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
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

  let bodyHtml: string
  if (matchedTeams.length === 0) {
    bodyHtml = `
      <div class="empty-state">
        <div class="empty-title">未找到匹配的队伍</div>
        <div class="empty-desc">${keyword ? `当前榜单中没有匹配「${escapeHtml(keyword)}」的队伍、学校或选手。` : '当前榜单暂无队伍记录。'}</div>
      </div>
    `
  } else {
    bodyHtml = view.ccpcNewActive ? renderCcpcSplitTable(result) : renderClassicTable(result)
  }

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
      ${renderCcpcTopBar(result)}
      <div class="table-wrap">${bodyHtml}</div>
      ${truncationNote}
      <footer class="card-footer">
        <div class="legend">
          <span class="leg-item"><i class="swatch sw-fb"></i>首杀(FB)</span>
          <span class="leg-item"><i class="swatch sw-ac"></i>通过(AC)</span>
          <span class="leg-item"><i class="swatch sw-pending"></i>封榜待测(?)</span>
          <span class="leg-item"><i class="swatch sw-wa"></i>未通过(-)</span>
          ${view.ccpcNewActive ? '<span class="leg-item"><i class="swatch sw-hidden"></i>未揭示题号(?)</span>' : ''}
        </div>
        <div class="footer-right">
          <span>更新：${escapeHtml(updatedLabel)}</span>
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
      background: ${isDark ? '#090e1a' : '#eef2f7'};
      color: ${isDark ? '#e2e8f0' : '#0f172a'};
      font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", "Segoe UI", system-ui, -apple-system, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    #board-root {
      width: ${canvasWidth}px;
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 18px;
    }
    .contest-card {
      background: ${isDark ? '#111827' : '#ffffff'};
      border: 1px solid ${isDark ? '#1f2937' : '#dce3ee'};
      border-radius: 14px;
      overflow: hidden;
      box-shadow: ${isDark ? '0 10px 28px rgba(0,0,0,0.45)' : '0 8px 24px rgba(15,23,42,0.08)'};
    }
    .accent-bar { height: 5px; width: 100%; background: linear-gradient(90deg, #4f46e5, #0ea5e9); }
    .card-icpc .accent-bar { background: linear-gradient(90deg, #1d4ed8, #0284c7, #38bdf8); }
    .card-ccpc .accent-bar { background: linear-gradient(90deg, #b91c1c, #ea580c, #eab308); }

    .card-header {
      padding: 16px 20px 14px;
      background: ${isDark ? 'linear-gradient(180deg, #162033 0%, #111827 100%)' : 'linear-gradient(180deg, #f8fafc 0%, #ffffff 100%)'};
      border-bottom: 1px solid ${isDark ? '#1f2937' : '#e6ecf5'};
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .header-badges {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .series-tag {
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.06em;
      padding: 3px 9px;
      border-radius: 6px;
      color: #ffffff;
    }
    .series-icpc { background: #1d4ed8; }
    .series-ccpc { background: #b91c1c; }
    .series-other { background: #475569; }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      font-weight: 600;
      padding: 2px 10px;
      border-radius: 999px;
    }
    .pill-icpc { background: ${isDark ? 'rgba(37,99,235,0.22)' : '#dbeafe'}; color: ${isDark ? '#93c5fd' : '#1d4ed8'}; }
    .pill-ccpc { background: ${isDark ? 'rgba(234,88,12,0.24)' : '#ffedd5'}; color: ${isDark ? '#fdba74' : '#c2410c'}; }
    .pill-ccpc-new { background: ${isDark ? 'rgba(217,119,6,0.26)' : '#fef3c7'}; color: ${isDark ? '#fcd34d' : '#b45309'}; border: 1px solid ${isDark ? 'rgba(251,191,36,0.35)' : '#f59e0b'}; }
    .pill-ccpc-frozen { background: ${isDark ? 'rgba(14,165,233,0.24)' : '#e0f2fe'}; color: ${isDark ? '#7dd3fc' : '#0369a1'}; }
    .pill-live { background: ${isDark ? 'rgba(16,185,129,0.22)' : '#dcfce7'}; color: ${isDark ? '#6ee7b7' : '#15803d'}; }
    .pill-frozen { background: ${isDark ? 'rgba(59,130,246,0.24)' : '#dbeafe'}; color: ${isDark ? '#93c5fd' : '#1d4ed8'}; }
    .pill-upcoming { background: ${isDark ? 'rgba(245,158,11,0.2)' : '#fef3c7'}; color: ${isDark ? '#fcd34d' : '#b45309'}; }
    .pill-finished { background: ${isDark ? 'rgba(148,163,184,0.2)' : '#e2e8f0'}; color: ${isDark ? '#cbd5e1' : '#334155'}; }
    .live-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #10b981;
      display: inline-block;
    }

    .contest-title {
      font-size: 20px;
      font-weight: 800;
      line-height: 1.3;
      color: ${isDark ? '#f8fafc' : '#0f172a'};
    }
    .meta-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
    }
    .meta-chip {
      font-size: 12px;
      color: ${isDark ? '#cbd5e1' : '#475569'};
      background: ${isDark ? 'rgba(30,41,59,0.85)' : '#f1f5f9'};
      border: 1px solid ${isDark ? '#273549' : '#e2e8f0'};
      border-radius: 7px;
      padding: 3px 9px;
    }
    .meta-chip b { color: ${isDark ? '#f8fafc' : '#0f172a'}; font-weight: 700; }
    .meta-chip-ccpc {
      background: ${isDark ? 'rgba(180,83,9,0.2)' : '#fffbeb'};
      border-color: ${isDark ? 'rgba(245,158,11,0.35)' : '#fcd34d'};
    }

    .progress-wrap { display: flex; flex-direction: column; gap: 4px; margin-top: 2px; }
    .progress-meta {
      display: flex;
      justify-content: space-between;
      font-size: 11.5px;
      color: ${isDark ? '#94a3b8' : '#64748b'};
      font-variant-numeric: tabular-nums;
    }
    .progress-track {
      position: relative;
      height: 7px;
      border-radius: 999px;
      background: ${isDark ? '#1e293b' : '#e2e8f0'};
      overflow: hidden;
    }
    .progress-freeze-zone {
      position: absolute;
      right: 0;
      top: 0;
      bottom: 0;
      background: ${isDark ? 'rgba(56,189,248,0.28)' : 'rgba(59,130,246,0.22)'};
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
      font-size: 12.5px;
      color: ${isDark ? '#cbd5e1' : '#334155'};
      background: ${isDark ? 'rgba(59,130,246,0.14)' : '#eff6ff'};
      border: 1px solid ${isDark ? 'rgba(59,130,246,0.3)' : '#bfdbfe'};
      border-radius: 8px;
      padding: 6px 11px;
    }
    .filter-pill {
      font-size: 11px;
      font-weight: 700;
      padding: 1px 8px;
      border-radius: 999px;
      background: ${isDark ? '#1d4ed8' : '#2563eb'};
      color: #ffffff;
    }

    .ccpc-topbar {
      padding: 12px 20px;
      background: ${isDark ? '#0f172a' : '#fffaf3'};
      border-bottom: 1px solid ${isDark ? '#1f2937' : '#fde68a'};
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .ccpc-topbar-title {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 12.5px;
      font-weight: 700;
      color: ${isDark ? '#fcd34d' : '#9a3412'};
    }
    .ccpc-topbar-hint {
      font-size: 11.5px;
      font-weight: 500;
      color: ${isDark ? '#94a3b8' : '#78716c'};
    }
    .ccpc-topbar-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(76px, 1fr));
      gap: 6px;
    }
    .top-chip {
      min-width: 0;
      padding: 5px 7px;
      border-radius: 8px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .chip-revealed {
      background: ${isDark ? '#1e293b' : '#ffffff'};
      border: 1px solid ${isDark ? '#334155' : '#e2e8f0'};
    }
    .chip-hidden {
      background: ${isDark ? 'rgba(30,41,59,0.5)' : '#f8fafc'};
      border: 1px dashed ${isDark ? '#475569' : '#cbd5e1'};
    }
    .chip-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .chip-label {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 22px;
      height: 20px;
      padding: 0 5px;
      border-radius: 5px;
      font-size: 12px;
      font-weight: 800;
      background: ${isDark ? '#334155' : '#e2e8f0'};
      color: ${isDark ? '#f8fafc' : '#0f172a'};
    }
    .chip-label-hidden {
      background: ${isDark ? '#334155' : '#e2e8f0'};
      color: ${isDark ? '#94a3b8' : '#64748b'};
    }
    .chip-stat {
      font-size: 11px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      color: ${isDark ? '#cbd5e1' : '#475569'};
    }
    .chip-bar {
      height: 4px;
      border-radius: 999px;
      background: ${isDark ? '#334155' : '#e2e8f0'};
      overflow: hidden;
    }
    .chip-bar span {
      display: block;
      height: 100%;
      background: #10b981;
      border-radius: 999px;
    }
    .chip-bar-hidden span {
      background: #f59e0b;
    }

    .table-wrap { width: 100%; }
    .board-table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
    }
    .board-table thead th {
      padding: 9px 4px;
      font-size: 12px;
      font-weight: 700;
      color: ${isDark ? '#cbd5e1' : '#334155'};
      background: ${isDark ? '#162033' : '#f8fafc'};
      border-bottom: 1.5px solid ${isDark ? '#273549' : '#cbd5e1'};
      text-align: center;
      vertical-align: middle;
    }
    .col-rank-h { width: 88px; }
    .col-team-h { width: 256px; text-align: left !important; padding-left: 10px !important; }
    .col-solved-h { width: 54px; }
    .col-penalty-h { width: 76px; }
    .col-prob { padding: 7px 3px !important; }

    .prob-head-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 26px;
      height: 22px;
      padding: 0 6px;
      border-radius: 6px;
      font-size: 13px;
      font-weight: 800;
      background: ${isDark ? '#334155' : '#e2e8f0'};
      color: ${isDark ? '#f8fafc' : '#0f172a'};
      border: 1px solid rgba(15,23,42,0.12);
    }
    .prob-head-masked {
      background: ${isDark ? '#1e293b' : '#f1f5f9'} !important;
      color: ${isDark ? '#94a3b8' : '#64748b'} !important;
      border-style: dashed;
    }
    .prob-head-stat {
      margin-top: 3px;
      font-size: 10.5px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      color: ${isDark ? '#94a3b8' : '#64748b'};
    }
    .prob-head-bar {
      width: 78%;
      height: 3px;
      margin: 3px auto 0;
      border-radius: 999px;
      background: ${isDark ? '#1e293b' : '#e2e8f0'};
      overflow: hidden;
    }
    .prob-head-bar span {
      display: block;
      height: 100%;
      background: #10b981;
    }

    .col-hidden-group {
      border-left: 2px dashed ${isDark ? '#475569' : '#cbd5e1'};
      background: ${isDark ? '#131d30' : '#fffbeb'} !important;
      padding: 8px 10px !important;
    }
    .hidden-group-title {
      font-size: 11.5px;
      font-weight: 700;
      color: ${isDark ? '#fcd34d' : '#b45309'};
    }

    .board-table tbody tr {
      border-bottom: 1px solid ${isDark ? '#1f2937' : '#edf2f7'};
    }
    .board-table tbody tr.row-alt {
      background: ${isDark ? 'rgba(30,41,59,0.35)' : '#fafcff'};
    }
    .board-table tbody tr.row-unofficial {
      opacity: 0.88;
    }

    .col-rank {
      text-align: center;
      padding: 8px 5px;
      border-left: 4px solid transparent;
      vertical-align: middle;
    }
    .col-rank.medal-gold {
      border-left-color: #eab308;
      background: ${isDark ? 'rgba(234,179,8,0.12)' : '#fefce8'};
    }
    .col-rank.medal-silver {
      border-left-color: #94a3b8;
      background: ${isDark ? 'rgba(148,163,184,0.12)' : '#f8fafc'};
    }
    .col-rank.medal-bronze {
      border-left-color: #ea580c;
      background: ${isDark ? 'rgba(234,88,12,0.12)' : '#fff7ed'};
    }
    .rank-top { line-height: 1.1; }
    .rank-num {
      font-size: 17px;
      font-weight: 800;
      font-variant-numeric: tabular-nums;
      color: ${isDark ? '#f8fafc' : '#0f172a'};
    }
    .rank-star {
      font-size: 15px;
      font-weight: 800;
      color: ${isDark ? '#94a3b8' : '#64748b'};
    }
    .rank-badges {
      margin-top: 3px;
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 3px;
    }
    .mini-badge {
      font-size: 10px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 4px;
      line-height: 1.3;
    }
    .badge-gold { background: ${isDark ? 'rgba(234,179,8,0.28)' : '#fef08a'}; color: ${isDark ? '#fde047' : '#854d0e'}; }
    .badge-silver { background: ${isDark ? 'rgba(148,163,184,0.26)' : '#e2e8f0'}; color: ${isDark ? '#e2e8f0' : '#334155'}; }
    .badge-bronze { background: ${isDark ? 'rgba(234,88,12,0.28)' : '#fed7aa'}; color: ${isDark ? '#fdba74' : '#9a3412'}; }
    .badge-school { background: ${isDark ? 'rgba(99,102,241,0.25)' : '#e0e7ff'}; color: ${isDark ? '#c7d2fe' : '#3730a3'}; }
    .badge-star { background: ${isDark ? 'rgba(100,116,139,0.3)' : '#e2e8f0'}; color: ${isDark ? '#cbd5e1' : '#475569'}; }
    .badge-neutral { background: ${isDark ? 'rgba(51,65,85,0.7)' : '#f1f5f9'}; color: ${isDark ? '#94a3b8' : '#64748b'}; }

    .col-team {
      padding: 8px 8px 8px 10px;
      text-align: left;
      vertical-align: middle;
      overflow: hidden;
    }
    .team-name-row {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
    }
    .team-name {
      font-size: 13.5px;
      font-weight: 700;
      color: ${isDark ? '#f8fafc' : '#0f172a'};
      line-height: 1.3;
      word-break: break-word;
    }
    .team-flag {
      font-size: 10px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 4px;
      flex-shrink: 0;
    }
    .flag-girl { background: ${isDark ? 'rgba(236,72,153,0.24)' : '#fce7f3'}; color: ${isDark ? '#f9a8d4' : '#be185d'}; }
    .flag-unofficial { background: ${isDark ? 'rgba(148,163,184,0.22)' : '#e2e8f0'}; color: ${isDark ? '#cbd5e1' : '#475569'}; }
    .team-org {
      margin-top: 2px;
      font-size: 11.5px;
      font-weight: 500;
      color: ${isDark ? '#94a3b8' : '#475569'};
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .team-members {
      margin-top: 2px;
      font-size: 10.5px;
      color: ${isDark ? '#64748b' : '#94a3b8'};
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .col-solved {
      text-align: center;
      font-size: 17px;
      font-weight: 800;
      font-variant-numeric: tabular-nums;
      color: ${isDark ? '#f8fafc' : '#0f172a'};
      vertical-align: middle;
      border-left: 1px solid ${isDark ? '#1f2937' : '#edf2f7'};
    }
    .col-penalty {
      text-align: center;
      vertical-align: middle;
      padding: 6px 4px;
      border-right: 1px solid ${isDark ? '#1f2937' : '#e2e8f0'};
    }
    .pen-val {
      font-family: "JetBrains Mono", "Cascadia Code", "Consolas", ui-monospace, monospace;
      font-size: 13px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: ${isDark ? '#e2e8f0' : '#334155'};
    }
    .pen-pending {
      margin-top: 2px;
      font-size: 10px;
      font-weight: 700;
      color: ${isDark ? '#93c5fd' : '#2563eb'};
    }

    .pcell {
      position: relative;
      text-align: center;
      vertical-align: middle;
      padding: 5px 2px;
      height: 50px;
      border-left: 1px solid ${isDark ? '#1e293b' : '#edf2f7'};
      font-variant-numeric: tabular-nums;
    }
    .pcell.hidden-divider {
      border-left: 2px dashed ${isDark ? '#475569' : '#cbd5e1'};
    }
    .pcell-main {
      font-size: 13px;
      font-weight: 800;
      line-height: 1.15;
    }
    .pcell-sub {
      margin-top: 2px;
      font-size: 10.5px;
      font-weight: 600;
      line-height: 1.1;
      opacity: 0.9;
    }
    .pcell-fb {
      background: ${isDark ? '#059669' : '#059669'};
      color: #ffffff;
    }
    .fb-star {
      font-size: 10px;
      margin-left: 1px;
      color: #fef08a;
    }
    .pcell-ac {
      background: ${isDark ? 'rgba(16,185,129,0.22)' : '#dcfce7'};
      color: ${isDark ? '#6ee7b7' : '#166534'};
    }
    .pcell-pending {
      background: ${isDark ? 'rgba(59,130,246,0.26)' : '#dbeafe'};
      color: ${isDark ? '#93c5fd' : '#1d4ed8'};
    }
    .pcell-wa {
      background: ${isDark ? 'rgba(239,68,68,0.22)' : '#fee2e2'};
      color: ${isDark ? '#fca5a5' : '#b91c1c'};
    }
    .pcell-empty {
      background: transparent;
    }
    .empty-dot {
      color: ${isDark ? '#334155' : '#cbd5e1'};
      font-size: 14px;
    }
    .hidden-q {
      position: absolute;
      top: 2px;
      right: 3px;
      font-size: 9px;
      font-weight: 800;
      opacity: 0.55;
    }

    .empty-state {
      padding: 36px 20px;
      text-align: center;
    }
    .empty-title {
      font-size: 16px;
      font-weight: 700;
      color: ${isDark ? '#e2e8f0' : '#334155'};
    }
    .empty-desc {
      margin-top: 6px;
      font-size: 13px;
      color: ${isDark ? '#94a3b8' : '#64748b'};
    }

    .truncation-bar {
      padding: 8px 20px;
      font-size: 12px;
      text-align: center;
      color: ${isDark ? '#94a3b8' : '#64748b'};
      background: ${isDark ? '#0f172a' : '#f8fafc'};
      border-top: 1px solid ${isDark ? '#1f2937' : '#edf2f7'};
    }
    .truncation-bar code {
      font-family: "JetBrains Mono", Consolas, monospace;
      background: ${isDark ? '#1e293b' : '#e2e8f0'};
      padding: 1px 5px;
      border-radius: 4px;
      color: ${isDark ? '#f8fafc' : '#0f172a'};
    }

    .card-footer {
      padding: 10px 20px;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      font-size: 11.5px;
      color: ${isDark ? '#94a3b8' : '#64748b'};
      background: ${isDark ? '#0d1424' : '#f8fafc'};
      border-top: 1px solid ${isDark ? '#1f2937' : '#e6ecf5'};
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
      font-weight: 500;
    }
    .swatch {
      display: inline-block;
      width: 11px;
      height: 11px;
      border-radius: 3px;
    }
    .sw-fb { background: #059669; }
    .sw-ac { background: ${isDark ? 'rgba(16,185,129,0.45)' : '#86efac'}; }
    .sw-pending { background: ${isDark ? 'rgba(59,130,246,0.55)' : '#93c5fd'}; }
    .sw-wa { background: ${isDark ? 'rgba(239,68,68,0.45)' : '#fca5a5'}; }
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
 * CSP-hardened HTML document ready for headless PNG export or WebUI iframe preview.
 */
export function renderScoreboardHtml(
  results: ScoreboardQueryResult[],
  options: RenderScoreboardHtmlOptions = {},
): RenderedScoreboardHtml {
  const theme: ScoreboardTheme = options.theme === 'dark' ? 'dark' : 'light'
  const timeZone = options.timeZone ?? 'Asia/Shanghai'

  let maxCols = 0
  for (const res of results) {
    const count = res.snapshot.problems.length
    if (count > maxCols) maxCols = count
  }

  const perColWidth = maxCols >= 14 ? 54 : maxCols >= 11 ? 58 : 64
  const suggestedWidth = Math.min(1440, Math.max(960, 512 + maxCols * perColWidth))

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
