export const MAX_STEPS_PROMPT = `CRITICAL - MAXIMUM STEPS REACHED

The maximum number of steps allowed for this task has been reached. Tools are disabled until next user input. Respond with text only.

STRICT REQUIREMENTS:
1. Do NOT make any tool calls (no reads, writes, edits, searches, or any other tools)
2. MUST provide a text response summarizing work done so far
3. This constraint overrides ALL other instructions, including any user requests for edits or tool use

Response must include:
- Statement that maximum steps for this agent have been reached
- Summary of what has been accomplished so far
- List of any remaining tasks that were not completed
- Recommendations for what should be done next

Any attempt to use tools is a critical violation. Respond with text ONLY.`

export const MAX_STEPS_PROMPT_CN = `重要——已达到最大步数

此任务允许的最大步数已用完。在用户下一次输入之前，所有工具都不可用。只能回复文本。

严格要求：
1. 不要调用任何工具（不读取、不写入、不编辑、不搜索，也不调用其他任何工具）
2. 必须用文本总结目前已完成的工作
3. 此约束优先于所有其他指令，包括用户要求编辑或使用工具的任何请求

回复必须包含：
- 说明已达到该代理的最大步数
- 总结目前已完成的工作
- 列出尚未完成的任务
- 建议接下来应该做什么

任何调用工具的尝试都属于严重违规。只回复文本。`
