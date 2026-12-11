/**
 * @module lib/tools
 *
 * 两个工具的完整实现：
 *
 * - `dsh_decision_ask`（提问）：宿主任何会话可调。流程 = 校验参数 → 解析决策库 →
 *   取/开决策会话 → 登记待答 → 投一条普通用户消息 → 等回答 / 超时 / 取消。
 * - `dsh_decision_answer`（回答）：只在决策库会话里可见。流程 = 按**本会话 id** 认领待答问题 →
 *   校验回答（不靠模型自觉）→ 落盘决策记录与 INDEX → 把结论交回提问方。
 *
 * 两条都**不**声明 `isConcurrencySafe`：它们读写插件内共享的待答表与状态文件，并行会互相踩。
 * `dsh_decision_ask` 也**不**声明 `timeoutMs`（那是协作式且到点抛错，拿不到「pending 但问题仍可答」）。
 */
import { randomUUID } from 'node:crypto'

import { HarnessError, createUserMessage } from '@deepseek-ai/dsh-llm'
import { TOOL_ABORTED, defineTool } from '@deepseek-ai/dsh-tools'

import { callerKeyOf, messageOf } from './config.js'
import { resolveLibraryDir } from './library-dir.js'
import { ensureLibrary, statePathOf } from './library.js'
import { buildAskPrompt } from './prompt.js'
import { loadClientConfig } from './workspace-config.js'
import { decisionIdOf, isoString, writeRecord } from './records.js'

/** 工具名（ASCII，与 shipped 工具命名一致；想换成中文时改这两行重装即可）。 */
export const ASK_TOOL = 'dsh_decision_ask'
export const ANSWER_TOOL = 'dsh_decision_answer'

/** 提问输出契约（模型可解析）。 */
const ASK_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', required: true, enum: ['decided', 'need_info', 'pending'] },
    questionId: { type: 'string' },
    decisionId: { type: 'string' },
    recordPath: { type: 'string' },
    decisionSessionId: { type: 'string' },
    selected: { type: 'array', items: { type: 'string' } },
    text: { type: 'string' },
    rationale: { type: 'string' },
    confidence: { type: 'number' },
    rejected: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          option: { type: 'string', required: true },
          reason: { type: 'string' }
        }
      }
    },
    missing: { type: 'array', items: { type: 'string' } },
    note: { type: 'string' }
  }
}

/** 回答输出契约。 */
const ANSWER_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', required: true, enum: ['decided', 'need_info'] },
    decisionId: { type: 'string', required: true },
    questionId: { type: 'string' },
    recordPath: { type: 'string' },
    delivered: { type: 'boolean' },
    note: { type: 'string' }
  }
}

/**
 * 创建两个工具定义。
 * @param options - `config`（volatile 配置）、`pending`（待答表）、`sessions`（会话管理器）、
 *   `proxy`（后端 REST 客户端）、`clock`（取时函数，探针注入）。
 * @returns `{ ask, answer }`。
 */
export function createTools(options) {
  const { config, pending, sessions, proxy, clock = () => new Date() } = options

  const ask = defineTool({
    name: ASK_TOOL,
    description:
      '把一个需要判断的问题交给决策库里的决策员分析，返回结论。' +
      'status=decided 表示已有结论（带 decisionId 与 recordPath），可直接采用；' +
      'status=need_info 表示决策员缺事实（missing 列出缺什么），补齐 context 后用同一 decisionId 再问一次；' +
      'status=pending 表示到超时仍没回答 —— 这**不是**同意，决策会话仍在分析，可先做无关工作或在侧边栏查看。' +
      'single 型必须给 options，答案会逐字落在选项标签上。',
    parameters: {
      question: { type: 'string', required: true, description: '要决策的问题，一句话说清（不要只说「怎么办」）。' },
      type: { type: 'string', enum: ['text', 'single', 'multi'], description: '回答形态：text 自由文本、single 单选、multi 多选。默认 text。' },
      options: {
        type: 'array',
        description: 'single / multi 必填的选项表；text 不要给。label 是唯一合法答案，必须互不相同。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            label: { type: 'string', required: true, description: '选项标签（答案会逐字引用它）' },
            description: { type: 'string', description: '这个选项的代价 / 后果，帮决策员取舍' }
          }
        }
      },
      context: { type: 'string', description: '已知信息全文：事实、约束、试过的方案。决策员只能看到这些。' },
      constraints: { type: 'array', items: { type: 'string' }, description: '硬约束，例如「不引入新依赖」。' },
      decisionId: { type: 'string', description: '续问同一条决策时，填上一次返回的 decisionId。' },
      timeout: { type: 'number', description: '本次等待秒数；省略用配置默认（默认 600），-1 表示不限。' }
    },
    output: {
      schema: ASK_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }]
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('dsh_decision_ask 必须在某个 Agent 会话里调用（当前工具调用没有 agent）。')
      const { question, type, options } = normalizeQuestion(args)
      const maxBytes = Number(config.maxQuestionBytes.get())
      if (Buffer.byteLength(`${question}${args.context ?? ''}`, 'utf8') > maxBytes) {
        throw new Error(`问题与已知信息合计超过 ${maxBytes} 字节上限；请缩减 context 后重试。`)
      }

      const callerCwd = agent.session?.header?.cwd
      const key = await callerKeyOf(callerCwd)
      if (key === null) throw new Error('调用方会话没有工作目录（cwd），无法为它分配决策会话。')

      // 决策会话不会自己挑模型：把调用方当前的路由带过去，否则第一回合就报
      // `has no provider/model`（2026-12-10 真机实测的故障）。
      const route = modelRouteOf(agent)

      // 记忆库目录由服务端决定（/health.dataDir），工作区只覆盖服务地址与身份。
      const workspace = loadClientConfig(callerCwd)
      const lib = await resolveLibraryDir({
        proxy,
        overrides: {
          ...(workspace.config.serverURL !== undefined ? { baseURL: workspace.config.serverURL } : {}),
          ...(workspace.config.userToken !== undefined ? { token: workspace.config.userToken } : {}),
          ...(workspace.config.userId !== undefined ? { userId: workspace.config.userId } : {})
        }
      })
      if (!lib.ok) throw new Error(lib.message)
      await ensureLibrary(lib.path)

      const acquired = await sessions.acquire(key, lib.path, callerCwd, route)
      if (!acquired.ok) throw new Error(acquired.message)
      const decisionAgent = acquired.agent

      const maxPending = Number(config.maxPending.get())
      if (Number.isFinite(maxPending) && maxPending > 0 && pending.size() >= maxPending) {
        throw new Error(`待答问题已达上限 ${maxPending}：请先等已有的提问结束（或不要并行提问）。`)
      }

      const now = clock()
      const questionId = randomUUID()
      const decisionId = args.decisionId ?? decisionIdOf(question, now)
      const registration = pending.add({
        callId: exec.callId,
        questionId,
        decisionSessionId: decisionAgent.session.id,
        question,
        request: {
          type,
          options,
          context: args.context,
          constraints: args.constraints ?? [],
          decisionId,
          callerCwd,
          serverURL: workspace.config.serverURL,
          serverToken: workspace.config.userToken,
          userId: workspace.config.userId
        }
      })
      if (!registration.ok) throw new Error(registration.message)
      const entry = registration.entry

      // 超时与取消都不取消决策会话：pending ≠ 同意，问题仍可继续分析。
      const timeoutSeconds = numberOr(args.timeout, Number(config.defaultTimeoutSeconds.get()))
      let timedOut = false
      let timer = null
      const timeoutPromise = new Promise((resolve) => {
        if (!(timeoutSeconds > 0)) return
        timer = setTimeout(() => {
          timedOut = true
          // 保留登记并进入宽限期：决策员迟到的回答仍会落盘，只是不再交付宿主。
          pending.expire(exec.callId)
          resolve({ status: 'pending' })
        }, timeoutSeconds * 1000)
        if (typeof timer.unref === 'function') timer.unref()
      })
      const abortPromise = new Promise((_, reject) => {
        if (exec.signal.aborted) {
          reject(abortedError())
          return
        }
        exec.signal.addEventListener('abort', () => reject(abortedError()), { once: true })
      })

      try {
        // followup = 排一个普通回合：会话空闲时立即开始，忙时在当前回合之后排队。
        decisionAgent.followup(createUserMessage({
          content: [{ type: 'text', text: buildAskPrompt({ question, type, options, context: args.context, constraints: args.constraints ?? [], questionId, decisionId }) }],
          source: { kind: 'plugin:dsh-decision', form: 'decision-ask', callId: exec.callId, questionId }
        }))
        const answer = await Promise.race([entry.promise, timeoutPromise, abortPromise])
        if (answer.status === 'pending') {
          return {
            status: 'pending',
            questionId,
            decisionId,
            decisionSessionId: decisionAgent.session.id,
            note: `已等待 ${timeoutSeconds} 秒仍无回答；决策会话没有取消，问题仍可回答（它答完会把结论落进决策库）。pending 不等于同意。`
          }
        }
        return toAskResult(answer, entry, decisionAgent.session.id)
      } catch (error) {
        if (error instanceof HarnessError && error.code === TOOL_ABORTED) {
          try {
            decisionAgent.cancel({ kind: 'hook', reason: 'dsh_decision_ask aborted' })
          } catch {
            /* 会话已结束：取消是空操作 */
          }
        }
        throw error
      } finally {
        if (timer !== null) clearTimeout(timer)
        // 非超时路径一定要摘登记；超时路径留着，等决策员迟到的回答还能落盘。
        if (!timedOut) pending.drop(exec.callId)
      }
    }
  })

  const answer = defineTool({
    name: ANSWER_TOOL,
    description:
      '决策员专用：把本次提问的结论交回发起提问的 Agent。' +
      'status=decided 时必须给出 rationale（取舍理由）与 confidence（0-1）；' +
      'single/multi 的 selected 必须逐字等于选项标签；text 型问题填 answer.text；' +
      '请把提问消息开头的 questionId 一并传入，插件按它精确配对（同一会话可能同时有一条已超时的旧问题）。' +
      '信息不足时用 status=need_info 并列出 missing。记录由插件落盘，不要自己写文件。',
    parameters: {
      status: { type: 'string', required: true, enum: ['decided', 'need_info'], description: 'decided 交付结论；need_info 说明缺什么。' },
      answer: {
        type: 'object',
        additionalProperties: false,
        description: '结论本体：options 型问题填 selected，text 型问题填 text。',
        properties: {
          selected: { type: 'array', items: { type: 'string' }, description: 'single 恰好 1 个；multi ≥1 个；逐字等于选项标签。' },
          text: { type: 'string', description: 'text 型问题的结论，或对选项结论的补充说明。' }
        }
      },
      rationale: { type: 'string', description: '结论的理由：用了哪些事实、哪些是推测、为什么放弃其它选项。' },
      confidence: { type: 'number', description: '0-1：这个结论经得起复核的程度。' },
      rejected: {
        type: 'array',
        description: '被否决的选项与理由。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            option: { type: 'string', required: true },
            reason: { type: 'string' }
          }
        }
      },
      missing: { type: 'array', items: { type: 'string' }, description: 'need_info 必填：缺哪些事实。' },
      decisionId: { type: 'string', description: '一般省略：插件按本次待答登记自动带上正确的决策 id。' },
      questionId: { type: 'string', description: '提问消息开头的 questionId；同一会话有多条待答时必填。' }
    },
    output: {
      schema: ANSWER_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }]
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('dsh_decision_answer 必须在决策会话里调用。')
      const sessionId = agent.session.id
      const entries = pending.ofSession(sessionId)
      if (entries.length === 0) {
        throw new Error('这个决策会话现在没有待答问题：可能提问方已取消，或根本没有提问（dsh_decision_answer 只在被提问后可用）。')
      }
      const entry = pickEntry(entries, args.questionId)
      const validation = validateAnswer(args, entry.request)
      if (validation.ok !== true) throw new Error(validation.message)

      const now = clock()
      const decisionId = entry.request.decisionId ?? decisionIdOf(entry.question, now)
      if (validation.status === 'need_info') {
        const delivered = entry.expired === true ? (pending.drop(entry.callId), false) : pending.settle(entry.callId, {
          status: 'need_info',
          questionId: entry.questionId,
          missing: validation.missing,
          rationale: validation.rationale
        })
        return compactJson({
          status: 'need_info',
          decisionId,
          questionId: entry.questionId,
          delivered,
          note: delivered ? undefined : '提问方已超时返回 pending；缺料清单没有交付对象，但这仍是一次合格的 need_info。'
        })
      }

      const libDir = String(agent.session?.header?.cwd ?? '').trim()
      if (libDir === '') throw new Error('决策会话没有工作目录；无法确定决策库位置。')
      await ensureLibrary(libDir)
      const record = {
        id: decisionId,
        createdAt: now,
        type: entry.request.type,
        question: entry.question,
        options: entry.request.options,
        context: entry.request.context,
        constraints: entry.request.constraints,
        answer: validation.answer,
        rationale: validation.rationale,
        confidence: validation.confidence,
        rejected: validation.rejected,
        missing: [],
        sessionId,
        related: []
      }
      // 正常路径：服务是唯一写入者；服务不可达才本地兜底，并在 note 里说清。
      let written
      let offlineNote = ''
      const overrides = {}
      if (typeof entry.request.serverURL === 'string' && entry.request.serverURL !== '') overrides.baseURL = entry.request.serverURL
      if (typeof entry.request.serverToken === 'string' && entry.request.serverToken !== '') overrides.token = entry.request.serverToken
      if (typeof entry.request.userId === 'string' && entry.request.userId !== '') overrides.userId = entry.request.userId
      try {
        const saved = await proxy.request('/api/decisions', {
          id: decisionId,
          question: entry.question,
          timestamp: isoString(now),
          options: entry.request.options.map((option) => option.label),
          selected: validation.answer.selected,
          answer: validation.answer.text === '' ? [] : [validation.answer.text],
          rationale: validation.rationale,
          rejected: validation.rejected.map((item) => ({ label: item.option, reason: item.reason })),
          missing: [],
          confidence: validation.confidence,
          status: 'decided',
          session: sessionId,
          callerCwd: entry.request.callerCwd ?? libDir
        }, overrides)
        if (saved?.ok !== true) throw new Error(saved?.message ?? '服务没有返回 ok')
        written = { ok: true, path: saved.path ?? saved.uri ?? '', existed: false }
      } catch (error) {
        const message = messageOf(error)
        if (!message.startsWith('记忆服务不可达')) throw error
        const local = await writeRecord(libDir, record)
        if (local.ok !== true) throw new Error(`${local.message}（服务也不可达：${message}；结论仍在待答登记里，可重试 dsh_decision_answer）`)
        written = local
        offlineNote = `记忆服务不可达，已本地兜底落盘（${message}）；服务恢复后会自动重建总览。`
      }

      const delivered = entry.expired === true
        ? (pending.drop(entry.callId), false)
        : pending.settle(entry.callId, {
            status: 'decided',
            questionId: entry.questionId,
            decisionId,
            recordPath: written.path,
            selected: validation.answer.selected,
            text: validation.answer.text,
            rationale: validation.rationale,
            confidence: validation.confidence,
            rejected: validation.rejected
          })
      return compactJson({
        status: 'decided',
        decisionId,
        questionId: entry.questionId,
        recordPath: written.path,
        delivered,
        note: [
          delivered ? '' : '提问方已超时返回 pending；本次结论已落盘（可在记忆库里查到），但没有交付给提问方。',
          offlineNote
        ].filter(Boolean).join(' ')
      })
    }
  })

  return { ask, answer }
}

/**
 * 归一化提问参数并就地校验。
 * @param args - 模型给的参数。
 * @returns `{ question, type, options }`。
 */
export function normalizeQuestion(args) {
  const question = String(args.question ?? '').trim()
  if (question === '') throw new Error('question 不能为空。')
  const type = args.type ?? 'text'
  if (!['text', 'single', 'multi'].includes(type)) throw new Error(`未知的 type「${type}」：只接受 text / single / multi。`)
  const raw = Array.isArray(args.options) ? args.options : []
  if (type === 'text') {
    if (raw.length > 0) throw new Error('text 型问题不接受 options；要选项就改用 single 或 multi。')
    return { question, type, options: [] }
  }
  if (raw.length === 0) throw new Error(`${type} 型问题必须提供 options。`)
  const options = raw.map((item, index) => {
    const label = String(item?.label ?? '').trim()
    if (label === '') throw new Error(`第 ${index + 1} 个选项缺少 label。`)
    const description = typeof item?.description === 'string' ? item.description.trim() : undefined
    return { label, description: description === '' ? undefined : description }
  })
  const labels = new Set()
  for (const option of options) {
    if (labels.has(option.label)) throw new Error(`选项标签重复：「${option.label}」；选项必须互不相同。`)
    labels.add(option.label)
  }
  return { question, type, options }
}

/**
 * 校验 dsh_decision_answer 的参数（插件侧硬校验，不靠模型自觉）。
 * @param args - 模型给的参数。
 * @param request - 提问时的登记（type/options/decisionId）。
 * @returns `{ ok:true, status, answer, rationale, confidence, rejected, missing }` 或 `{ ok:false, message }`。
 */
export function validateAnswer(args, request) {
  const status = args.status
  if (status !== 'decided' && status !== 'need_info') {
    return { ok: false, message: `status 必须是 decided 或 need_info，收到「${status}」。` }
  }
  const missing = Array.isArray(args.missing) ? args.missing.map((item) => String(item).trim()).filter(Boolean) : []
  if (status === 'need_info') {
    if (missing.length === 0) return { ok: false, message: 'status=need_info 必须列出 missing（缺哪些事实）。' }
    return { ok: true, status, missing, rationale: typeof args.rationale === 'string' ? args.rationale.trim() : '' }
  }

  const rationale = typeof args.rationale === 'string' ? args.rationale.trim() : ''
  if (rationale === '') return { ok: false, message: 'status=decided 必须给出 rationale（结论的理由）。' }
  const confidence = args.confidence === undefined ? Number.NaN : Number(args.confidence)
  if (args.confidence !== undefined && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
    return { ok: false, message: `confidence 必须在 0-1 之间，收到 ${JSON.stringify(args.confidence)}。` }
  }

  const selectedRaw = Array.isArray(args.answer?.selected) ? args.answer.selected : []
  const text = typeof args.answer?.text === 'string' ? args.answer.text.trim() : ''
  const labels = request.options.map((option) => option.label)
  let selected = []

  if (request.type === 'text') {
    if (selectedRaw.length > 0) return { ok: false, message: 'text 型问题的结论写在 answer.text 里，不要给 selected。' }
    if (text === '') return { ok: false, message: 'text 型问题的 status=decided 必须给出 answer.text（结论本体）。' }
  } else {
    if (selectedRaw.length === 0) return { ok: false, message: `${request.type} 型问题必须给出 answer.selected。` }
    if (request.type === 'single' && selectedRaw.length !== 1) {
      return { ok: false, message: `single 型问题必须恰好选 1 个，收到 ${selectedRaw.length} 个。` }
    }
    selected = selectedRaw.map((item) => String(item))
    const duplicates = selected.filter((label, index) => selected.indexOf(label) !== index)
    if (duplicates.length > 0) return { ok: false, message: `selected 里有重复项：${duplicates.join('、')}。` }
    const unknown = selected.filter((label) => !labels.includes(label))
    if (unknown.length > 0) {
      return { ok: false, message: `selected 里有不在选项表中的值：${unknown.map((label) => `「${label}」`).join('、')}；合法标签是 ${labels.map((label) => `「${label}」`).join('、')}。` }
    }
  }

  const rejectedRaw = Array.isArray(args.rejected) ? args.rejected : []
  const rejected = []
  for (const [index, item] of rejectedRaw.entries()) {
    const option = String(item?.option ?? '').trim()
    const reason = String(item?.reason ?? '').trim()
    if (option === '') return { ok: false, message: `rejected 第 ${index + 1} 项缺少 option。` }
    if (reason === '') return { ok: false, message: `rejected 第 ${index + 1} 项（${option}）缺少 reason。` }
    if (request.type !== 'text' && selected.includes(option)) {
      return { ok: false, message: `rejected 里的「${option}」同时出现在 selected 里：不能既选又否。` }
    }
    rejected.push({ option, reason })
  }

  return {
    ok: true,
    status,
    answer: { selected, text },
    rationale,
    confidence: Number.isFinite(confidence) ? confidence : undefined,
    rejected,
    missing: []
  }
}

/**
 * 把交付的回答转成提问方的工具结果。
 * @param answer - `dsh_decision_answer` 交回的值。
 * @param entry - 待答登记（带 questionId）。
 * @param decisionSessionId - 决策会话 id。
 * @returns 提问工具的输出。
 */
function toAskResult(answer, entry, decisionSessionId) {
  const base = {
    status: answer.status,
    questionId: entry.questionId,
    decisionId: answer.decisionId,
    decisionSessionId
  }
  if (answer.status === 'need_info') {
    return compactJson({
      ...base,
      missing: answer.missing ?? [],
      note: '决策员缺上述信息；补齐 context 后用同一 decisionId 再问一次。'
    })
  }
  return compactJson({
    ...base,
    recordPath: answer.recordPath,
    selected: answer.selected,
    text: answer.text === '' ? undefined : answer.text,
    rationale: answer.rationale,
    confidence: answer.confidence,
    rejected: answer.rejected
  })
}

/**
 * 去掉值为 `undefined` 的属性：工具输出必须是无损 JSON，显式 `undefined` 会被宿主整条拒收
 * （`value is not lossless JSON`，2026-12-10 真机实测：结论已落盘、返回给宿主那一步才炸）。
 * @param object - 待清理的对象。
 * @returns 只保留 JSON 可表示属性的新对象。
 */
function compactJson(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined))
}

/**
 * 在本次会话的待答登记里挑出这条回答对应的那一条。
 *
 * 规则：带 `questionId` 就精确配对（旧回合的迟到回答靠它落回旧问题）；
 * 没带时只有「恰好一条」才接受 —— 一旦同时存在「已超时的旧问题 + 新问题」，拒绝是唯一安全答案，
 * 宁可让决策员带上 id 重答，也不能把旧结论记到新问题上。
 * @param entries - 本会话的待答条目（按创建时间正序，可能含宽限期内的超时条目）。
 * @param questionId - 回答里回带的 questionId（可省略）。
 * @returns 选中的条目。
 * @throws {Error} 无法安全配对时。
 */
export function pickEntry(entries, questionId) {
  const wanted = typeof questionId === 'string' ? questionId.trim() : ''
  if (wanted !== '') {
    const matched = entries.find((entry) => entry.questionId === wanted)
    if (matched !== undefined) return matched
    throw new Error(
      `回答里带的 questionId「${wanted}」不是本会话的待答问题；当前待答是 ${entries.map((entry) => `「${entry.questionId}」${trim(entry.question, 20)}`).join('、')}。`
    )
  }
  if (entries.length === 1) return entries[0]
  throw new Error(
    `本会话有 ${entries.length} 个待答问题（${entries.map((entry) => `「${entry.questionId}」${trim(entry.question, 20)}${entry.expired === true ? '（已超时）' : ''}`).join('、')}），无法判断这条回答属于哪一个；请把提问消息开头的 questionId 一并传入。`
  )
}

/**
 * 取消错误（工具语义的 ABORTED，不冒充失败）。
 * @returns HarnessError。
 */
function abortedError() {
  return new HarnessError('dsh_decision_ask 已被取消', TOOL_ABORTED)
}

/**
 * 数字参数归一化：非有限数退回缺省值。
 * @param value - 模型给的值。
 * @param fallback - 配置缺省。
 * @returns 数字。
 */
function numberOr(value, fallback) {
  const parsed = Number(value)
  if (value === undefined || value === null || !Number.isFinite(parsed)) return fallback
  return parsed
}

/**
 * 截断文本（错误提示里的问题摘要）。
 * @param text - 原文。
 * @param length - 上限。
 * @returns 截断文本。
 */
function trim(text, length) {
  const value = String(text ?? '')
  return value.length <= length ? value : `${value.slice(0, length)}…`
}

/**
 * 取调用方会话当前的模型路由。
 *
 * 决策会话由插件新建/恢复，DSH 不会替它挑模型；`ctx.agents.create` 必须拿到
 * `agentOptions.provider/model`，否则第一回合就抛 `has no provider/model`。
 * 这里优先用本会话记录的模型选择（用户在 GUI 里切过模型也算），回退到 `AgentOptions`；
 * 两者都读不到就返回 `{}`，由会话管理器给出可读的失败原因。
 * @param agent - 调用方 Agent（可能没有 `model` 服务）。
 * @returns `{ provider, model, reasoningEffort? }` 或 `{}`。
 */
export function modelRouteOf(agent) {
  /** @type {{ provider?: string, model?: string, reasoningEffort?: string }} */
  const route = {}
  const candidates = []
  try {
    const current = agent?.model?.current?.()
    if (current !== undefined && current !== null) candidates.push(current)
  } catch {
    /* 没有模型服务：退回 AgentOptions */
  }
  try {
    if (agent?.options !== undefined && agent.options !== null) candidates.push(agent.options)
  } catch {
    /* 选项读取失败：按没有路由处理 */
  }
  for (const candidate of candidates) {
    if (route.provider === undefined && typeof candidate.provider === 'string' && candidate.provider !== '') {
      route.provider = candidate.provider
    }
    if (route.model === undefined && typeof candidate.model === 'string' && candidate.model !== '') {
      route.model = candidate.model
    }
    if (route.reasoningEffort === undefined && typeof candidate.reasoningEffort === 'string' && candidate.reasoningEffort !== '') {
      route.reasoningEffort = candidate.reasoningEffort
    }
  }
  return route
}
