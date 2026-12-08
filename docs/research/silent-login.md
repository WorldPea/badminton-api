# 乐动力小程序静默登录逆向：x-centre-token 怎么续

- 研究日期：2026-12-08
- 主机：lwd-mbp-16（macOS 27.2.1）
- 微信：4.1.15；乐动力小程序 appid `wx447e7b2dfdcedc89`，包版本 399
- 结论一句话：**x-centre-token 没有可调用的 refresh 接口，唯一续期方式就是重新走 `wx.login` 拿 code、再调 `mtop.sports.centre.c.user.silent.login`；但“每天 06:45 人工抓一次”并不必要——现有 token 的实际寿命远长于 1 小时 34 分，而且可以用微信明文 URL Scheme 无人值守拉起小程序并抓包自动导入。**

> 脱敏说明：本文所有 token、手机号、openId 只保留前 6 位加 `…`；Proxyman HAR、反编译产物和临时脚本都在 `/tmp/ladongli/`，没有放进仓库。
>
> **先做哪一步**：先把现有 `token-watch` 挂 7 天（`--max-hours 168`）。如果 token 能活过 7 天，说明探活能续命或 TTL 很长，把探活做成常驻即可；如果中途死了，再按第 5 节实现 URL Scheme 自动抓包（注意锁屏限制）。

## 0. 结论速览

1. **登录链路**：`wx.login()` 得到一次性 code → `mtop.sports.centre.c.user.silent.login` v1.0，`data={"jsCode":code,"chn":...}` → 返回 `data.token / data.visitor / data.mobile` → `data.token` 写进小程序本地 `slientLogin` 缓存（键名就是这个拼写）并放进全局 `globalData.token` → 之后所有 MTOP 请求把它放进请求头 `x-centre-token`。
2. **没有 refresh 接口**：v399 的 API 常量表里没有任何 refresh/renew token 类接口；`user.match.system.login` 只能拿赛事 SSO token（`alty_sso_token`），不能换 `x-centre-token`；`silent.login` 用空 code 或伪造 code 会被服务端直接拒绝（`code2Session_41008_missing code` / `40029_invalid code`）。
3. **1 小时 34 分不是 TTL**：那只是 12:18 导入后到 13:57 的观测窗口。13:57 恰好是小程序 398→399 更新、页面跳登录、15 秒后静默重登的同一分钟。新 token 首次出现在 14:22，到 18:28 已 ≥4 小时 06 分（如果它确实是 README 记录的 13:57:42 静默登录产物，则 ≥4 小时 31 分）；中间有 1 小时 28 分完全空闲，仍然有效（17:33 之后每 5 分钟有一次探活，所以“滑动续期”尚未排除）。1.5 小时、2 小时、4 小时**硬**过期可以排除。
4. **`alty_sso_token` 与订场无关**：它是 `user.match.system.login` 单独签发的赛事 SSO token，22 字符，末 10 位是 Unix 签发时间（不是过期时间），小程序自己按“签发 + 1h50m”缓存。实测把它置空或换成垃圾值，`stadium.detail / user.my.info / reserve.matrix.price / trade.order.condition.check` 全部成功；不要为它做任何续期。
5. **无人值守可行（前提是 Mac 已解锁），而且比 GUI 点按简单得多**：微信支持明文 URL Scheme。本次实测（微信已运行、小程序包已缓存）一条命令就能把乐动力小程序拉起来，启动后 1 秒内产生 27 条 h5api 请求：
   ```bash
   open 'weixin://dl/business/?appid=wx447e7b2dfdcedc89&path=pages/Index/Index/index'
   ```
   配合 Proxyman 系统代理（当前已经是 `127.0.0.1:9090`）和现有 `credentialsFromHar`，可以做到“没有任何人工操作”的抓包导入。
6. **推荐落法**：06:30 先探活；有效就什么都不做；失效且 Mac 已解锁才执行“切/确认 Proxyman → URL Scheme 拉起小程序 → 等 HAR 里出现带 `x-centre-token` 的新请求 → 导入 → 还原代理”；锁屏就只通知人。不要每天无条件重抓，更不要在 token 还有效时主动触发重登（新登录很可能顶掉旧 token）。

## 1. 证据与方法

### 1.1 反编译小程序包

微信缓存路径（当前用户 `e481629b…`）：

```
~/Library/Containers/com.tencent.xinWeChat/Data/Documents/app_data/radium/users/<微信账号目录哈希>/applet/packages/wx447e7b2dfdcedc89/399/__APP__.wxapkg
.../_pages_Core_.wxapkg
.../_pages_Site_.wxapkg
.../_pages_Orders_.wxapkg
.../_pages_Mine_SubPackage_.wxapkg
```

399 的 `__APP__.wxapkg` mtime 是 2026-12-08 13:57；旧的 398 目录里 `__APP__.wxapkg` 是 2026-12-07 11:47。这个更新时间后面会用到。

这些包不是明文 wxapkg，而是 PC 微信的 `V1MMWX` 加密格式：

- 文件头 6 字节 `V1MMWX`；
- 后 1024 字节 AES-256-CBC，key = `PBKDF2(appid, "saltiest", 1000, 32, sha1)`，IV = `"the iv: 16 bytes"`；
- 剩余内容逐字节 XOR，key = appid 倒数第 2 个字符（`wx447e7b2dfdcedc89` → `'8'`，0x38）；
- 解密后是标准 wxapkg：`0xBE` + 4 字节 info + 4 字节 index 长度 + 4 字节 body 长度 + `0xED` + 4 字节文件数 + 文件表。

解密、解包脚本在 `/tmp/ladongli/decrypt.mjs`、`/tmp/ladongli/unpack.mjs`，解包结果在 `/tmp/ladongli/unpacked/`。关键代码都在主包 `__APP__/app-service.js` 里，按 webpack 模块号可定位：

| 模块 | 作用 |
|---|---|
| 57705 | 登录/鉴权主流程（`wx.login`、`silent.login`、`ensureLogin`、`match SSO`） |
| 66796 | MTOP 请求包装层（`Em`、`x-centre-token` 请求头、错误重试） |
| 46040 | 全部 MTOP API 常量 |
| 81093 | 本地存储键名（`slientLogin` 等） |
| 80530 | 错误码常量（SESSION_EXPIRED 列表） |
| 77234 | 运行环境判断（`isLedongli/isWeixin/...`） |

### 1.2 抓包

Proxyman 当前就是系统代理（HTTP/HTTPS 都是 `127.0.0.1:9090`），SSL 解密已包含 `h5api.m.taobao.com`。导出命令：

```bash
proxyman-cli export-log -m domains -d h5api.m.taobao.com -f har -o /tmp/ladongli/xxx.har
```

本次分析的 HAR（`/tmp/ladongli/proxyman-all.har`）覆盖 2026-12-08 11:43:48–17:24:46（本地时间），575 条 h5api 请求。另外在 17:36:50 用 URL Scheme 主动拉起一次小程序，单独导出 `/tmp/ladongli/launch.har`。

### 1.3 对服务端的实测

用仓库自己的 `MtopClient` 打了以下只读请求（没有下单、没有支付、没有退出登录）：

| 测试 | 结果 |
|---|---|
| 当前 token 打 `front.get.stadium.detail` | `SUCCESS`（17:31 首次出现后 3h09m；18:28 首次出现后 4h06m，仍 SUCCESS） |
| 把 `x-centre-token` 改成同长度垃圾 | `FAIL_BIZ_SESSION_EXPIRED::token已过期，请重新登录` |
| 把 `x-centre-token` 置空 | `FAIL_BIZ_NO_LOGIN::请先登录` |
| `alty_sso_token` 置空 | `stadium.detail / user.my.info / reserve.matrix.price` 全部 `SUCCESS` |
| `alty_sso_token` 换成 22 个 `A` | `stadium.detail / user.my.info / reserve.matrix.price` 全部 `SUCCESS` |
| 下单前置校验 `trade.order.condition.check`，alty 置空/垃圾 | `isPass:true`（没有建单，只调只读前置校验） |
| `user.match.system.login` v1.0，data `{}` | `SUCCESS`，返回新的 `ssoToken` |
| `user.silent.login` v1.0，`jsCode=""` | `FAIL_BIZ_API_REQUEST_ERROR::微信接口请求错误：code2Session_41008_missing code` |
| `user.silent.login` v1.0，伪造 code | `FAIL_BIZ_API_REQUEST_ERROR::微信接口请求错误：code2Session_40029_invalid code` |

最后两条很关键：服务端确实拿 `jsCode` 去调微信 `code2Session`，没有 code 就没有 token，不存在“空 code 也能换”的旁路。

## 2. 登录链路时序

### 2.1 冷启动且本地有有效缓存（本次实测到的正常路径）

17:36:50 用 URL Scheme 拉起小程序，启动后 1 秒内抓到 27 条 h5api 请求，全部带 `x-centre-token: GBr4Ve…`，没有 `silent.login`。这证明“冷启动”默认不是每次都登录，而是先用本地缓存。

```
小程序启动
  └─ globalData 初始化
       token = A("token")  // 从本地 slientLogin 取，且 (now - cacheTime) < 6 天且 mobile 存在
       loginLoading = !m() // m() 读 slientLogin，有缓存就不显示登录 loading
  └─ 业务页面发 MTOP 请求
       MTOP 包装层先调 ensureLogin()
         已有 token 且不是 visitor → 直接返回
       ext_headers:
         x-centre-token = globalData.token
         appid = wx447e7b2dfdcedc89
         ssoToken / alty_sso_token = matchInfo.ssoToken 或本地 ssoToken
  └─ 同时调 user.match.system.login 刷新赛事 SSO
       返回 { appId, brandId, companyId, openId, ssoToken }
       expiredTime = ssoToken 末 10 位（签发 Unix 秒）+ 1h50m，写入 SSO_MATCH_INFO_CACHE
```

本次 17:36 冷启动的实际请求顺序（节选，时间本地）：

| 时间 | API | 结果 |
|---|---|---|
| 17:36:50.643 | `trade.item.queryCodeList` | SUCCESS |
| 17:36:50.788 | `mtop.tmall.kangaroo...AldLampService` | `FAIL_SYS_TOKEN_ILLEGAL`（`c` 令牌，自动换新后重试） |
| 17:36:50.792 | `front.get.availableCityInfo` | SUCCESS |
| 17:36:50.842 | `user.match.system.login` | SUCCESS（刷新 ssoToken） |
| 17:36:50.894 | `accs.get.token` | SUCCESS |
| 17:36:50.910 | `user.match.system.login` | SUCCESS |
| 17:36:51.484 | `mtop.alisports.stadiums.miniapp.currency.listByIndex` | `FAIL_SYS_TOKEN_ILLEGAL` → 自动重试 SUCCESS |
| 17:36:54.651 | `front.get.location` | SUCCESS |

说明：`c`（`_m_h5_tk`）的续期仍然是现有 `src/mtop.ts` 处理的那套，跟 `x-centre-token` 无关；抓包里能看到 `FAIL_SYS_TOKEN_ILLEGAL` 后同一接口立刻成功。

### 2.2 本地缓存失效 / 服务端说 SESSION_EXPIRED（代码路径）

这是 `x-centre-token` 真正“续命”的唯一路径，来自模块 57705 的 `H()`（导出名 `Be`）：

```
业务请求返回 FAIL_BIZ_SESSION_EXPIRED / FAIL_BIZ_NO_LOGIN / FAIL_SYS_SESSION_EXPIRED
  └─ MTOP 包装层（66796）:
       removeStorageSync("slientLogin")
       dispatch globalData/reset
       dispatch saveLoginLoading(true)
       m.by(m.Be())        // 触发后台登录，不阻塞当前错误返回
       └─ 登录完成后重试原请求（每个 API 最多重试 2 次）

Be()/H():
  code = await wx.login()                    // P() 里就是 u().login()
  if 失败 → 走 B()（支付宝/钉钉/乐动力 App 的 SPT 授权；微信环境不走）
  mtop Em({
    api: "mtop.sports.centre.c.user.silent.login",
    v: "1.0",
    data: { jsCode: code, chn: ... }         // chn 是埋点渠道，通常为空
  }, false)                                  // 第二个参数 false 只是 loading 开关
  └─ 成功:
       setStorage("slientLogin", {
         token:   r.data.token,
         visitor: r.data.visitor,
         mobile:  r.data.mobile,
         cacheTime: Date.now()
       })
       dispatch globalData/saveToken(token, visitor, mobile)
```

关键源码片段（`/tmp/ladongli/unpacked/__APP__/app-service.js`，模块 57705）：

```js
// wx.login 拿 code
case 0: return n.p = 0, n.n = 1, u().login();
case 1: t = n.v, e(t.code), n.n = 3;

// 用 code 换 gym token
case 5: return (0, s.Em)({
  api: A.B.GYMONE_LOGIN,          // "mtop.sports.centre.c.user.silent.login"
  v: "1.0",
  data: { jsCode: t, chn: (0, p.Vs)() }
}, !1);

// 落本地 + 全局
u().setStorage({ key: I.Zg.SILENT_LOGIN, data: {
  token: r.data.token, visitor: r.data.visitor, mobile: r.data.mobile,
  cacheTime: d()().valueOf()
}});
i({ type: "globalData/saveToken", token: r.data.token, visitor: r.data.visitor, mobile: r.data.mobile });
```

`SILENT_LOGIN` 的实际键名是 **`"slientLogin"`**（源码里就是拼错的，不是笔误）：

```js
n.SILENT_LOGIN = "slientLogin";
```

缓存读取逻辑（模块 748xxx 附近）：

```js
function m() {
  var n = getStorageSync("slientLogin");
  return n && !r && (console.warn(n, "getCacheLoginData!"), r = n),
         !p.Ay.isLedongli && n && Object.keys(n).length > 0;
}
function A(n) {
  return !(!(function () {
    var now = Date.now(), e = m(), t = getStorageSync("slientLogin");
    if (e) { var cacheTime = t.cacheTime, mobile = t.mobile; return (now - cacheTime) / 864e5 < 6 && mobile; }
    return false;
  })() || p.Ay.isLedongli || p.Ay.isDingTalk) && getStorageSync("slientLogin")[n];
}
```

也就是说：**本地缓存 6 天，且要求 `mobile` 非空**；6 天内冷启动都不会重新 `wx.login`。

### 2.3 请求头与 API 细节

MTOP 包装层（模块 66796）构造请求头：

```js
{
  SV: "2.0",
  dataType: void 0,
  ext_headers: {
    "x-centre-token": globalData.token || "",
    appid: wx.getAccountInfoSync().miniProgram.appId || "wx447e7b2dfdcedc89",
    ssoToken: globalData.ssoToken || getStorageSync("ssoToken"),
    alty_sso_token: globalData.ssoToken || globalData.matchInfo?.ssoToken || getStorageSync("ssoToken")
  }
}
```

`silent.login` 的完整请求形状（实测端点可通，错误码来自真实响应）：

- 方法：GET（`Em` 默认类型；POST 是否接受未测，没必要）
- URL：`https://h5api.m.taobao.com/h5/mtop.sports.centre.c.user.silent.login/1.0/2.0/?...`
- query：`jsv=2.4.12&appKey=12574478&t=<ms>&sign=<md5>&c=<c>&dataType=json&api=...&v=1.0&type=originaljson&data=<urlencoded JSON>`
- `sign = md5(tokenFromC(c) + "&" + t + "&12574478&" + data)`
- `data`：`{"jsCode":"<wx.login 的 code>","chn":""}`（`chn` 可空；JSON.stringify 会丢掉 undefined）
- 请求头：`x-centre-token` 为空或旧值、`appid: wx447e7b2dfdcedc89`、`ssoToken`/`alty_sso_token` 为空或缓存值、`xweb_xhr: 1`、`x-tap: wx`、小程序 UA、`Referer: https://servicewechat.com/wx447e7b2dfdcedc89/399/page-frame.html`
- 返回：`data.token`（44 字符 base64）、`data.visitor`、`data.mobile`；代码只依赖这三个字段。

`x-centre-token` 解码是 32 字节不透明二进制（本次样本 `GBr4Ve…`），**没有可读的时间戳或过期字段**；`alty_sso_token` 则相反，末 10 位就是 Unix 签发秒（见下）。

### 2.4 alty_sso_token 是什么

- 由 `mtop.sports.centre.c.user.match.system.login` v1.0（data `{}`）签发，返回：
  `{ appId, brandId:16, companyId:..., openId:"o2b2s4…", ssoToken:"aSMlhp…1796713902" }`
- 22 字符，前 12 位随机串 + 后 10 位 Unix 秒。观测到的三个值：

  | ssoToken | 末 10 位 | 签发时间 |
  |---|---|---|
  | `zhebsu…1796698970` | 1796698970 | 11:02:50 |
  | `dv7r1L…1796706212` | 1796706212 | 13:03:32 |
  | `aSMlhp…1796713902` | 1796713902 | 15:11:42 |

- 小程序把它缓存到 `SSO_MATCH_INFO_CACHE`，`expiredTime = 签发时间 + 1h50m`；到期或 `forceUpdateSSOToken` 时再调一次 `match.system.login`。
- 请求头里同时有 `ssoToken` 和 `alty_sso_token`，值通常相同（本次抓包里 `ssoToken` 为空、`alty_sso_token` 有值，说明前者读的是 `globalData.ssoToken`，后者读的是 `matchInfo.ssoToken`）。
- **对读取类和下单前置校验都不重要**：`stadium.detail / my.info / matrix.price / trade.order.condition.check` 在 alty 置空或垃圾值时都成功。`createOrder` 本身没有测（任务要求不建单），但它和前置校验走同一层 MTOP 鉴权，风险很低。它更像赛事/支付宝 H5 侧用的 SSO；不要把它当成 `x-centre-token` 的续期材料。

## 3. 问题 2：有没有不依赖 wx.login 的续期路径

结论：**没有找到任何可用的 refresh 路径**。证据分三层。

### 3.1 接口清单里没有 refresh

模块 46040 的 200 多个 API 常量里，和登录/令牌相关的只有：

- `mtop.sports.centre.c.user.wxLogin`（常量存在，但 v399 的微信代码路径没有调用）
- `mtop.sports.centre.c.user.silent.login`（静默登录，必须 jsCode）
- `mtop.sports.centre.c.user.auth.login`（手机号授权登录，需要 `getPhoneNumber` 的 code，不是静默）
- `mtop.sports.centre.c.user.match.system.login`（只签发赛事 ssoToken）
- `mtop.sports.centre.c.user.logout`（退出登录，会作废 token）
- `mtop.sports.centre.c.wx.applet.code2session`（服务端 code2session 的封装，客户端没有拿它换 gym token 的路径）
- `mtop.sports.centre.c.accs.get.token`（长连接 accs 的 token，不是登录态）

没有 `refreshToken`、`renewToken`、`refreshSession` 之类的接口。

### 3.2 旧 token 不能换新 token

- 用当前有效 token 调 `match.system.login` 只返回 `ssoToken`，响应里没有 `x-centre-token`。
- 用过期/垃圾 token 调任何业务接口，服务端只会返回 `FAIL_BIZ_SESSION_EXPIRED`，不会在响应体或 `Set-Cookie` 里给新的 `x-centre-token`。
- `silent.login` 的入参只有 `jsCode` 和 `chn`，没有“旧 token”字段；空 code/伪造 code 的实测错误证明它只认微信 code2Session。

### 3.3 滑动过期：证据不支持“短 TTL 滑动”

- 12:18 导入的 token（`OTlLKP…`）在 13:52 仍 OK，13:57 变 `FAIL_BIZ_SESSION_EXPIRED`。这 1h39m 只是**导入后**的观测窗口，不是 token 的签发时间。
- 13:57 同一分钟：小程序 398→399 包更新（399 `__APP__.wxapkg` mtime 13:57）、页面栈跳登录页（13:57:27）、15 秒后静默登录回首页（13:57:42）。这不是一次普通的自然过期，更像“版本更新/重登把旧会话顶掉”。
- 新 token（`GBr4Ve…`）首次出现在 14:22:27，到 18:28 一直有效，按首次出现算 ≥4h06m；如果它确实是 README 记录的 13:57:42 静默登录产物，则 ≥4h31m。中间 15:56:54→17:24:46 有 1h28m 没有请求（按 HAR 里 token 的最后/下一次出现算），仍然有效；17:36 又用 URL Scheme 拉起小程序，18:04 再拉起也继续成功，5 分钟探活一直 OK 到 18:23；18:28 手工再验一次仍 OK。
- 如果 TTL 是 2 小时硬过期，`GBr4Ve…` 在 16:22 前就该死了；如果是 4 小时硬过期，最晚 18:22 也该死了。但 17:24/17:31/17:36/18:04/18:23/18:28 都成功，所以 2h 和 4h 硬过期都排除。1h28m 的空闲还不足以排除短 TTL 滑动；token1 在 5 分钟一次的探活下仍然死了，要么探活请求本身不续期，要么它是被 13:57 的重登顶掉的。单凭现有观测既不能证明滑动，也不能彻底排除滑动。
- 目前只能说：**不是 1.5h、2h、4h 硬过期；至少 4h06m（保守，按首次出现算），且至少 1h28m 空闲不失效。** 上限还没测出来，需要 7 天观察（见第 6 节）。

> 注意：`front.get.stadium.detail` 探活能验证 token 是否有效，但不能证明它会不会续期。要测“滑动”，必须固定间隔打**同一个** token 并记录它第一次失败的时间；`src/tokenWatch.ts` 已经在做这件事，只是之前的观测窗口太短。

## 4. 问题 3：macOS 上无人值守拿 code / 新 token 的方案

先给结论：**不需要模拟 wx.login，也不需要 GUI 点按；用微信明文 URL Scheme 拉起小程序 + Proxyman 抓包就够了。** 这是本次实测最大的收获。

### 4.1 方案 a：URL Scheme 拉起 + 自动抓包（推荐，已实测）

微信官方支持“明文 URL Scheme”（[获取 URL Scheme](https://developers.weixin.qq.com/miniprogram/dev/framework/open-ability/url-scheme.html)）：

```bash
open 'weixin://dl/business/?appid=wx447e7b2dfdcedc89&path=pages/Index/Index/index'
```

- 文档要求：appid + path 必填，path 必须是已发布页面；小程序需要在 MP 平台声明“明文 Scheme 拉起此小程序”。
- 实测：2026-12-08 17:36:50 在本机执行上述命令，微信主窗口被拉起，出现“乐动力体育中心”窗口；本次（微信已运行、包已缓存）启动后 1 秒内 Proxyman 抓到 27 条 h5api 请求，全部带当前 `x-centre-token`。说明乐动力已经声明了明文 Scheme，且 `pages/Index/Index/index` 是有效路径。
- 小程序已经开着也没关系：18:04 在它已经打开的情况下再执行同一条 `open`，仍然在 0.5 秒内触发 29 条 h5api 请求，全部带 token；`open` 相当于把它带回前台并触发一轮 onShow 请求。
- 当时系统代理已经是 `127.0.0.1:9090`（Proxyman），所以不需要切代理；如果平时是 Clash 7890，现有 `switchToProxyman()` / `restoreProxyState()` 可以切过去再还原。
- 抓包导入：`credentialsFromHar()` 会从最新一条 h5api 请求取 `x-centre-token`、`alty_sso_token`、`c`。本次对 `launch.har` 实测导入，取到的还是同一个 `GBr4Ve…`，说明“token 还有效时拉起”不会平白换 token，只会刷新 `c` 和 sso。
- 如果 token 已经失效：按 2.2 的代码路径，小程序第一个请求收到 `FAIL_BIZ_SESSION_EXPIRED` → 清 `slientLogin` → `wx.login` → `silent.login` → 用新 token 重试。抓包里会出现 `silent.login`（无 token 头）和随后带新 token 的请求；导入时取“最新一条带非空 x-centre-token 的请求”即可。
- 这条路径**没有 GUI 点按**，不依赖微信窗口的 accessibility 树，稳定性远高于方案 b/c；封号风险和正常打开小程序一样，属于最低一档。

代价/前提：

- Mac 要在 06:30 醒着**且已解锁**。实测 18:27 锁屏后执行 `open`（即使先 `caffeinate -u -t 3` 唤醒显示器），6 秒内 0 条 h5api 请求；Node 侧的 5 分钟探活仍然正常。URL Scheme 拉起依赖已解锁的图形会话，`caffeinate` 只能唤醒显示器，不能解锁。
- 微信要开着且保持登录；退出微信就抓不到。
- Proxyman 要开着，且对 `h5api.m.taobao.com` 开 SSL 解密（当前配置已包含）。
- `open` 会把微信带到前台，约 1–2 秒；如果不想打扰，可以抓完后用 AppleScript 把微信隐藏，但这不是必须的。
- 不要用 `open -g`：实测后台模式只创建了一个 48×116 的占位窗口，20 秒内没有请求、没有日志；必须让 `open` 正常激活微信，小程序才会真正启动并发请求。
- URL Scheme 是微信公开能力，但小程序方可以关掉；哪天关掉就要退回 GUI 方案或手工。

### 4.2 方案 b：定时 GUI 点按微信/小程序

- 现状：`orca computer list-windows --app 微信` 只暴露一个主窗口，`get-app-state` 的 accessibility 树里只有关闭/全屏/最小化三个按钮，没有聊天列表、搜索框或小程序入口；小程序窗口也只有窗口本身，没有可点元素。
- 也就是说，GUI 自动化只能靠截图 + 坐标/OCR，不能靠 accessibility 元素。微信一升级布局就坏，维护成本高。
- 相比方案 a，它没有任何优势；只有在 URL Scheme 被关掉时才需要考虑。
- 结论：不作为首选；如果真要做，建议用 `orca computer` 的截图+坐标，并加“找不到就通知人”的兜底。

### 4.3 方案 c：常开小程序 + 定时切页面

- 小程序空闲时不会自己轮询 h5api，常开并不能保证 token 失效时自动重登；还是需要有人/脚本触发一次页面切换。
- 既然 URL Scheme 能直接拉起并触发一整轮请求，没必要常开。

### 4.4 方案 d：自己复刻 wx.login / hook 微信运行时

- `wx.login` 的 code 是微信客户端向微信服务端申请的，和 appid 绑定、一次性、约 5 分钟有效；服务端 `silent.login` 还会拿它去调 `code2Session`，appid 不对会直接 `40029 invalid code`。
- 要无人值守地拿 code，只能反向微信客户端（hook `WeChatAppEx` / 调它的内部服务 / 伪造 code2Session 请求），成本高、随微信版本失效、且明显比正常用小程序更容易触发风控。
- 结论：**不可行/不建议**。这次反编译已经看到 `silent.login` 只认 code，复刻客户端登录协议没有收益。

### 4.5 方案 e：微信开发者工具 / miniprogram-ci

- `miniprogram-ci` / 自动化需要该小程序的开发者权限和上传密钥；我们不是开发者，拿不到。
- 即使能启动一个同 appid 的调试实例，`wx.login` 的 code 也属于调试账号/环境，服务端 `code2Session` 拿到的是另一个 openid，不会是这个账号的 gym token。
- 结论：不可行。

### 4.6 方案 f：Android 模拟器 + 微信自动化

- 可行但重：要维护模拟器、微信登录、坐标脚本、代理证书；风险比 macOS 方案高（新设备登录、异地 IP）。
- 只有在 macOS 方案完全不可用时才考虑。

### 4.7 方案 g：支付宝小程序 / 乐动力原生 App

- 支付宝小程序有 `sptAuth.doAuth/renewSSOToken` 之类的能力，但那是支付宝容器里的授权，和微信 `silent.login` 不是同一条链路；而且仍需要支付宝登录态。
- 原生 App 大概率要手机号/验证码或阿里 SSO，不能做到完全无人值守。
- 结论：不作为本次方案。

### 4.8 方案对比

| 方案 | 可行性 | 稳定性 | 封号风险 | 实现成本 |
|---|---|---|---|---|
| a. URL Scheme + Proxyman 抓包 | 已实测可行 | 高（官方能力，无 GUI 依赖） | 低（等同正常打开小程序） | 低（约 80–150 行 + launchd） |
| b. GUI 点按 | 理论可行 | 低（无 accessibility，靠坐标） | 低 | 中高 |
| c. 常开小程序 | 不能保证触发 | 低 | 低 | 低但没用 |
| d. 复刻 wx.login | 不可行/极难 | — | 高 | 极高 |
| e. 开发者工具 | 不可行 | — | — | — |
| f. Android 模拟器 | 可行 | 中 | 中 | 高 |

## 5. 问题 4：推荐方案与实现要点

### 5.1 先纠正一个前提

不要再用“1 小时 34 分”做设计假设。当前证据是：

- 旧 token（`OTlLKP…`）在 12:18 导入前就已经在用（11:47 的 HAR 里已经出现），所以 13:57 死亡时它的真实年龄 ≥2h10m；如果它是当天 06:45 抓的那一个，年龄就是 7h+。
- 新 token（`GBr4Ve…`）已经 ≥4h06m（保守，按首次出现算；期间有 5 分钟探活，滑动续期未排除），且中间有 1h28m 空闲。
- 小程序自己把 `slientLogin` 缓存 6 天，这个设计只有在服务端会话能活较久时才有意义。

因此，**“每天 06:45 抓一次”不是刚需**；真正需要的是“token 失效时能自动补一张”。按需补，而不是每天盲抓。

### 5.2 先做一个更便宜的实验：7 天常驻探活

在写自动抓包之前，建议先用现有 `src/tokenWatch.ts` 做一次 7 天实验：

```bash
node src/tokenWatch.ts --interval 300 --max-hours 168
```

- 如果 7 天都不失效：说明“有请求就续命”（滑动过期）或 TTL 至少 7 天，直接把探活做成 launchd 常驻即可，连 URL Scheme 都不用。
- 如果中途失效：记录第一次 `FAIL_BIZ_SESSION_EXPIRED` 的时间，得到真实 TTL，再决定自动抓包的频率（每天/每周/临近过期才跑）。
- 成本：一条命令 + 一个 launchd plist，比自动抓包小一个数量级；值得先跑一周再决定要不要写自动抓包。

注意：这会每 5 分钟打一次 `stadium.detail`，频率很低；如果看到 `FAIL_BIZ_LOGIN_FREQUENT` 之类风控错误，立即停。跑的时候用 `caffeinate -s` 防止 Mac 睡眠（锁屏不影响 Node 探活，已实测；睡眠会让计时暂停）。

锁屏约束会直接影响频率选择：如果实测 TTL 只有几小时，而 06:30 Mac 通常锁屏，URL Scheme 自动抓包在 06:30 根本跑不起来；这时要么让机器在 06:30 保持解锁（安全代价），要么把刷新放在人在机器前时（短 TTL 可能撑不到 07:00），要么换一台常开的机器/VM。反过来，如果 7 天实验证明 TTL 有几天，就完全不需要 06:30 自动抓包，每周在人在机器前时补一次即可。

### 5.3 推荐流程

```
06:30（或 06:40）定时任务
  ├─ doctor / stadiumDetail 探活
  │    ├─ OK  → 什么都不做（可选：记录 token 年龄）
  │    └─ FAIL
  │         ├─ 确认 Mac 已解锁；锁屏则直接通知人（或等 06:50 再试）
  │         ├─ 确认/切换系统代理到 Proxyman（已经在 9090 就跳过）
  │         ├─ open 'weixin://dl/business/?appid=wx447e7b2dfdcedc89&path=pages/Index/Index/index'
  │         ├─ 等 HAR：最多 90s，找 startedDateTime > 开始时间 且 x-centre-token 非空的最新请求
  │         ├─ credentialsFromHar → 校验 stadiumDetail → saveCredentials
  │         ├─ 还原系统代理（finally，Ctrl-C 也要还原）
  │         └─ 失败 → macOS 通知 + 保留旧 credentials（不要写坏）
  └─ 06:50 再探一次；仍失败就通知人来处理
```

为什么“只在失效时拉起”：

- token 还有效时拉起小程序不会产生新 token，只会重复导入同一个；没有收益。
- 更关键的是，**新登录很可能顶掉旧 token**（13:57 的观测强烈指向这一点）。在 token 还有效时主动触发重登，反而会让正在跑的任务/脚本瞬间失效。
- 如果 06:30 探活 OK，但 06:55 被别的原因顶掉，06:50/06:55 的二次探活可以兜底。

### 5.4 需要改的文件与工作量

只列研究结论，不在本次改动：

1. `src/token.ts`（约 20 行）
   - `credentialsFromHar` 不要简单取 `hits[hits.length - 1]`；改成从后往前找第一条 `x-centre-token` 非空的 entry，避免最新一条正好是 `silent.login`（它没有 token 头）。
     - 实测：把一条 `silent.login`（无 `x-centre-token`）追加到 HAR 最后，现有函数会抛 `该请求里没有 x-centre-token，换一条再试`。
   - 增加一个 `harEntriesSince(file, iso)` 之类的小工具，给自动抓包轮询用。
2. `src/proxy.ts`（约 10 行）
   - `switchToProxyman` 现在是“端口没变就报错”。当前机器系统代理本来就是 9090，会直接失败；应改成：如果已经是 `127.0.0.1:9090`，直接返回 `{previous, port:9090}`，并在还原时保持原样。
   - 实测踩坑：系统代理本来就是 9090 时，`switchToProxyman()` 会判定“端口没变”而抛错，并执行 `restoreProxyState(previous)`；本次调用后代理被关掉，已手工恢复成 9090。实现时必须先判断 `previous.web.enabled && previous.web.port === 9090`，直接跳过，不调用 `proxyman-cli proxy on`，也不要走失败还原。
3. `src/cli.ts`（约 60–100 行）
   - `token` 新增 `--auto`：切/确认代理 → `open` URL Scheme → 轮询 HAR → 导入 → 校验 → 还原。
   - 复用现有 `captureWithProxy` 的 `finally` 还原和 `SIGINT` 处理；把“等用户切页面”换成“自动拉起小程序”。
   - 支持 `--timeout 90`、`--path pages/Index/Index/index`（默认首页）。
4. 新文件 `src/applet.ts`（约 30–50 行）
   - 封装 `open` URL Scheme、可选的 `caffeinate -u -t 60`、可选的抓完后隐藏微信。
   - 不建议在这里引入 AppleScript GUI 点按；URL Scheme 够了。
5. `scripts/com.badminton.token-refresh.plist`（约 30 行）
   - launchd 定时 06:30；`StartCalendarInterval`；日志写 `/tmp/badminton-token-refresh.log`。
   - 如果要防止 Mac 睡眠，配合 `pmset repeat wakeorpoweron` 或 `caffeinate`；但这台机器要跑 07:00 抢场，通常已经有唤醒策略。
6. `README.md`（后续单独改，不在本次范围）
   - 把“每次抢场前重新抓一次”改成“06:30 探活，失效自动补；token 寿命至少 3h+，待 7 天观察”。

总计：**1–2 天**（含一次真实的失效重登演练；如果只做“能跑”的版本，半天到一天）。

### 5.5 定时任务的注意点

- **幂等**：代理已经是 Proxyman 时不能报错；抓完不要把原本就是 9090 的代理关掉。
- **原子性**：新 token 校验通过后再写 `data/credentials.json`；失败保留旧文件。`saveCredentials` 已经是 0600。
- **并发**：抓包/导入期间不要同时跑 `book` 或 `token-watch`，避免旧 token 被顶掉后任务失败。用文件锁或简单 `flock`。
- **通知**：失败时用现有 `notify()` 弹 macOS 通知；06:50 二次失败要明确告诉人“需要手动打开小程序抓一次”。
- **不要退出登录**：整个流程只调用 `silent.login`，不碰 `user.logout`；不要在小程序里点“退出登录”。
- **频率**：一天最多一次自动拉起；如果 `FAIL_BIZ_LOGIN_FREQUENT`（源码里有这个错误码）出现，说明登录太频繁，要退避到人工。

## 6. 未解决问题 / 下一步实测

1. **x-centre-token 的真实上限**：目前只有“≥4h06m（有探活）、≥1h28m 空闲”的下界。建议把 `src/tokenWatch.ts` 挂 7 天（每 5 分钟一次），记录第一次 `FAIL_BIZ_SESSION_EXPIRED` 的时间；如果 6 天都不失效，就按“周级”设计，不需要每天补。
2. **新登录是否一定顶掉旧 token**：13:57 的时间相关性很强，但没有做受控实验（不敢在 07:00 前故意让当前 token 失效）。如果以后有测试账号，可以用两个账号/两个 token 验证；生产上按“会顶掉”处理，自动补 token 必须串行、原子。
3. **成功 `silent.login` 的完整响应字段**：源码只用到 `token/visitor/mobile`，但服务端可能还返回过期时间/用户信息。本次没有捕获成功响应（当前 token 有效，强行触发会顶掉它）；如果以后自然失效，抓一次即可补全。
4. **URL Scheme 的长期稳定性**：明文 Scheme 依赖小程序在 MP 平台保持开启；微信升级也可能改行为。自动任务失败时要能通知人，不能静默。
5. **Mac 睡眠/锁屏**：已实测锁屏时 `open` 不触发请求（`caffeinate -u` 只唤醒显示器，不解锁）。所以自动抓包要么安排在 Mac 已解锁的时段，要么让机器保持登录/不锁屏（有安全代价），要么换一台常开的机器/VM；如果 7 天探活证明 TTL 很长，就只需要在人在机器前时每周补一次，不需要 06:30 自动拉起。
6. **`c` 的寿命**：本次没有单独标定；抓包里能看到 `FAIL_SYS_TOKEN_ILLEGAL` 后服务端返回新 `c`，同一接口自动重签成功。现有 `src/mtop.ts` 已覆盖，不需要改。

## 7. 附录

### 7.1 关键 API 常量

```
LOGIN              = mtop.sports.centre.c.user.wxLogin          （v399 未使用）
GYMONE_LOGIN       = mtop.sports.centre.c.user.silent.login     （静默登录，必须 jsCode）
GYMONE_AUTH_MOBILE = mtop.sports.centre.c.user.auth.login       （手机号授权登录）
MATCH_INFO         = mtop.sports.centre.c.user.match.system.login（只发 ssoToken）
WX_JSCODE2SESSION  = mtop.sports.centre.c.wx.applet.code2session
USER_LOGOUT        = mtop.sports.centre.c.user.logout
GET_ACCS_TOKEN     = mtop.sports.centre.c.accs.get.token
```

### 7.2 关键源码位置

- `/tmp/ladongli/unpacked/__APP__/app-service.js`
  - 模块 57705：`H()`（登录）、`P()`（wx.login）、`b()`（请求头）、`D()`（ensure login）
  - 模块 66796：`Em`（MTOP 请求）、`wB` 错误处理、`b()` 请求头
  - 模块 46040：API 常量
  - 模块 80530：`wB = [FAIL_SYS_SESSION_EXPIRED, FAIL_BIZ_SESSION_EXPIRED, FAIL_BIZ_NO_LOGIN]`
  - 模块 900816：`SILENT_LOGIN = "slientLogin"`
- 微信缓存包：
  `~/Library/Containers/com.tencent.xinWeChat/Data/Documents/app_data/radium/users/<微信账号目录哈希>/applet/packages/wx447e7b2dfdcedc89/399/__APP__.wxapkg`
- 解密/解包脚本：`/tmp/ladongli/decrypt.mjs`、`/tmp/ladongli/unpack.mjs`
- 抓包：`/tmp/ladongli/proxyman-all.har`（11:43–17:24）、`/tmp/ladongli/launch.har`（17:36 拉起）

### 7.3 复现命令

```bash
# 1) 解密 + 解包（appid 换成目标小程序）
node /tmp/ladongli/decrypt.mjs
node /tmp/ladongli/unpack.mjs /tmp/ladongli/dec__APP__.wxapkg /tmp/ladongli/unpacked/__APP__

# 2) 导出 Proxyman HAR（只导 h5api）
proxyman-cli export-log -m domains -d h5api.m.taobao.com -f har -o /tmp/xxx.har

# 3) 无人值守拉起小程序（实测可用）
open 'weixin://dl/business/?appid=wx447e7b2dfdcedc89&path=pages/Index/Index/index'

# 4) 从 HAR 导入（现有命令，需要 Proxyman 已抓到请求）
node src/cli.ts token --from-har /tmp/xxx.har
```

### 7.4 一句话给未来的自己

**别再把“导入后 1h34m”当 TTL。token 失效只可能是服务端到期/被踢/被新登录顶掉；真失效时，URL Scheme 拉起小程序 + Proxyman 抓一条带 `x-centre-token` 的请求，就是全部操作。**
