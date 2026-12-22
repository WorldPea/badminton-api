import { runAgent, type AgentSession } from '../core/index.ts';
import { unavailable } from './client.ts';
import { makeDraft, validDate } from './draft.ts';
import { inspectCourts } from './inventory.ts';
import { badReply, bookingError, checkCredentials, instructions, questions } from './prompt.ts';
import { availableTools, definitions } from './tools.ts';
import type {
  AgentConfig, AgentOptions, AgentReply, AgentSettings, BookingDraft, BookingParams,
  Inventory, InventorySnapshot, ToolName,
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

/**
 * 处理一条用户消息，返回追问、本地视图或待确认的预约方案。
 * 最长路径是查余场、查卡价、生成方案。一次请求中的各轮共用库存和首次查询条件，
 * 下一条消息重新解析。建单、挂任务和扣卡都由页面经独立接口确认。
 */
export async function agentReply(
  settings: AgentSettings, config: AgentConfig, raw: unknown,
  { reads, send, now }: AgentOptions,
): Promise<AgentReply> {
  checkCredentials(raw);
  let fixed: BookingParams | undefined;
  let snapshot: InventorySnapshot | undefined;

  const execute: AgentSession<AgentReply, ToolName>['execute'] = async ({ name, args }) => {
    const spec = definitions[name];
    if (spec.kind === 'ask') {
      if (typeof args.field !== 'string' || !Object.hasOwn(questions, args.field)) throw new Error(badReply);
      return { reply: { action: 'ask', text: questions[args.field as keyof typeof questions] } };
    }
    // 仅返回视图标识和可选日期。账号、任务和订单由本地页面另行读取。
    if (spec.kind === 'view') {
      if (validDate(args.date)) return { reply: { action: spec.action, date: args.date } };
      if (args.date !== undefined || spec.required.includes('date')) return { reply: { action: 'ask', text: questions.date } };
      return { reply: { action: spec.action } };
    }

    const { action } = spec;
    let draft: BookingDraft;
    try {
      draft = makeDraft({ ...fixed, ...args, action }, config, now ?? Date.now());
    } catch (error) {
      if (error instanceof Error && error.message !== badReply) return { reply: { action: 'ask', text: error.message } };
      throw error;
    }
    if (action === 'release' || action === 'watch') {
      return { reply: { ...draft, ...(snapshot ? { inventory: snapshot.info } : {}) } };
    }

    fixed = draft.params;
    try {
      snapshot ??= await inspectCourts(fixed, reads);
      if (name === 'queryCardPrice' && snapshot.info.status === 'available') {
        snapshot.info.cardPrice = await reads.quote(fixed.date, snapshot.cells);
      }
    } catch {
      throw new Error('未能确认完整场次或卡价，请先核对登录态、本人订单及场次矩阵。未提交任何操作。');
    }
    const info = snapshot.info;
    if (name === 'previewBooking' || (name === 'prepareBooking' && info.status === 'available')) {
      return { reply: { ...draft, inventory: info } };
    }
    return { feedback: inventorySummary(info, fixed.courtsNeeded) };
  };

  return runAgent(settings, raw, {
    instructions: instructions(config, now ?? Date.now()),
    tools: () => availableTools(snapshot?.info),
    execute, badReply, unavailable,
  }, { send }).catch(bookingError);
}
