/**
 * 全量拼音同音纠偏 + 中文口语 ITN 增强回归测试（含 Colab Tesla T4 真实输出复现用例）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { postProcessTranscript } from '../gateway/hotwords.mjs'

test('真实 Colab Tesla T4 输出：按街坊 -> 按揭房、林晓何 -> 林小禾，100% 纠偏且含 ITN', () => {
  const hotwords = ['林小禾', '香洲区', '华发新城', '按揭房', '专业技术人员']

  // Colab T4 SeACo 热词实际输出（残留“按街坊”）
  const t4HotwordOut = postProcessTranscript(
    '我叫林小禾，二零二一年搬进珠海，香洲区华发新城，按街坊，职业是专业技术人员，手机号一三八零零一三八零零零。',
    hotwords,
  )
  assert.match(t4HotwordOut.text, /林小禾/)
  assert.match(t4HotwordOut.text, /2021年/)
  assert.match(t4HotwordOut.text, /按揭房/)
  assert.match(t4HotwordOut.text, /13800138000/)
  assert.deepEqual(
    t4HotwordOut.corrections.map((c) => `${c.from}->${c.to}`),
    ['按街坊->按揭房'],
  )

  // Colab T4 无热词 Baseline 实际输出（同时存在“林晓何”与“按街坊”）
  const t4BaseOut = postProcessTranscript(
    '我叫林晓何，二零二一年搬进珠海，香洲区华发新城，按街坊，职业是专业技术人员，手机号一三八零零一三八零零零。',
    hotwords,
  )
  assert.match(t4BaseOut.text, /林小禾/)
  assert.match(t4BaseOut.text, /按揭房/)
  assert.equal(t4BaseOut.corrections.length, 2)
})

test('通用任意业务表单热词（超出原 47 组手写字表）也能通过全量拼音表准确纠偏', () => {
  const hotwords = ['增值税专票', '公积金贷款', '高新技术企业', '横琴粤澳深度合作区', '张明远']
  const out = postProcessTranscript(
    '我们公司申请增职税砖票，属于高心技术企叶，有公基金代款，联系人章明远，在恒琴粤澳深度合作区办公',
    hotwords,
  )
  assert.match(out.text, /增值税专票/)
  assert.match(out.text, /高新技术企业/)
  assert.match(out.text, /公积金贷款/)
  assert.match(out.text, /张明远/)
  assert.match(out.text, /横琴粤澳深度合作区/)
})

test('增强中文口语 ITN：带停顿手机号、口语日期、身份证末位 X、百分比与金额', () => {
  const out = postProcessTranscript(
    '我二零二一年三月五号入职，月薪两万五千元，提成百分之十二点五，手机一三八 零零一三 八零零零，身份证四四零四零二一九九零零一零一一二三叉',
    [],
  )
  assert.match(out.text, /2021年3月5号/)
  assert.match(out.text, /25000元/)
  assert.match(out.text, /12\.5%/)
  assert.match(out.text, /13800138000/)
  assert.match(out.text, /44040219900101123X/)
})

test('防误伤护栏：成语、普通口语和无关句子绝不被同音或 ITN 误改', () => {
  const hotwords = ['按揭房', '租房', '本科', '高新技术企业', '增值税专票']
  const sentence = '十分感谢你的帮助，我们一举两得，三心二意可不行，今天天气很好准备去海边散步'
  const out = postProcessTranscript(sentence, hotwords)
  assert.equal(out.text, sentence)
  assert.equal(out.corrections.length, 0)
})
