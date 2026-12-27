import { defineWorkflow } from '../../../core/workflow.ts';
import type { BookingState, Inventory, ToolName, Workflow } from './types.ts';
import { branchAllowed, cardAllowed } from './workflow.ts';

export const openFlow: Workflow = { mode: 'open', book: false, watch: false, release: false, latest: false };

/** 页面在本地展示的视图，只在读取库存之前提供。 */
const views: ToolName[] = [
  'getStadiumInfo', 'getBookingRules', 'checkLoginStatus', 'listTasks', 'listOrders', 'prepareCancelTask', 'prepareRefund',
];
/** 生成待确认方案的工具各对应一个分支，用户没有要求或说过先不要时，任何一步都不开放。 */
const branches = { prepareBooking: 'book', prepareWatchTask: 'watch', prepareReleaseTask: 'release' } as const;

/** 订场对话的步骤。查到库存后按结论进入同名步骤，这里允许生成草稿，不授予实际交易权限。 */
export const bookingWorkflow = defineWorkflow<BookingState, 'request' | 'inspect' | Inventory['status'], ToolName>({
  start: 'request',
  allow: (tool, { flow, inventory, courtsNeeded }) => {
    if (tool === 'prepareWatchTask' && flow.shortBy !== undefined &&
        (inventory?.status !== 'insufficient' || courtsNeeded !== inventory.available.length + flow.shortBy)) return false;
    return !Object.hasOwn(branches, tool) || branchAllowed(flow, branches[tool as keyof typeof branches]);
  },
  steps: {
    request: {
      tools: [
        'ask', 'previewBooking', 'prepareBooking', 'queryCardPrice', 'prepareWatchTask', 'prepareReleaseTask', 'queryAvailableCourts', ...views,
      ],
      next: ({ flow, inventory }) => inventory?.status ?? (flow.mode === 'conditional' ? 'inspect' : undefined),
    },
    // 条件请求必须先查库存，不能直接挂任务。刚提出时也不能只试算或改看别的视图。
    inspect: {
      tools: ({ flow }) => ['ask', 'prepareBooking', 'queryCardPrice', 'queryAvailableCourts', ...(flow.latest ? [] : ['previewBooking' as const, ...views])],
    },
    available: {
      tools: ({ flow, inventory }) => [
        'ask', 'previewBooking',
        ...(cardAllowed(flow, inventory!) ? ['prepareBooking' as const] : []),
        ...(inventory!.cardPrice === undefined ? ['queryCardPrice' as const] : []),
      ],
    },
    insufficient: { tools: ['ask', 'previewBooking', 'prepareWatchTask'] },
    notOnSale: { tools: ['ask', 'previewBooking', 'prepareReleaseTask'] },
    overBudget: { tools: ['ask', 'previewBooking'] },
  },
});

/** 只判断本轮能否选择工具，会话改条件后也用它核对草稿动作。 */
export function canUseTool(name: ToolName, inventory?: Inventory, flow: Workflow = openFlow, courtsNeeded?: number): boolean {
  return bookingWorkflow.allows(name, { flow, inventory, courtsNeeded });
}
