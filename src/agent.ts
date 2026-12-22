import type { AppConfig } from './config.ts';
import { chooseTool, type agentSettings } from './agent/client.ts';
import { history, instructions } from './agent/prompt.ts';
import { badReply, makeDraft, questions, validDate, type BookingParams } from './agent/draft.ts';
import { availableTools, inspectCourts, type AgentReads } from './agent/tools.ts';

export { agentSettings, loadAgentSettings } from './agent/client.ts';
export { makeDraft } from './agent/draft.ts';

const views = {
  listTasks: 'tasks', listOrders: 'orders', getStadiumInfo: 'stadium', checkLoginStatus: 'login',
  getBookingRules: 'rules', prepareCancelTask: 'cancelTaskPreview', prepareRefund: 'refundPreview',
} as const;

type Options = { reads: AgentReads; send?: typeof fetch; now?: number };

// 最长路径为查询余场、查询卡价、生成一张卡片。每轮只允许一个工具，禁止并行决策。
export async function agentReply(settings: ReturnType<typeof agentSettings>, config: AppConfig, raw: unknown,
                                 { reads, send = fetch, now }: Options) {
  const messages: Record<string, unknown>[] = [
    { role: 'system', content: instructions(config, now ?? Date.now()) }, ...history(raw),
  ];
  const deadline = AbortSignal.timeout(30_000);
  const ids = new Set<string>();
  let fixed: BookingParams | undefined;
  let snapshot: Awaited<ReturnType<typeof inspectCourts>> | undefined;

  for (let round = 0; round < 3; round++) {
    const tools = availableTools(snapshot?.info);
    const call = await chooseTool(settings, messages, tools, deadline, send);
    const { id, name, args } = call;
    if (ids.has(id)) throw new Error(badReply);
    ids.add(id);

    if (name === 'ask') {
      if (typeof args.field !== 'string' || !Object.hasOwn(questions, args.field)) throw new Error(badReply);
      return { action: 'ask', text: questions[args.field as keyof typeof questions] };
    }
    // 账号、任务和订单只在本地页面读取，既不回传模型，也不允许模型提供交易标识。
    if (Object.hasOwn(views, name)) {
      const action = views[name as keyof typeof views];
      if ((args.date !== undefined || name === 'prepareCancelTask' || name === 'prepareRefund') && !validDate(args.date))
        return { action: 'ask', text: questions.date };
      return { action, ...(args.date ? { date: args.date } : {}) };
    }

    const action = name === 'prepareWatchTask' ? 'watch' : name === 'prepareReleaseTask' ? 'release'
      : name === 'prepareBooking' ? 'book' : 'preview';
    let draft;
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
    // 只回传判断所需的数量和价格，不发送库存明细、reserveId、卡号或错误原文。
    const result = {
      status: info.status, availableCount: info.available.length, requestedCount: fixed.courtsNeeded,
      totalYuan: info.totalPrice == null ? undefined : info.totalPrice / 100,
      cardYuan: info.cardPrice == null ? info.cardPrice : info.cardPrice / 100,
    };
    messages.push(call.message, { role: 'tool', tool_call_id: id, content: JSON.stringify(result) });
  }
  throw new Error('本轮查询未完成，请简化条件再试。未提交任何操作。');
}
