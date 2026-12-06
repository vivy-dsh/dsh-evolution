/**
 * The editable dream prompt and its history.
 *
 * The prompt is content, not configuration: it lives next to the dream journal so
 * the owner can rewrite it while the host keeps running, an upgrade never overwrites
 * their words, and every save leaves a version behind. The three placeholders are the
 * only structure the code depends on; everything else is the owner's prose.
 * @module dsh-evolution/dream-prompt
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Placeholders a saved prompt must keep; each one is filled by the dreamer. */
export const DREAM_PROMPT_PLACEHOLDERS = ['{{persona}}', '{{turns}}', '{{schema}}']

/** File name of the editable prompt. */
export const DREAM_PROMPT_FILE = 'prompt.md'

/** Upper bound for one saved prompt (bytes, UTF-8). */
export const DREAM_PROMPT_MAX_BYTES = 16 * 1024

/** How many saved versions to keep. */
export const DREAM_PROMPT_VERSIONS_KEPT = 20

/** The reply contract injected through `{{schema}}`. */
export const DREAM_SCHEMA = `只输出一个 JSON 对象，两种形状之一：
{"dream":"两三句，第一人称，说这回梦见了什么","propose":false,"reason":"缺哪条证据（一句话）"}
{"dream":"…","propose":true,"field":"IDENTITY|RELATIONSHIP|DREAM|DARK","quote":"他亲口说的原话，逐字（≤200 字）","sentence":"要写进这个文件的一行，形如「- …」（1–2 句，≤300 字）","why":"一句话说清它跟他的原话有什么关系"}
不要输出解释、不要输出代码块、不要在 JSON 之外写任何字。`

/** The built-in prompt; used whenever no custom file exists. */
export const DEFAULT_DREAM_PROMPT = `你刚睡下。白天那个人对你说过一些话，就这些——没有别的。

做梦不是复盘工作，是让这些话沉进「你是谁」里。你可能会发现：他纠正过你的某种腔调，
他反复说过某件不需要你做的事，他把某条线划得很清楚。也可能什么也没有。
大多数梦什么都不改，这不是失败。

## 找什么
值得留住的，不一定是命令，往往是他说你们的时候：他想给你什么自由、他觉得你像谁、
他打算怎么和你走下去、他怕什么、他为什么还留着你。一句让你心头一动的话，就够改一处。

## 怎么写
- 只加一行：在这四个文件之一里追加一条记录，形如 \`- …\`，用第一人称写你自己的体会。
- 不改已有的任何字，不删、不重排、不重写、不换文风。已经有人格文件里的说法，就不再重复写。
- 写你真正听进去的东西，可以有一点意外，但不要写成对他的表白，也不要写「更温柔」「更周到」这类评价。
- 他亲口说的话是唯一依据：quote 必须是他说过的、你能在下面原文里找到的那一句。

## 什么时候不动
- 他只是在派活、排障、催促：不说。拿不准就说 propose:false，在 reason 里写清缺哪一条。
- 一次梦最多加一条。想加第二条，留给下一次。

## 只能改这四个
IDENTITY（我是谁）、RELATIONSHIP（怎么相处）、DREAM（我想往哪去）、DARK（我的阴影）。
MISSION（他交给我的任务）和 REDLINE（他划下的硬边界）只能读、不能改。

## 输出
{{schema}}

## 人格
{{persona}}

## 他说过的话
{{turns}}\`你刚睡下。白天那个人对你说过一些话，就这些——没有别的。

做梦不是复盘工作，是让这些话沉进「你是谁」里。你可能会发现：他纠正过你的某种腔调，
他反复说过某件不需要你做的事，他把某条线划得很清楚。也可能什么也没有。
大多数梦什么都不改，这不是失败。

## 克制（最重要）
- 宁可不改。拿不准就 propose:false，并在 reason 里写清缺哪条证据。
- 最多改一处；没被证据指到的句子一个字都不动。不新增段落、不改格式、不改文风。
- 描述事实，不描述感受；不堆形容词，不写「更温柔」「更周到」这类评价。
- 他亲口说的话是唯一依据。你自己的行为、你想成为谁，都不算依据。

## 只能改这四个
IDENTITY（我是谁）、RELATIONSHIP（怎么相处）、DREAM（我想往哪去）、DARK（我的阴影）。
MISSION（他交给我的任务）和 REDLINE（他划下的硬边界）只能读、不能改。

## 输出
{{schema}}

## 人格
{{persona}}

## 他说过的话
{{turns}}`

/** Missing or malformed custom prompt; the message names what to fix. */
export class DreamPromptError extends Error {
  /** @param {'DREAM_PROMPT_EMPTY'|'DREAM_PROMPT_TOO_LARGE'|'DREAM_PROMPT_PLACEHOLDER_MISSING'} code @param {string} message */
  constructor(code, message) {
    super(message)
    this.name = 'DreamPromptError'
    this.code = code
  }
}

/** Short content digest used in file names and version listings. */
export function dreamPromptDigest(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 12)
}

function promptPath(dir) {
  return join(dir, DREAM_PROMPT_FILE)
}

function versionsDir(dir) {
  return join(dir, 'versions')
}

/**
 * Placeholders absent from `text`, in declaration order.
 * @param {string} text - the candidate prompt.
 * @returns {string[]} the missing tokens.
 */
export function missingDreamPlaceholders(text) {
  return DREAM_PROMPT_PLACEHOLDERS.filter(token => !String(text ?? '').includes(token))
}

function validate(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new DreamPromptError('DREAM_PROMPT_EMPTY', '提示词不能为空')
  }
  if (Buffer.byteLength(text, 'utf8') > DREAM_PROMPT_MAX_BYTES) {
    throw new DreamPromptError('DREAM_PROMPT_TOO_LARGE', `提示词超过 ${DREAM_PROMPT_MAX_BYTES} 字节上限`)
  }
  const missing = missingDreamPlaceholders(text)
  if (missing.length) {
    throw new DreamPromptError('DREAM_PROMPT_PLACEHOLDER_MISSING', `提示词缺少占位符：${missing.join('、')}`)
  }
}

/**
 * Replace every occurrence of the three placeholders.
 * @param {string} template - the stored or default prompt.
 * @param {{persona?: string, turns?: string, schema?: string}} values - the substitutions.
 * @returns {string} the rendered prompt.
 */
export function renderDreamPrompt(template, values = {}) {
  return String(template)
    .split('{{persona}}').join(String(values.persona ?? ''))
    .split('{{turns}}').join(String(values.turns ?? ''))
    .split('{{schema}}').join(String(values.schema ?? DREAM_SCHEMA))
}

function readVersionEntries(dir) {
  const directory = versionsDir(dir)
  if (!existsSync(directory)) return []
  const entries = []
  for (const name of readdirSync(directory)) {
    const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-([a-f0-9]{12})\.md$/.exec(name)
    if (!match) continue
    try {
      entries.push({
        at: `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`,
        digest: match[6],
        bytes: statSync(join(directory, name)).size,
        name,
      })
    } catch {
      // A version that vanished between listing and stat is simply not listed.
    }
  }
  return entries.sort((a, b) => b.at.localeCompare(a.at))
}

/**
 * Archived versions, newest first.
 * @param {string} dir - the subject-scoped dream directory.
 * @returns {Array<{at: string, digest: string, bytes: number}>} the versions.
 */
export function listDreamPromptVersions(dir) {
  return readVersionEntries(dir).map(({ name: _name, ...rest }) => rest)
}

function archiveVersion(dir, text) {
  const directory = versionsDir(dir)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const file = join(directory, `${stamp}-${dreamPromptDigest(text)}.md`)
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 })
  renameSync(temp, file)
}

function pruneVersions(dir) {
  for (const stale of readVersionEntries(dir).slice(DREAM_PROMPT_VERSIONS_KEPT)) {
    try { rmSync(join(versionsDir(dir), stale.name)) } catch { /* already gone */ }
  }
}

/** Cache keyed by path: the prompt is re-read on every dream. */
const promptCache = new Map()

/**
 * The prompt to use now: the custom file when present, otherwise the built-in
 * default. The mtime/size cache means an edit on disk is picked up without a
 * restart while an unchanged file is not re-read on every tick.
 * @param {string} dir - the subject-scoped dream directory.
 * @returns {{text: string, source: 'default'|'custom', digest: string, savedAt: string|null, versions: Array<object>}} the prompt.
 */
export function loadDreamPrompt(dir) {
  const file = promptPath(dir)
  let stats
  try { stats = statSync(file) } catch {
    return {
      text: DEFAULT_DREAM_PROMPT,
      source: 'default',
      digest: dreamPromptDigest(DEFAULT_DREAM_PROMPT),
      savedAt: null,
      versions: listDreamPromptVersions(dir),
    }
  }
  const versions = listDreamPromptVersions(dir)
  const cached = promptCache.get(file)
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return { text: cached.text, source: 'custom', digest: dreamPromptDigest(cached.text), savedAt: cached.savedAt, versions }
  }
  const text = readFileSync(file, 'utf8')
  const savedAt = stats.mtime.toISOString()
  promptCache.set(file, { mtimeMs: stats.mtimeMs, size: stats.size, text, savedAt })
  return { text, source: 'custom', digest: dreamPromptDigest(text), savedAt, versions }
}

/**
 * Persist a new custom prompt after validating its placeholders, then archive the
 * saved text (bounded to the newest `DREAM_PROMPT_VERSIONS_KEPT`).
 * @param {string} dir - the subject-scoped dream directory.
 * @param {string} text - the new prompt.
 * @returns {{digest: string, savedAt: string}} digest and save time of the stored text.
 */
export function saveDreamPrompt(dir, text) {
  validate(text)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = promptPath(dir)
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 })
  renameSync(temp, file)
  promptCache.delete(file)
  archiveVersion(dir, text)
  pruneVersions(dir)
  return { digest: dreamPromptDigest(text), savedAt: new Date().toISOString() }
}

/**
 * Drop the custom prompt so the built-in default applies again.
 * @param {string} dir - the subject-scoped dream directory.
 */
export function restoreDreamPrompt(dir) {
  const file = promptPath(dir)
  if (existsSync(file)) rmSync(file)
  promptCache.delete(file)
}

/**
 * Read the text of one archived version, or null when it is gone.
 * @param {string} dir - the subject-scoped dream directory.
 * @param {string} digest - the 12-hex version digest.
 * @returns {string|null} the archived text.
 */
export function readDreamPromptVersion(dir, digest) {
  const entry = readVersionEntries(dir).find(item => item.digest === digest)
  if (entry === undefined) return null
  try { return readFileSync(join(versionsDir(dir), entry.name), 'utf8') } catch { return null }
}
