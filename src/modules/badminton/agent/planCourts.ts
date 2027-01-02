import { validCourts } from './draft.ts';
import type { BookingPlan } from './planTypes.ts';
import { restartsPlan } from './planGuard.ts';
import { dropsPreferences, plain, readCourts, startsOver, usesPreferences } from './preferences.ts';
import { questions } from './prompt.ts';
import { readChange, readCount, readList } from './semantics.ts';

type Scope = Pick<BookingPlan, 'courts' | 'courtsNeeded' | 'excludeCourts' | 'usePreferences' | 'useSelected'>;
const same = (left: string[], right: string[] | undefined) =>
  left.length === right?.length && left.every((court, i) => court === right[i]);

/** 只保存用户明确的条件。习惯补出的场地和块数仅在试算时使用。 */
export function mergeCourts(
  old: BookingPlan | undefined, patch: BookingPlan, text: string, selected: string[] | undefined, allowEmpty = false,
  defaultCount?: number,
): Scope | string {
  const message = plain(text);
  const habits = message.replace(/默认(?:开售|开抢|截止|轮询|间隔)/g, '').replace(/撤销/g, '取消').replace(/停用/g, '禁用');
  const discussing = /[?吗“”‘’「」『』"']|能不能|可不可以|例如|假设|比如|解释|意思|他说|她说|转述|引用/.test(message);
  const clauses = habits.split(/[,。;!\n]/);
  const keep = discussing || (startsOver(habits) && !restartsPlan(habits)) ||
    (clauses.some(usesPreferences) && !clauses.some(dropsPreferences)) ||
    /(?:不要?|别|勿)(?:再|去)?(?:忽略|取消|改|动|跳过|禁用)|(?:不是|并非)(?:不按|不用|别用|不要用)/.test(habits);
  const usePreferences = usesPreferences(message) || (!!old?.usePreferences && (keep || !dropsPreferences(habits)));
  if (patch.usePreferences !== undefined && patch.usePreferences !== usePreferences) return questions.courts;

  const bareCount = old?.courts && !old.courtsNeeded && patch.courtsNeeded && /^[一二两三四1-4]$/.test(message);
  const scope = bareCount ? message + '块' : message.replace(/(^|改成|改为|只要|换成)(单|双)场(?=$|[,。;!])/g,
    (_, verb, count) => verb + (count === '单' ? '一块' : '两块'));
  const change = readChange(scope, { ...old, selected }, false, false);
  const found = readCourts(message);
  const { typed, zones } = found;
  if (old && discussing && (typed.length || zones.length || found.excluded.length) && !/帮我|请把|麻烦/.test(message))
    return questions.courts;
  if (found.excluded.some(c => !/^[ABV]区$/.test(c) && !validCourts([c]))) return questions.courts;
  const excluded = new Set(old?.excludeCourts);
  for (const c of typed) excluded.delete(c);
  for (const c of found.excluded) excluded.add(c);
  const allowed = (c: string) => !excluded.has(c) && !excluded.has(c[0] + '区');
  const normalizeList = (list?: string[]) => list?.map(c => typeof c === 'string' ? c.trim().toUpperCase() : c);
  const patchCourts = normalizeList(patch.courts);
  const patchExcluded = normalizeList(patch.excludeCourts);
  if (found.doubtful.length || typed.some(c => !allowed(c)) || patchExcluded?.some(c => !excluded.has(c)))
    return questions.courts;

  const previous = old?.courts;
  let courts = previous?.filter(allowed);
  if (change.reference || patch.useSelected) {
    if (!change.reference || !change.selection || !validCourts(selected) ||
        selected.some(c => !allowed(c) || (previous && !previous.includes(c))) ||
        (old?.courtsNeeded !== undefined && old.courtsNeeded !== selected.length))
      return '无法确定你指的是哪几块场，请直接写出场号。';
    courts = [...selected];
  } else {
    if (!change.values.courts && /[ABV]\s?\d+\s?(?:改成|换成|替换成)/i.test(message)) return questions.courts;
    const said = readList(found, previous, change.values.courts);
    if (zones.length && !typed.length) {
      // 只在已有白名单内筛选或调整区域优先级，不能按区推测场号。
      if (courts) {
        const rank = (c: string) => zones.includes(c[0]) ? zones.indexOf(c[0]) : zones.length;
        if (/优先|先选|先要/.test(found.text)) courts.sort((a, b) => rank(a) - rank(b));
        else courts = courts.filter(c => zones.includes(c[0]));
      } else if (!usePreferences || old?.usePreferences || patchCourts) return questions.courts;
      // 首次按习惯时名单尚未读取，留给 preferencePlan 按区域筛选。
    } else if (said?.options?.length === 1) {
      const next = said.options[0].filter(allowed);
      // 提到一块场地或调整先后，不表示放弃其余候选。
      if (courts?.some(c => !next.includes(c)) &&
          !/只|仅|换成|改成|改为|替换|各[一1]块|按\s*[ABV]/i.test(found.text)) return questions.courts;
      courts = next;
    } else if (typed.length || zones.length || /[调换改].{0,3}顺序/.test(found.text)) return questions.courts;

    if (patchCourts) {
      if (!validCourts(patchCourts)) return questions.courts;
      // 模型可回传完整白名单或本轮明确增改的场号，历史排除不因模型重发旧值而消失。
      const proposed = patchCourts.filter(c => !found.excluded.includes(c) && !found.excluded.includes(c[0] + '区'));
      if (!same(proposed, courts) && !same(proposed, typed)) return questions.courts;
    }
  }
  if (courts && !(allowEmpty && !courts.length) && !validCourts(courts)) return questions.courts;

  const count = readCount(change, typed.length || change.fields.has('courtsNeeded') ? courts : undefined, old?.courtsNeeded);
  if (count?.pick || (count?.options?.length ?? 0) > 1) return questions.courtsNeeded;
  if (count?.options?.[0] === 1 && /[一1]\s?[块片]\s?(?:原价|卡价|不超|最多|最高|上限|\d+\s?元)/.test(message))
    return questions.courtsNeeded;
  const courtsNeeded = count?.options?.[0] ?? old?.courtsNeeded;
  // 排除后不足时忽略模型自行减少的块数，保留原需求和剩余名单一起追问。
  const required = courtsNeeded ?? (usePreferences ? defaultCount : undefined);
  const shortage = allowEmpty && found.excluded.length && !count && courts && required && courts.length < required;
  if ((!shortage && patch.courtsNeeded !== undefined && patch.courtsNeeded !== required) ||
      (courtsNeeded !== undefined && (courtsNeeded < 1 || courtsNeeded > 4))) return questions.courtsNeeded;
  return {
    courts, courtsNeeded, excludeCourts: excluded.size ? [...excluded] : undefined,
    usePreferences: usePreferences || undefined, useSelected: undefined,
  };
}
