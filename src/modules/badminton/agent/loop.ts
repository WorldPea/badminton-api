import { runAgent, ToolRegistry } from '../../../core/index.ts';
import { UnlistedToolError } from '../../../core/client.ts';
import { AgentLoopError } from '../../../core/loop.ts';
import { isWeekend } from '../../../shared/time.ts';
import { unavailable } from './client.ts';
import {
  businessMessages, conversationMessages, conversationPrompt, conversationTools, conversationTopic, followUpPrompt, isFollowUp, localAnswer,
  type ConversationTool, type Topic,
} from './conversation.ts';
import { makeDraft } from './draft.ts';
import { inspectCourts } from './inventory.ts';
import { preferenceNote, preferencePlan, preferenceScope, usesPreferences, type Preferences } from './preferences.ts';
import { badReply, bookingError, history, instructions, questions } from './prompt.ts';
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
async function converse(
  settings: AgentSettings, messages: ReturnType<typeof history>, topic: Topic, instructions: string,
  { send, signal, onDelta }: Pick<AgentOptions, 'send' | 'signal' | 'onDelta'>,
): Promise<AgentReply> {
  const local: AgentReply = { action: 'text', text: localAnswer(topic) };
  try {
    return await runAgent<AgentReply, ConversationTool>(settings, messages, {
      instructions,
      ...chatTools.session(local),
      onText: text => safeAnswer(text, topic) ? { action: 'text', text } : local,
      onPartial: onDelta && releaseSentences(topic, onDelta),
      badReply, unavailable,
    }, { send, signal });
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
    if (defaults && !fixed) {
      // 模型把偏好填错时先确认，不能带着放宽的选场条件查库存或生成任务。
      const { date, courts, courtsNeeded, window } = draft.params;
      const expected = isWeekend(date) ? defaults.weekendWindow : defaults.weekdayWindow;
      if (defaults.courts && defaults.courts.join() !== courts.join()) return { reply: { action: 'ask', text: questions.courts } };
      if (defaults.courtsNeeded && defaults.courtsNeeded !== courtsNeeded) return { reply: { action: 'ask', text: questions.courtsNeeded } };
      if (expected && expected.join() !== window.join()) return { reply: { action: 'ask', text: questions.window } };
    }
    if (action === 'release' || action === 'watch') {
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
    get inventory() { return snapshot?.info; },
    clarify(name, action, args) {
      const question = check(name, action, args);
      if (typeof question !== 'string') throw new Error(badReply);
      return { reply: { action: 'ask', text: question } };
    },
  };
  try {
    return await runAgent<AgentReply, ToolName>(settings, messages, { instructions: system, ...bookingSession(turn), badReply, unavailable }, { send, signal });
  } catch (error) {
    if (inspected && snapshot && modelFailed(error))
      return { ...inspected, action: 'preview', timing: interrupted, inventory: snapshot.info };
    return bookingError(error);
  }
}
