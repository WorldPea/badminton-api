import { chooseTool } from './client.ts';
import { makeDraft, validDate } from './draft.ts';
import { inspectCourts } from './inventory.ts';
import { badReply, history, instructions, questions } from './prompt.ts';
import { availableTools, definitions } from './tools.ts';
import type {
  AgentConfig, AgentMessage, AgentOptions, AgentReply, AgentSettings, BookingDraft, BookingParams,
  Inventory, InventorySnapshot,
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
  { reads, send = fetch, now }: AgentOptions,
): Promise<AgentReply> {
  const messages: AgentMessage[] = [
    { role: 'system', content: instructions(config, now ?? Date.now()) }, ...history(raw),
  ];
  // 各轮模型请求共享超时信号。场馆查询由自己的客户端控制超时，返回后再检查剩余时间。
  const deadline = AbortSignal.timeout(30_000);
  const ids = new Set<string>();
  let fixed: BookingParams | undefined;
  let snapshot: InventorySnapshot | undefined;

  for (let round = 0; round < 3; round++) {
    const tools = availableTools(snapshot?.info);
    const call = await chooseTool(settings, messages, tools, deadline, send);
    const { id, name, args } = call;
    if (ids.has(id)) throw new Error(badReply);
    ids.add(id);

    const spec = definitions[name];
    if (spec.kind === 'ask') {
      if (typeof args.field !== 'string' || !Object.hasOwn(questions, args.field)) throw new Error(badReply);
      return { action: 'ask', text: questions[args.field as keyof typeof questions] };
    }
    // 仅返回视图标识和可选日期。账号、任务和订单由本地页面另行读取。
    if (spec.kind === 'view') {
      if (validDate(args.date)) return { action: spec.action, date: args.date };
      if (args.date !== undefined || spec.required.includes('date')) return { action: 'ask', text: questions.date };
      return { action: spec.action };
    }

    const { action } = spec;
    let draft: BookingDraft;
    try {
      draft = makeDraft({ ...fixed, ...args, action }, config, now ?? Date.now());
    } catch (error) {
      if (error instanceof Error && error.message !== badReply) return { action: 'ask', text: error.message };
      throw error;
    }
    if (action === 'release' || action === 'watch') {
      return { ...draft, ...(snapshot ? { inventory: snapshot.info } : {}) };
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
    if (deadline.aborted) throw new Error('查询超时，未提交任何操作。');
    const info = snapshot.info;
    if (name === 'previewBooking' || (name === 'prepareBooking' && info.status === 'available')) {
      return { ...draft, inventory: info };
    }
    const result = inventorySummary(info, fixed.courtsNeeded);
    messages.push(call.message, { role: 'tool', tool_call_id: id, content: JSON.stringify(result) });
  }
  throw new Error('本轮查询未完成，请简化条件再试。未提交任何操作。');
}
