/**
 * @module @dongasai/dsh-debug-web/client
 *
 * **浏览器半边：在页面里注册一个 DebugWeb Inspect Provider，并自己捕获控制台。**
 *
 * 宿主半边（`index.js`）只负责把模型工具的参数转成 Inspect 查询；真正干活的是这里：
 *
 * 1. **抓控制台**：包一层 `console.log/info/warn/error/debug`，再挂 `error`（捕获阶段，
 *    连资源加载失败也算）与 `unhandledrejection`，写进 300 条的环形缓冲。缓冲不落盘、不发送，
 *    等宿主来拉——比「浏览器日志回传服务端」那套 sendBeacon 少一个 HTTP 面。
 * 2. **执行 JS**：`eval` 方法用 `AsyncFunction` 跑调用方给的表达式或语句体，支持 `await`，
 *    返回值序列化成无损 JSON 交回。
 * 3. **按页定向**：查询是广播到所有已连接页面的，`pageId` 指定的页面以外的页直接拒绝。
 *
 * ## 契约（改代码时别踩）
 *
 * 1. **钩子只装一次**：状态挂在 `window.__dshDebugWeb` 上。client-hmr 重载本模块时复用旧状态，
 *    否则每重载一次就多包一层 console，日志会成倍重复。
 * 2. **provider id 与宿主半边逐字一致**（`DebugWeb`）。
 * 3. **返回值必须是无损 JSON**：Host 侧 `validateOutput` 会拒绝函数 / 循环引用 / DOM 节点，
 *    统一走 `jsonValue()` 兜底，别直接 `return` 原始对象。
 * 4. **`eval` 期间不要用 console 回显结果**：会自我放大。执行期间的 console 输出两条路都记
 *    （进环形缓冲备查 + 收进本次结果只留最后 40 条），结果本身只走返回值。
 * 5. **读取要用单调递增的 `seq`**，不要用数组下标：环形缓冲会 `shift()`，下标会整体漂移。
 *
 * 生效方式：改本文件**刷新页面**即可；改 `package.json` 的 `dsh.client` 要**重启 Harness**。
 *
 * ## 顶层作用域（改代码前先读这条）
 *
 * 经典脚本（`<script>`）**没有模块作用域**：宿主 `@deepseek-ai/dsh-client-modules` 的
 * `buildComboScript` 把 profile 里所有 client bundle 的源码**原样拼成一个 classic script**
 * （`source += resource.source + ';\n'`），不按包加作用域隔离。任何顶层 `const`/`let`/`class`
 * 都会落进整页共享的全局词法环境，一旦与别的插件同名，**整条 combo 在解析期就抛
 * `SyntaxError: Identifier 'PACKAGE_NAME' has already been declared`，一个 bundle 都不注册**
 * （真踩过：`@dongasai/dsh-editor` 与 `@dongasai/dsh-sidebar-terminal` 各有一个顶层同名常量，
 * 页面表现成 "web boot: N entry did not activate"，报错完全看不出是撞名）。
 *
 * 所以本文件的顶层**只允许**注释与这一个 IIFE，不留任何全局词法绑定；要加顶层常量，加进
 * IIFE 里面。开头的 `;` 是给 combo 拼接兜底（拼接是裸的，上一个包的源码不一定以分号结尾）。
 */
;(() => {
/** 插件包名：`__ModuleLoader__.load` 的 id，与 package.json 的 name 逐字一致。 */
const PACKAGE_NAME = '@dongasai/dsh-debug-web';

window.__ModuleLoader__.load({
  id: PACKAGE_NAME,
  /**
   * 客户端模块工厂。
   * @returns 客户端插件对象（`name` / `inject` / `apply`）。
   */
  factory() {
    /** 插件名；与宿主半边的 name 对齐，便于在 Cordis 面板里认出来。 */
    const NAME = 'dsh-debug-web';

    /**
     * 需要的客户端服务：跨端 Inspect 注册表（由 cordis-client-runner 提供）。
     *
     * **只声明真正需要的**：Cordis 的 inject 是硬依赖，服务不在场就不会 apply；
     * 而 web profile 里根本没有一个叫 `sidebar` 的服务（右侧栏是 `sidebarRight` /
     * `sidebarRightTabs`，左侧栏是 `slots` 的 `sidebar` 槽位）。写错一个名字的代价是
     * 整个 provider 不注册，页面只报 `pending (waiting for service: sidebar)`。
     * 侧栏面板那套（`sidebar.registerPanel`）当初就是这么写进来的空接口，从未生效，已删除；
     * 真要加界面，用 `ctx.slots` / `ctx.sidebarRightTabs`，并把服务名核实后再写进这里。
     */
    const inject = ['cordisInspect'];

    /** provider id：宿主半边用同一个字符串，改一处等于两边都断。 */
    const PROVIDER_ID = 'DebugWeb';

    /** 环形缓冲条数上限。 */
    const RING_LIMIT = 300;
    /** 单条日志正文上限（字符）。 */
    const TEXT_LIMIT = 2_000;
    /** eval 在页面侧的超时：必须小于宿主侧默认的 10000ms，否则模型只能看到超时。 */
    const EVAL_TIMEOUT_MS = 3_000;
    /** eval 返回值序列化后的上限（字符），超出转成 `{ truncated, text }`。 */
    const MAX_VALUE_CHARS = 20_000;
    /** 一次 eval 回带多少条执行期间的 console 输出。 */
    const SNAPSHOT_LOGS = 40;
    /** `logs` 默认与最大返回条数。 */
    const LOGS_DEFAULT = 100;
    const LOGS_MAX = 300;

    /** window 上的状态键：跨 client-hmr 重载复用，避免重复挂钩子。 */
    const STATE_KEY = '__dshDebugWeb';

    /**
     * 把一个值拍成可读文本；任何异常都退化成 `String(value)`。
     * @param value - 任意值。
     * @returns 文本。
     */
    function toText(value) {
      if (typeof value === 'string') return value;
      if (value === undefined) return 'undefined';
      if (value === null) return 'null';
      if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
      // 跨 realm 的 Error（iframe / worker / 被包装过的拒绝原因）过不了 instanceof，按形状认。
      if (typeof value === 'object' && typeof value.stack === 'string' && typeof value.message === 'string') {
        return value.stack || `${value.name || 'Error'}: ${value.message}`;
      }
      if (typeof Node !== 'undefined' && value instanceof Node) {
        if (value.nodeType === 1 && typeof value.outerHTML === 'string') return value.outerHTML.slice(0, 1_000);
        return String(value.textContent ?? value.nodeName ?? '').slice(0, 1_000);
      }
      if (typeof value === 'function') return `[function ${value.name || 'anonymous'}]`;
      if (typeof value === 'symbol') return String(value);
      if (typeof value === 'bigint') return `${value}n`;
      try {
        const seen = new WeakSet();
        const text = JSON.stringify(value, (_key, item) => {
          if (typeof item === 'bigint') return `${item}n`;
          if (typeof item === 'function') return `[function ${item.name || 'anonymous'}]`;
          if (typeof item === 'symbol') return String(item);
          if (item instanceof Error) return { name: item.name, message: item.message, stack: item.stack };
          if (typeof item === 'object' && item !== null) {
            if (seen.has(item)) return '[circular]';
            seen.add(item);
          }
          return item;
        });
        return text === undefined ? String(value) : text;
      } catch {
        return String(value);
      }
    }

    /**
     * 把 eval 返回值做成无损 JSON。
     * @param value - 任意值。
     * @returns JSON 值，或 `{ truncated, chars, text }`。
     */
    function jsonValue(value) {
      const text = toText(value);
      if (text.length > MAX_VALUE_CHARS) {
        return { truncated: true, chars: text.length, text: text.slice(0, MAX_VALUE_CHARS) };
      }
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }

    /**
     * 建立一次性的捕获状态并挂钩子。
     * @returns 状态对象。
     */
    function createState() {
      const state = {
        /** 本页稳定 id：刷新后重算，模型靠它区分标签页。 */
        pageId: `page-${Math.random().toString(36).slice(2, 10)}`,
        /** 钩子安装时刻。 */
        installedAt: Date.now(),
        /** 单调递增序号，永不回退。 */
        seq: 0,
        /** 环形缓冲。 */
        ring: [],
        /** 正在执行的 eval 的收集器；为 null 表示当前不在 eval 中。 */
        capture: null
      };

      /**
       * 记一条。
       * @param level - console 级别或 `error`。
       * @param text - 已拍平的正文。
       * @param extra - 可选的 `stack` / `src`。
       * @returns 无。
       */
      function record(level, text, extra) {
        const body = typeof text === 'string' ? text : String(text);
        const row = {
          seq: ++state.seq,
          t: Date.now(),
          level,
          text: body.length > TEXT_LIMIT ? `${body.slice(0, TEXT_LIMIT)}…` : body
        };
        if (extra !== undefined && extra !== null) {
          if (typeof extra.stack === 'string' && extra.stack.length > 0) row.stack = extra.stack.slice(0, 4_000);
          if (typeof extra.src === 'string' && extra.src.length > 0) row.src = extra.src.slice(0, 500);
        }
        state.ring.push(row);
        while (state.ring.length > RING_LIMIT) state.ring.shift();
        if (state.capture !== null && state.capture.length < 200) {
          state.capture.push({ level, text: row.text });
        }
      }

      // 1) 包 console：保留原函数，先记录再原样输出。
      for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
        const original = console[level];
        if (typeof original !== 'function') continue;
        const raw = original.bind(console);
        console[level] = (...args) => {
          try {
            record(level, args.map(toText).join(' '));
          } catch {
            /* 记录失败不能影响页面自己的输出 */
          }
          raw(...args);
        };
      }

      // 2) 未捕获异常：捕获阶段，连 <script>/<img> 这类资源加载失败也算。
      window.addEventListener('error', (event) => {
        const target = event.target;
        if (target && target !== window && target.nodeType === 1) {
          record('error', `资源加载失败：<${String(target.nodeName).toLowerCase()}> ${target.src || target.href || target.currentSrc || ''}`);
          return;
        }
        record('error', event.message || 'window error', {
          stack: event.error && event.error.stack,
          src: `${event.filename || '?'}:${event.lineno || 0}:${event.colno || 0}`
        });
      }, true);

      // 3) 未处理的 Promise 拒绝：最容易被漏掉的一类前端错误。
      window.addEventListener('unhandledrejection', (event) => {
        const reason = event.reason;
        record('error', `未处理的 Promise 拒绝：${toText(reason)}`, { stack: reason && reason.stack });
      });

      return state;
    }

    /** 页面级单例：client-hmr 重载本模块时复用同一份缓冲与钩子。 */
    const state = window[STATE_KEY] ?? (window[STATE_KEY] = createState());

    /**
     * 把代码包成可 `await` 的函数：先按表达式试，语法错再按语句体试。
     * @param code - 调用方给的代码。
     * @returns 异步函数。
     */
    function buildRunner(code) {
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
      try {
        return new AsyncFunction(`return (\n${code}\n)`);
      } catch {
        return new AsyncFunction(code);
      }
    }

    /**
     * 在页面里执行一段代码。
     * @param code - 表达式或语句体。
     * @param signal - 宿主取消信号。
     * @returns `{ pageId, ok, ms, kind, value | error, stack, logs }`。
     */
    async function evaluate(code, signal) {
      const started = performance.now();
      const logs = [];
      state.capture = logs;
      let timer;
      try {
        if (signal !== undefined && signal !== null && signal.aborted) throw new Error('查询已被宿主取消');
        const run = buildRunner(code);
        const value = await Promise.race([
          Promise.resolve().then(() => run()),
          new Promise((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`eval 超时：超过 ${EVAL_TIMEOUT_MS}ms 未完成`)), EVAL_TIMEOUT_MS);
          })
        ]);
        return {
          pageId: state.pageId,
          ok: true,
          ms: Math.round(performance.now() - started),
          kind: typeof value,
          value: jsonValue(value),
          logs: logs.slice(-SNAPSHOT_LOGS)
        };
      } catch (error) {
        return {
          pageId: state.pageId,
          ok: false,
          ms: Math.round(performance.now() - started),
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
          stack: error instanceof Error ? String(error.stack || '').slice(0, 4_000) : '',
          logs: logs.slice(-SNAPSHOT_LOGS)
        };
      } finally {
        state.capture = null;
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    /**
     * 校验按页定向。
     * @param args - 查询 input。
     * @returns 无；不匹配时抛错（宿主会把它记成一次失败诊断）。
     */
    function ensureTarget(args) {
      const target = typeof args.pageId === 'string' ? args.pageId : undefined;
      if (target !== undefined && target !== state.pageId) {
        throw new Error(`页面 ${state.pageId} 跳过：本次查询指定的是 ${target}`);
      }
    }

    /**
     * 页面基本信息。
     * @returns JSON。
     */
    function pageInfo() {
      return {
        pageId: state.pageId,
        url: location.href,
        title: document.title,
        visibility: document.visibilityState,
        viewport: `${window.innerWidth}x${window.innerHeight}`,
        readyState: document.readyState,
        userAgent: navigator.userAgent,
        installedAt: state.installedAt,
        captured: state.seq,
        buffered: state.ring.length
      };
    }

    /**
     * 读缓冲。
     * @param args - `{ since?, level?, limit? }`。
     * @returns JSON。
     */
    function readLogs(args) {
      const since = Number.isFinite(args.since) ? args.since : 0;
      const level = typeof args.level === 'string' ? args.level : undefined;
      const requested = Number.isFinite(args.limit) ? Math.floor(args.limit) : LOGS_DEFAULT;
      const limit = Math.min(Math.max(requested, 1), LOGS_MAX);
      let rows = state.ring.filter((row) => row.seq > since);
      if (level !== undefined) rows = rows.filter((row) => row.level === level);
      return {
        pageId: state.pageId,
        url: location.href,
        captured: state.seq,
        buffered: state.ring.length,
        rows: rows.slice(-limit)
      };
    }

    /** 输入 schema：空对象（`additionalProperties: false`，多传字段会被宿主拒绝）。 */
    const EMPTY_INPUT = { type: 'object', properties: {}, additionalProperties: false };

    /** 输出 schema：本 provider 自有的 JSON，交给宿主做无损 JSON 校验即可。 */
    const ANY_OUTPUT = { description: '捕获与控制台相关的普通 JSON 数据。' };

    /** provider 清单：方法名与 `index.js` 的 action 一一对应。 */
    const manifest = {
      id: PROVIDER_ID,
      description: 'Live browser runtime of the Harness page: evaluate JavaScript, read captured console output, report the connected page.',
      methods: [
        {
          name: 'pages',
          description: 'Return this page\u2019s id, url, title, viewport, visibility, and capture counters.',
          inputSchema: EMPTY_INPUT,
          outputSchema: ANY_OUTPUT
        },
        {
          name: 'logs',
          description: 'Return captured console/error rows newer than `since`, optionally filtered by level.',
          inputSchema: {
            type: 'object',
            properties: {
              since: { type: 'number', description: 'Only rows with seq greater than this.' },
              level: { type: 'string', enum: ['log', 'info', 'warn', 'error', 'debug'] },
              limit: { type: 'number', description: 'Maximum rows, newest last (default 100, max 300).' }
            },
            additionalProperties: false
          },
          outputSchema: ANY_OUTPUT
        },
        {
          name: 'eval',
          description: 'Evaluate an async expression (or a statement body with an explicit return) in this page and return its JSON value.',
          inputSchema: {
            type: 'object',
            properties: {
              code: { type: 'string', description: 'Expression or statement body to evaluate.' },
              pageId: { type: 'string', description: 'When set, only the page with this id executes.' }
            },
            required: ['code'],
            additionalProperties: false
          },
          outputSchema: ANY_OUTPUT
        },
        {
          name: 'clear',
          description: 'Drop every captured row and report how many were dropped.',
          inputSchema: {
            type: 'object',
            properties: { pageId: { type: 'string', description: 'When set, only the page with this id clears.' } },
            additionalProperties: false
          },
          outputSchema: ANY_OUTPUT
        }
      ]
    };

    /**
     * 分派一次查询。
     * @param method - 已声明的方法名。
     * @param input - 宿主传来的 JSON input。
     * @param context - `{ signal, sessionId }`。
     * @returns 普通 JSON。
     */
    async function query(method, input, context) {
      const args = input !== undefined && input !== null && typeof input === 'object' ? input : {};
      if (method === 'pages') return pageInfo();
      if (method === 'logs') {
        ensureTarget(args);
        return readLogs(args);
      }
      if (method === 'clear') {
        ensureTarget(args);
        const cleared = state.ring.length;
        state.ring.length = 0;
        return { pageId: state.pageId, cleared };
      }
      if (method === 'eval') {
        ensureTarget(args);
        const code = typeof args.code === 'string' ? args.code : '';
        if (code.trim() === '') throw new Error('eval 需要非空 code');
        return evaluate(code, context && context.signal);
      }
      throw new Error(`unknown DebugWeb method "${String(method)}"`);
    }

    /**
     * 注册 DebugWeb provider。
     * @param ctx - 客户端根上下文（已注入 `cordisInspect`）。
     * @returns 无。
     */
    function apply(ctx) {
      const registry = ctx.get('cordisInspect');
      if (registry === undefined || registry === null) {
        console.error('[dsh-debug-web] cordisInspect 服务不可用：DebugWeb provider 未注册（dsh-cordis-client-runner 是否被禁用？）');
        return;
      }
      ctx.effect(() => registry.register({ manifest, query }), 'dsh-debug-web: DebugWeb inspect provider');
    }

    return { name: NAME, inject, apply };
  }
});
})()
