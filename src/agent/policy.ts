import type { Inventory, ToolName, Workflow } from './types.ts';
import { branchAllowed, cardAllowed } from './workflow.ts';

const open: Workflow = { mode: 'open', book: false, watch: false, release: false, latest: false };

/** 只判断本轮能否选择工具。这里允许生成草稿，不授予实际交易权限。 */
export function canUseTool(name: ToolName, inventory?: Inventory, flow: Workflow = open): boolean {
  // 刚提出条件请求时，首轮只能追问或读取库存，不能直接结束或挂任务。
  const mustInspect = !inventory && flow.mode === 'conditional';
  switch (name) {
    case 'ask':
      return true;
    case 'previewBooking':
      return !(mustInspect && flow.latest);
    case 'prepareBooking':
      return branchAllowed(flow, 'book') && (!inventory || (inventory.status === 'available' && cardAllowed(flow, inventory)));
    case 'queryCardPrice':
      return !inventory || (inventory.status === 'available' && inventory.cardPrice === undefined);
    case 'prepareWatchTask':
      return !mustInspect && branchAllowed(flow, 'watch') && (!inventory || inventory.status === 'insufficient');
    case 'prepareReleaseTask':
      return !mustInspect && branchAllowed(flow, 'release') && (!inventory || inventory.status === 'notOnSale');
    case 'queryAvailableCourts':
      return !inventory;
    default:
      return !inventory && !(mustInspect && flow.latest);
  }
}
