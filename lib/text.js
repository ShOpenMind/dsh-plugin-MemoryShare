// dsh-plugin-MemoryShare 文本工具：切词、相似度、token 估算。
//
// 四处必须用同一套算法，否则「提示合并」与「审计报告」会互相矛盾：
//   1. 宿主侧相关性筛选（index.js 的 pickEntries）；
//   2. 存储侧近似重复检测（store.js 的 save，命中即建议合并）；
//   3. memory_recall 的查询打分（store.js 的 list）；
//   4. 成本审计（lib/audit.js）。
// 纯函数，无 IO，无依赖 —— 可以随便在热路径上调。
// License: MIT

/**
 * 切成可比较的记号集合：英文/数字按词，中文按二元字组。
 * 中文没有空格，按二元组切才能既容错（「鲸鱼娘」≈「鲸鱼娘桌宠」）又不需要分词表。
 */
export function tokensOf(text) {
  const out = new Set()
  const raw = String(text ?? '').toLowerCase()
  for (const word of raw.matchAll(/[a-z0-9_]{2,}/g)) out.add(word[0])
  for (const segment of raw.replace(/[^\u4e00-\u9fff]+/g, ' ').split(/\s+/)) {
    for (let i = 0; i + 1 < segment.length; i += 1) out.add(segment.slice(i, i + 2))
  }
  return out
}

/** 两个记号集合的 Jaccard 相似度；空集算不相似。 */
export function jaccardSets(left, right) {
  if (!(left instanceof Set) || !(right instanceof Set)) return 0
  if (left.size === 0 || right.size === 0) return 0
  const small = left.size <= right.size ? left : right
  const large = small === left ? right : left
  let shared = 0
  for (const token of small) if (large.has(token)) shared += 1
  return shared / (left.size + right.size - shared)
}

/** 两段文本的相似度（0..1）。 */
export function similarityOf(a, b) {
  return jaccardSets(tokensOf(a), tokensOf(b))
}

/**
 * 「该合并了」的默认阈值。Half of the tokens overlapping means the two entries are
 * talking about the same thing, not merely mentioning the same word.
 */
export const SIMILAR_THRESHOLD = 0.5

/**
 * 按文档频率算 IDF 权重：同一个记号在越多记忆里出现，越不能说明「这条和话题有关」。
 * 输入是每条记忆的记号集合；返回 Map<记号, 权重>。空语料返回空表，调用方按 1 兜底。
 *
 * 平滑用 ln(1 + N/df)：N=21 条语料里，只在一条出现的词权重 3.13，
 * 在 20 条里都出现的「记忆」「用户」只有 0.73 —— 罕见词能压过常见词加分。
 */
export function idfWeights(docs) {
  const df = new Map()
  let total = 0
  for (const doc of docs) {
    if (!(doc instanceof Set) || doc.size === 0) continue
    total += 1
    for (const token of doc) df.set(token, (df.get(token) ?? 0) + 1)
  }
  const weights = new Map()
  if (total === 0) return weights
  for (const [token, count] of df) weights.set(token, Math.log(1 + total / count))
  return weights
}

/**
 * 查询记号与一条文本记号的加权重合度（0..∞，只用来排序）。
 * 文本记号不在权重表里时按 1 计；multiplier 用于标签加权（标签是作者手写的主题词，更可信）。
 */
export function weightedOverlap(tokens, queryTokens, weights, multiplier = 1) {
  if (!(tokens instanceof Set) || !(queryTokens instanceof Set)) return 0
  let score = 0
  for (const token of tokens) {
    if (!queryTokens.has(token)) continue
    score += multiplier * (weights?.get(token) ?? 1)
  }
  return score
}

/** 是否是中文/全角字符（中文按字计费，比英文贵）。 */
export function isCjk(char) {
  return /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/.test(char)
}

/** 中文按字、英文按词的粗估 token 数；只用于排序与告警，不当作计费依据。 */
export function estimateTokens(text) {
  const raw = String(text ?? '')
  let cjk = 0
  for (const char of raw) if (isCjk(char)) cjk += 1
  return Math.ceil(cjk * 0.9 + (raw.length - cjk) / 3.5)
}
