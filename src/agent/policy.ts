import type { Inventory, ToolName } from './types.ts';

/** 只判断本轮能否选择工具。这里允许生成草稿，不授予实际交易权限。 */
export function canUseTool(name: ToolName, inventory?: Inventory): boolean {
  if (!inventory) return true;
  switch (name) {
    case 'ask':
    case 'previewBooking':
      return true;
    case 'prepareBooking':
      return inventory.status === 'available' && inventory.cardPrice !== null;
    case 'queryCardPrice':
      return inventory.status === 'available' && inventory.cardPrice === undefined;
    case 'prepareWatchTask':
      return inventory.status === 'insufficient';
    case 'prepareReleaseTask':
      return inventory.status === 'notOnSale';
    default:
      return false;
  }
}
