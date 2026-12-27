import { questions } from './prompt.ts';
import { numberOf, watchGap } from './semantics.ts';
import type { CardCondition, Inventory, Workflow } from './types.ts';

/**
 * 从用户原话中识别“条件分支”“只读”和“卡价条件”三类明确要求，供程序固定后续步骤。
 * 只认下列说法，其余保持 open，仍由模型理解。识别结果只会收紧可用工具，不代表交易授权。
 */
const question = /吗|\?|什么|怎么|如何|多少|哪|是否|规则|几(?=块|场|点)|呢$/;
const request = /[帮给替]我/;
const reading = /查|看|问/;
const undo = /取消|删|停|撤|退/;
const book = /(?<![已可能被退未没])(?:订(?![单的过满价]|到|场(?:情况|价|规则|记录|助手))|预约(?![的过满]|规则|限制|记录|流程)|下单|建单|拿下|抢)/;
const watch = /捡漏|盯|蹲|挂/;
const release = /定时|开抢|准点|抢/;
const task = /捡漏|定时|开抢|蹲|挂.{0,8}任务/;

const no = '(?:不|别|勿|甭|无需|免)(?:要|用|必|想|打算|需要)?';
const soften = '(?:先|再|现在|今天|帮我|给我|急着|着急|直接|立即|马上|自动)*';
const noBook = new RegExp(no + soften + '(?:预约|预订|订|下单|建单|约(?!束)|抢)', 'g');
const denyTask = no + soften + '(?:捡漏|定时|开抢|抢|盯|蹲|挂)(?:[这那]个|的|捡漏|定时|开抢|抢场?|任务)*';
const noTask = new RegExp(denyTask, 'g');
/** “先别挂”“捡漏先不要挂”是暂停挂任务。后面还有日期、场号或时长时是在改条件，例如“不要挂周日的”。 */
const taskPause = new RegExp(`${denyTask}(?:场地?|上|着|了|吧|啊|哦|先)*(?=$|[也和或不只仅]|别(?!的))`);
/** 后面还跟着场号、场馆等对象时是在排除候选，例如“不要订 A1”，不算只读。 */
const readOnlyDenial = new RegExp(
  `(?<soft>先|暂时?)?${no}(?<how>${soften})(?<verb>预约|预订|订|下单|建单|约)(?:场地?|了|吧|啊|哦|先)*(?=$|[也和或不只仅]|别(?!的))`);
/** 暂停后只回一句“好，挂上吧”，算恢复挂任务。 */
const resume = /^(?:好的?|行|可以|那|就|现在|直接|帮我|继续)*挂(?:上|起来)?[了吧]*$/;
const onlyQuery = /(?:仅|只|单纯)(?:是|想|要|需|用|做|先)*(?:查询|试算)/;
const onlyLook = /(?:仅|只|单纯)(?:是|想|要|需|用|先)*(?:查|看|问|了解)|^先?(?:查询|试算|查|看看?)(?:一下)?$/;

const unopened = /(?:没有?|未|尚未|还没|不)(?:到|有)?(?:开售|开放|放场|开抢)/;
const shortage = /不够|不足|不齐|不满足|[订约抢]不[到上]|否则|不然|没场|没位|没了|不到[一两二三四\d]块|没有(?!.{0,3}(?:要求|偏好|限制|关系|问题))/;
const enough = /有|够|齐|满足|空|能订|可订|不超|以内|以下|之内|低于|小于|不[高大]于|[<≤]/;
const then = /就|才|再|则|便|直接|立即|马上|的话|如果|要是|只要/;
/** 否定词前面带条件时只说明分支，例如“不够就不订”。 */
const conditionalPrefix = /不够|不足|没有|不到|少于|低于|超|贵|高于|大于|如果|要是|否则|不然|的话|(?<!那)就$/;

/** 标点之外，口语常把两个分支连着说，例如“够就订不够就捡漏”，在新条件开头处切开。 */
const boundary = new RegExp([
  '[,;。!\\n]', '(?<=\\?)', '(?=否则|(?<!要)不然|要不然|如果|要是)', '(?<![凑还])(?=不够|不足)', '(?=凑不[够齐])',
  '(?=没有(?:就|的话|则))', '(?<!没)(?=有(?:就|的话))', '(?<![不凑])(?=够(?:就|的话))',
].join('|'));

function clausesOf(content: string): string[] {
  const parts = content.normalize('NFKC').replace(/\n/g, ',').replace(/\s/g, '')
    .replace(/(有没有|够不够|能不能|可不可以|是不是|要不要)/g, '是否').split(boundary).filter(Boolean);
  const result: string[] = [];
  let carry = '';
  parts.forEach((part, i) => {
    const clause = carry + part;
    carry = '';
    const next = parts[i + 1];
    // “没有的话，帮我捡漏”“如果有两块，就订”的条件和动作隔着标点，合成一句判断。
    const waiting = next && (/^(?:如果|要是|只要)|的话$/.test(clause) || /^(?:就|则|那|便)/.test(next));
    if (waiting && !book.test(clause) && !task.test(clause) && !taskPause.test(clause)) carry = clause;
    else result.push(clause);
  });
  return result;
}

type Signals = { mode?: Workflow['mode']; book: boolean; watch: boolean; release: boolean };

function signalsOf(clauses: string[]): Signals {
  let booking = false; // 无条件或“够就订”的订场要求
  let conditional = false;
  let watching = false;
  let releasing = false;
  let tasking = false;
  let taskFirst = false;
  let paused = false;
  let denial: 'soft' | 'order' | 'strong' | undefined;
  const deny = (level: NonNullable<typeof denial>) => { if (!denial || level === 'strong') denial = level; };

  for (const clause of clauses) {
    const pause = taskPause.exec(clause);
    if (pause && !conditionalPrefix.test(clause.slice(0, pause.index))) paused = true;
    // “捡漏任务先别挂”把任务放在前面说，前面的任务名不是新的挂任务要求。
    const active = pause && !task.test(pause[0]) ? clause.slice(pause.index + pause[0].length) : clause;
    const wanted = active.replace(noTask, '').replace(noBook, '');
    const asking = question.test(clause) && !request.test(clause);
    const match = readOnlyDenial.exec(clause);
    if (match && !conditionalPrefix.test(clause.slice(0, match.index))) {
      const { soft, how, verb } = match.groups!;
      deny(soft || how ? 'soft' : /下单|建单/.test(verb) ? 'order' : 'strong');
    }
    if (onlyQuery.test(clause)) deny('strong');
    else if (onlyLook.test(clause)) deny('soft');

    if (unopened.test(clause)) {
      if (then.test(clause) && release.test(wanted.replace(unopened, ''))) releasing = true;
    } else if (shortage.test(clause)) {
      if (watch.test(wanted)) {
        watching = true;
        taskFirst ||= tasking;
      }
    } else if (!asking && !undo.test(clause)) {
      if (task.test(wanted) && (!reading.test(clause))) tasking = true;
      else if (book.test(wanted)) {
        if (enough.test(clause) && then.test(clause)) conditional = booking = true;
        else if (!reading.test(clause) || request.test(clause)) booking = true;
      }
    }
  }
  const branches = { book: booking, watch: watching, release: releasing };
  if ((denial === 'strong' && (booking || watching || releasing || tasking)) || (denial === 'order' && booking))
    return { mode: 'unclear', ...branches };
  // 先明确要求挂任务，再补充“有场就订”时，按直接挂任务处理。
  if (((watching || releasing) && !taskFirst) || (conditional && !tasking)) return { mode: 'conditional', ...branches };
  if (booking || tasking) return { mode: 'open', ...branches };
  return { mode: denial || paused ? 'query' : undefined, ...branches };
}

const cardWord = /卡价|卡后价|会员价|折后价?|储值卡报价/;
/** 扣卡和实付金额通常是付款上限。后面跟着“才订”时才是筛选条件，须先询价。 */
const paidWord = /扣|[刷用]卡|实付|支付|付款|到手/;
const limitWord = '不超过?|别超过?|不[高大多]于|最[多高]|至多|上限|控制在|≤|<=|低于|小于|少于|不到|<|超[过出]|[高大]于|>';
const amount = '¥?(\\d+(?:\\.\\d{1,2})?)(?![\\d.折%])';
const limitBefore = new RegExp(`(${limitWord})(?:为|是|在|:|扣卡?|付)?${amount}`);
const limitAfter = new RegExp(`${amount}(?:元|块钱?)?(?:以内|以下|之内|封顶)`);
const anyLimit = new RegExp(limitWord + '|以内|以下|之内|封顶');

const toCents = (yuan: string) => Math.round(Number(yuan) * 100);

/** null 表示用户取消了卡价条件，undefined 表示这句话没提。扣卡授权和上限不在这里解析。 */
function cardOf(clauses: string[]): CardCondition | null | undefined {
  let found: CardCondition | null | undefined;
  for (const clause of clauses) {
    const paid = paidWord.test(clause) && anyLimit.test(clause) && /[就才再]/.test(clause) && book.test(clause);
    const word = cardWord.exec(clause) ?? (paid ? /^/.exec(clause) : null);
    if (!word) {
      if (/(?:能|可以?)[用刷](?:储值)?卡.{0,3}[就才再]/.test(clause) && book.test(clause)) found = {};
      continue;
    }
    const tail = clause.slice(word.index);
    if (/不限|不管|不看|不考虑|无所谓|取消/.test(clause)) found = null;
    else if (anyLimit.test(clause)) {
      const before = limitBefore.exec(tail);
      const yuan = before?.[2] ?? limitAfter.exec(tail)?.[1];
      // 报价是整单价，按块或按小时说的上限不能直接比较。
      if (!yuan || /每|单块|单场|人均/.test(clause)) found = 'unclear';
      else found = { max: toCents(yuan) - (/^(?:低于|小于|少于|不到|<)$/.test(before?.[1] ?? '') ? 1 : 0) };
    } else if (/(?:有|合格).*[就才再]/.test(clause) && book.test(clause)) found = {};
  }
  return found;
}

/** 按时间顺序合并用户消息。补充日期、场地时沿用之前的要求，新的明确要求会替换旧要求。 */
export function readWorkflow(messages: { role: string; content: string }[]): Workflow {
  let flow: Workflow = { mode: 'open', book: false, watch: false, release: false, latest: false };
  messages.forEach(({ role, content }, i) => {
    if (role !== 'user') return;
    const clauses = clausesOf(content);
    const signals = signalsOf(clauses);
    const gaps = clauses.flatMap(c => watchGap.exec(c)?.[1] ?? []);
    if (gaps.length) {
      const conflict = gaps.length !== 1 || !signals.book || signals.mode === 'unclear' || signals.mode === 'query' ||
        clauses.some(c => onlyQuery.test(c) || onlyLook.test(c) || taskPause.test(c) || question.test(c) ||
          c.match(noBook) || c.match(noTask) || /举例|比如|例如|假设|如果我说|引用|取消|撤销|[“”「」"']/.test(c));
      signals.mode = conflict ? 'unclear' : 'conditional';
      signals.watch = !conflict;
    }
    let card = cardOf(clauses);
    if (card === undefined && messages[i - 1]?.content === questions.cardPrice) {
      const answer = /^(?:整单)?¥?(\d+(?:\.\d{1,2})?)(?:元|块钱?)?$/.exec(clauses.join(''));
      if (answer) card = { max: toCents(answer[1]) };
    }
    const { mode = flow.mode === 'query' && resume.test(clauses.join('')) ? 'open' : undefined, ...branches } = signals;
    if (mode) {
      // “帮我订两块”之后补一句“不够就捡漏”，仍保留订场分支。
      if (mode === 'conditional' && flow.mode !== 'query' && flow.mode !== 'unclear') branches.book ||= flow.book;
      flow = { ...flow, mode, ...branches };
      if (gaps.length === 1 && flow.watch) flow.shortBy = numberOf(gaps[0]);
      else delete flow.shortBy;
    }
    flow.latest = mode !== undefined;
    if (card !== undefined) flow.card = card ?? undefined;
  });
  return flow;
}

/** 卡价条件只决定能否给出订场方案。没有报价或超出条件都不通过。 */
export function cardAllowed({ card }: Workflow, { cardPrice }: Inventory): boolean {
  if (cardPrice === null) return false;
  if (!card) return true;
  return card !== 'unclear' && cardPrice !== undefined && (card.max === undefined || cardPrice <= card.max);
}

/** 本次请求可以走到哪些可提交方案。open 沿用原规则，条件请求只开放用户说过的分支。 */
export function branchAllowed({ mode, ...flow }: Workflow, branch: 'book' | 'watch' | 'release'): boolean {
  return mode === 'conditional' ? flow[branch] : mode !== 'query';
}
