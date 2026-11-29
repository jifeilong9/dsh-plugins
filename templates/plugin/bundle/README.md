# __TITLE__

__DESC__

这份 README 是插件自己的说明（会显示在 DSH 的插件页）。写清楚：做什么、怎么开、怎么验证、有什么限制。

## 做什么

- 宿主半（`index.js`）：`GET /__SLUG__/status.json` 返回 `{ at, message }`；注册模型可用工具 `__TOOL__`。
- 客户端半（`client.js`）：在输入框下方的 dock 里显示一个胶囊，每 30 秒轮询上面的路由。

## 配置

插件 config 就是 `apply(ctx, config)` 的第二个参数，写在 profile 的 `cordis.patch.yml`（或 profile 的 patch 文件）里对应条目的 `config:` 下：

```yaml
- insert:
    - id: __SLUG__
      name: '__PKG__'
      config:
        message: '自定义文案'
```

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后不注册任何东西 |
| `message` | `hello from __SLUG__` | 胶囊与工具里显示的文字 |

## 验证

```bash
node test/smoke.test.mjs          # 纯函数 + 注册面
curl -s "http://127.0.0.1:3180/__SLUG__/status.json" | head   # 需要登录 cookie
```

## 限制

- 页面半只在页面启动时加载：改 `client.js` 后必须刷新页面；改 `index.js` 只需重载插件。
- 路由必须做 `connection.admit()` 鉴权，否则同网段任何人都能读。
