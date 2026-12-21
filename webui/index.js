// Plain ES module, zero build step: React and SDK come from LuckyLilliaBot WebUI's import map.
import { createElement as h, useCallback, useEffect, useState } from 'react'
import {
  SchemaSettings,
  SelectInput,
  StatusNotice,
  usePluginContext,
} from '@luckylillia-dev/plugin-sdk/webui'

const API_BASE = '/api/lucky-acm'
const POLL_STATUS_MS = 10_000
const CONSOLE_PAGE_ORDER = 58
const DASHBOARD_CARD_ORDER = 68

const TABS = [
  { id: 'groups', label: '分群配置与 AI 对话调参' },
  { id: 'contests', label: '在线比赛日程' },
  { id: 'scoreboard', label: 'ICPC/CCPC 实时外榜' },
  { id: 'users', label: 'CF / AT 用户查询' },
  { id: 'daily', label: '每日一题与随机推题' },
  { id: 'judge', label: 'AI 做法判定与日志' },
  { id: 'backup', label: '状态备份与持久化' },
]

const PLATFORM_OPTIONS = [
  { id: 'codeforces', label: 'Codeforces' },
  { id: 'atcoder', label: 'AtCoder' },
  { id: 'nowcoder', label: '牛客竞赛' },
  { id: 'luogu', label: '洛谷' },
  { id: 'xcpcio', label: 'XCPCIO' },
]

const DAILY_MODE_OPTIONS = [
  { value: 'oj-search', label: '在线 OJ 题库随机搜题' },
  { value: 'ai-generate', label: '由 AI 插件自主出题' },
]

const DAILY_SOURCE_OPTIONS = [
  { value: 'codeforces', label: 'Codeforces' },
  { value: 'luogu', label: '洛谷 (Luogu)' },
  { value: 'atcoder', label: 'AtCoder' },
  { value: 'any', label: '自动随机 (CF/洛谷/AT)' },
]

const TAG_MATCH_OPTIONS = [
  { value: 'any', label: '命中任一标签 (OR)' },
  { value: 'all', label: '同时包含全部标签 (AND)' },
]

const SETTINGS_SECTIONS = [
  {
    title: '基础与权限设置',
    description: '总开关、时区、指令前缀及群聊 AI 自然语言配置权限',
    fields: ['enabled', 'timezone', 'commandName', 'allowNaturalLanguageConfig', 'requireAdminForConfig'],
  },
  {
    title: '在线比赛日程默认设置',
    description: '默认监控平台、推送时间、赛前提醒分钟数与缓存',
    fields: ['contests'],
  },
  {
    title: 'ICPC / CCPC 实时外榜设置',
    description: 'XCPCIO 数据源地址、外榜缓存 TTL 与默认返回条数',
    fields: ['scoreboard'],
  },
  {
    title: '每日一题默认设置',
    description: '默认推送时间、出题方式（OJ 搜题 / AI 出题）、标签筛选与隐藏、难度与去重历史',
    fields: ['dailyProblem'],
  },
  {
    title: 'CF / AtCoder 用户信息查询设置',
    description: '用户查询缓存 TTL、最近 Rating 变化场次数、图片/文本发送形式与视觉主题',
    fields: ['userProfile'],
  },
  {
    title: 'AI 做法判定与模型接入',
    description: '接入 LuckyGemini / LLBot AI 服务 (ctx.ai) 或 OpenAI 兼容接口',
    fields: ['judge', 'ai'],
  },
  {
    title: '网络与初始化群列表',
    description: 'HTTP 请求超时、User-Agent 与启动初始化群配置',
    fields: ['http', 'seedGroups'],
    collapsed: true,
  },
]

const TONES = {
  green: { bg: 'rgba(16,185,129,0.15)', fg: 'rgb(16,185,129)' },
  amber: { bg: 'rgba(245,158,11,0.16)', fg: 'rgb(217,119,6)' },
  red: { bg: 'rgba(239,68,68,0.15)', fg: 'rgb(239,68,68)' },
  blue: { bg: 'rgba(59,130,246,0.15)', fg: 'rgb(59,130,246)' },
  neutral: { bg: 'rgba(148,163,184,0.16)', fg: 'inherit' },
}

const STYLES = {
  card: {
    padding: 16,
    borderRadius: 14,
    border: '1px solid var(--border-color, rgba(148,163,184,0.22))',
    background: 'var(--bg-card, rgba(148,163,184,0.06))',
    display: 'grid',
    gap: 12,
  },
  input: {
    width: '100%',
    padding: '8px 12px',
    borderRadius: 10,
    border: '1px solid var(--border-color, rgba(148,163,184,0.28))',
    background: 'transparent',
    color: 'inherit',
    fontSize: 13,
  },
  textarea: {
    width: '100%',
    minHeight: 78,
    padding: '8px 12px',
    borderRadius: 10,
    border: '1px solid var(--border-color, rgba(148,163,184,0.28))',
    background: 'transparent',
    color: 'inherit',
    fontSize: 13,
    resize: 'vertical',
  },
  pre: {
    margin: 0,
    padding: 12,
    borderRadius: 10,
    background: 'rgba(148,163,184,0.1)',
    fontSize: 12,
    lineHeight: 1.55,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  grid2: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
    gap: 12,
  },
  grid4: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
    gap: 10,
  },
  rowWrap: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 8,
    alignItems: 'center',
  },
}

function Pill({ tone = 'neutral', children }) {
  const palette = TONES[tone] || TONES.neutral
  return h(
    'span',
    {
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        padding: '3px 9px',
        borderRadius: 999,
        fontSize: 12,
        fontWeight: 500,
        background: palette.bg,
        color: palette.fg,
      },
    },
    children,
  )
}

function HashLink({ page, className, children }) {
  const ctx = usePluginContext()
  return h('a', { href: ctx.pageHref(page), className }, children)
}

function FieldLabel({ label, children }) {
  return h(
    'label',
    { style: { display: 'grid', gap: 5, fontSize: 12 } },
    h('span', { className: 'text-theme-muted' }, label),
    children,
  )
}

function cloneEditableGroup(group) {
  if (!group) return null
  return {
    groupId: group.groupId,
    botSid: group.botSid || '',
    groupName: group.groupName || '',
    contestReminder: {
      ...(group.contestReminder || {}),
      platforms: [...(group.contestReminder?.platforms || [])],
    },
    scoreboard: {
      ...(group.scoreboard || {}),
      watchedKeywords: [...(group.scoreboard?.watchedKeywords || [])],
    },
    dailyProblem: {
      ...(group.dailyProblem || {}),
      tags: [...(group.dailyProblem?.tags || [])],
      hideTags:
        typeof group.dailyProblem?.hideTags === 'boolean' ? group.dailyProblem.hideTags : null,
    },
  }
}

function useAcmStatus(pollMs = POLL_STATUS_MS) {
  const ctx = usePluginContext()
  const [status, setStatus] = useState(null)
  const [error, setError] = useState('')

  const refresh = useCallback(async () => {
    try {
      const data = await ctx.api(`${API_BASE}/status`)
      setStatus(data)
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [ctx])

  useEffect(() => {
    let cancelled = false
    let timer = null

    const scheduleNext = () => {
      if (cancelled) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      timer = setTimeout(() => {
        void runCycle()
      }, pollMs)
    }

    const runCycle = async () => {
      if (cancelled) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      await refresh()
      scheduleNext()
    }

    const onVisibilityChange = () => {
      if (cancelled) return
      if (document.visibilityState === 'hidden') {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
      } else {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        void runCycle()
      }
    }

    void runCycle()
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [refresh, pollMs])

  return { status, error, refresh }
}

function GroupsTab({ status, onUpdated }) {
  const ctx = usePluginContext()
  const [groups, setGroups] = useState([])
  const [selectedId, setSelectedId] = useState('')
  const [newGroupId, setNewGroupId] = useState('')
  const [draft, setDraft] = useState(null)
  const [aiPrompt, setAiPrompt] = useState('')
  const [aiOutput, setAiOutput] = useState('')
  const [busy, setBusy] = useState(false)

  const loadGroups = useCallback(async () => {
    try {
      const data = await ctx.api(`${API_BASE}/groups`)
      const list = Array.isArray(data?.groups) ? data.groups : []
      setGroups(list)
      setSelectedId((prev) => {
        if (prev && list.some((g) => g.groupId === prev)) return prev
        return list[0]?.groupId ?? ''
      })
    } catch (err) {
      ctx.toast(`加载群列表失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    }
  }, [ctx])

  useEffect(() => {
    void loadGroups()
  }, [loadGroups])

  useEffect(() => {
    const found = groups.find((g) => g.groupId === selectedId)
    setDraft(cloneEditableGroup(found))
  }, [groups, selectedId])

  const createGroup = async () => {
    const id = newGroupId.trim()
    if (!id) return
    setBusy(true)
    try {
      await ctx.api(`${API_BASE}/groups/update`, {
        method: 'POST',
        body: { groupId: id, patch: {} },
      })
      setNewGroupId('')
      setSelectedId(id)
      await loadGroups()
      onUpdated?.()
      ctx.toast(`已添加群 ${id}`)
    } catch (err) {
      ctx.toast(`添加失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const saveDraft = async () => {
    if (!draft) return
    setBusy(true)
    try {
      const { changes } = await ctx.api(`${API_BASE}/groups/update`, {
        method: 'POST',
        body: {
          groupId: draft.groupId,
          patch: {
            botSid: draft.botSid || '',
            contestReminder: draft.contestReminder,
            scoreboard: draft.scoreboard,
            dailyProblem: draft.dailyProblem,
          },
        },
      })
      await loadGroups()
      onUpdated?.()
      ctx.toast(changes?.length ? `已保存（${changes.length} 项变更）` : '群配置已保存')
    } catch (err) {
      ctx.toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const removeGroup = async () => {
    if (!draft) return
    setBusy(true)
    try {
      await ctx.api(`${API_BASE}/groups/delete`, {
        method: 'POST',
        body: { groupId: draft.groupId },
      })
      setSelectedId('')
      await loadGroups()
      onUpdated?.()
      ctx.toast(`已移除群 ${draft.groupId}`)
    } catch (err) {
      ctx.toast(`删除失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const runAiConfig = async () => {
    if (!draft || !aiPrompt.trim()) return
    setBusy(true)
    try {
      const res = await ctx.api(`${API_BASE}/groups/ai-config`, {
        method: 'POST',
        body: { groupId: draft.groupId, instruction: aiPrompt.trim() },
      })
      setAiOutput(res.replyText || '')
      await loadGroups()
      onUpdated?.()
      ctx.toast('AI 配置指令已执行')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setAiOutput(`执行失败：${msg}`)
      ctx.toast(msg, 'error')
    } finally {
      setBusy(false)
    }
  }

  const botOptions = [
    { value: '', label: '自动选择在线机器人' },
    ...(status?.bots || []).map((b) => ({
      value: b.sid,
      label: `${b.name || b.selfId} (${b.sid})`,
    })),
  ]

  const hideTagsOptions = [
    {
      value: 'inherit',
      label: `跟随全局设置（当前：${status?.dailyHideTags ? '隐藏标签' : '显示标签'}）`,
    },
    { value: 'hide', label: '隐藏题目标签（防剧透算法分类）' },
    { value: 'show', label: '显示题目标签' },
  ]

  const togglePlatform = (plat) => {
    if (!draft) return
    const cur = new Set(draft.contestReminder.platforms || [])
    if (cur.has(plat)) {
      if (cur.size > 1) cur.delete(plat)
    } else {
      cur.add(plat)
    }
    setDraft({
      ...draft,
      contestReminder: { ...draft.contestReminder, platforms: [...cur] },
    })
  }

  return h(
    'div',
    { style: { display: 'grid', gap: 14 } },
    h(
      'div',
      { style: STYLES.card },
      h('div', { style: { fontWeight: 600, fontSize: 14 } }, '管理 QQ 群订阅'),
      h(
        'div',
        { style: STYLES.rowWrap },
        h('input', {
          style: { ...STYLES.input, maxWidth: 240 },
          placeholder: '输入 QQ 群号（如 123456789）',
          value: newGroupId,
          onChange: (e) => setNewGroupId(e.target.value),
        }),
        h(
          'button',
          { type: 'button', className: 'btn-primary', disabled: busy, onClick: createGroup },
          '添加群配置',
        ),
        h(
          'button',
          { type: 'button', className: 'btn-glass', disabled: busy, onClick: () => void loadGroups() },
          '刷新',
        ),
      ),
      groups.length > 0
        ? h(
            'div',
            { style: STYLES.rowWrap },
            groups.map((g) =>
              h(
                'button',
                {
                  key: g.groupId,
                  type: 'button',
                  className: selectedId === g.groupId ? 'btn-primary' : 'btn-glass',
                  onClick: () => setSelectedId(g.groupId),
                },
                `群 ${g.groupId}${g.contestReminder.enabled ? ' 📅' : ''}${g.dailyProblem.enabled ? ' 🎯' : ''}`,
              ),
            ),
          )
        : h('div', { className: 'text-theme-muted', style: { fontSize: 13 } }, '暂未配置任何群，可在上方输入群号添加或在 QQ 群内直接发送「配置每日一题 ...」。'),
    ),

    draft
      ? h(
          'div',
          { style: { display: 'grid', gap: 14 } },
          // AI natural language config panel
          h(
            'div',
            { style: STYLES.card },
            h('div', { style: { fontWeight: 600, fontSize: 14 } }, `🤖 AI 对话配置（群 ${draft.groupId}）`),
            h(
              'div',
              { className: 'text-theme-muted', style: { fontSize: 12 } },
              '支持与 QQ 群内完全一致的自然语言调参，例如：“每天9点推一道CF 1600-1900分的dp或图论题”或“改成让AI每天20点挑一道区域赛铜牌思维构造题”。',
            ),
            h('textarea', {
              style: STYLES.textarea,
              placeholder: '输入自然语言配置指令…',
              value: aiPrompt,
              onChange: (e) => setAiPrompt(e.target.value),
            }),
            h(
              'div',
              { style: STYLES.rowWrap },
              h(
                'button',
                { type: 'button', className: 'btn-primary', disabled: busy || !aiPrompt.trim(), onClick: runAiConfig },
                '通过 AI 解析并应用',
              ),
            ),
            aiOutput ? h('pre', { style: STYLES.pre }, aiOutput) : null,
          ),

          // Manual structured config panel
          h(
            'div',
            { style: STYLES.card },
            h(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
              h('div', { style: { fontWeight: 600, fontSize: 14 } }, `⚙️ 后台精细配置（群 ${draft.groupId}）`),
              h(
                'div',
                { style: STYLES.rowWrap },
                h('button', { type: 'button', className: 'btn-primary', disabled: busy, onClick: saveDraft }, '保存本群配置'),
                h('button', { type: 'button', className: 'btn-glass', disabled: busy, onClick: removeGroup }, '删除本群'),
              ),
            ),
            h(
              FieldLabel,
              { label: '发送机器人账号' },
              h(SelectInput, {
                value: draft.botSid || '',
                options: botOptions,
                onChange: (v) => setDraft({ ...draft, botSid: v }),
              }),
            ),
            h('div', { style: { fontWeight: 600, fontSize: 13, marginTop: 4 } }, '1. 每日比赛日程提醒'),
            h(
              'div',
              { style: STYLES.grid2 },
              h(
                'label',
                { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(draft.contestReminder.enabled),
                  onChange: (e) =>
                    setDraft({
                      ...draft,
                      contestReminder: { ...draft.contestReminder, enabled: e.target.checked },
                    }),
                }),
                '启用每日比赛提醒',
              ),
              h(
                'label',
                { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(draft.contestReminder.notifyWhenEmpty),
                  onChange: (e) =>
                    setDraft({
                      ...draft,
                      contestReminder: { ...draft.contestReminder, notifyWhenEmpty: e.target.checked },
                    }),
                }),
                '无比赛日仍发送通知',
              ),
              h(
                FieldLabel,
                { label: '每日推送时间 (HH:MM)' },
                h('input', {
                  style: STYLES.input,
                  value: draft.contestReminder.pushTime,
                  onChange: (e) =>
                    setDraft({
                      ...draft,
                      contestReminder: { ...draft.contestReminder, pushTime: e.target.value },
                    }),
                }),
              ),
              h(
                FieldLabel,
                { label: '赛前提醒提前分钟数 (0 关闭)' },
                h('input', {
                  type: 'number',
                  style: STYLES.input,
                  value: draft.contestReminder.preAlertMinutes,
                  onChange: (e) =>
                    setDraft({
                      ...draft,
                      contestReminder: {
                        ...draft.contestReminder,
                        preAlertMinutes: Number(e.target.value) || 0,
                      },
                    }),
                }),
              ),
            ),
            h(
              'div',
              { style: STYLES.rowWrap },
              PLATFORM_OPTIONS.map((p) => {
                const active = (draft.contestReminder.platforms || []).includes(p.id)
                return h(
                  'button',
                  {
                    key: p.id,
                    type: 'button',
                    className: active ? 'btn-primary' : 'btn-glass',
                    onClick: () => togglePlatform(p.id),
                  },
                  p.label,
                )
              }),
            ),

            h('div', { style: { fontWeight: 600, fontSize: 13, marginTop: 8 } }, '2. 每日一题推送设置'),
            h(
              'div',
              { style: STYLES.grid2 },
              h(
                'label',
                { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(draft.dailyProblem.enabled),
                  onChange: (e) =>
                    setDraft({
                      ...draft,
                      dailyProblem: { ...draft.dailyProblem, enabled: e.target.checked },
                    }),
                }),
                '启用每日一题定时推送',
              ),
              h(
                'label',
                { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(draft.dailyProblem.includeBrief),
                  onChange: (e) =>
                    setDraft({
                      ...draft,
                      dailyProblem: { ...draft.dailyProblem, includeBrief: e.target.checked },
                    }),
                }),
                '附带题意摘要',
              ),
              h(
                FieldLabel,
                { label: '推送时间 (HH:MM)' },
                h('input', {
                  style: STYLES.input,
                  value: draft.dailyProblem.pushTime,
                  onChange: (e) =>
                    setDraft({
                      ...draft,
                      dailyProblem: { ...draft.dailyProblem, pushTime: e.target.value },
                    }),
                }),
              ),
              h(
                FieldLabel,
                { label: '获取题目方式' },
                h(SelectInput, {
                  value: draft.dailyProblem.mode,
                  options: DAILY_MODE_OPTIONS,
                  onChange: (v) =>
                    setDraft({
                      ...draft,
                      dailyProblem: { ...draft.dailyProblem, mode: v },
                    }),
                }),
              ),
              h(
                FieldLabel,
                { label: 'OJ 题库来源（OJ 搜题模式）' },
                h(SelectInput, {
                  value: draft.dailyProblem.source,
                  options: DAILY_SOURCE_OPTIONS,
                  onChange: (v) =>
                    setDraft({
                      ...draft,
                      dailyProblem: { ...draft.dailyProblem, source: v },
                    }),
                }),
              ),
              h(
                FieldLabel,
                { label: '多标签匹配方式' },
                h(SelectInput, {
                  value: draft.dailyProblem.tagMatchMode,
                  options: TAG_MATCH_OPTIONS,
                  onChange: (v) =>
                    setDraft({
                      ...draft,
                      dailyProblem: { ...draft.dailyProblem, tagMatchMode: v },
                    }),
                }),
              ),
              h(
                FieldLabel,
                { label: '标签列表（逗号分隔，支持中英文）' },
                h('input', {
                  style: STYLES.input,
                  value: (draft.dailyProblem.tags || []).join(', '),
                  onChange: (e) =>
                    setDraft({
                      ...draft,
                      dailyProblem: {
                        ...draft.dailyProblem,
                        tags: e.target.value
                          .split(/[,，]+/)
                          .map((s) => s.trim())
                          .filter(Boolean),
                      },
                    }),
                }),
              ),
              h(
                FieldLabel,
                { label: '每日一题 / 随机推题标签显示' },
                h(SelectInput, {
                  value:
                    draft.dailyProblem.hideTags === true
                      ? 'hide'
                      : draft.dailyProblem.hideTags === false
                        ? 'show'
                        : 'inherit',
                  options: hideTagsOptions,
                  onChange: (v) =>
                    setDraft({
                      ...draft,
                      dailyProblem: {
                        ...draft.dailyProblem,
                        hideTags: v === 'hide' ? true : v === 'show' ? false : null,
                      },
                    }),
                }),
              ),
              h(
                FieldLabel,
                { label: 'CF / AtCoder 难度区间 (Min ~ Max)' },
                h(
                  'div',
                  { style: { display: 'flex', gap: 6 } },
                  h('input', {
                    type: 'number',
                    style: STYLES.input,
                    value: draft.dailyProblem.ratingMin,
                    onChange: (e) =>
                      setDraft({
                        ...draft,
                        dailyProblem: { ...draft.dailyProblem, ratingMin: Number(e.target.value) || 0 },
                      }),
                  }),
                  h('input', {
                    type: 'number',
                    style: STYLES.input,
                    value: draft.dailyProblem.ratingMax,
                    onChange: (e) =>
                      setDraft({
                        ...draft,
                        dailyProblem: { ...draft.dailyProblem, ratingMax: Number(e.target.value) || 0 },
                      }),
                  }),
                ),
              ),
              h(
                FieldLabel,
                { label: '洛谷难度区间 (1~7)' },
                h(
                  'div',
                  { style: { display: 'flex', gap: 6 } },
                  h('input', {
                    type: 'number',
                    min: 1,
                    max: 7,
                    style: STYLES.input,
                    value: draft.dailyProblem.luoguDifficultyMin,
                    onChange: (e) =>
                      setDraft({
                        ...draft,
                        dailyProblem: {
                          ...draft.dailyProblem,
                          luoguDifficultyMin: Number(e.target.value) || 1,
                        },
                      }),
                  }),
                  h('input', {
                    type: 'number',
                    min: 1,
                    max: 7,
                    style: STYLES.input,
                    value: draft.dailyProblem.luoguDifficultyMax,
                    onChange: (e) =>
                      setDraft({
                        ...draft,
                        dailyProblem: {
                          ...draft.dailyProblem,
                          luoguDifficultyMax: Number(e.target.value) || 5,
                        },
                      }),
                  }),
                ),
              ),
            ),
            h(
              FieldLabel,
              { label: 'AI 出题要求提示（AI 自主出题模式）' },
              h('textarea', {
                style: STYLES.textarea,
                value: draft.dailyProblem.aiRequirement || '',
                onChange: (e) =>
                  setDraft({
                    ...draft,
                    dailyProblem: { ...draft.dailyProblem, aiRequirement: e.target.value },
                  }),
              }),
            ),
            h('div', { style: { fontWeight: 600, fontSize: 13, marginTop: 8 } }, '3. 外榜绑定与关注'),
            h(
              'div',
              { style: STYLES.grid2 },
              h(
                FieldLabel,
                { label: '固定绑定 XCPCIO 路径（留空则自动检测进行中赛事）' },
                h('input', {
                  style: STYLES.input,
                  placeholder: '如 icpc/51st/shanghai',
                  value: draft.scoreboard.boundContestPath || '',
                  onChange: (e) =>
                    setDraft({
                      ...draft,
                      scoreboard: { ...draft.scoreboard, boundContestPath: e.target.value },
                    }),
                }),
              ),
              h(
                FieldLabel,
                { label: '默认关注的学校/队名/选手（逗号分隔）' },
                h('input', {
                  style: STYLES.input,
                  placeholder: '如 清华大学, 张三',
                  value: (draft.scoreboard.watchedKeywords || []).join(', '),
                  onChange: (e) =>
                    setDraft({
                      ...draft,
                      scoreboard: {
                        ...draft.scoreboard,
                        watchedKeywords: e.target.value
                          .split(/[,，]+/)
                          .map((s) => s.trim())
                          .filter(Boolean),
                      },
                    }),
                }),
              ),
            ),
          ),
        )
      : null,
  )
}

function ContestsTab() {
  const ctx = usePluginContext()
  const [scope, setScope] = useState('today')
  const [days, setDays] = useState(3)
  const [groupId, setGroupId] = useState('')
  const [output, setOutput] = useState('')
  const [loading, setLoading] = useState(false)

  const fetchList = async (forceRefresh = false) => {
    setLoading(true)
    try {
      const data = await ctx.api(`${API_BASE}/contests/fetch`, {
        method: 'POST',
        body: { scope, days, forceRefresh },
      })
      setOutput(data.formatted || '')
    } catch (err) {
      ctx.toast(`获取失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setLoading(false)
    }
  }

  const pushNow = async () => {
    if (!groupId.trim()) {
      ctx.toast('请先填写目标 QQ 群号', 'warning')
      return
    }
    setLoading(true)
    try {
      const res = await ctx.api(`${API_BASE}/contests/push`, {
        method: 'POST',
        body: { groupId: groupId.trim() },
      })
      setOutput(res.message || '')
      ctx.toast(res.sent ? `已推送今日比赛到群 ${groupId}` : '未找到在线机器人，推送失败', res.sent ? 'success' : 'warning')
    } catch (err) {
      ctx.toast(`推送失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setLoading(false)
    }
  }

  return h(
    'div',
    { style: STYLES.card },
    h('div', { style: { fontWeight: 600, fontSize: 14 } }, '📅 在线比赛日程查询与测试推送'),
    h(
      'div',
      { style: STYLES.rowWrap },
      h(
        'button',
        { type: 'button', className: scope === 'today' ? 'btn-primary' : 'btn-glass', onClick: () => setScope('today') },
        '今日比赛',
      ),
      h(
        'button',
        { type: 'button', className: scope === 'upcoming' ? 'btn-primary' : 'btn-glass', onClick: () => setScope('upcoming') },
        '未来几天',
      ),
      scope === 'upcoming'
        ? h('input', {
            type: 'number',
            min: 1,
            max: 30,
            style: { ...STYLES.input, width: 90 },
            value: days,
            onChange: (e) => setDays(Number(e.target.value) || 3),
          })
        : null,
      h('button', { type: 'button', className: 'btn-primary', disabled: loading, onClick: () => void fetchList(false) }, '查询日程'),
      h('button', { type: 'button', className: 'btn-glass', disabled: loading, onClick: () => void fetchList(true) }, '强制刷新'),
    ),
    h(
      'div',
      { style: STYLES.rowWrap },
      h('input', {
        style: { ...STYLES.input, maxWidth: 240 },
        placeholder: '立即推送到 QQ 群号',
        value: groupId,
        onChange: (e) => setGroupId(e.target.value),
      }),
      h('button', { type: 'button', className: 'btn-glass', disabled: loading, onClick: pushNow }, '推送今日比赛到群'),
    ),
    output ? h('pre', { style: STYLES.pre }, output) : h('div', { className: 'text-theme-muted', style: { fontSize: 13 } }, '点击「查询日程」获取 Codeforces / AtCoder / 牛客 / 洛谷 / XCPCIO 赛程。'),
  )
}

const BOARD_FORMAT_OPTIONS = [
  { value: 'auto', label: '自动识别（ICPC / CCPC 新赛制）' },
  { value: 'icpc', label: 'ICPC 经典赛制（固定题号列）' },
  { value: 'ccpc-new', label: 'CCPC 新赛制（动态题号揭示）' },
]

const BOARD_THEME_OPTIONS = [
  { value: 'light', label: '清爽亮色' },
  { value: 'dark', label: '深色电竞风' },
]

function ScoreboardTab() {
  const ctx = usePluginContext()
  const [contests, setContests] = useState([])
  const [contestInput, setContestInput] = useState('')
  const [keyword, setKeyword] = useState('')
  const [officialOnly, setOfficialOnly] = useState(false)
  const [formatMode, setFormatMode] = useState('auto')
  const [theme, setTheme] = useState('light')
  const [previewMode, setPreviewMode] = useState('image')
  const [output, setOutput] = useState('')
  const [htmlPreview, setHtmlPreview] = useState('')
  const [imageDataUrl, setImageDataUrl] = useState('')
  const [renderMeta, setRenderMeta] = useState(null)
  const [loading, setLoading] = useState(false)

  const loadContests = useCallback(async () => {
    setLoading(true)
    try {
      const data = await ctx.api(`${API_BASE}/scoreboard/contests?limit=15`)
      setContests(Array.isArray(data?.contests) ? data.contests : [])
    } catch (err) {
      ctx.toast(`拉取外榜索引失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setLoading(false)
    }
  }, [ctx])

  useEffect(() => {
    void loadContests()
  }, [loadContests])

  const queryBoard = async (forceRefresh = false) => {
    setLoading(true)
    try {
      const res = await ctx.api(`${API_BASE}/scoreboard/query`, {
        method: 'POST',
        body: {
          contestQuery: contestInput.trim() || undefined,
          keyword: keyword.trim() || undefined,
          officialOnly,
          formatMode,
          theme,
          includeImage: true,
          forceRefresh,
        },
      })
      setOutput(res.message || '')
      setHtmlPreview(res.html || '')
      setImageDataUrl(res.imageDataUrl || '')
      setRenderMeta({
        backend: res.renderBackend || null,
        width: res.imageWidth || null,
        height: res.imageHeight || null,
        durationMs: res.renderDurationMs ?? null,
        error: res.renderError || null,
      })
      if (!res.imageDataUrl && res.html && previewMode === 'image') {
        setPreviewMode('html')
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setOutput(`查询失败：${msg}`)
      setHtmlPreview('')
      setImageDataUrl('')
      setRenderMeta(null)
      ctx.toast(msg, 'error')
    } finally {
      setLoading(false)
    }
  }

  return h(
    'div',
    { style: { display: 'grid', gap: 14 } },
    h(
      'div',
      { style: STYLES.card },
      h('div', { style: { fontWeight: 600, fontSize: 14 } }, '🏆 ICPC / CCPC 新赛制实时外榜渲染与查询'),
      h(
        'div',
        { style: STYLES.grid2 },
        h(
          FieldLabel,
          { label: '赛事路径 / 关键词 / XCPCIO 链接（留空自动查进行中比赛）' },
          h('input', {
            style: STYLES.input,
            placeholder: '如 icpc/51st/shanghai 或 ccpc/12th/changchun',
            value: contestInput,
            onChange: (e) => setContestInput(e.target.value),
          }),
        ),
        h(
          FieldLabel,
          { label: '队名 / 学校 / 选手姓名关键词（留空展示 Top N）' },
          h('input', {
            style: STYLES.input,
            placeholder: '如 上海交通大学 或 队员姓名',
            value: keyword,
            onChange: (e) => setKeyword(e.target.value),
          }),
        ),
        h(
          FieldLabel,
          { label: '赛制展示模式' },
          h(SelectInput, {
            value: formatMode,
            options: BOARD_FORMAT_OPTIONS,
            onChange: (v) => setFormatMode(v),
          }),
        ),
        h(
          FieldLabel,
          { label: '图片视觉主题' },
          h(SelectInput, {
            value: theme,
            options: BOARD_THEME_OPTIONS,
            onChange: (v) => setTheme(v),
          }),
        ),
      ),
      h(
        'div',
        { style: STYLES.rowWrap },
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 } },
          h('input', {
            type: 'checkbox',
            checked: officialOnly,
            onChange: (e) => setOfficialOnly(e.target.checked),
          }),
          '仅显示正式队伍',
        ),
        h('button', { type: 'button', className: 'btn-primary', disabled: loading, onClick: () => void queryBoard(false) }, '查询并渲染榜单'),
        h('button', { type: 'button', className: 'btn-glass', disabled: loading, onClick: () => void queryBoard(true) }, '强制刷新'),
      ),
      renderMeta
        ? h(
            'div',
            { style: STYLES.rowWrap },
            renderMeta.backend
              ? h(
                  Pill,
                  { tone: 'green' },
                  `图片导出成功 · ${renderMeta.backend} (${renderMeta.width}×${renderMeta.height}, ${renderMeta.durationMs}ms)`,
                )
              : renderMeta.error
                ? h(Pill, { tone: 'amber' }, `图片导出回退纯文本：${renderMeta.error}`)
                : null,
            h(
              'button',
              {
                type: 'button',
                className: previewMode === 'image' ? 'btn-primary' : 'btn-glass',
                disabled: !imageDataUrl,
                onClick: () => setPreviewMode('image'),
              },
              '图片预览',
            ),
            h(
              'button',
              {
                type: 'button',
                className: previewMode === 'html' ? 'btn-primary' : 'btn-glass',
                disabled: !htmlPreview,
                onClick: () => setPreviewMode('html'),
              },
              'HTML 网页预览',
            ),
            h(
              'button',
              {
                type: 'button',
                className: previewMode === 'text' ? 'btn-primary' : 'btn-glass',
                disabled: !output,
                onClick: () => setPreviewMode('text'),
              },
              '纯文本回退',
            ),
          )
        : null,
      previewMode === 'image' && imageDataUrl
        ? h(
            'div',
            { style: { overflowX: 'auto', borderRadius: 12, border: '1px solid var(--border-color, rgba(148,163,184,0.22))', padding: 8 } },
            h('img', {
              src: imageDataUrl,
              alt: 'ICPC / CCPC 实时榜单',
              style: { display: 'block', maxWidth: '100%', height: 'auto', borderRadius: 8 },
            }),
          )
        : previewMode === 'html' && htmlPreview
          ? h('iframe', {
              title: 'LuckyACM 榜单 HTML 预览',
              srcDoc: htmlPreview,
              sandbox: '',
              style: {
                width: '100%',
                minHeight: 540,
                border: '1px solid var(--border-color, rgba(148,163,184,0.25))',
                borderRadius: 12,
                background: '#fff',
              },
            })
          : output
            ? h('pre', { style: STYLES.pre }, output)
            : null,
    ),
    h(
      'div',
      { style: STYLES.card },
      h('div', { style: { fontWeight: 600, fontSize: 14 } }, '进行中与近期 XCPCIO 赛事（点击快速填入）'),
      h(
        'div',
        { style: { display: 'grid', gap: 6 } },
        contests.map((c) =>
          h(
            'button',
            {
              key: c.path,
              type: 'button',
              className: 'btn-glass',
              style: { justifyContent: 'space-between', textAlign: 'left', display: 'flex', gap: 10 },
              onClick: () => setContestInput(c.path),
            },
            h('span', null, `${c.status === 'running' ? '🔴 ' : c.status === 'upcoming' ? '⏳ ' : '🏁 '}${c.name}`),
            h('span', { className: 'text-theme-muted', style: { fontSize: 12 } }, c.path),
          ),
        ),
      ),
    ),
  )
}

function DailyTab() {
  const ctx = usePluginContext()
  const [groupId, setGroupId] = useState('')
  const [modeOverride, setModeOverride] = useState('')
  const [dailyOutput, setDailyOutput] = useState('')
  const [randomQuery, setRandomQuery] = useState('')
  const [randomMode, setRandomMode] = useState('auto')
  const [randomSource, setRandomSource] = useState('')
  const [randomOutput, setRandomOutput] = useState('')
  const [loading, setLoading] = useState(false)

  const runDaily = async (push, forceRegenerate = false) => {
    if (push && !groupId.trim()) {
      ctx.toast('推送到群需要填写 QQ 群号', 'warning')
      return
    }
    setLoading(true)
    try {
      const endpoint = push ? `${API_BASE}/daily/push` : `${API_BASE}/daily/preview`
      const res = await ctx.api(endpoint, {
        method: 'POST',
        body: {
          groupId: groupId.trim() || 'preview',
          modeOverride: modeOverride || undefined,
          forceRegenerate,
        },
      })
      setDailyOutput(res.message || '')
      ctx.toast(
        push
          ? res.sent
            ? '当前周期每日一题已推送到群'
            : '生成成功但未找到在线机器人'
          : res.isCachedToday
            ? '已读取该群当前周期固定的每日一题'
            : forceRegenerate
              ? '已重新抽取当前周期每日一题'
              : '已生成当前周期每日一题',
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setDailyOutput(`执行失败：${msg}`)
      ctx.toast(msg, 'error')
    } finally {
      setLoading(false)
    }
  }

  const runRandom = async (push) => {
    if (push && !groupId.trim()) {
      ctx.toast('推送到群需要填写 QQ 群号', 'warning')
      return
    }
    setLoading(true)
    try {
      const res = await ctx.api(`${API_BASE}/problems/random`, {
        method: 'POST',
        body: {
          groupId: groupId.trim() || 'preview',
          query: randomQuery.trim() || undefined,
          mode: randomMode,
          source: randomSource || undefined,
          push,
        },
      })
      setRandomOutput(res.message || '')
      ctx.toast(push ? (res.sent ? '随机题目已推送到群' : '抽题成功但未找到在线机器人') : '已生成随机推题')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setRandomOutput(`随机推题失败：${msg}`)
      ctx.toast(msg, 'error')
    } finally {
      setLoading(false)
    }
  }

  return h(
    'div',
    { style: { display: 'grid', gap: 14 } },
    h(
      'div',
      { style: STYLES.card },
      h('div', { style: { fontWeight: 600, fontSize: 14 } }, '🎯 每日一题（按推送周期固定）'),
      h(
        'div',
        { className: 'text-theme-muted', style: { fontSize: 12 } },
        '以「本次推送到下次推送」为一个周期固定存储同一道每日一题，推送前重复请求始终返回当前周期题目，不会提前抽取下一期；并由 AI 总结完整题意与数据范围。如需重新抽取请点击「强制换题」。',
      ),
      h(
        'div',
        { style: STYLES.grid2 },
        h(
          FieldLabel,
          { label: '目标群号（预览时可留空）' },
          h('input', {
            style: STYLES.input,
            placeholder: '如 123456789',
            value: groupId,
            onChange: (e) => setGroupId(e.target.value),
          }),
        ),
        h(
          FieldLabel,
          { label: '出题方式覆盖（首次抽题或换题生效）' },
          h(SelectInput, {
            value: modeOverride,
            options: [{ value: '', label: '跟随该群配置' }, ...DAILY_MODE_OPTIONS],
            onChange: setModeOverride,
          }),
        ),
      ),
      h(
        'div',
        { style: STYLES.rowWrap },
        h('button', { type: 'button', className: 'btn-primary', disabled: loading, onClick: () => void runDaily(false, false) }, '查看 / 生成当前题'),
        h('button', { type: 'button', className: 'btn-glass', disabled: loading, onClick: () => void runDaily(false, true) }, '强制换题'),
        h('button', { type: 'button', className: 'btn-glass', disabled: loading, onClick: () => void runDaily(true, false) }, '推送当前题到群'),
      ),
      dailyOutput ? h('pre', { style: STYLES.pre }, dailyOutput) : null,
    ),
    h(
      'div',
      { style: STYLES.card },
      h('div', { style: { fontWeight: 600, fontSize: 14 } }, '🎲 随机推题（支持 Tag 搜索 & AI 自然语言搜索）'),
      h(
        'div',
        { className: 'text-theme-muted', style: { fontSize: 12 } },
        '不影响今日固定的每日一题。输入标签/难度（如 “cf dp 图论 1600-1900” 或 “洛谷 线段树 提高+”）自动走 OJ 搜题；输入自然语言（如 “找一道适合区域赛银牌的反悔贪心思维题”）自动走 AI 找题并核验原题。',
      ),
      h(
        'div',
        { style: STYLES.grid2 },
        h(
          FieldLabel,
          { label: '检索模式' },
          h(SelectInput, {
            value: randomMode,
            options: [
              { value: 'auto', label: '自动识别（标签 -> OJ / 自然语言 -> AI）' },
              { value: 'oj-tag', label: '强制 OJ 题库标签搜题' },
              { value: 'ai-nl', label: '强制 AI 自然语言找题' },
            ],
            onChange: setRandomMode,
          }),
        ),
        h(
          FieldLabel,
          { label: '题库来源（可选）' },
          h(SelectInput, {
            value: randomSource,
            options: [{ value: '', label: '自动 / 跟随群配置' }, ...DAILY_SOURCE_OPTIONS],
            onChange: setRandomSource,
          }),
        ),
      ),
      h(
        FieldLabel,
        { label: '标签/难度 或 AI 自然语言要求' },
        h('input', {
          style: STYLES.input,
          placeholder: '如：dp 图论 1600-1900  或  一道适合区域赛银牌的树形DP和贪心结合题',
          value: randomQuery,
          onChange: (e) => setRandomQuery(e.target.value),
        }),
      ),
      h(
        'div',
        { style: STYLES.rowWrap },
        h('button', { type: 'button', className: 'btn-primary', disabled: loading, onClick: () => void runRandom(false) }, '随机推一题'),
        h('button', { type: 'button', className: 'btn-glass', disabled: loading, onClick: () => void runRandom(true) }, '随机推题并发送到群'),
      ),
      randomOutput ? h('pre', { style: STYLES.pre }, randomOutput) : null,
    ),
  )
}

function JudgeAndLogsTab() {
  const ctx = usePluginContext()
  const [problemRef, setProblemRef] = useState('CF1A')
  const [approach, setApproach] = useState('')
  const [cardText, setCardText] = useState('')
  const [verdictText, setVerdictText] = useState('')
  const [logs, setLogs] = useState([])
  const [loading, setLoading] = useState(false)

  const loadLogs = useCallback(async () => {
    try {
      const data = await ctx.api(`${API_BASE}/logs`)
      setLogs(Array.isArray(data?.logs) ? data.logs : [])
    } catch {
      // Ignore
    }
  }, [ctx])

  useEffect(() => {
    void loadLogs()
  }, [loadLogs])

  const fetchProblem = async () => {
    if (!problemRef.trim()) return
    setLoading(true)
    try {
      const res = await ctx.api(`${API_BASE}/judge/select`, {
        method: 'POST',
        body: { groupId: 'webui-lab', targetRef: problemRef.trim() },
      })
      setCardText(res.cardText || '')
      ctx.toast('题目与题面拉取成功')
    } catch (err) {
      ctx.toast(`选题失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setLoading(false)
    }
  }

  const runJudge = async () => {
    if (!approach.trim()) return
    setLoading(true)
    try {
      const res = await ctx.api(`${API_BASE}/judge/evaluate`, {
        method: 'POST',
        body: {
          groupId: 'webui-lab',
          problemRef: problemRef.trim() || undefined,
          approach: approach.trim(),
        },
      })
      setVerdictText(res.replyText || '')
      void loadLogs()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setVerdictText(`判定失败：${msg}`)
      ctx.toast(msg, 'error')
    } finally {
      setLoading(false)
    }
  }

  return h(
    'div',
    { style: { display: 'grid', gap: 14 } },
    h(
      'div',
      { style: STYLES.card },
      h('div', { style: { fontWeight: 600, fontSize: 14 } }, '🧪 AI 做法判定实验室'),
      h(
        'div',
        { style: STYLES.rowWrap },
        h('input', {
          style: { ...STYLES.input, maxWidth: 320 },
          placeholder: '题号或 OJ 链接，如 CF1900C / P1001 / abc300_d',
          value: problemRef,
          onChange: (e) => setProblemRef(e.target.value),
        }),
        h('button', { type: 'button', className: 'btn-glass', disabled: loading, onClick: fetchProblem }, '拉取题面'),
      ),
      cardText ? h('pre', { style: STYLES.pre }, cardText) : null,
      h('textarea', {
        style: STYLES.textarea,
        placeholder: '输入你的算法做法简述，让 AI 教练对照原题约束与样例判定正确性…',
        value: approach,
        onChange: (e) => setApproach(e.target.value),
      }),
      h(
        'div',
        { style: STYLES.rowWrap },
        h('button', { type: 'button', className: 'btn-primary', disabled: loading || !approach.trim(), onClick: runJudge }, '提交 AI 判定'),
      ),
      verdictText ? h('pre', { style: STYLES.pre }, verdictText) : null,
    ),
    h(
      'div',
      { style: STYLES.card },
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
        h('div', { style: { fontWeight: 600, fontSize: 14 } }, '运行日志'),
        h(
          'div',
          { style: STYLES.rowWrap },
          h('button', { type: 'button', className: 'btn-glass', onClick: () => void loadLogs() }, '刷新'),
          h(
            'button',
            {
              type: 'button',
              className: 'btn-glass',
              onClick: async () => {
                await ctx.api(`${API_BASE}/logs/clear`, { method: 'POST' })
                setLogs([])
              },
            },
            '清空',
          ),
        ),
      ),
      h(
        'pre',
        { style: { ...STYLES.pre, maxHeight: 260, overflowY: 'auto' } },
        logs.length > 0
          ? logs
              .map((l) => `[${new Date(l.at).toLocaleTimeString()}] [${l.level.toUpperCase()}] ${l.message}`)
              .join('\n')
          : '暂无日志',
      ),
    ),
  )
}

function StateBackupTab({ status, onRestored }) {
  const ctx = usePluginContext()
  const [backups, setBackups] = useState([])
  const [persistence, setPersistence] = useState(status?.persistence || null)
  const [loading, setLoading] = useState(false)
  const [importText, setImportText] = useState('')
  const [importMode, setImportMode] = useState('merge')
  const [resultMsg, setResultMsg] = useState('')

  const loadBackups = useCallback(async () => {
    try {
      const res = await ctx.api(`${API_BASE}/state/backups`)
      setBackups(Array.isArray(res?.backups) ? res.backups : [])
      if (res?.persistence) setPersistence(res.persistence)
    } catch (err) {
      ctx.toast(`读取备份列表失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    }
  }, [ctx])

  useEffect(() => {
    void loadBackups()
  }, [loadBackups])

  const createBackup = async () => {
    setLoading(true)
    try {
      const res = await ctx.api(`${API_BASE}/state/backups/create`, {
        method: 'POST',
        body: { reason: 'manual' },
      })
      ctx.toast(`已创建快照：${res?.backup?.fileName || '成功'}`)
      await loadBackups()
    } catch (err) {
      ctx.toast(`创建快照失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setLoading(false)
    }
  }

  const exportJson = async () => {
    setLoading(true)
    try {
      const res = await ctx.api(`${API_BASE}/state/export`)
      const snapshot = res?.snapshot
      const content = JSON.stringify(snapshot, null, 2)
      const blob = new Blob([content], { type: 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      a.href = url
      a.download = `lucky-acm-state-${stamp}.json`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
      ctx.toast('已导出状态备份 JSON 文件')
    } catch (err) {
      ctx.toast(`导出失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setLoading(false)
    }
  }

  const handleFileChange = (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      setImportText(String(reader.result || ''))
    }
    reader.readAsText(file)
  }

  const runImport = async () => {
    if (!importText.trim()) return
    setLoading(true)
    setResultMsg('')
    try {
      const parsed = JSON.parse(importText)
      const res = await ctx.api(`${API_BASE}/state/import`, {
        method: 'POST',
        body: { snapshot: parsed, mode: importMode },
      })
      const summary = `导入完成（${res.mode === 'replace' ? '覆盖' : '合并'}）：群配置 ${res.groupsImported} 个、每日一题 ${res.dailyHistoryGroups} 群、随机推题 ${res.randomHistoryGroups} 群、选题会话 ${res.judgeSessionsImported} 个${res.preImportBackupFile ? `（导入前已自动备份：${res.preImportBackupFile}）` : ''}`
      setResultMsg(summary)
      ctx.toast('状态快照导入成功')
      await loadBackups()
      onRestored?.()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setResultMsg(`导入失败：${msg}`)
      ctx.toast(msg, 'error')
    } finally {
      setLoading(false)
    }
  }

  const restoreBackupFile = async (fileName, mode) => {
    setLoading(true)
    setResultMsg('')
    try {
      const res = await ctx.api(`${API_BASE}/state/backups/restore`, {
        method: 'POST',
        body: { fileName, mode },
      })
      const summary = `已从 ${fileName} 恢复（${mode === 'replace' ? '覆盖' : '合并'}）：群配置 ${res.groupsImported} 个、选题会话 ${res.judgeSessionsImported} 个`
      setResultMsg(summary)
      ctx.toast('本地快照恢复成功')
      await loadBackups()
      onRestored?.()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setResultMsg(`恢复失败：${msg}`)
      ctx.toast(msg, 'error')
    } finally {
      setLoading(false)
    }
  }

  const isPersistent = Boolean(persistence?.isPersistent ?? status?.persistence?.isPersistent)
  const dataDir = persistence?.dataDir || status?.dataDir || ''

  return h(
    'div',
    { style: { display: 'grid', gap: 14 } },
    h(
      'div',
      { style: STYLES.card },
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 } },
        h('div', { style: { fontWeight: 600, fontSize: 14 } }, '💾 持久化存储与无损更新状态'),
        h(
          Pill,
          { tone: isPersistent ? 'green' : 'red' },
          isPersistent ? '持久化正常（更新/重载保留数据）' : '警告：仅内存模式',
        ),
      ),
      h(
        'div',
        { className: 'text-theme-muted', style: { fontSize: 12, lineHeight: 1.6 } },
        dataDir
          ? `数据目录：${dataDir}`
          : '未检测到数据目录，当前数据仅保存在内存中。请确认使用 LuckyLilliaBot 9.x 并通过重载或本地安装更新插件。',
      ),
      h(
        'div',
        { className: 'text-theme-muted', style: { fontSize: 12, lineHeight: 1.6 } },
        '安全更新提示：更新插件时请直接上传新版本 .tgz「本地安装」覆盖，或使用 npm run update:remote / deploy:local 后点击「重载」，切勿勾选清空配置卸载重装。所有群配置、每日一题、随机推题、当前选题会话与 AI 题意摘要缓存均会自动落盘保留。',
      ),
      h(
        'div',
        { style: STYLES.rowWrap },
        h(
          'button',
          { type: 'button', className: 'btn-primary', disabled: loading || !isPersistent, onClick: createBackup },
          '立即创建本地快照',
        ),
        h(
          'button',
          { type: 'button', className: 'btn-glass', disabled: loading, onClick: exportJson },
          '导出 JSON 备份文件',
        ),
        h(
          'button',
          { type: 'button', className: 'btn-glass', disabled: loading, onClick: () => void loadBackups() },
          '刷新快照列表',
        ),
      ),
      resultMsg ? h(StatusNotice, null, resultMsg) : null,
    ),
    h(
      'div',
      { style: STYLES.card },
      h('div', { style: { fontWeight: 600, fontSize: 14 } }, `📦 自动与手动本地快照（共 ${backups.length} 份）`),
      backups.length === 0
        ? h('div', { className: 'text-theme-muted', style: { fontSize: 13 } }, '暂无本地快照（版本升级、远程无损更新与导入覆盖前会自动生成）。')
        : h(
            'div',
            { style: { display: 'grid', gap: 8 } },
            backups.map((b) =>
              h(
                'div',
                {
                  key: b.fileName,
                  style: {
                    padding: 10,
                    borderRadius: 10,
                    border: '1px solid var(--border-color, rgba(148,163,184,0.22))',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 8,
                  },
                },
                h(
                  'div',
                  null,
                  h('div', { style: { fontWeight: 600, fontSize: 13 } }, b.fileName),
                  h(
                    'div',
                    { className: 'text-theme-muted', style: { fontSize: 12 } },
                    `${new Date(b.createdAtMs).toLocaleString()} · 群 ${b.groupCount} · 选题 ${b.judgeSessionCount} · ${(b.sizeBytes / 1024).toFixed(1)} KB${b.pluginVersion ? ` · v${b.pluginVersion}` : ''}`,
                  ),
                ),
                h(
                  'div',
                  { style: STYLES.rowWrap },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'btn-glass',
                      disabled: loading,
                      onClick: () => void restoreBackupFile(b.fileName, 'merge'),
                    },
                    '合并恢复',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'btn-glass',
                      disabled: loading,
                      onClick: () => void restoreBackupFile(b.fileName, 'replace'),
                    },
                    '覆盖恢复',
                  ),
                ),
              ),
            ),
          ),
    ),
    h(
      'div',
      { style: STYLES.card },
      h('div', { style: { fontWeight: 600, fontSize: 14 } }, '📥 导入状态备份 JSON'),
      h(
        'div',
        { style: STYLES.rowWrap },
        h('input', { type: 'file', accept: '.json,application/json', onChange: handleFileChange }),
        h(SelectInput, {
          value: importMode,
          onChange: (v) => setImportMode(v),
          options: [
            { value: 'merge', label: '合并导入（推荐，保留其他群现有状态）' },
            { value: 'replace', label: '覆盖导入（自动先保存回滚快照）' },
          ],
        }),
        h(
          'button',
          { type: 'button', className: 'btn-primary', disabled: loading || !importText.trim(), onClick: runImport },
          '执行导入',
        ),
      ),
      h('textarea', {
        style: STYLES.textarea,
        placeholder: '选择上方备份文件或直接粘贴导出的 LuckyACM 状态 JSON…',
        value: importText,
        onChange: (e) => setImportText(e.target.value),
      }),
    ),
  )
}

function UserProfileTab() {
  const ctx = usePluginContext()
  const [platform, setPlatform] = useState('codeforces')
  const [contestType, setContestType] = useState('algo')
  const [handle, setHandle] = useState('')
  const [recentLimit, setRecentLimit] = useState(6)
  const [theme, setTheme] = useState('light')
  const [previewMode, setPreviewMode] = useState('image')
  const [profile, setProfile] = useState(null)
  const [output, setOutput] = useState('')
  const [htmlPreview, setHtmlPreview] = useState('')
  const [imageDataUrl, setImageDataUrl] = useState('')
  const [renderMeta, setRenderMeta] = useState(null)
  const [loading, setLoading] = useState(false)

  const queryUser = async (forceRefresh = false, override) => {
    const targetPlatform = override?.platform ?? platform
    const targetHandle = (override?.handle ?? handle).trim()
    const targetContestType = override?.contestType ?? contestType
    if (!targetHandle) {
      ctx.toast('请填写 Codeforces 或 AtCoder 用户名', 'warning')
      return
    }
    setLoading(true)
    try {
      const res = await ctx.api(`${API_BASE}/users/query`, {
        method: 'POST',
        body: {
          platform: targetPlatform,
          handle: targetHandle,
          contestType: targetPlatform === 'atcoder' ? targetContestType : undefined,
          recentLimit: Number(recentLimit) || 6,
          theme,
          includeImage: true,
          forceRefresh,
        },
      })
      setProfile(res.profile || null)
      setOutput(res.message || '')
      setHtmlPreview(res.html || '')
      setImageDataUrl(res.imageDataUrl || '')
      setRenderMeta({
        backend: res.renderBackend || null,
        width: res.imageWidth || null,
        height: res.imageHeight || null,
        durationMs: res.renderDurationMs ?? null,
        error: res.renderError || null,
      })
      if (!res.imageDataUrl && res.html && previewMode === 'image') {
        setPreviewMode('html')
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setProfile(null)
      setOutput(`查询失败：${msg}`)
      setHtmlPreview('')
      setImageDataUrl('')
      setRenderMeta(null)
      ctx.toast(msg, 'error')
    } finally {
      setLoading(false)
    }
  }

  return h(
    'div',
    { style: { display: 'grid', gap: 14 } },
    h(
      'div',
      { style: STYLES.card },
      h('div', { style: { fontWeight: 600, fontSize: 14 } }, '👤 Codeforces / AtCoder 用户资料与 Rating 变化查询'),
      h(
        'div',
        { style: STYLES.grid2 },
        h(
          FieldLabel,
          { label: '查询平台' },
          h(SelectInput, {
            value: platform,
            options: [
              { value: 'codeforces', label: 'Codeforces (CF)' },
              { value: 'atcoder', label: 'AtCoder (AT)' },
            ],
            onChange: (v) => setPlatform(v),
          }),
        ),
        h(
          FieldLabel,
          { label: platform === 'codeforces' ? 'Codeforces 用户名 (Handle)' : 'AtCoder 用户名' },
          h('input', {
            style: STYLES.input,
            placeholder: platform === 'codeforces' ? '如 tourist / jiangly / Benq' : '如 tourist / jiangly / chokudai',
            value: handle,
            onChange: (e) => setHandle(e.target.value),
            onKeyDown: (e) => {
              if (e.key === 'Enter') void queryUser(false)
            },
          }),
        ),
        platform === 'atcoder'
          ? h(
              FieldLabel,
              { label: 'AtCoder 赛制分类' },
              h(SelectInput, {
                value: contestType,
                options: [
                  { value: 'algo', label: 'Algorithm (ABC / ARC / AGC)' },
                  { value: 'heuristic', label: 'Heuristic (AHC)' },
                ],
                onChange: (v) => setContestType(v),
              }),
            )
          : h(
              FieldLabel,
              { label: '展示最近 Rating 变化场次数（1~15）' },
              h('input', {
                type: 'number',
                min: 1,
                max: 15,
                style: STYLES.input,
                value: recentLimit,
                onChange: (e) => setRecentLimit(Number(e.target.value) || 6),
              }),
            ),
        h(
          FieldLabel,
          { label: '卡片视觉主题' },
          h(SelectInput, {
            value: theme,
            options: BOARD_THEME_OPTIONS,
            onChange: (v) => setTheme(v),
          }),
        ),
      ),
      h(
        'div',
        { style: STYLES.rowWrap },
        platform === 'atcoder'
          ? h(
              'label',
              { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
              h('span', { className: 'text-theme-muted' }, '最近场次：'),
              h('input', {
                type: 'number',
                min: 1,
                max: 15,
                style: { ...STYLES.input, width: 72 },
                value: recentLimit,
                onChange: (e) => setRecentLimit(Number(e.target.value) || 6),
              }),
            )
          : null,
        h(
          'button',
          { type: 'button', className: 'btn-primary', disabled: loading, onClick: () => void queryUser(false) },
          loading ? '查询中…' : '查询用户信息',
        ),
        h(
          'button',
          { type: 'button', className: 'btn-glass', disabled: loading, onClick: () => void queryUser(true) },
          '强制刷新',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-glass',
            disabled: loading,
            onClick: () => {
              setPlatform('codeforces')
              setHandle('tourist')
              void queryUser(false, { platform: 'codeforces', handle: 'tourist' })
            },
          },
          '示例：CF tourist',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-glass',
            disabled: loading,
            onClick: () => {
              setPlatform('atcoder')
              setContestType('algo')
              setHandle('jiangly')
              void queryUser(false, { platform: 'atcoder', handle: 'jiangly', contestType: 'algo' })
            },
          },
          '示例：AT jiangly',
        ),
      ),
      renderMeta
        ? h(
            'div',
            { style: STYLES.rowWrap },
            renderMeta.backend
              ? h(
                  Pill,
                  { tone: 'green' },
                  `卡片渲染成功 · ${renderMeta.backend} (${renderMeta.width}×${renderMeta.height}, ${renderMeta.durationMs}ms)`,
                )
              : renderMeta.error
                ? h(Pill, { tone: 'amber' }, `卡片渲染回退文本：${renderMeta.error}`)
                : null,
            h(
              'button',
              {
                type: 'button',
                className: previewMode === 'image' ? 'btn-primary' : 'btn-glass',
                disabled: !imageDataUrl,
                onClick: () => setPreviewMode('image'),
              },
              '图片卡片',
            ),
            h(
              'button',
              {
                type: 'button',
                className: previewMode === 'html' ? 'btn-primary' : 'btn-glass',
                disabled: !htmlPreview,
                onClick: () => setPreviewMode('html'),
              },
              'HTML 预览',
            ),
            h(
              'button',
              {
                type: 'button',
                className: previewMode === 'text' ? 'btn-primary' : 'btn-glass',
                disabled: !output,
                onClick: () => setPreviewMode('text'),
              },
              '头像与纯文本',
            ),
          )
        : null,
      previewMode === 'image' && imageDataUrl
        ? h(
            'div',
            { style: { overflowX: 'auto', borderRadius: 12, border: '1px solid var(--border-color, rgba(148,163,184,0.22))', padding: 8 } },
            h('img', {
              src: imageDataUrl,
              alt: profile ? `${profile.platform} ${profile.handle}` : '用户信息卡片',
              style: { display: 'block', maxWidth: '100%', height: 'auto', borderRadius: 8 },
            }),
          )
        : previewMode === 'html' && htmlPreview
          ? h('iframe', {
              title: 'LuckyACM 用户卡片 HTML 预览',
              srcDoc: htmlPreview,
              sandbox: '',
              style: {
                width: '100%',
                minHeight: 540,
                border: '1px solid var(--border-color, rgba(148,163,184,0.25))',
                borderRadius: 12,
                background: '#fff',
              },
            })
          : output
            ? h(
                'div',
                { style: { display: 'grid', gap: 10 } },
                profile?.avatar?.dataUri || profile?.avatar?.url
                  ? h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 12 } },
                      h('img', {
                        src: profile.avatar.dataUri || profile.avatar.url,
                        alt: profile.handle,
                        style: {
                          width: 72,
                          height: 72,
                          borderRadius: 14,
                          objectFit: 'cover',
                          border: `2px solid ${profile.rankColor || '#64748b'}`,
                        },
                      }),
                      h(
                        'div',
                        { style: { display: 'grid', gap: 4 } },
                        h('div', { style: { fontSize: 16, fontWeight: 700 } }, profile.handle),
                        h(
                          'div',
                          { style: STYLES.rowWrap },
                          h(Pill, { tone: 'blue' }, profile.rating !== null ? `Rating ${profile.rating}` : 'Unrated'),
                          h(
                            Pill,
                            {
                              tone:
                                profile.onlineStatus?.kind === 'online'
                                  ? 'green'
                                  : profile.onlineStatus?.kind === 'active_recent'
                                    ? 'amber'
                                    : 'neutral',
                            },
                            profile.onlineStatus?.label || '未知',
                          ),
                        ),
                      ),
                    )
                  : null,
                h('pre', { style: STYLES.pre }, output),
              )
            : h(
                'div',
                { className: 'text-theme-muted', style: { fontSize: 13 } },
                '输入 Codeforces 或 AtCoder 用户名即可查询头像、Rating、登录/活跃状态与最近 Rating 变化曲线；QQ 群内支持指令「cf <用户名>」「at <用户名>」「查用户 cf|at <用户名>」。',
              ),
    ),
  )
}

function LuckyAcmConsolePage() {
  const { status, error, refresh } = useAcmStatus(POLL_STATUS_MS)
  const [activeTab, setActiveTab] = useState('groups')

  return h(
    'div',
    { style: { display: 'grid', gap: 16 } },
    error ? h(StatusNotice, null, `后端状态加载失败：${error}`) : null,
    h(
      'div',
      { style: STYLES.card },
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 } },
        h(
          'div',
          null,
          h(
            'div',
            { style: { fontSize: 18, fontWeight: 700 } },
            `🏆 LuckyACM · ACM 竞赛助手控制台${status?.pluginVersion ? ` v${status.pluginVersion}` : ''}`,
          ),
          h(
            'div',
            { className: 'text-theme-muted', style: { fontSize: 12, marginTop: 4 } },
            `主指令 /${status?.commandName || 'acm'} · 时区 ${status?.timezone || 'Asia/Shanghai'} · ${status?.ai?.activeBackendLabel || '检测 AI 中…'}`,
          ),
        ),
        h(
          'div',
          { style: STYLES.rowWrap },
          h(
            Pill,
            { tone: status?.persistence?.isPersistent ? 'green' : 'red' },
            status?.persistence?.isPersistent ? '持久化已挂载' : '仅内存模式',
          ),
          h(Pill, { tone: status?.ai?.isReady ? 'green' : 'amber' }, status?.ai?.isReady ? 'AI 已就绪' : '未接通 AI'),
          h(HashLink, { page: 'settings', className: 'btn-glass' }, '插件设置'),
        ),
      ),
      h(
        'div',
        { style: STYLES.grid4 },
        h(
          'div',
          { style: { padding: 12, borderRadius: 10, background: 'rgba(148,163,184,0.08)' } },
          h('div', { className: 'text-theme-muted', style: { fontSize: 12 } }, '已配置群聊'),
          h('div', { style: { fontSize: 20, fontWeight: 700 } }, String(status?.groupCount ?? 0)),
        ),
        h(
          'div',
          { style: { padding: 12, borderRadius: 10, background: 'rgba(148,163,184,0.08)' } },
          h('div', { className: 'text-theme-muted', style: { fontSize: 12 } }, '比赛提醒开启群'),
          h('div', { style: { fontSize: 20, fontWeight: 700 } }, String(status?.contestReminderActiveGroups ?? 0)),
        ),
        h(
          'div',
          { style: { padding: 12, borderRadius: 10, background: 'rgba(148,163,184,0.08)' } },
          h('div', { className: 'text-theme-muted', style: { fontSize: 12 } }, '每日一题开启群'),
          h('div', { style: { fontSize: 20, fontWeight: 700 } }, String(status?.dailyProblemActiveGroups ?? 0)),
        ),
        h(
          'div',
          { style: { padding: 12, borderRadius: 10, background: 'rgba(148,163,184,0.08)' } },
          h('div', { className: 'text-theme-muted', style: { fontSize: 12 } }, '活跃讨论选题'),
          h('div', { style: { fontSize: 20, fontWeight: 700 } }, String(status?.activeJudgeSessionCount ?? 0)),
        ),
      ),
    ),
    h(
      'div',
      { style: STYLES.rowWrap },
      TABS.map((tab) =>
        h(
          'button',
          {
            key: tab.id,
            type: 'button',
            className: activeTab === tab.id ? 'btn-primary' : 'btn-glass',
            onClick: () => setActiveTab(tab.id),
          },
          tab.label,
        ),
      ),
    ),
    activeTab === 'groups' ? h(GroupsTab, { status, onUpdated: () => void refresh() }) : null,
    activeTab === 'contests' ? h(ContestsTab) : null,
    activeTab === 'scoreboard' ? h(ScoreboardTab) : null,
    activeTab === 'users' ? h(UserProfileTab) : null,
    activeTab === 'daily' ? h(DailyTab) : null,
    activeTab === 'judge' ? h(JudgeAndLogsTab) : null,
    activeTab === 'backup' ? h(StateBackupTab, { status, onRestored: () => void refresh() }) : null,
  )
}

function LuckyAcmSettingsPage() {
  return h(SchemaSettings, {
    sections: SETTINGS_SECTIONS,
  })
}

function LuckyAcmDashboardCard() {
  const { status, error } = useAcmStatus(15_000)

  if (error) {
    return h('div', { className: 'text-theme-muted', style: { fontSize: 13 } }, `状态读取失败：${error}`)
  }
  if (!status) {
    return h('div', { className: 'text-theme-muted', style: { fontSize: 13 } }, '加载中…')
  }

  return h(
    'div',
    { style: { display: 'grid', gap: 10, fontSize: 13 } },
    h(
      'div',
      { style: STYLES.rowWrap },
      h(Pill, { tone: status.ai?.isReady ? 'green' : 'amber' }, status.ai?.isReady ? 'AI 插件就绪' : '未接入 AI'),
      h(Pill, { tone: 'blue' }, `订阅群 ${status.groupCount}`),
      h(Pill, { tone: 'neutral' }, `选题中 ${status.activeJudgeSessionCount}`),
    ),
    h(
      'div',
      { className: 'text-theme-muted', style: { fontSize: 12 } },
      `比赛提醒 ${status.contestReminderActiveGroups} 群 · 每日一题 ${status.dailyProblemActiveGroups} 群`,
    ),
    h(
      'div',
      { style: STYLES.rowWrap },
      h(HashLink, { page: 'console', className: 'btn-primary' }, '打开控制台'),
      h(HashLink, { page: 'settings', className: 'btn-glass' }, '插件设置'),
    ),
  )
}

/** @param {import('@luckylillia-dev/plugin-sdk/webui').WebUIContext} ctx */
export default function apply(ctx) {
  ctx.page({
    id: 'console',
    title: 'ACM 竞赛助手',
    icon: 'trophy',
    order: CONSOLE_PAGE_ORDER,
    component: LuckyAcmConsolePage,
  })
  ctx.page({
    id: 'settings',
    title: 'LuckyACM 设置',
    icon: 'settings',
    component: LuckyAcmSettingsPage,
    settings: true,
  })
  ctx.slot('dashboard.cards', {
    id: 'lucky-acm-status',
    title: 'LuckyACM 竞赛助手',
    icon: 'trophy',
    size: 'normal',
    order: DASHBOARD_CARD_ORDER,
    component: LuckyAcmDashboardCard,
  })
}
