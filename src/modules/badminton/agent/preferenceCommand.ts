import { validCourts, validWindow } from './draft.ts';
import { plain, type Preferences } from './preferences.ts';
import { numberOf } from './semantics.ts';

export type PreferenceCommand =
  | { kind: 'view' }
  | { kind: 'edit'; patch: Preferences }
  | { kind: 'remove'; field: keyof Preferences | 'all' }
  | { kind: 'help'; text: string }
  | { kind: 'cancel' };

const help = (text = '请点“管理习惯”修改场地顺序、统一块数、工作日或周末时段。对话中一次只改一项，不保存金额或交易授权。'): PreferenceCommand =>
  ({ kind: 'help', text });

const subject = /^(?:我的)?(?:长期)?(?:订场)?(?:习惯|偏好|老规矩|常用条件|常用设置)$/;
const futureRequest = /(?<![时点天日分\d])(?:以后|今后|从现在起).*(?:默认|习惯|常用|偏好|老规矩|扣卡|支付|付款|建单|下单|单场|回退|挂捡漏|授权|极速|原价|上限|预算|限额|[ABV]\d|块|片)/i;
const management = /(?:忘掉|清除|删除|清空|移除|修改|更改|设置|保存)[^,。;!]*(?:默认|常用|习惯|偏好|老规矩)|(?:习惯|偏好|老规矩|(?:常用|默认|统一)(?:场地(?:顺序)?|时段|时间|块数))(?:改为|改成|设为|设成)|(?:记住|记下)(?!了哪些条件|了什么)/;

/** 混合句只分离本次的限制。不能把长期设置作为本次条件，或让它盖过暂停。 */
export function temporaryPart(message: string) {
  const text = plain(message);
  if (/[“”‘’「」『』"'?]|假设|比如|如果我说|转述|引用|他说|她说|要不要|能不能|可不可以|吗/.test(text)) return;
  const parts = text.split(/[,。;!\n]|(?=以后|今后|从现在起)/).map(p => p.trim()).filter(Boolean);
  if (parts.length < 2) return;
  return parts.filter(p => !futureRequest.test(p) && !management.test(p) &&
    /本次|这次|这回|先别|暂停|不订|只查|先看|不要|排除|别挂|别订|不按|停用|取消|改到|改成|降到/.test(p)).join(',');
}

function fieldOf(text: string): keyof Preferences | 'all' | undefined {
  if (subject.test(text)) return 'all';
  if (/^(?:常用|默认)场地(?:顺序)?$/.test(text)) return 'courts';
  if (/^(?:常用|默认|统一)块数$/.test(text)) return 'courtsNeeded';
  const period = /^(?:常用|默认)(工作日|周末)时段$|^(工作日|周末)(?:常用|默认)时段$/.exec(text);
  if (period) return (period[1] ?? period[2]) === '周末' ? 'weekendWindow' : 'weekdayWindow';
}

// 长期时段只接受整点。没有早晚标记时，八到十点不能推断为上午或晚上。
function timeOf(text: string, inherited?: string) {
  const match = /^(上午|早上|中午|下午|晚上)?(0?[1-9]|1\d|2[0-3]|二十[一二三]?|十[一二三四五六七八九]?|[一二两三四五六七八九])(:00|点|时)?$/.exec(text);
  if (!match) return;
  const part = match[1] ?? inherited;
  let hour = numberOf(match[2]);
  if (!part && hour < 12 && match[3] !== ':00') return;
  if (hour < 12 && (part === '下午' || part === '晚上' || (part === '中午' && hour <= 2))) hour += 12;
  if (((part === '上午' || part === '早上') && hour > 12) || (part === '中午' && (hour < 11 || hour > 14)) ||
      (part === '下午' && (hour < 12 || hour > 18)) || (part === '晚上' && hour < 18)) return;
  return { part, clock: String(hour).padStart(2, '0') + ':00' };
}

/** 本地只提出待确认的单项变更。临时选场、启用或停用习惯仍由订场会话处理。 */
export function preferenceCommand(message: string): PreferenceCommand | undefined {
  const raw = plain(message);
  const text = raw.replace(/([ABV]\d{1,2})\s+(?=[ABV]\d)/gi, '$1、').replace(/\s/g, '')
    .replace(/^(?:请|麻烦)?(?:帮我)?(?:把|将)?/, '').replace(/[。!]+$/, '');
  if (/^取消(?:这次|本次)?(?:偏好|习惯)?(?:修改|保存)(?:偏好|习惯)?$/.test(text)) return { kind: 'cancel' };
  const view = text.replace(/[?]+$/, '').replace(/^(?:查看|看看|查询|显示|管理|修改|设置)(?:一下)?/, '').replace(/(?:是什么|有哪些|是几点)$/, '');
  if (view !== text && (fieldOf(view.replace(/^我的/, '')) || /^(?:我的)?(?:工作日|周末)(?:习惯|偏好)$/.test(view))) return { kind: 'view' };
  if (text === '确认保存') return help('请在“管理习惯”里核对修改前后的条件，再点确认保存。');

  if (/^(?:这次|本次|这回)忘掉.*(?:常用|习惯|偏好)/.test(text))
    return help('临时停用可说“这次不按习惯”。要永久删除，请在管理习惯里核对。');
  if (!futureRequest.test(text) && (!management.test(text) || /^(?:这次|本次|今天|这回)/.test(text))) return;
  if (/\d\s+\d/.test(raw)) return help();
  const removed = /^(?:忘掉|清除|删除|清空|移除)(?:我的)?(?:全部|所有)?(?:我的)?(.+)$/.exec(text);
  if (removed) {
    const field = fieldOf(removed[1]);
    return field ? { kind: 'remove', field } : help();
  }

  const future = text.replace(/^(?:从今以后|以后|今后|从现在起|记住|记下)(?:都|每次)?[:,]?/, '');
  if (future === text && !/改为|改成|设为|设成/.test(text)) return help();
  const target = future.replace(/^我的/, '');
  const time = /^(工作日|周末)(?:也)?(?:默认|常用)(?:时段|时间)?(?:改为|改成|设为|设成|为|是|:)?(.+)$/.exec(target);
  if (time) {
    if (/块|片|单场|双场/.test(time[2])) return help('工作日和周末共用统一块数，不能单独保存其中一天的块数。');
    const parts = time[2].split(/[-–—~到至]/);
    const from = timeOf(parts[0]);
    const to = parts.length === 2 && from && timeOf(parts[1], from.part);
    const window = [from?.clock, to && to.clock];
    if (!validWindow(window)) return help('请写明一个连续的整点时段，例如“以后周末默认14:00到16:00”。');
    return { kind: 'edit', patch: time[1] === '周末' ? { weekendWindow: window } : { weekdayWindow: window } };
  }
  const count = /^(?:默认|常用|统一)(?:块数)?(?:改为|改成|设为|设成|为|是|:|要)?([一二两三四1-4])(?:块|片)(?:场地?)?$/.exec(target);
  if (count) return { kind: 'edit', patch: { courtsNeeded: numberOf(count[1]) } };
  const list = /^(?:默认|常用)场地(?:顺序)?(?:改为|改成|设为|设成|为|是|:)?(?:按)?(.+)$/.exec(target);
  if (list) {
    const courts = list[1].toUpperCase().split(/[,、和>›/]/);
    if (validCourts(courts)) return { kind: 'edit', patch: { courts } };
    return help('请按先后列出不重复的常用场号，不要混入其他条件。');
  }
  return help();
}
