/**
 * 表单感知动态热词引擎 + 中文口语 ITN（逆文本规整）+ 全量拼音护栏同音纠偏层（0ms · 零外部依赖）：
 * - 从任意 FormSchema 自动提炼高价值热词表（供 FunASR SeACo 热词偏置与后处理纠偏）；
 * - 规整手机号（含停顿分段）、年份/日期、身份证末位 X、百分比、口语金额与常见中文口语邮箱；
 * - 基于 GB2312 全部 6763 个常用汉字普通话拼音表 + 多音字补充，仅对当前激活热词表执行严格护栏同音纠偏，
 *   输出可审计的 corrections 列表，绝不误伤无关字词。
 */
import { PINYIN_SYLLABLE_GROUPS, POLYPHONE_EXTRA } from './pinyinTable.mjs'

const CN_DIGIT_MAP = {
  零: '0',
  〇: '0',
  一: '1',
  幺: '1',
  二: '2',
  两: '2',
  三: '3',
  四: '4',
  五: '5',
  六: '6',
  七: '7',
  八: '8',
  九: '9',
}

const CN_NUM_VAL = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}

const CHAR_TO_PINYINS = new Map()

function registerPinyin(ch, py) {
  let set = CHAR_TO_PINYINS.get(ch)
  if (!set) {
    set = new Set()
    CHAR_TO_PINYINS.set(ch, set)
  }
  set.add(py)
}

for (const [py, chars] of Object.entries(PINYIN_SYLLABLE_GROUPS)) {
  for (const ch of chars) {
    registerPinyin(ch, py)
  }
}

for (const [ch, pys] of Object.entries(POLYPHONE_EXTRA)) {
  for (const py of pys) {
    registerPinyin(ch, py)
  }
}

function toFuzzyPinyin(py) {
  let s = py
  if (s.startsWith('zh') || s.startsWith('ch') || s.startsWith('sh')) {
    s = s[0] + s.slice(2)
  }
  if (s.endsWith('ing')) s = s.slice(0, -1)
  else if (s.endsWith('eng')) s = s.slice(0, -1)
  else if (s.endsWith('ang')) s = s.slice(0, -1)
  return s
}

/**
 * 比较两个汉字的读音关系：
 * - 'exact_char': 字形完全相同
 * - 'exact_pinyin': 无声调普通话拼音完全相同（含多音字）
 * - 'fuzzy_pinyin': 常见平翘舌/前后鼻音近音匹配（仅对 >=3 字热词在严格护栏下放行）
 * - null: 不匹配
 */
function classifyCharMatch(a, b) {
  if (a === b) return 'exact_char'
  const pa = CHAR_TO_PINYINS.get(a)
  const pb = CHAR_TO_PINYINS.get(b)
  if (!pa || !pb) return null
  for (const x of pa) {
    if (pb.has(x)) return 'exact_pinyin'
  }
  for (const x of pa) {
    const fx = toFuzzyPinyin(x)
    for (const y of pb) {
      if (fx === toFuzzyPinyin(y)) return 'fuzzy_pinyin'
    }
  }
  return null
}

/**
 * 从任意 FormSchema 自动提取适合灌入 FunASR SeACo 热词偏置的高信噪比词表（上限 64 条）。
 */
export function extractHotwordsFromFormSchema(schema, extraHotwords = [], maxWords = 64) {
  const words = []
  const seen = new Set()

  const addWord = (raw) => {
    const cleaned = String(raw || '')
      .replace(/[（(][^）)]*[）)]/g, '')
      .replace(/[：:？?！!。，,、*]/g, ' ')
      .trim()
    if (!cleaned) return
    for (const part of cleaned.split(/[/|｜\s]+/)) {
      const w = part.trim()
      if (w.length < 2 || w.length > 16) continue
      if (/^(其他|无|否|是|选填|必填|请输入|请选择)$/.test(w)) continue
      if (seen.has(w)) continue
      seen.add(w)
      words.push(w)
    }
  }

  for (const hw of Array.isArray(extraHotwords) ? extraHotwords : []) {
    addWord(hw)
  }

  const groups = Array.isArray(schema?.groups) ? schema.groups : []
  for (const grp of groups) {
    const items = Array.isArray(grp?.items) ? grp.items : []
    for (const item of items) {
      if (!item || item.type === 'agreement' || item.type === 'signature') continue
      const opts = item.initOptions || item.options || item.props?.options || []
      if (Array.isArray(opts)) {
        for (const o of opts) {
          addWord(typeof o === 'string' ? o : o?.name || o?.label)
        }
      }
      // 字段名中有辨识度的业务专词也纳入
      if (item.label && item.label.length >= 2 && item.label.length <= 8) {
        addWord(item.label)
      }
    }
  }

  return words.slice(0, Math.max(1, maxWords))
}

/** 解析 0~99999999 中文计数表达式（支持“十二”、“两万五千”、“三千八百”、“一万二”） */
function parseChineseNumber(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  if (/^[零〇一二两三四五六七八九]+$/.test(s)) {
    const digits = s.replace(/[零〇一二两三四五六七八九]/g, (ch) => CN_DIGIT_MAP[ch] || ch)
    return Number(digits)
  }

  const unitMap = { 十: 10, 百: 100, 千: 1000, 万: 10000 }
  let total = 0
  let section = 0
  let number = 0
  let lastUnit = 1
  let sawUnit = false

  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch in CN_NUM_VAL) {
      number = CN_NUM_VAL[ch]
      if (ch === '零' || ch === '〇') {
        lastUnit = 1
      }
    } else if (ch in unitMap) {
      sawUnit = true
      const unit = unitMap[ch]
      if (unit === 10000) {
        section = (section + number) * unit
        total += section
        section = 0
        number = 0
        lastUnit = unit
      } else {
        const factor = number === 0 && unit === 10 && section === 0 && total === 0 ? 1 : number
        section += factor * unit
        number = 0
        lastUnit = unit
      }
    } else {
      return null
    }
  }

  // 口语简写：如 “一万二” -> 12000，“两千五” -> 2500，“三百五” -> 350
  if (number > 0 && sawUnit && lastUnit >= 100) {
    section += number * (lastUnit / 10)
  } else {
    section += number
  }
  return total + section
}

/**
 * 中文口语数字、日期、金额、百分比、身份证末位 X & 常用口语邮箱 ITN（0ms 零依赖）
 */
export function normalizeSpokenChineseNumbers(raw) {
  let text = String(raw || '').trim()
  if (!text) return ''

  // 1) 口语邮箱后缀规范化
  text = text
    .replace(/\s*(?:艾特|爱特|埃特|at)\s*(?:扣扣|QQ|qq)\s*(?:点|dot|\.)\s*(?:康姆|抗姆|com)/gi, '@qq.com')
    .replace(/\s*(?:艾特|爱特|埃特|at)\s*(?:一六三|163)\s*(?:点|dot|\.)\s*(?:康姆|抗姆|com)/gi, '@163.com')
    .replace(/\s*(?:艾特|爱特|埃特|at)\s*(?:一二六|126)\s*(?:点|dot|\.)\s*(?:康姆|抗姆|com)/gi, '@126.com')
    .replace(/\s*(?:艾特|爱特|埃特|at)\s*(?:吉麦尔|gmail)\s*(?:点|dot|\.)\s*(?:康姆|抗姆|com)/gi, '@gmail.com')
    .replace(/\s*(?:艾特|爱特|埃特|at)\s*(?:foxmail|福克斯麦尔)\s*(?:点|dot|\.)\s*(?:康姆|抗姆|com)/gi, '@foxmail.com')

  // 2) 4 位口语年份：二零二一年 / 一九九四年 -> 2021年 / 1994年
  text = text.replace(/([一二][零〇九][零〇一二三四五六七八九]{2})(?=\s*年)/g, (m) =>
    m.replace(/[零〇一二三四五六七八九]/g, (ch) => CN_DIGIT_MAP[ch] || ch),
  )

  // 3) 口语月日：三月五号 / 十二月三日 -> 3月5号 / 12月3日（严格校验 1..12 月与 1..31 日）
  text = text.replace(
    /([一二三四五六七八九十]{1,2})月(?:([一二三四五六七八九十]{1,3})(日|号))?/g,
    (full, mStr, dStr, dUnit) => {
      const month = parseChineseNumber(mStr)
      if (!month || month < 1 || month > 12) return full
      if (!dStr) return `${month}月`
      const day = parseChineseNumber(dStr)
      if (!day || day < 1 || day > 31) return full
      return `${month}月${day}${dUnit}`
    },
  )

  // 4) 口语百分比：百分之十二点五 -> 12.5%，百分之五 -> 5%
  text = text.replace(
    /百分之([零〇一二两三四五六七八九十百]{1,5})(?:点([零〇一二三四五六七八九]{1,4}))?/g,
    (full, intPart, decPart) => {
      const n = parseChineseNumber(intPart)
      if (n === null) return full
      if (!decPart) return `${n}%`
      const dec = decPart.replace(/[零〇一二三四五六七八九]/g, (ch) => CN_DIGIT_MAP[ch] || ch)
      return `${n}.${dec}%`
    },
  )

  // 5) 口语金额（仅在紧跟明确货币单位“元/块”时触发，绝不误伤成语与普通数量词）
  text = text.replace(/([零〇一二两三四五六七八九十百千万]{2,10})(?=[元块])/g, (full, numStr) => {
    if (!/[十百千万]/.test(numStr)) return full
    const n = parseChineseNumber(numStr)
    return n !== null && n > 0 ? String(n) : full
  })

  // 6) 带停顿/空格的连续口语长数字（手机号/银行卡/身份证，如“一三八 零零一三 八零零零”）
  text = text.replace(
    /[零〇一幺二三四五六七八九]{2,}(?:[\s,，\-]+[零〇一幺二三四五六七八九]{2,}){1,5}/g,
    (full) => {
      const compact = full.replace(/[\s,，\-]+/g, '')
      if (compact.length < 7) return full
      return compact.replace(/[零〇一幺二三四五六七八九]/g, (ch) => CN_DIGIT_MAP[ch] || ch)
    },
  )

  // 7) 连续 5 位及以上纯数字读音（手机号/身份证/银行卡/邮编/验证码，含“幺”读音；不含“两”避免误伤量词）
  text = text.replace(/[零〇一幺二三四五六七八九]{5,}/g, (m) =>
    m.replace(/[零〇一幺二三四五六七八九]/g, (ch) => CN_DIGIT_MAP[ch] || ch),
  )

  // 8) 4 位连续非“幺”数字（如四位年份/短编号）
  text = text.replace(/[零〇一二三四五六七八九]{4,}/g, (m) =>
    m.replace(/[零〇一二三四五六七八九]/g, (ch) => CN_DIGIT_MAP[ch] || ch),
  )

  // 9) 18 位身份证末位 X 规范化（如“44040219900101123叉” -> “44040219900101123X”）
  text = text.replace(/(\d{17})(?:叉|艾克斯|x|X)/g, '$1X')

  return text
}

/**
 * 基于当前激活热词表的确定性全量拼音同音纠偏（护栏严格，防误伤普通文本）：
 * - 2 字词：至少 1 字字形完全相同，且另 1 字严格同音（禁用模糊音）；
 * - 3 字词：全部字符命中读音匹配，至少 1 字字形完全相同，且最多允许 1 字依赖平翘舌/前后鼻音模糊匹配；
 * - >=4 字词：全部字符命中读音匹配，且满足「至少 1 字字形相同」或「最多 1 字为模糊音」。
 */
export function correctFormHomophones(rawText, hotwords = []) {
  let text = String(rawText || '')
  const corrections = []
  if (!text || !Array.isArray(hotwords) || hotwords.length === 0) {
    return { text, corrections }
  }

  // 长词优先匹配，避免短词截断长词
  const sorted = [
    ...new Set(hotwords.map((w) => String(w || '').trim()).filter((w) => /^[\u4e00-\u9fa5]{2,16}$/.test(w))),
  ].sort((a, b) => b.length - a.length)

  for (const hw of sorted) {
    if (text.includes(hw)) continue
    const len = hw.length
    for (let i = 0; i <= text.length - len; i++) {
      const seg = text.slice(i, i + len)
      if (!/^[\u4e00-\u9fa5]+$/.test(seg)) continue

      let exactCharCount = 0
      let fuzzyCount = 0
      let allMatched = true
      for (let j = 0; j < len; j++) {
        const kind = classifyCharMatch(seg[j], hw[j])
        if (!kind) {
          allMatched = false
          break
        }
        if (kind === 'exact_char') exactCharCount += 1
        else if (kind === 'fuzzy_pinyin') fuzzyCount += 1
      }
      if (!allMatched || exactCharCount === len) continue

      let passGuard = false
      if (len === 2) {
        passGuard = exactCharCount >= 1 && fuzzyCount === 0
      } else if (len === 3) {
        passGuard = exactCharCount >= 1 && fuzzyCount <= 1
      } else {
        passGuard = (exactCharCount >= 1 && fuzzyCount <= 2) || fuzzyCount <= 1
      }
      if (!passGuard) continue

      text = text.slice(0, i) + hw + text.slice(i + len)
      corrections.push({ from: seg, to: hw, reason: 'hotword_homophone_match' })
      i += len - 1
    }
  }

  return { text, corrections }
}

export function postProcessTranscript(rawText, hotwords = []) {
  const itnText = normalizeSpokenChineseNumbers(rawText)
  const { text, corrections } = correctFormHomophones(itnText, hotwords)
  return {
    rawText: String(rawText || '').trim(),
    text,
    corrections,
  }
}
