import { runAgent, ToolRegistry } from '../../../core/index.ts';
import { UnlistedToolError } from '../../../core/client.ts';
import { AgentLoopError } from '../../../core/loop.ts';
import { isWeekend } from '../../../shared/time.ts';
import { unavailable } from './client.ts';
import {
  businessMessages, conversationMessages, conversationPrompt, conversationTools, conversationTopic, followUpPrompt, isFollowUp, localAnswer,
  type ConversationTool, type Topic,
} from './conversation.ts';
import { makeDraft, startedWindow } from './draft.ts';
import { inspectCourts } from './inventory.ts';
import { executePlan, futurePrice } from './planExecution.ts';
import {
  allCourtsBooking, checkedPreview, checkPlan, independentBooking, listedBooking, requiresTaskCardPrice, selectionQuestion, startedToday,
} from './planGuard.ts';
import { plain, preferenceNote, preferencePlan, preferenceScope, separateCourtExclusions, usesPreferences, type Preferences } from './preferences.ts';
import { badReply, bookingError, draftText, history, instructions, questions } from './prompt.ts';
import { checkFirst, multipleSlots, readRequest } from './semantics.ts';
import { releaseSentences, safeAnswer } from './textGuard.ts';
import { bookingSession, definitions } from './tools.ts';
import { cardAllowed, readWorkflow } from './workflow.ts';
import type {
  AgentConfig, AgentOptions, AgentReply, AgentSettings, BookingAction, BookingDraft, BookingParams, BookingTurn,
  Inventory, InventorySnapshot, JsonObject, ToolName,
} from './types.ts';

/** 发给模型的结果只含状态、数量和折算为元的报价。原始场次标识留在服务端。 */
function inventorySummary(info: Inventory, requestedCount: number) {
  return {
    status: info.status,
    availableCount: info.available.length,
    requestedCount,
    totalYuan: info.totalPrice == null ? undefined : info.totalPrice / 100,
    cardYuan: info.cardPrice == null ? info.cardPrice : info.cardPrice / 100,
  };
}

const interrupted = '助手中途未能完成判断，仅展示已查到的结果，未生成订场或任务方案';
const cardNote = '卡价条件不会写入任务，授权扣卡时请另填上限';

/** 只有无状态入口才参考上一张卡的类型。页面摘要只用于阻止出卡，不能恢复条件或授权。 */
export function taskPriceQuestion(messages: ReturnType<typeof history>, taskDraft?: boolean): AgentReply | undefined {
  if (taskDraft === undefined) {
    const previous = messages.findLast(m => m.role === 'assistant' && draftText.test(m.content));
    taskDraft = !!previous && /^(?:捡漏|定时抢场)[，,]/.test(previous.content);
  }
  const latest = messages.at(-1)!.content;
  const ambiguous = messages.at(-2)?.content === futurePrice &&
    /^(?:好的?|行|可以|嗯|是的?|确认|继续|那|就|现在|直接|帮我|挂上?|捡漏|定时|任务|吧|了|[。!])+$/u.test(plain(latest).replace(/\s/g, ''));
  if (ambiguous || requiresTaskCardPrice(latest, taskDraft)) return { action: 'ask', text: futurePrice };
}

/** 原助手还可能由模型直接选中任务工具。出卡前保守核对没有通过首轮识别的持续筛选要求。 */
export function taskWouldDropPrice(message: string) {
  return plain(message).split(/[,。;!?\n]/).some(part => {
    const clause = part.replace(/\s/g, '');
    return /每一?[次轮]|持续|一直|始终|(?:执行|抢到|抢场|开抢|命中)时/.test(clause) &&
      /卡价|会员价|折后价|储值卡报价/.test(clause) &&
      !/这次|本次|取消|撤销|去掉|不再|不用|不要求|不考虑|不限|不要|无需|别每/.test(clause);
  });
}

/** 只认模型不可用、超时和轮次用尽。协议或越权问题仍须报错，不能当成正常结果。 */
function modelFailed(error: unknown) {
  return error instanceof AgentLoopError || (error instanceof Error && error.message === unavailable);
}

/** 普通对话只有一个不带参数的说明工具，与订场工具分开注册，选中时返回本地说明。 */
const chatTools = new ToolRegistry<AgentReply, { reply: AgentReply }, ConversationTool>('badminton-chat',
  conversationTools.map(({ function: tool }) => ({ ...tool, level: 'read', run: (_call, local) => ({ reply: local }) })), badReply);

/**
 * 回答问候、功能和原理问题。不读偏好、库存和旧的订场条件，也不提供业务工具。
 * 模型写的文字通过检查才展示，否则改用本地说明。模型不可用和协议错误照常报错。
 */
export async function converse(
  settings: AgentSettings, messages: ReturnType<typeof history>, topic: Topic, instructions: string,
  { send, signal, onDelta, deadline }: Pick<AgentOptions, 'send' | 'signal' | 'onDelta'> & { deadline?: AbortSignal },
): Promise<AgentReply> {
  const local: AgentReply = { action: 'text', text: localAnswer(topic) };
  try {
    return await runAgent<AgentReply, ConversationTool>(settings, messages, {
      instructions,
      ...chatTools.session(local),
      onText: text => safeAnswer(text, topic) ? { action: 'text', text } : local,
      onPartial: onDelta && releaseSentences(topic, onDelta),
      badReply, unavailable,
    }, { send, signal, deadline });
  } catch (error) {
    if (error instanceof UnlistedToolError && error.matches(definitions)) return local;
    return bookingError(error);
  }
}

/**
 * 处理一条用户消息，返回普通回答、追问、本地视图或待确认的预约方案。
 * 最长路径是查余场、查卡价、生成方案。一次请求中的各轮共用库存和首次查询条件，
 * 下一条消息重新解析。readWorkflow() 识别到的明确要求会收窄每轮工具，模型不能跳过。
 * 建单、挂任务和扣卡都由页面经独立接口确认。
 */
export async function agentReply(
  settings: AgentSettings, config: AgentConfig, raw: unknown,
  { reads, send, now, readPreferences, topic: decided, signal, onDelta }: AgentOptions,
): Promise<AgentReply> {
  const all = history(raw);
  signal?.throwIfAborted();
  const limitation = taskPriceQuestion(all, decided === undefined ? undefined : false);
  if (limitation) return limitation;
  const latest = all.at(-1)!.content;
  const topic = decided === undefined ? conversationTopic(latest) : decided;
  if (topic) {
    // 会话传入主题时，消息全部取自服务端保存的普通问答，不必再筛选。
    const messages = decided ? all : conversationMessages(all);
    const prompt = decided && isFollowUp(latest) ? conversationPrompt + '\n' + followUpPrompt : conversationPrompt;
    return converse(settings, messages, topic, prompt, { send, signal, onDelta });
  }
  const messages = businessMessages(all);
  const flow = readWorkflow(messages);
  const message = messages.at(-1)!.content;
  const multiple = flow.book && multipleSlots(message);
  const listed = messages.length === 1 && separateCourtExclusions(message) !== message;
  let system = instructions(config, now ?? Date.now());
  let defaults: Preferences | undefined;
  let missing: 'courts' | 'courtsNeeded' | undefined;
  const scope = readPreferences && preferenceScope(messages);
  if (scope) {
    // 沿用上文的习惯时，本条可能只是查任务。缺条件或文件有误留到生成方案时再处理。
    const latest = usesPreferences(message);
    try {
      ({ defaults, missing } = preferencePlan(scope, readPreferences()));
      if (latest && missing) return { action: 'ask', text: questions[missing] };
      if (defaults) system += '\n' + preferenceNote(defaults);
    } catch {
      if (latest) return { action: 'ask', text: '常用条件暂不可用，请直接说明日期、时段、场地顺序和块数。' };
    }
  }
  let fixed: BookingParams | undefined;
  let inspected: BookingDraft | undefined;
  let snapshot: InventorySnapshot | undefined;

  /** 核对用户要求和参数，得到草稿或需要追问的问题。不读库存。 */
  const check = (name: ToolName, action: BookingAction, args: JsonObject): BookingDraft | string => {
    if (multiple) return questions.unsupported;
    if (flow.mode === 'unclear') return questions.action;
    if (flow.card === 'unclear' && (name === 'prepareBooking' || (flow.mode === 'conditional' && flow.book))) return questions.cardPrice;
    try {
      return makeDraft({ ...fixed, ...args, action }, config, now ?? Date.now());
    } catch (error) {
      if (error instanceof Error && error.message !== badReply) return error.message;
      throw error;
    }
  };

  const propose: BookingTurn['propose'] = async (name, action, args) => {
    const draft = check(name, action, args);
    if (typeof draft === 'string') return { reply: { action: 'ask', text: draft } };
    if (missing) return { reply: { action: 'ask', text: questions[missing] } };
    if (!fixed && listed) {
      // 先按原话剔除明确排除的场号，避免把错误组合的库存或报价当作本次结果。
      const request = readRequest(messages, config, now ?? Date.now());
      const { ask, next } = checkFirst(request, { action, ...draft.params });
      if (ask) return { reply: { action: 'ask', text: ask } };
      if (!request.excluded.size || next.courts.length < draft.params.courtsNeeded)
        return { reply: { action: 'ask', text: questions.courts } };
      draft.params.courts = next.courts;
    }
    if (flow.shortBy !== undefined && !fixed && messages.length === 1) {
      const { said } = readRequest(messages, config, now ?? Date.now());
      const question = selectionQuestion(said, draft.params);
      if (question || flow.shortBy > draft.params.courtsNeeded)
        return { reply: { action: 'ask', text: question ?? questions.courtsNeeded } };
    }
    if (defaults && !fixed) {
      // 模型把偏好填错时先确认，不能带着放宽的选场条件查库存或生成任务。
      const { date, courts, courtsNeeded, window } = draft.params;
      const expected = isWeekend(date) ? defaults.weekendWindow : defaults.weekdayWindow;
      if (defaults.courts && defaults.courts.join() !== courts.join()) return { reply: { action: 'ask', text: questions.courts } };
      if (defaults.courtsNeeded && defaults.courtsNeeded !== courtsNeeded) return { reply: { action: 'ask', text: questions.courtsNeeded } };
      if (expected && expected.join() !== window.join()) return { reply: { action: 'ask', text: questions.window } };
    }
    if (action === 'release' || action === 'watch') {
      if (taskWouldDropPrice(message)) return { reply: { action: 'ask', text: futurePrice } };
      if (flow.card) draft.timing += ' · ' + cardNote;
      return { reply: { ...draft, ...(snapshot ? { inventory: snapshot.info } : {}) } };
    }

    fixed = draft.params;
    inspected = draft;
    try {
      snapshot ??= await inspectCourts(fixed, reads, config.maxPrice);
      // 有卡价条件时由程序补查报价，不依赖模型记得询价。
      const quoting = name === 'queryCardPrice' || (flow.card && name !== 'previewBooking');
      if (quoting && snapshot.info.status === 'available' && snapshot.info.cardPrice === undefined) {
        snapshot.info.cardPrice = await reads.quote(fixed.date, snapshot.cells);
      }
    } catch {
      throw new Error('未能确认完整场次或卡价，请先核对登录态、本人订单及场次矩阵。未提交任何操作。');
    }
    const info = snapshot.info;
    if (name === 'previewBooking' || (name === 'prepareBooking' && info.status === 'available' && cardAllowed(flow, info))) {
      return { reply: { ...draft, inventory: info } };
    }
    return { feedback: inventorySummary(info, fixed.courtsNeeded) };
  };

  const turn: BookingTurn = {
    flow, propose,
    get courtsNeeded() { return fixed?.courtsNeeded; },
    get inventory() { return snapshot?.info; },
    clarify(name, action, args) {
      const question = check(name, action, args);
      if (typeof question !== 'string') throw new Error(badReply);
      return { reply: { action: 'ask', text: question } };
    },
  };
  const session = bookingSession(turn);
  try {
    return await runAgent<AgentReply, ToolName>(settings, messages, {
      instructions: system, ...session, badReply, unavailable,
      async execute(call, cancel) {
        // 先校验原工具调用，不能用本地纠正掩盖模型夹带的授权参数。
        const result = await session.execute(call, cancel);
        if (call.name !== 'ask') return result;
        if (multiple) return { reply: { action: 'ask', text: questions.unsupported } };
        if (messages.length !== 1) return result;
        const time = now ?? Date.now();
        const { field } = call.args;
        if (snapshot && inspected) {
          const preview = checkedPreview(message, config, time, flow, inspected, snapshot.info, field);
          if (preview) return { reply: preview };
        }
        if (snapshot || flow.mode !== 'open' || !flow.book || flow.card) return result;
        if (field === 'date' && startedToday(message, config, time))
          return { reply: { action: 'ask', text: startedWindow } };
        const plan = field === 'action' || field === 'unsupported' || (field === 'cardPrice' && /maxCardPayment/i.test(message))
          ? independentBooking(message, config, time)
          : field === 'courtsNeeded' ? allCourtsBooking(message, config, time)
          : field === 'courts' ? listedBooking(message, config, time) : undefined;
        if (!plan) return result;
        const checked = checkPlan(plan, message, config, time);
        if (typeof checked === 'string') return { reply: { action: 'ask', text: checked } };
        return { reply: await executePlan(checked, config, time, reads, cancel) };
      },
    }, { send, signal });
  } catch (error) {
    if (inspected && snapshot && modelFailed(error))
      return { ...inspected, action: 'preview', timing: interrupted, inventory: snapshot.info };
    return bookingError(error);
  }
}
