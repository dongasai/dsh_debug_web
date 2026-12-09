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
8. **`client.js` 顶层只允许注释与那一个 IIFE**：宿主 `buildComboScript` 把 profile 里所有 client bundle 的源码**裸拼**成一个 classic script，不按包隔离；顶层 `const`/`let`/`class` 会落进整页共享的全局词法环境，与别的插件同名就让**整条 combo 在解析期**抛 `SyntaxError: Identifier 'X' has already been declared`，一个 bundle 都不注册（页面只说 "N entry did not activate"，完全不提撞名）。要加顶层常量，加进 `;(() => {` 里面。

## 与 DSH 内部实现耦合的地方（升级 dsh 时先查这几处）

| 依赖 | 位置 | 变了会怎样 |
| --- | --- | --- |
| `ctx.cordisInspect.query(platform, provider, method, input, agent, signal)` | `@deepseek-ai/dsh-cordis-host-runner/lib/index.js` | 签名一变，工具全部失效 |
| `clientInspectTimeoutMs` 默认 10000 | 同上（`static Config`） | 页面侧 `EVAL_TIMEOUT_MS` 3000 必须更小 |
| `ctx.cordisInspect.register({ manifest, query })` | `@deepseek-ai/dsh-cordis-client-runner/lib/client.js` | 注册形态一变，页面侧失效 |
| `ctx.effect(fn, label)` 做 disposer | Cordis | 不生效就会注册重名 provider 报错 |
| `window.__ModuleLoader__.load({ id, factory })` | 客户端模块系统 | 两半都加载不了 |
| `buildComboScript` 的**裸拼接**口径（`source += resource.source + ';\n'`，不按包包作用域） | `@deepseek-ai/dsh-client-modules` | 哪天改成按包隔离，`client.js` 的 IIFE 就可以拆；在那之前拆了就会撞名（见硬规则 8） |

## 改动连带项

- 改 `client.js` → 只需用户**刷新页面**；改 `index.js` / `cordis.patch.yml` / `package.json` 的 `dsh.*` → 必须**重启 `dsh web`**。
- 改工具参数：同步改 README「通道契约」表 + 页半边 `inputSchema` + `index.js` 的 `parameters`。
- 改 action 名：同步改 `METHOD_BY_ACTION`、provider `manifest.methods`、README 功能表。
- 改缓冲常量（300 / 2000 / 100 / 300）：README「功能」「已知边界」两处数字要跟着改。

## 验证

```bash
node --check index.js && node --check client.js

# 全局词法泄漏检查（硬规则 8）：在桩 context 里跑一遍，期望打印 leak: undefined
node -e "const vm=require('node:vm'),fs=require('node:fs');const c=vm.createContext({window:{__ModuleLoader__:{load(){}}}});vm.runInContext(fs.readFileSync('client.js','utf8'),c);console.log('leak:',vm.runInContext('typeof PACKAGE_NAME',c))"
```

探针脚本不进仓库（含浏览器桩，31 例）：覆盖 manifest、`eval` 五类路径、捕获与环形上限、`since`/`level`/`limit`、定向、HMR 单例、宿主五个 action 与失败文案。改逻辑后先跑它再重启 Harness。

## 两半的 inject 都只写真实存在的服务

Cordis 的 `inject` 是**硬依赖**：服务名写错或不存在的代价不是降级，而是整个插件 `pending`。web profile 里并没有 `sidebar` 这个服务（右侧栏是 `sidebarRight` / `sidebarRightTabs`，左侧栏是 `slots` 的 `sidebar` 槽位），写上去的后果是 `web boot: … pending (waiting for service: sidebar)`——`DebugWeb` provider 一个都不注册，而宿主工具那边看起来一切正常。要加界面就走 `ctx.slots` / `ctx.sidebarRightTabs`，并把用到的服务名逐个核实过再写进 `inject`。

**`logger` 不是服务**：它是 Cordis `Context` 的内置成员（`Context` 构造时 `this.logger = new LoggerService(self)`）。把它写进宿主半边的 `inject` 不会降级也不会报错，只会让那一行**永久待机**在 `pending (waiting for service: logger)`，`apply()` 一次都跑不到。`log.js` 正是这么踩的——`hostlogs` 一直回「服务不可用」，而工具的另外四个 action 完全正常，看起来像功能没写。宿主半边现在 `inject = []`（一个服务都不依赖：`ctx.provide` 不需要服务，`ctx.logger` 是内置成员）；要加服务先确认它在 `cordis_inspect_query` 的 `Service.listService` 目录里。

另外，插件**必须**同时出现在 profile 的 `dependencies` 与 `dsh.profile.bundles` 里：只装依赖不进 bundles，两半都不会加载，页面表现同样是 "entry did not activate"。

真机验证必须重启 + 刷新之后做：`action=pages` → `eval` 读 `document.title` → `console.warn` 后 `action=logs level=warn`。

## 不要做

- 不要在页半边 import 裸包名（只有 `react` 等少数被 loader 暴露）。
- 不要在 `client.js` 的收口 `})()` **之后**加任何代码：那才是真正的顶层，会重新引入撞名与全局泄漏。
- 不要为"更实时"另开 WebSocket / HTTP 路由：那要自己解决鉴权与会话绑定，且 Inspect 通道已经够用。
- 不要把 `eval` 做成带审批的假象：通道里没有审批闸门，别在文档里承诺。
