/**
 * @module @dongasai/dsh-debug-web/log
 *
 * 宿主半边：采集宿主日志并暴露 `dsh-debug-web:log` 服务，供 `index.js` 的
 * `hostlogs` 动作读取。
 *
 * ## 为什么 `inject` 是空的
 *
 * `logger` **不是服务**，是 Cordis `Context` 上的内置成员（`Context` 构造时
 * `this.logger = new LoggerService(self)`），永远不会出现在服务注册表里。
 * 早先这里写了 `inject = ['logger', 'webServer']`，Cordis 把它当成硬依赖去等一个
 * 不存在的服务，于是这一行永久 `pending (waiting for service: logger)`：
 * `ctx.provide(SERVICE_ID, api)` 一次都没跑到，`hostlogs` 永远回「服务不可用」。
 *
 * HTTP 路由（`GET /debug-web/logs`）已删除：客户端半边不再消费它，而它当时既没有
 * 穿过宿主的准入闸门、也没有鉴权，等于把宿主日志敞开给任何能访问端口的人；
 * AGENTS.md 的「不要为更实时另开 HTTP 路由」也明确禁止。`hostlogs` 走工具返回值
 * 一条路就够。
 */

export const name = 'dsh-debug-web-log';

export const inject = [];

/** 暴露给其他插件的服务名 */
const SERVICE_ID = 'dsh-debug-web:log';

/** 环形缓冲 */
const RING_LIMIT = 2000;

function apply(ctx) {
  const ring = [];
  let sn = 0;
  let dropped = 0;

  function push(row) {
    const entry = {
      sn: ++sn,
      ts: Date.now(),
      source: row.source || row.name || 'unknown',
      level: row.level || 'info',
      text: String(row.text || ''),
      meta: row.meta
    };
    if (row.meta !== undefined && row.meta !== null) {
      try {
        entry.meta = JSON.parse(JSON.stringify(row.meta));
      } catch {
        entry.meta = { _unserializable: true };
      }
    } else {
      delete entry.meta;
    }
    ring.push(entry);
    while (ring.length > RING_LIMIT) {
      ring.shift();
      dropped++;
    }
    return entry.sn;
  }

  const api = {
    log(opts = {}) {
      return push(opts);
    },
    debug(source, text, meta) {
      if (typeof source === 'object' && source !== null) {
        return push({ ...source, level: source.level || 'debug' });
      }
      return push({ source, level: 'debug', text, meta });
    },
    info(source, text, meta) {
      if (typeof source === 'object' && source !== null) {
        return push({ ...source, level: source.level || 'info' });
      }
      return push({ source, level: 'info', text, meta });
    },
    warn(source, text, meta) {
      if (typeof source === 'object' && source !== null) {
        return push({ ...source, level: source.level || 'warn' });
      }
      return push({ source, level: 'warn', text, meta });
    },
    error(source, text, meta) {
      if (typeof source === 'object' && source !== null) {
        return push({ ...source, level: source.level || 'error' });
      }
      return push({ source, level: 'error', text, meta });
    },
    getSince(since = 0, limit = 200) {
      let rows = ring.filter(r => r.sn > since);
      if (typeof limit === 'number' && limit > 0) {
        if (rows.length > limit) rows = rows.slice(rows.length - limit);
      }
      return { rows, next: sn, dropped, skipped: 0 };
    },
    clear() {
      ring.length = 0;
      return true;
    },
    getAll(limit = 200) {
      let rows = ring.slice();
      if (typeof limit === 'number' && limit > 0 && rows.length > limit) {
        rows = rows.slice(rows.length - limit);
      }
      return { rows, next: sn, dropped, skipped: 0 };
    }
  };

  try {
    ctx.provide(SERVICE_ID, api);
  } catch (e) {
    // ignore if already provided
  }

  // 挂一个 logger exporter 把宿主日志灌进环形缓冲。
  //
  // 两个坑，改之前先看：
  // 1. `ctx.logger` 是 Context 的内置成员，不是服务 —— 由它自己的 ctx（根 fiber）
  //    持有 exporter，调用方 fiber 退出时**不会**自动摘掉。所以必须自己用
  //    `ctx.effect` 包住并把返回的 disposer 转调出去，否则每重启/热挂载一次就多
  //    一个 exporter，日志成倍重复。
  // 2. `ctx.logger.exporter()` 返回的是 disposer **函数**，不是带 `.dispose` 的对象。
  if (ctx.logger && typeof ctx.logger.exporter === 'function') {
    ctx.effect(() => {
      const dispose = ctx.logger.exporter({
        levels: { default: 3 },
        export: (message) => {
          try {
            let text = '';
            if (message !== null && typeof message === 'object' && Array.isArray(message.args)) {
              text = message.args
                .map(a => {
                  if (typeof a === 'string') return a;
                  if (a instanceof Error) return a.stack ?? `${a.name}: ${a.message}`;
                  try {
                    return JSON.stringify(a);
                  } catch {
                    return String(a);
                  }
                })
                .join(' ');
            } else {
              text = String(message);
            }
            const levelMap = { 0: 'error', 1: 'warn', 2: 'info', 3: 'debug' };
            push({
              source: message?.name ?? 'host',
              level: levelMap[message?.level] ?? 'info',
              text
            });
          } catch {
            // 单条日志格式化失败不能让 exporter 抛回 logger
          }
        }
      });
      return () => {
        try {
          if (typeof dispose === 'function') dispose();
        } catch {
          // 已经摘掉的 exporter 不必再报错
        }
      };
    }, 'dsh-debug-web-log: logger exporter');
  }

  ctx.on('dispose', () => {
    ring.length = 0;
  });
}

export { apply };
