import { questions } from './prompt.ts';
import { numberOf, readChange, readRequest } from './semantics.ts';
import type { BookingPlan } from './planTypes.ts';
import type { AgentConfig } from './types.ts';

const day = /(?:\d{4}[-/年])?\d{1,2}[-/月]\d{1,2}[日号]?|\d{1,2}[日号]|大后天|[今明后][天早晚]|(?:[这本下]+个?)?(?:周|星期|礼拜)[一二三四五六日天]|当天/;
const clock = /(?:(凌晨|早上?|上午|中午|下午|傍晚|晚上?)?\s*(\d{1,2}|[零一二两三四五六七八九十]{1,3})\s*(?::(\d{2})(?::(\d{2}))?|点(?:\s*(半|[\d零一二三四五六七八九十]+\s*分))?钟?)|中午)/;
const stamp = new RegExp('(?<![\\d:])(?:(' + day.source + ')T?\\s*)?' + clock.source, 'g');
const pad = (n: number) => String(n).padStart(2, '0');
const number = (text: string) => numberOf(text.replace(/^零(?=.)/, ''));

export function normalizeInterval(text: string): string {
  return text.replace(/(?:每隔?|间隔|轮询)\s*[一1]\s*分钟/g, '60秒')
    .replace(/([零一二两三四五六七八九十]+)\s*秒/g, (_, n) => number(n) + '秒');
}

/** 只核对任务时刻。打球时段交给 readRequest，不能把开抢或截止的钟点也交给它。 */
export function checkTiming(plan: BookingPlan, text: string, config: AgentConfig, now: number): {
  question?: string; remaining: string;
} {
  let question: string | undefined;
  let days = false, at = false, until = false;
  let remaining = text.replace(stamp, (match, date, part, hour, minute, second, spoken, index) => {
    const before = text.slice(0, index).trimEnd();
    const after = text.slice(index + match.length).trimStart();
    if (/[\d点一二两三四五六七八九十]\s*[-–—~至到]$/.test(before) || /^[-–—~至到]\s*[\d一二两三四五六七八九十]/.test(after)) return match;
    const stop = /(?:(?:盯|捡漏?|蹲|监控|直)到|截止(?:时间|时刻)?(?:到|为|至)?)[ :]*$/.test(before) || /^(?:截止|停止)/.test(after);
    const start = /(?:提前\s*[\d一二两三四五六七八九十]+\s*天|(?:开抢|开售|定时(?:抢场?)?)(?:时间|时刻)?(?:在|为)?)[ :,]*$/.test(before) ||
      /^(?:准点|定时)?(?:开抢|开售|开始抢|抢场)/.test(after);
    if (!stop && !start) return match;

    let h = hour ? number(hour) : 12;
    if (h < 12 && /下午|傍晚|晚/.test(part || date || '')) h += 12;
    const m = spoken === '半' ? 30 : spoken ? number(spoken.slice(0, -1).trim()) : Number(minute ?? 0);
    const time = pad(h) + ':' + pad(m);
    let target = plan.date;
    if (date && date !== '当天') {
      const options = readRequest([{ role: 'user', content: date }], config, now).said.date?.options;
      target = options?.length === 1 ? options[0] : undefined;
    }
    if (stop) {
      until = true;
      if (!target || Number(second ?? 0) || target + 'T' + time !== plan.until) question = questions.watch;
    } else {
      at = true;
      const actual = plan.at?.length === 5 ? plan.at + ':00' : plan.at;
      if (time + ':' + (second ?? '00') !== actual) question = questions.release;
      if (date) {
        days = true;
        if (!target || !plan.date || (Date.parse(plan.date) - Date.parse(target)) / 86400000 !== plan.daysBefore)
          question = questions.release;
      }
    }
    return ' ';
  });
  remaining = remaining.replace(/提前\s*([\d一二两三四五六七八九十]+)\s*天/g, (_, n) => {
    days = true;
    if (number(n) !== plan.daysBefore) question = questions.release;
    return ' ';
  });
  if ((!days && plan.daysBefore !== undefined) || (!at && plan.at !== undefined)) question = questions.release;
  if ((!until && plan.until !== undefined) || /(?:(?:盯|捡漏?|蹲)到|截止)\s*[今明后周下本早晚\d]|[盯捡蹲].{0,4}小时/.test(remaining))
    question = questions.watch;

  if (plan.intervalSeconds !== undefined || /秒|(?:每隔?|间隔|轮询).{0,6}分钟/.test(remaining)) {
    const normalized = normalizeInterval(remaining);
    const interval = readChange(normalized, {}, false, false).values.intervalSeconds;
    if (interval === undefined || interval !== plan.intervalSeconds || /\d\s*[.到至~-]\s*\d+\s*秒/.test(normalized))
      question = questions.watch;
    remaining = normalized.replace(/(?:每隔?|间隔|轮询)?\s*\d+\s*秒钟?(?:[查刷看]新?)?(?:一次)?/g, ' ');
  }
  return { question, remaining };
}
