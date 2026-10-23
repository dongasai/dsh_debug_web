# AGENTS.md

给进入本仓库的 agent。人看的用法在 [README.md](README.md)。

## 这是什么

一个「一个 bundle 两半」的 DSH 插件：`index.js` 注册模型工具 `dsh_debug_web`，`client.js` 在浏览器页面里注册 `DebugWeb` Inspect Provider。两半之间**没有私有协议**，全部走 DSH 已有的 Cordis Host→Client Inspect 通道。

## 硬规则（改代码前先认这几条）

1. **provider id 只有一处来源**：宿主 `index.js` 的 `PROVIDER_ID`、页半边 `client.js` 的 `PROVIDER_ID`、README 的通道契约表，三处必须同为 `DebugWeb`。
2. **宿主半边只 import `node:` 内置模块**（当前一个都不需要）。以 `link:` 装进 profile 后，裸包名 `@deepseek-ai/*` 解析不到，所以**不用 `defineTool`**，直接把普通对象交给 `ctx.tools.register`，参数手写标准 JSON Schema。
3. **input 必须满足页半边的 `inputSchema`**：宿主发包前会 `validateInput`，多一个未声明字段就整条失败（`additionalProperties: false`）。工具参数与 provider 的 input 是两份 schema，改一边必须看另一边。
4. **返回值必须是无损 JSON**：Host `validateOutput` 用 `snapshotJsonValue` + `outputSchema` 硬校验，函数、循环引用、DOM 节点都会被拒。页半边统一走 `toText()` / `jsonValue()` 兜底。
5. **捕获钩子只装一次**：状态挂在 `window.__dshDebugWeb`，client-hmr 重载复用。若改成模块内变量，每重载一次就多包一层 console，日志成倍重复。
6. **缓冲用 `seq` 定位，不用数组下标**：环形缓冲会 `shift()`，下标整体漂移。
7. **`eval` 期间不要用 console 回显结果**：会自我放大；结果只走返回值，执行期间的 console 另外收进 `logs`。

## 与 DSH 内部实现耦合的地方（升级 dsh 时先查这几处）

| 依赖 | 位置 | 变了会怎样 |
| --- | --- | --- |
| `ctx.cordisInspect.query(platform, provider, method, input, agent, signal)` | `@deepseek-ai/dsh-cordis-host-runner/lib/index.js` | 签名一变，工具全部失效 |
| `clientInspectTimeoutMs` 默认 10000 | 同上（`static Config`） | 页面侧 `EVAL_TIMEOUT_MS` 3000 必须更小 |
| `ctx.cordisInspect.register({ manifest, query })` | `@deepseek-ai/dsh-cordis-client-runner/lib/client.js` | 注册形态一变，页面侧失效 |
| `ctx.effect(fn, label)` 做 disposer | Cordis | 不生效就会注册重名 provider 报错 |
| `window.__ModuleLoader__.load({ id, factory })` | 客户端模块系统 | 两半都加载不了 |

## 改动连带项

- 改 `client.js` → 只需用户**刷新页面**；改 `index.js` / `cordis.patch.yml` / `package.json` 的 `dsh.*` → 必须**重启 `dsh web`**。
- 改工具参数：同步改 README「通道契约」表 + 页半边 `inputSchema` + `index.js` 的 `parameters`。
- 改 action 名：同步改 `METHOD_BY_ACTION`、provider `manifest.methods`、README 功能表。
- 改缓冲常量（300 / 2000 / 100 / 300）：README「功能」「已知边界」两处数字要跟着改。

## 验证

```bash
node --check index.js && node --check client.js
```

探针脚本不进仓库（含浏览器桩，31 例）：覆盖 manifest、`eval` 五类路径、捕获与环形上限、`since`/`level`/`limit`、定向、HMR 单例、宿主四个 action 与失败文案。改逻辑后先跑它再重启 Harness。

真机验证必须重启 + 刷新之后做：`action=pages` → `eval` 读 `document.title` → `console.warn` 后 `action=logs level=warn`。

## 不要做

- 不要在页半边 import 裸包名（只有 `react` 等少数被 loader 暴露）。
- 不要为"更实时"另开 WebSocket / HTTP 路由：那要自己解决鉴权与会话绑定，且 Inspect 通道已经够用。
- 不要把 `eval` 做成带审批的假象：通道里没有审批闸门，别在文档里承诺。
