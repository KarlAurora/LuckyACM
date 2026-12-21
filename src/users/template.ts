import { escapeHtml } from '../scoreboard/template.js'
import { sanitizeCssColor } from '../scoreboard/xcpcio.js'
import type {
  ScoreboardTheme,
  UserProfileData,
  UserProfilePlatform,
  UserRatingChange,
} from '../types.js'
import { formatShortDateTime, getZonedDateParts } from '../utils/time.js'
import {
  formatRelativeTimeZh,
  resolveAtCoderRankStyle,
  resolveCodeforcesRankStyle,
} from './providers.js'

export interface RenderUserProfileHtmlOptions {
  theme?: ScoreboardTheme
  timeZone?: string
  generatedAtMs?: number
}

export interface RenderedUserProfileHtml {
  html: string
  suggestedWidth: number
  rootId: string
}

const CANVAS_WIDTH = 840
export const PROFILE_ROOT_ID = 'profile-root'

interface RatingBand {
  min: number
  max: number
  lightBg: string
  darkBg: string
}

const CF_BANDS: readonly RatingBand[] = [
  { min: 0, max: 1200, lightBg: 'rgba(148,163,184,0.16)', darkBg: 'rgba(148,163,184,0.12)' },
  { min: 1200, max: 1400, lightBg: 'rgba(34,197,94,0.16)', darkBg: 'rgba(34,197,94,0.14)' },
  { min: 1400, max: 1600, lightBg: 'rgba(6,182,212,0.16)', darkBg: 'rgba(6,182,212,0.14)' },
  { min: 1600, max: 1900, lightBg: 'rgba(59,130,246,0.16)', darkBg: 'rgba(59,130,246,0.15)' },
  { min: 1900, max: 2100, lightBg: 'rgba(168,85,247,0.16)', darkBg: 'rgba(168,85,247,0.15)' },
  { min: 2100, max: 2400, lightBg: 'rgba(249,115,22,0.16)', darkBg: 'rgba(249,115,22,0.15)' },
  { min: 2400, max: 6000, lightBg: 'rgba(239,68,68,0.16)', darkBg: 'rgba(239,68,68,0.16)' },
]

const AT_BANDS: readonly RatingBand[] = [
  { min: 0, max: 400, lightBg: 'rgba(148,163,184,0.16)', darkBg: 'rgba(148,163,184,0.12)' },
  { min: 400, max: 800, lightBg: 'rgba(161,98,7,0.16)', darkBg: 'rgba(161,98,7,0.15)' },
  { min: 800, max: 1200, lightBg: 'rgba(34,197,94,0.16)', darkBg: 'rgba(34,197,94,0.14)' },
  { min: 1200, max: 1600, lightBg: 'rgba(6,182,212,0.16)', darkBg: 'rgba(6,182,212,0.14)' },
  { min: 1600, max: 2000, lightBg: 'rgba(59,130,246,0.16)', darkBg: 'rgba(59,130,246,0.15)' },
  { min: 2000, max: 2400, lightBg: 'rgba(234,179,8,0.18)', darkBg: 'rgba(234,179,8,0.15)' },
  { min: 2400, max: 2800, lightBg: 'rgba(249,115,22,0.16)', darkBg: 'rgba(249,115,22,0.15)' },
  { min: 2800, max: 6000, lightBg: 'rgba(239,68,68,0.16)', darkBg: 'rgba(239,68,68,0.16)' },
]

function safeAccentColor(raw: string | undefined, fallback = '#3b82f6'): string {
  return sanitizeCssColor(raw) ?? fallback
}

function formatYmdFromSec(epochSec: number, timeZone: string): string {
  if (!epochSec || !Number.isFinite(epochSec)) return '—'
  return getZonedDateParts(epochSec * 1000, timeZone).dateKey
}

function formatDateTimeFromSec(epochSec: number, timeZone: string): string {
  if (!epochSec || !Number.isFinite(epochSec)) return '—'
  const p = getZonedDateParts(epochSec * 1000, timeZone)
  return `${p.dateKey} ${p.hm}`
}

function formatDeltaText(delta: number): string {
  if (delta > 0) return `+${delta}`
  return String(delta)
}

function deltaClass(delta: number): string {
  if (delta > 0) return 'delta-up'
  if (delta < 0) return 'delta-down'
  return 'delta-flat'
}

function renderHandleDisplay(profile: UserProfileData): string {
  const safeColor = safeAccentColor(profile.rankColor, '#334155')
  if (profile.platform === 'codeforces' && profile.isLegendary && profile.handle.length >= 2) {
    const first = escapeHtml(profile.handle[0])
    const rest = escapeHtml(profile.handle.slice(1))
    return `<span class="handle-lgm-first">${first}</span><span style="color:${safeColor}">${rest}</span>`
  }
  return `<span style="color:${safeColor}">${escapeHtml(profile.handle)}</span>`
}

function renderAvatarHtml(profile: UserProfileData): string {
  const safeColor = safeAccentColor(profile.rankColor, '#64748b')
  const statusDotClass =
    profile.onlineStatus.kind === 'online'
      ? 'dot-online'
      : profile.onlineStatus.kind === 'active_recent'
        ? 'dot-active'
        : 'dot-offline'

  const safeDataUri =
    typeof profile.avatar.dataUri === 'string' &&
    /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(profile.avatar.dataUri)
      ? profile.avatar.dataUri
      : null

  const monogram = escapeHtml((profile.handle.trim()[0] || '?').toUpperCase())
  const inner = safeDataUri
    ? `<img class="avatar-img" src="${safeDataUri}" alt="${escapeHtml(profile.handle)}" />`
    : `<div class="avatar-fallback" style="background:${safeColor}">${monogram}</div>`

  return `
    <div class="avatar-wrap" style="border-color:${safeColor}">
      ${inner}
      <span class="presence-dot ${statusDotClass}" title="${escapeHtml(profile.onlineStatus.label)}"></span>
    </div>
  `
}

function renderPresenceSection(profile: UserProfileData, timeZone: string): string {
  const st = profile.onlineStatus
  let badgeClass = 'st-offline'
  let badgeIcon = '⚪'
  let badgeText = '离线'

  if (st.kind === 'online') {
    badgeClass = 'st-online'
    badgeIcon = '🟢'
    badgeText = '当前在线'
  } else if (st.kind === 'active_recent') {
    badgeClass = 'st-active'
    badgeIcon = '🟡'
    badgeText = '近期活跃'
  } else if (!st.isOfficialPresence) {
    badgeClass = 'st-info'
    badgeIcon = 'ℹ️'
    badgeText = '官方不公开在线态'
  }

  const detailItems: string[] = []
  if (st.isOfficialPresence) {
    if (st.lastOnlineAtSec) {
      detailItems.push(
        `<span>最近登录/在线：<b>${escapeHtml(formatDateTimeFromSec(st.lastOnlineAtSec, timeZone))}</b></span>`,
      )
      if (st.kind === 'offline') {
        const diffSec = Math.max(0, Math.floor(profile.fetchedAtMs / 1000) - st.lastOnlineAtSec)
        detailItems.push(`<span class="st-sub">${escapeHtml(formatRelativeTimeZh(diffSec))}前</span>`)
      }
    } else {
      detailItems.push(`<span>${escapeHtml(st.label)}</span>`)
    }
  } else {
    if (st.lastActivityAtSec && st.lastActivitySource === 'submission') {
      detailItems.push(
        `<span>最近公开提交：<b>${escapeHtml(formatDateTimeFromSec(st.lastActivityAtSec, timeZone))}</b>${st.lastActivityDetail ? ` · ${escapeHtml(st.lastActivityDetail)}` : ''}</span>`,
      )
    } else if (st.lastActivityAtSec && st.lastActivitySource === 'contest') {
      detailItems.push(
        `<span>最近参赛时间：<b>${escapeHtml(formatDateTimeFromSec(st.lastActivityAtSec, timeZone))}</b>${st.lastActivityDetail ? ` · ${escapeHtml(st.lastActivityDetail)}` : ''}</span>`,
      )
    } else if (profile.lastCompetedDate) {
      detailItems.push(`<span>最近参赛：<b>${escapeHtml(profile.lastCompetedDate)}</b></span>`)
    } else {
      detailItems.push('<span>近 30 天无公开提交记录</span>')
    }
    if (profile.lastCompetedDate && st.lastActivitySource === 'submission') {
      detailItems.push(`<span class="st-sub">最近参赛：${escapeHtml(profile.lastCompetedDate)}</span>`)
    }
  }

  return `
    <div class="presence-bar ${badgeClass}">
      <div class="presence-left">
        <span class="presence-pill ${badgeClass}">${badgeIcon} ${escapeHtml(badgeText)}</span>
        <span class="presence-title">${profile.platform === 'codeforces' ? '登录状态' : '活跃状态'}</span>
      </div>
      <div class="presence-right">
        ${detailItems.join('<span class="sep">·</span>')}
      </div>
    </div>
  `
}

function getRatingColorForPlatform(platform: UserProfilePlatform, rating: number): string {
  return platform === 'codeforces'
    ? resolveCodeforcesRankStyle(rating).color
    : resolveAtCoderRankStyle(rating).color
}

function renderRatingChartSvg(
  profile: UserProfileData,
  theme: ScoreboardTheme,
  timeZone: string,
): string {
  const history = profile.ratingHistory
  if (history.length < 2) return ''

  const isDark = theme === 'dark'
  const W = 776
  const H = 232
  const padL = 52
  const padR = 22
  const padT = 26
  const padB = 30
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const ratings = history.map((h) => h.newRating)
  const rawMin = Math.min(...ratings)
  const rawMax = Math.max(...ratings)
  const yMin = Math.max(0, Math.floor((rawMin - 150) / 200) * 200)
  const yMax = Math.max(yMin + 400, Math.ceil((rawMax + 200) / 200) * 200)
  const ySpan = Math.max(1, yMax - yMin)

  const minTs = history[0].timestampSec
  const maxTs = history[history.length - 1].timestampSec
  const useIndexX = maxTs <= minTs

  const xOf = (idx: number, ts: number): number => {
    const ratio = useIndexX ? idx / Math.max(1, history.length - 1) : (ts - minTs) / (maxTs - minTs)
    return padL + ratio * plotW
  }
  const yOf = (r: number): number => padT + ((yMax - r) / ySpan) * plotH

  // Background rating color bands
  const bands = profile.platform === 'codeforces' ? CF_BANDS : AT_BANDS
  const bandRects = bands
    .map((b) => {
      const lo = Math.max(yMin, b.min)
      const hi = Math.min(yMax, b.max)
      if (hi <= lo) return ''
      const yTop = yOf(hi)
      const yBot = yOf(lo)
      return `<rect x="${padL}" y="${yTop.toFixed(1)}" width="${plotW}" height="${Math.max(0, yBot - yTop).toFixed(1)}" fill="${isDark ? b.darkBg : b.lightBg}" />`
    })
    .join('')

  // Horizontal grid lines & Y ticks
  const step = ySpan <= 800 ? 200 : ySpan <= 1800 ? 400 : 500
  const firstTick = Math.ceil(yMin / step) * step
  const gridLines: string[] = []
  const gridStroke = isDark ? 'rgba(148,163,184,0.18)' : 'rgba(100,116,139,0.2)'
  const axisText = isDark ? '#94a3b8' : '#475569'
  for (let v = firstTick; v <= yMax; v += step) {
    const y = yOf(v)
    gridLines.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${gridStroke}" stroke-width="1" stroke-dasharray="3 3" />`,
      `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="${axisText}" font-size="11" font-weight="600">${v}</text>`,
    )
  }

  // Downsample curve points gently only when user has 200+ contests, keeping peak and recent 15 points exact
  let peakIdx = 0
  for (let i = 1; i < history.length; i++) {
    if (history[i].newRating >= history[peakIdx].newRating) peakIdx = i
  }
  const pts = history.map((item, idx) => ({
    x: xOf(idx, item.timestampSec),
    y: yOf(item.newRating),
    rating: item.newRating,
    idx,
  }))

  const polyline = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
  const areaPath = `M ${pts[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${pts
    .map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
    .join(' L ')} L ${pts[pts.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`

  const lineColor = isDark ? '#e2e8f0' : '#1e293b'
  const accentColor = safeAccentColor(profile.rankColor, '#3b82f6')

  // Highlight recent up to 6 points + peak point
  const dotIndices = new Set<number>([peakIdx, pts.length - 1])
  for (let i = Math.max(0, pts.length - 6); i < pts.length; i++) {
    dotIndices.add(i)
  }
  const dotsSvg = [...dotIndices]
    .sort((a, b) => a - b)
    .map((idx) => {
      const p = pts[idx]
      const isLast = idx === pts.length - 1
      const isPeak = idx === peakIdx
      const fill = safeAccentColor(getRatingColorForPlatform(profile.platform, p.rating), accentColor)
      const r = isLast ? 5.2 : isPeak ? 4.4 : 3.2
      return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${r}" fill="${fill}" stroke="${isDark ? '#0f172a' : '#ffffff'}" stroke-width="2" />`
    })
    .join('')

  // Peak annotation label positioned cleanly above peak dot with headroom
  const peakPt = pts[peakIdx]
  const peakAnchor = peakPt.x > W - 120 ? 'end' : peakPt.x < padL + 80 ? 'start' : 'middle'
  const peakLabelY = Math.max(14, peakPt.y - 11)
  const peakLabel = `<text x="${peakPt.x.toFixed(1)}" y="${peakLabelY.toFixed(1)}" text-anchor="${peakAnchor}" fill="${isDark ? '#f8fafc' : '#0f172a'}" font-size="11.5" font-weight="700">Peak ${peakPt.rating}</text>`

  // X-axis date labels (start, mid, end)
  const startDate = formatYmdFromSec(history[0].timestampSec, timeZone)
  const midDate = formatYmdFromSec(history[Math.floor(history.length / 2)].timestampSec, timeZone)
  const endDate = formatYmdFromSec(history[history.length - 1].timestampSec, timeZone)
  const xLabels = `
    <text x="${padL}" y="${H - 8}" text-anchor="start" fill="${axisText}" font-size="11">${escapeHtml(startDate)}</text>
    ${history.length >= 4 ? `<text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="${axisText}" font-size="11">${escapeHtml(midDate)}</text>` : ''}
    <text x="${W - padR}" y="${H - 8}" text-anchor="end" fill="${axisText}" font-size="11">${escapeHtml(endDate)}</text>
  `

  return `
    <section class="section-box">
      <div class="sec-head">
        <span class="sec-title">📈 Rating 变化趋势</span>
        <span class="sec-hint">共 ${history.length} 场 Rated 比赛 · 最高 ${rawMax} / 最低 ${rawMin}</span>
      </div>
      <div class="chart-frame">
        <svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Rating Chart">
          <defs>
            <linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="${accentColor}" stop-opacity="0.22" />
              <stop offset="100%" stop-color="${accentColor}" stop-opacity="0.02" />
            </linearGradient>
          </defs>
          ${bandRects}
          ${gridLines.join('')}
          <path d="${areaPath}" fill="url(#areaGrad)" />
          <polyline fill="none" stroke="${lineColor}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" points="${polyline}" />
          ${dotsSvg}
          ${peakLabel}
          ${xLabels}
          <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="none" stroke="${gridStroke}" stroke-width="1" />
        </svg>
      </div>
    </section>
  `
}

function renderRecentChangeRow(
  item: UserRatingChange,
  platform: UserProfilePlatform,
  timeZone: string,
): string {
  const newColor = safeAccentColor(getRatingColorForPlatform(platform, item.newRating), '#334155')
  const perfHtml =
    typeof item.performance === 'number'
      ? `<span class="perf-chip" style="border-color:${safeAccentColor(getRatingColorForPlatform(platform, item.performance), '#64748b')};color:${safeAccentColor(getRatingColorForPlatform(platform, item.performance), '#64748b')}">Perf ${item.performance}</span>`
      : ''

  return `
    <div class="change-row">
      <div class="ch-main">
        <div class="ch-contest">${escapeHtml(item.contestName)}</div>
        <div class="ch-meta">
          <span>${escapeHtml(formatYmdFromSec(item.timestampSec, timeZone))}</span>
          <span class="sep">·</span>
          <span>Rank <b>#${item.rank > 0 ? item.rank : '—'}</b></span>
          ${perfHtml}
        </div>
      </div>
      <div class="ch-rating">
        <div class="ch-transition">
          <span class="ch-old">${item.oldRating}</span>
          <span class="ch-arrow">→</span>
          <span class="ch-new" style="color:${newColor}">${item.newRating}</span>
        </div>
        <span class="delta-badge ${deltaClass(item.delta)}">${escapeHtml(formatDeltaText(item.delta))}</span>
      </div>
    </div>
  `
}

function buildStyles(theme: ScoreboardTheme, canvasWidth: number): string {
  const isDark = theme === 'dark'
  const bgPage = isDark ? '#0b1120' : '#eef2f6'
  const bgCard = isDark ? '#111827' : '#ffffff'
  const bgPanel = isDark ? '#172033' : '#f8fafc'
  const border = isDark ? 'rgba(148,163,184,0.22)' : '#d8e1ec'
  const borderSub = isDark ? 'rgba(148,163,184,0.14)' : '#e6edf5'
  const textPrimary = isDark ? '#f8fafc' : '#0f172a'
  const textSecondary = isDark ? '#cbd5e1' : '#334155'
  const textMuted = isDark ? '#94a3b8' : '#64748b'
  const lgmFirstColor = isDark ? '#f8fafc' : '#0f172a'

  return `
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: ${canvasWidth}px;
      background: ${bgPage};
      color: ${textPrimary};
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
      font-size: 15px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }
    #${PROFILE_ROOT_ID} {
      width: ${canvasWidth}px;
      padding: 16px;
    }
    .profile-card {
      background: ${bgCard};
      border: 1.5px solid ${border};
      border-radius: 18px;
      overflow: hidden;
      box-shadow: ${isDark ? '0 10px 28px rgba(0,0,0,0.4)' : '0 8px 24px rgba(15,23,42,0.08)'};
    }
    .accent-bar { height: 7px; width: 100%; }
    .hero {
      padding: 20px 22px 18px;
      display: flex;
      align-items: center;
      gap: 18px;
      border-bottom: 1px solid ${borderSub};
    }
    .avatar-wrap {
      position: relative;
      width: 104px;
      height: 104px;
      flex-shrink: 0;
      border-radius: 18px;
      border: 3px solid #64748b;
      padding: 3px;
      background: ${bgPanel};
    }
    .avatar-img, .avatar-fallback {
      width: 100%;
      height: 100%;
      border-radius: 13px;
      object-fit: cover;
      display: block;
    }
    .avatar-fallback {
      display: flex;
      align-items: center;
      justify-content: center;
      color: #ffffff;
      font-size: 42px;
      font-weight: 800;
    }
    .presence-dot {
      position: absolute;
      right: -4px;
      bottom: -4px;
      width: 22px;
      height: 22px;
      border-radius: 999px;
      border: 3px solid ${bgCard};
    }
    .dot-online { background: #10b981; }
    .dot-active { background: #f59e0b; }
    .dot-offline { background: ${isDark ? '#64748b' : '#94a3b8'}; }

    .hero-info {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .badge-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .plat-tag {
      display: inline-flex;
      align-items: center;
      padding: 3px 10px;
      border-radius: 7px;
      font-size: 12px;
      font-weight: 800;
      letter-spacing: 0.4px;
      color: #ffffff;
    }
    .plat-cf { background: linear-gradient(135deg, #1d4ed8, #2563eb); }
    .plat-at { background: linear-gradient(135deg, #0f172a, #334155); }
    .rank-pill {
      display: inline-flex;
      align-items: center;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12.5px;
      font-weight: 700;
      border: 1.5px solid transparent;
    }
    .handle-name {
      font-size: 30px;
      font-weight: 800;
      line-height: 1.18;
      letter-spacing: -0.3px;
      word-break: break-word;
    }
    .handle-lgm-first { color: ${lgmFirstColor}; }
    .sub-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 6px 12px;
      font-size: 13px;
      color: ${textSecondary};
    }
    .sub-meta span {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .sub-meta b { color: ${textPrimary}; font-weight: 700; }

    .rating-box {
      flex-shrink: 0;
      min-width: 184px;
      padding: 14px 16px;
      border-radius: 14px;
      background: ${bgPanel};
      border: 1px solid ${borderSub};
      text-align: right;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .rating-label {
      font-size: 12px;
      font-weight: 600;
      color: ${textMuted};
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    .rating-main-row {
      display: flex;
      align-items: baseline;
      justify-content: flex-end;
      gap: 8px;
    }
    .rating-num {
      font-size: 38px;
      font-weight: 900;
      line-height: 1.05;
      font-variant-numeric: tabular-nums;
    }
    .rating-unrated {
      font-size: 24px;
      font-weight: 800;
      color: ${textMuted};
    }
    .rating-max {
      font-size: 13px;
      color: ${textSecondary};
      font-variant-numeric: tabular-nums;
    }
    .rating-max b { font-weight: 800; }

    .presence-bar {
      padding: 11px 22px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px 14px;
      border-bottom: 1px solid ${borderSub};
      background: ${bgPanel};
      font-size: 13.5px;
    }
    .presence-bar.st-online {
      background: ${isDark ? 'rgba(16,185,129,0.12)' : '#ecfdf5'};
    }
    .presence-bar.st-active {
      background: ${isDark ? 'rgba(245,158,11,0.12)' : '#fffbeb'};
    }
    .presence-left {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .presence-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12.5px;
      font-weight: 700;
    }
    .presence-pill.st-online {
      background: ${isDark ? 'rgba(16,185,129,0.22)' : '#d1fae5'};
      color: ${isDark ? '#34d399' : '#047857'};
    }
    .presence-pill.st-active {
      background: ${isDark ? 'rgba(245,158,11,0.22)' : '#fef3c7'};
      color: ${isDark ? '#fbbf24' : '#b45309'};
    }
    .presence-pill.st-offline, .presence-pill.st-info {
      background: ${isDark ? 'rgba(148,163,184,0.18)' : '#e2e8f0'};
      color: ${isDark ? '#cbd5e1' : '#334155'};
    }
    .presence-title {
      font-size: 12.5px;
      font-weight: 600;
      color: ${textMuted};
    }
    .presence-right {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      color: ${textSecondary};
      font-variant-numeric: tabular-nums;
    }
    .presence-right b { color: ${textPrimary}; font-weight: 700; }
    .st-sub { color: ${textMuted}; font-size: 12.5px; }

    .section-box {
      padding: 16px 22px;
      border-bottom: 1px solid ${borderSub};
    }
    .sec-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 12px;
    }
    .sec-title {
      font-size: 15px;
      font-weight: 800;
      color: ${textPrimary};
    }
    .sec-hint {
      font-size: 12.5px;
      color: ${textMuted};
      font-variant-numeric: tabular-nums;
    }
    .chart-frame {
      background: ${bgPanel};
      border: 1px solid ${borderSub};
      border-radius: 12px;
      padding: 6px;
      overflow: hidden;
    }
    .chart-frame svg { display: block; width: 100%; height: auto; }

    .changes-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .change-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding: 11px 14px;
      border-radius: 12px;
      background: ${bgPanel};
      border: 1px solid ${borderSub};
    }
    .ch-main {
      flex: 1;
      min-width: 0;
    }
    .ch-contest {
      font-size: 14.5px;
      font-weight: 700;
      color: ${textPrimary};
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .ch-meta {
      margin-top: 3px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      font-size: 12.5px;
      color: ${textMuted};
      font-variant-numeric: tabular-nums;
    }
    .ch-meta b { color: ${textSecondary}; font-weight: 700; }
    .perf-chip {
      display: inline-flex;
      align-items: center;
      padding: 1px 7px;
      border-radius: 6px;
      border: 1px solid;
      font-size: 11.5px;
      font-weight: 700;
    }
    .ch-rating {
      flex-shrink: 0;
      display: flex;
      align-items: center;
      gap: 10px;
      font-variant-numeric: tabular-nums;
    }
    .ch-transition {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 15px;
      font-weight: 700;
    }
    .ch-old { color: ${textMuted}; font-weight: 600; }
    .ch-arrow { color: ${textMuted}; font-size: 13px; }
    .ch-new { font-weight: 800; }
    .delta-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 56px;
      padding: 3px 9px;
      border-radius: 8px;
      font-size: 13.5px;
      font-weight: 800;
      font-variant-numeric: tabular-nums;
    }
    .delta-up {
      background: ${isDark ? 'rgba(16,185,129,0.22)' : '#dcfce7'};
      color: ${isDark ? '#34d399' : '#15803d'};
    }
    .delta-down {
      background: ${isDark ? 'rgba(239,68,68,0.22)' : '#fee2e2'};
      color: ${isDark ? '#f87171' : '#b91c1c'};
    }
    .delta-flat {
      background: ${isDark ? 'rgba(148,163,184,0.18)' : '#e2e8f0'};
      color: ${textMuted};
    }

    .empty-changes {
      padding: 20px;
      text-align: center;
      border-radius: 12px;
      background: ${bgPanel};
      border: 1px dashed ${border};
      color: ${textMuted};
      font-size: 13.5px;
    }

    .card-footer {
      padding: 11px 22px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 12px;
      color: ${textMuted};
      background: ${bgCard};
    }
    .sep { opacity: 0.5; }
  `
}

/**
 * Renders a Codeforces or AtCoder user profile into a self-contained, CSP-hardened
 * 840px portrait-friendly HTML document with embedded avatar, rating trend SVG, and recent changes.
 */
export function renderUserProfileHtml(
  profile: UserProfileData,
  options: RenderUserProfileHtmlOptions = {},
): RenderedUserProfileHtml {
  const theme: ScoreboardTheme = options.theme === 'dark' ? 'dark' : 'light'
  const timeZone = options.timeZone ?? 'Asia/Shanghai'
  const generatedAtMs = options.generatedAtMs ?? profile.fetchedAtMs
  const accentColor = safeAccentColor(profile.rankColor, '#3b82f6')
  const maxColor = safeAccentColor(profile.maxRankColor, accentColor)

  const platformBadge =
    profile.platform === 'codeforces'
      ? '<span class="plat-tag plat-cf">CODEFORCES</span>'
      : `<span class="plat-tag plat-at">ATCODER · ${profile.contestType === 'heuristic' ? 'HEURISTIC' : 'ALGORITHM'}</span>`

  const rankPill = `<span class="rank-pill" style="color:${accentColor};border-color:${accentColor};background:${theme === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(15,23,42,0.03)'}">${escapeHtml(profile.rankTitle)}</span>`

  const subMetaItems: string[] = []
  if (profile.fullName) subMetaItems.push(`<span>👤 <b>${escapeHtml(profile.fullName)}</b></span>`)
  if (profile.organization) subMetaItems.push(`<span>🏛️ ${escapeHtml(profile.organization)}</span>`)
  if (profile.country || profile.city) {
    const loc = [profile.country, profile.city].filter(Boolean).join(', ')
    subMetaItems.push(`<span>🌍 ${escapeHtml(loc)}</span>`)
  }
  if (profile.globalRank) {
    subMetaItems.push(`<span>🏅 Rank <b>${escapeHtml(profile.globalRank)}</b></span>`)
  }
  subMetaItems.push(`<span>🏁 Rated <b>${profile.ratedMatches}</b> 场</span>`)
  if (typeof profile.contribution === 'number') {
    const sign = profile.contribution > 0 ? `+${profile.contribution}` : String(profile.contribution)
    subMetaItems.push(`<span>⭐ 贡献 <b>${escapeHtml(sign)}</b></span>`)
  }
  if (typeof profile.friendOfCount === 'number' && profile.friendOfCount > 0) {
    subMetaItems.push(`<span>👥 关注 <b>${profile.friendOfCount}</b></span>`)
  }

  const latestDeltaBadge =
    profile.latestDelta !== null
      ? `<span class="delta-badge ${deltaClass(profile.latestDelta)}">${escapeHtml(formatDeltaText(profile.latestDelta))}</span>`
      : ''

  const ratingBoxHtml =
    profile.rating !== null
      ? `
        <div class="rating-box">
          <div class="rating-label">Current Rating</div>
          <div class="rating-main-row">
            <span class="rating-num" style="color:${accentColor}">${profile.rating}</span>
            ${latestDeltaBadge}
          </div>
          <div class="rating-max">
            最高 <b style="color:${maxColor}">${profile.maxRating ?? profile.rating}</b>${profile.maxRankTitle ? ` · ${escapeHtml(profile.maxRankTitle)}` : ''}
          </div>
        </div>
      `
      : `
        <div class="rating-box">
          <div class="rating-label">Current Rating</div>
          <div class="rating-main-row">
            <span class="rating-unrated">Unrated</span>
          </div>
          <div class="rating-max">暂无 Rating 记录</div>
        </div>
      `

  const chartHtml = renderRatingChartSvg(profile, theme, timeZone)

  const recentBody =
    profile.recentChanges.length > 0
      ? `<div class="changes-list">${profile.recentChanges
          .map((item) => renderRecentChangeRow(item, profile.platform, timeZone))
          .join('')}</div>`
      : `<div class="empty-changes">暂无 Rated 比赛 Rating 变化记录</div>`

  const recentSection = `
    <section class="section-box">
      <div class="sec-head">
        <span class="sec-title">🏆 最近 Rating 变化</span>
        <span class="sec-hint">${profile.recentChanges.length > 0 ? `展示最近 ${profile.recentChanges.length} 场（共 ${profile.ratingHistory.length} 场）` : '0 场'}</span>
      </div>
      ${recentBody}
    </section>
  `

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;" />
  <title>LuckyACM · ${escapeHtml(profile.handle)}</title>
  <style>${buildStyles(theme, CANVAS_WIDTH)}</style>
</head>
<body>
  <main id="${PROFILE_ROOT_ID}">
    <article class="profile-card">
      <div class="accent-bar" style="background:${accentColor}"></div>
      <header class="hero">
        ${renderAvatarHtml(profile)}
        <div class="hero-info">
          <div class="badge-row">
            ${platformBadge}
            ${rankPill}
          </div>
          <h1 class="handle-name">${renderHandleDisplay(profile)}</h1>
          <div class="sub-meta">${subMetaItems.join('')}</div>
        </div>
        ${ratingBoxHtml}
      </header>
      ${renderPresenceSection(profile, timeZone)}
      ${chartHtml}
      ${recentSection}
      <footer class="card-footer">
        <span>🔗 ${escapeHtml(profile.profileUrl.replace(/^https?:\/\//, ''))}</span>
        <span>LuckyACM <span class="sep">·</span> 更新于 ${escapeHtml(formatShortDateTime(Math.floor(generatedAtMs / 1000), timeZone))}</span>
      </footer>
    </article>
  </main>
</body>
</html>`

  return {
    html,
    suggestedWidth: CANVAS_WIDTH,
    rootId: PROFILE_ROOT_ID,
  }
}
