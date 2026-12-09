/**
 * @module @dongasai/dsh-debug-web
 *
 * **宿主半边：把「在用户的浏览器页面里执行 JS / 读它的控制台」变成一个模型工具。**
 *
 * 官方给的客户端感知只有只读 Inspect（`cordis_inspect_query`），没有 DOM、没有控制台、
 * 不能执行代码。但那条通道本身是通用的：页面侧可以注册任意 provider，宿主侧可以查任意
 * 已注册 provider。本包就是在这条**既有**通道上加一层好用的工具，不新造协议、不发新事件：
 *
 *   模型 → dsh_debug_web（本包，宿主）
 *        → ctx.cordisInspect.query('client', 'DebugWeb', method, input, agent, signal)
 *        → cordis-host-runner 广播 cordis/inspect-query
 *        → 页面 cordis-client-runner 分发给本包页半边的 DebugWeb provider
 *        → 原路返回第一个有效结果
 *
 * ## 改代码时别踩
 *
 * 1. **只 import `node:` 内置模块**（本包实际一个都不需要）。插件以 `link:` 装进 profile，
 *    裸包名 `@deepseek-ai/*` 从这里解析不到，所以不走 `defineTool`，直接把普通对象交给
 *    `ctx.tools.register`，参数用标准 JSON Schema 手写。
 * 2. **provider id 必须与页半边一致**（`DebugWeb`），改一处等于两边都断。
 * 3. **input 必须满足页半边声明的 inputSchema**：宿主在发包前用
 *    `validateInput` 校验，多传一个未声明的字段会直接报错（`additionalProperties: false`）。
 * 4. **不要在这里做参数语义加工**：`since` / `level` / `limit` 原样透传给页半边，
 *    口径只写在页半边一处，避免两半各有一套 clamp。
 */

export const name = 'dsh-debug-web';

/** 依赖宿主工具注册表与跨端 Inspect 服务（后者由 cordis-host-runner 提供）。 */
export const inject = ['tools', 'cordisInspect'];

/** 页半边注册的 provider id；与 `client.js` 逐字一致。 */
const PROVIDER_ID = 'DebugWeb';

/** 工具名：与 README、AGENTS 里的写法保持一致。 */
const TOOL_NAME = 'dsh_debug_web';

/** 五个动作 → 页半边的方法名；`hostlogs` 是宿主侧动作，值只做占位（见 execute 里的前置处理）。 */
const METHOD_BY_ACTION = {
  pages: 'pages',
  logs: 'logs',
  eval: 'eval',
  clear: 'clear',
  hostlogs: 'hostlogs'
};

/**
 * 文本输出：模型读纯文本，不需要 JSON 视图。
 * @returns 工具输出描述。
 */
function textOutput() {
  return {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }]
  };
}

/**
 * 取本次调用的所属会话。
 * @param exec - 工具执行上下文。
 * @returns 带 id 的 agent；缺失时给一个稳定的合成身份（通道只需要 id 做关联）。
 */
function agentOf(exec) {
  const agent = exec?.agent;
  if (agent !== undefined && agent !== null && typeof agent.id === 'string') return agent;
  return { id: 'dsh-debug-web' };
}

/**
 * 把异常拍成一行。
 * @param error - 任意抛出物。
 * @returns 可读文本。
 */
function messageOf(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

/**
 * 截断长文本，保留头部。
 * @param text - 原文。
 * @param limit - 上限字符数。
 * @returns 截断后的文本。
 */
function clip(text, limit) {
  if (typeof text !== 'string') return String(text);
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n…（截断，原长 ${text.length} 字符）`;
}

/**
 * 渲染 eval 结果。
 * @param data - 页半边返回的 `{ ok, ms, kind, value | error, stack, logs }`。
 * @returns 模型可读文本。
 */
function renderEval(data) {
  const lines = [];
  if (data.ok === true) {
    lines.push(`eval 成功（${data.ms}ms）`);
    const value = data.value;
    if (data.kind === 'undefined') lines.push('返回值：undefined');
    else if (value !== null && typeof value === 'object' && value.truncated === true) {
      lines.push(`返回值过大（原长 ${value.chars} 字符），前 ${value.text.length} 字符：`);
      lines.push(value.text);
    } else if (typeof value === 'string') lines.push(clip(value, 12_000) || '（空字符串）');
    else lines.push(clip(JSON.stringify(value, null, 2) ?? 'undefined', 12_000));
  } else {
    lines.push(`eval 失败（${data.ms}ms）：${data.error}`);
    if (typeof data.stack === 'string' && data.stack.length > 0) lines.push(clip(data.stack, 4_000));
  }
  if (Array.isArray(data.logs) && data.logs.length > 0) {
    lines.push(`执行期间 console 输出 ${data.logs.length} 条：`);
    for (const row of data.logs) lines.push(`  [${row.level}] ${row.text}`);
  }
  return lines.join('\n');
}

/**
 * 渲染 logs 结果。
 * @param data - 页半边返回的 `{ pageId, rows, captured, buffered }`。
 * @returns 模型可读文本。
 */
function renderLogs(data) {
  const rows = Array.isArray(data.rows) ? data.rows : [];
  if (rows.length === 0) {
    return `页面 ${data.pageId} 没有匹配的日志（已捕获 ${data.captured} 条，缓冲区现存 ${data.buffered} 条）。`;
  }
  const lines = [`页面 ${data.pageId} 返回 ${rows.length} 条日志（已捕获 ${data.captured} 条，缓冲区现存 ${data.buffered} 条）：`];
  for (const row of rows) {
    const at = new Date(row.t).toISOString().slice(11, 23);
    lines.push(`#${row.seq} ${at} [${row.level}] ${clip(row.text, 2_000)}`);
    if (typeof row.src === 'string' && row.src.length > 0) lines.push(`    来源 ${row.src}`);
    if (typeof row.stack === 'string' && row.stack.length > 0) lines.push(`    栈 ${clip(row.stack, 1_500)}`);
  }
  lines.push('用 since=<最后一条的 seq> 只取增量。');
  return lines.join('\n');
}

/**
 * 读宿主日志环形缓冲（`log.js` 暴露的 `dsh-debug-web:log` 服务）。
 *
 * 这是**宿主侧**动作，不下发到页面：页面没开、`cordisInspect` 连不上时照样能拿到宿主日志。
 * 服务缺席（`dsh-debug-web-log` 那行没启用）不算异常，返回一句可读的说明即可。
 * @param ctx - 宿主层上下文。
 * @param args - 工具参数（只用 `since` / `limit`）。
 * @returns 模型可读文本。
 */
function readHostLogs(ctx, args) {
  let logService;
  try {
    logService = ctx.get?.('dsh-debug-web:log');
  } catch {
    logService = undefined;
  }
  if (logService === undefined || logService === null || typeof logService.getSince !== 'function') {
    return '宿主日志服务不可用：cordis.patch.yml 里 `dsh-debug-web-log`（包名 @dongasai/dsh-debug-web/log）那一行没启用，或宿主没重启。';
  }
  const since = typeof args.since === 'number' ? args.since : 0;
  const limit = typeof args.limit === 'number' ? args.limit : 200;
  const result = logService.getSince(since, limit);
  const rows = Array.isArray(result.rows) ? result.rows : [];
  const tail = `（next: ${result.next ?? 0}，已丢弃: ${result.dropped ?? 0}）`;
  if (rows.length === 0) return `宿主日志缓冲无新行${tail}。用 since=<上一批的 next> 接着拉。`;
  const lines = [`宿主日志 ${rows.length} 条${tail}：`];
  for (const row of rows) {
    const at = new Date(row.ts).toISOString().slice(11, 23);
    lines.push(`#${row.sn} ${at} [${row.level}] [${row.source}] ${clip(row.text, 2_000)}`);
    if (row.meta !== undefined && row.meta !== null) {
      try {
        lines.push(`  meta: ${clip(JSON.stringify(row.meta), 500)}`);
      } catch {
        // meta 序列化失败就跳过，不值得让整条工具调用失败
      }
    }
  }
  lines.push('用 since=<上一批的 next> 只取增量。');
  return lines.join('\n');
}

/**
 * 注册 `dsh_debug_web`。
 * @param ctx - 宿主层上下文（已注入 `tools` 与 `cordisInspect`）。
 */
export function apply(ctx) {
  ctx.tools.register({
    name: TOOL_NAME,
    description:
      'Run JavaScript inside the live Harness page (this Web GUI) and read what that page logged. ' +
      'action=eval evaluates an async expression or statement body in the browser page and returns its JSON value; ' +
      'action=logs returns captured console/error rows; action=pages lists the connected page with its id and viewport; ' +
      'action=clear empties the buffer. ' +
      'Use it when you need the rendered DOM, a live store value, a computed layout number, or the console errors/warnings the page produced \u2014 the browser gives no implicit DOM or console context, and this is the only channel that reports it. ' +
      'Do not use it for Host work: reading files, running shell commands or calling Harness services belong to their own tools. ' +
      'The page must be open and connected on this machine. A query is broadcast to every connected page and the first valid answer wins, so pass pageId (from action=pages) whenever more than one tab could be listening. ' +
      'eval runs with the page\u2019s own privileges in the user\u2019s browser and can change anything the page can, so prefer read-only expressions unless the user asked for a change.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['pages', 'logs', 'eval', 'clear', 'hostlogs'],
          description: 'pages = list the connected page; logs = read the page\u2019s captured console buffer; eval = execute JavaScript in the page; clear = drop the page\u2019s captured rows; hostlogs = read the Host process log buffer (server side, no page needed).'
        },
        code: {
          type: 'string',
          description: 'eval only. An async expression (e.g. `document.title` / `await fetch("/x").then(r => r.json())`) or a statement body that ends with an explicit `return`. The value must be serializable; DOM nodes are stringified to their outerHTML prefix.'
        },
        pageId: {
          type: 'string',
          description: 'Optional page id from action=pages. When given, only that page executes; other pages skip the query.'
        },
        since: {
          type: 'number',
          description: 'logs only. Return rows whose seq is greater than this value; pass the last seq you saw to poll for increments.'
        },
        level: {
          type: 'string',
          enum: ['log', 'info', 'warn', 'error', 'debug'],
          description: 'logs only. Keep just rows at this console level.'
        },
        limit: {
          type: 'number',
          description: 'logs only. Maximum rows to return, newest last (default 100, clamped to 300).'
        }
      },
      required: ['action'],
      additionalProperties: false
    },
    output: textOutput(),
    async execute(args, exec) {
      const action = args.action;
      if (action === 'hostlogs') return readHostLogs(ctx, args);

      const method = METHOD_BY_ACTION[action];
      if (method === undefined) throw new Error(`未知 action：${String(action)}（可选 pages / logs / eval / clear / hostlogs）`);
      if (action === 'eval' && (typeof args.code !== 'string' || args.code.trim() === '')) {
        throw new Error('action=eval 需要非空 code');
      }

      /** 只放页半边声明过的字段，避免 additionalProperties 校验失败。 */
      const input = {};
      if (typeof args.pageId === 'string' && args.pageId.length > 0) input.pageId = args.pageId;
      if (action === 'eval') input.code = args.code;
      if (action === 'logs') {
        if (typeof args.since === 'number') input.since = args.since;
        if (typeof args.level === 'string') input.level = args.level;
        if (typeof args.limit === 'number') input.limit = args.limit;
      }

      const signal = exec?.signal ?? new AbortController().signal;
      let data;
      try {
        data = await ctx.cordisInspect.query(
          'client',
          PROVIDER_ID,
          method,
          Object.keys(input).length === 0 ? undefined : input,
          agentOf(exec),
          signal
        );
      } catch (error) {
        return [
          `${TOOL_NAME} ${action} 失败：${messageOf(error)}`,
          '常见原因：',
          '- 页面没打开或连接已断：先打开/刷新 Harness 页面再试。',
          '- 页面还是旧的客户端半边：刷新页面即可（client.js 按刷新生效，不需要重启 Harness）。',
          '- 宿主半边刚装上：重启 dsh web 之后工具才会出现（index.js 按重启生效）。'
        ].join('\n');
      }

      if (action === 'pages') {
        const pages = Array.isArray(data.pages) ? data.pages : [data];
        const lines = [`响应页面 ${pages.length} 个（查询广播到所有已连接页面，宿主只采纳第一个有效结果）：`];
        for (const page of pages) {
          lines.push(`- pageId=${page.pageId} ${page.visibility} ${page.viewport} ${page.title || '(无标题)'} <${page.url}>；已捕获 ${page.captured} 条，缓冲区 ${page.buffered} 条`);
        }
        lines.push('多标签页时把 pageId 传给 eval / logs 才明确指向。');
        return lines.join('\n');
      }
      if (action === 'logs') return renderLogs(data);
      if (action === 'clear') return `已清空缓冲区 ${data.cleared} 条（页面 ${data.pageId}）。`;
      return renderEval(data);
    }
  });
}
