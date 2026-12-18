/** Bilingual competitive programming tag aliases mapping Chinese & shorthand to CF / Luogu tags. */

export interface TagMappingEntry {
  cfTag: string
  luoguNames: string[]
  aliases: string[]
}

export const TAG_MAPPINGS: readonly TagMappingEntry[] = [
  {
    cfTag: 'dp',
    luoguNames: ['动态规划 DP', '动态规划'],
    aliases: ['dp', '动态规划', '动规', '背包', '区间dp', '树形dp', '状压dp', '数位dp'],
  },
  {
    cfTag: 'greedy',
    luoguNames: ['贪心'],
    aliases: ['greedy', '贪心'],
  },
  {
    cfTag: 'graphs',
    luoguNames: ['图论'],
    aliases: ['graph', 'graphs', '图论', '图'],
  },
  {
    cfTag: 'trees',
    luoguNames: ['树形数据结构', '树上启发式合并', '最近公共祖先 LCA', '树的直径', '树的重心'],
    aliases: ['tree', 'trees', '树', '树论', 'lca'],
  },
  {
    cfTag: 'data structures',
    luoguNames: ['线段树', '树状数组', '并查集', '平衡树', '堆', '栈', '队列', '单调栈', '单调队列'],
    aliases: ['ds', 'data structure', 'data structures', '数据结构', '线段树', '树状数组', '平衡树'],
  },
  {
    cfTag: 'dsu',
    luoguNames: ['并查集'],
    aliases: ['dsu', '并查集', 'union find', 'union-find'],
  },
  {
    cfTag: 'math',
    luoguNames: ['数学'],
    aliases: ['math', '数学'],
  },
  {
    cfTag: 'number theory',
    luoguNames: ['数论', '素数判断,质数,筛法', '最大公约数 gcd', '欧拉函数', '中国剩余定理 CRT'],
    aliases: ['number theory', 'nt', '数论', '质数', '素数', '同余', 'gcd', '筛法'],
  },
  {
    cfTag: 'combinatorics',
    luoguNames: ['组合数学', '排列组合', '容斥原理'],
    aliases: ['combinatorics', '组合', '组合数学', '计数', '容斥'],
  },
  {
    cfTag: 'probabilities',
    luoguNames: ['概率论', '期望'],
    aliases: ['probabilities', 'probability', '概率', '期望', '概率期望'],
  },
  {
    cfTag: 'binary search',
    luoguNames: ['二分'],
    aliases: ['binary search', 'bs', '二分', '二分答案', '二分查找'],
  },
  {
    cfTag: 'two pointers',
    luoguNames: ['双指针 two-pointer'],
    aliases: ['two pointers', 'two-pointer', '双指针', '尺取法', '滑动窗口'],
  },
  {
    cfTag: 'strings',
    luoguNames: ['字符串', 'KMP', '字典树 Trie', 'AC 自动机', '后缀数组 SA', '哈希 Hash'],
    aliases: ['string', 'strings', '字符串', 'kmp', 'trie', '后缀数组', 'sam', '回文'],
  },
  {
    cfTag: 'implementation',
    luoguNames: ['模拟'],
    aliases: ['implementation', '模拟', '大模拟'],
  },
  {
    cfTag: 'constructive algorithms',
    luoguNames: ['构造'],
    aliases: ['constructive', 'constructive algorithms', '构造', '思维', '思维构造'],
  },
  {
    cfTag: 'brute force',
    luoguNames: ['枚举', '暴力'],
    aliases: ['brute force', 'bruteforce', '暴力', '枚举'],
  },
  {
    cfTag: 'dfs and similar',
    luoguNames: ['搜索', '深度优先搜索 DFS', '广度优先搜索 BFS'],
    aliases: ['dfs', 'bfs', 'dfs and similar', '搜索', '深搜', '广搜'],
  },
  {
    cfTag: 'shortest paths',
    luoguNames: ['最短路'],
    aliases: ['shortest path', 'shortest paths', '最短路', 'dijkstra', 'spfa', 'floyd'],
  },
  {
    cfTag: 'flows',
    luoguNames: ['网络流', '最大流', '费用流', '二分图'],
    aliases: ['flow', 'flows', '网络流', '最大流', '费用流', '最小割'],
  },
  {
    cfTag: 'graph matchings',
    luoguNames: ['二分图'],
    aliases: ['matching', 'graph matchings', '二分图', '二分图匹配', '匈牙利'],
  },
  {
    cfTag: 'sortings',
    luoguNames: ['排序'],
    aliases: ['sorting', 'sortings', '排序'],
  },
  {
    cfTag: 'bitmasks',
    luoguNames: ['位运算', '状态压缩'],
    aliases: ['bitmask', 'bitmasks', '位运算', '状压', '状态压缩'],
  },
  {
    cfTag: 'divide and conquer',
    luoguNames: ['分治', 'CDQ 分治', '点分治'],
    aliases: ['divide and conquer', 'd&c', '分治', 'cdq', '点分治'],
  },
  {
    cfTag: 'games',
    luoguNames: ['博弈论'],
    aliases: ['game', 'games', '博弈', '博弈论', 'sg函数', 'nim'],
  },
  {
    cfTag: 'geometry',
    luoguNames: ['计算几何', '凸包'],
    aliases: ['geometry', '几何', '计算几何', '凸包'],
  },
  {
    cfTag: 'hashing',
    luoguNames: ['哈希 Hash'],
    aliases: ['hash', 'hashing', '哈希'],
  },
  {
    cfTag: 'interactive',
    luoguNames: ['交互题'],
    aliases: ['interactive', '交互', '交互题'],
  },
  {
    cfTag: 'matrices',
    luoguNames: ['矩阵加速', '矩阵运算', '高斯消元'],
    aliases: ['matrix', 'matrices', '矩阵', '矩阵快速幂', '线性代数'],
  },
  {
    cfTag: 'fft',
    luoguNames: ['快速傅里叶变换 FFT', '快速数论变换 NTT', '多项式'],
    aliases: ['fft', 'ntt', '多项式'],
  },
  {
    cfTag: '2-sat',
    luoguNames: ['2-SAT'],
    aliases: ['2-sat', '2sat'],
  },
  {
    cfTag: 'ternary search',
    luoguNames: ['三分'],
    aliases: ['ternary search', '三分'],
  },
  {
    cfTag: 'meet-in-the-middle',
    luoguNames: ['折半搜索 meet in the middle'],
    aliases: ['meet-in-the-middle', 'mitm', '折半搜索'],
  },
] as const

export const LUOGU_DIFFICULTY_LABELS: Record<number, string> = {
  0: '暂无评定',
  1: '入门',
  2: '普及-',
  3: '普及/提高-',
  4: '普及+/提高',
  5: '提高+/省选-',
  6: '省选/NOI-',
  7: 'NOI/NOI+/CTSC',
}

const ALIAS_TO_CF = new Map<string, string>()
for (const entry of TAG_MAPPINGS) {
  ALIAS_TO_CF.set(entry.cfTag.toLowerCase(), entry.cfTag)
  for (const alias of entry.aliases) {
    ALIAS_TO_CF.set(alias.toLowerCase(), entry.cfTag)
  }
}

/** Normalizes a Chinese or English algorithm tag to a canonical Codeforces tag string. */
export function normalizeToCfTag(input: string): string {
  const cleaned = input.trim().toLowerCase()
  if (!cleaned) return ''
  return ALIAS_TO_CF.get(cleaned) ?? cleaned
}

/** Returns true when `input` matches any known Chinese/English competitive programming tag alias. */
export function isKnownAlgorithmTag(input: string): boolean {
  const cleaned = input.trim().toLowerCase()
  if (!cleaned) return false
  if (ALIAS_TO_CF.has(cleaned)) return true
  return TAG_MAPPINGS.some((entry) =>
    entry.luoguNames.some((n) => n.toLowerCase() === cleaned),
  )
}

/** Returns candidate Luogu tag name keywords corresponding to a user-provided tag string. */
export function expandToLuoguTagKeywords(input: string): string[] {
  const cleaned = input.trim().toLowerCase()
  if (!cleaned) return []
  const candidates = new Set<string>([cleaned])
  for (const entry of TAG_MAPPINGS) {
    if (
      entry.cfTag.toLowerCase() === cleaned ||
      entry.aliases.some((a) => a.toLowerCase() === cleaned)
    ) {
      candidates.add(entry.cfTag.toLowerCase())
      for (const name of entry.luoguNames) {
        candidates.add(name.toLowerCase())
      }
      for (const alias of entry.aliases) {
        candidates.add(alias.toLowerCase())
      }
    }
  }
  return [...candidates]
}

export function getLuoguDifficultyLabel(level: number): string {
  return LUOGU_DIFFICULTY_LABELS[level] ?? `难度 ${level}`
}
