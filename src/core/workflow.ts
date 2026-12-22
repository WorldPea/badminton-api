/** 工作流中的一步。State 是业务自己的数据，引擎只把它交给各步骤判断。 */
export type WorkflowStep<State, Step extends string, Tool extends string> = {
  /** 本步开放的工具，函数形式可以按状态取舍。 */
  tools: readonly Tool[] | ((state: State) => readonly Tool[]);
  /** 按状态选择分支，返回下一步。省略或返回 undefined 时停在本步。 */
  next?: (state: State) => Step | undefined;
};

/**
 * 描述一段流程有哪些步骤、在什么状态下走向哪一步，以及每一步允许哪些工具。
 * 不保存当前位置：每次都从起点按最新状态重新推进，查到新数据后自然进入下一步，也不会出现位置与数据不一致。
 * 结果只用于收窄工具，不代表写操作授权。
 */
export function defineWorkflow<State, Step extends string, Tool extends string>(
  { start, steps, allow = () => true }: {
    start: Step;
    steps: Record<Step, WorkflowStep<State, Step, Tool>>;
    /** 各步共用的限制，在步骤开放的工具上进一步收紧。 */
    allow?: (tool: Tool, state: State) => boolean;
  },
) {
  function step(state: State): Step {
    let current = start;
    // 每一步最多经过一次，超出说明定义里有环。
    for (const _ of Object.keys(steps)) {
      const next = steps[current].next?.(state);
      if (next === undefined) return current;
      if (!Object.hasOwn(steps, next)) throw new Error(`工作流没有步骤 ${next}。`);
      current = next;
    }
    throw new Error('工作流步骤出现循环。');
  }

  function tools(state: State): Tool[] {
    const { tools } = steps[step(state)];
    return (typeof tools === 'function' ? tools(state) : tools).filter(tool => allow(tool, state));
  }

  return { step, tools, allows: (tool: Tool, state: State) => tools(state).includes(tool) };
}
