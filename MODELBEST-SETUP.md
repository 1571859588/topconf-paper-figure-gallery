# FigureForge × llm-center.modelbest.co 配置说明(2026-11-08 建立,12-08 更新)

仓库:`/mnt/public/nyt1/sci/version_eda/figs/topconf-paper-figure-gallery`
图像模型(2026-12-08 实测):`gpt-image-2.5-sunburst`、`gpt-image-2.5-flare` 可用;
**`gpt-image-2` 的上游渠道已下线**(503 "无可用渠道")、`gpt-image-1` 报"模型不存在",
manifest 的 image 列表已同步只保留两个可用的 2.5 模型。

## 架构(当前,单端口 8099)

```
浏览器 http://localhost:8099/forge/index.html   (SSH 端口转发)
   │  同源请求,无 CORS
   ├─ GET  /forge/data/manifest.json            ← 静态文件(已改 'oai' 配置)
   └─ POST /v1/images/generations 等            ↓ 代理转发
gallery-server.py  :8099  ──→  https://127.0.0.1:18864/v1  (本机 llm-center 网关,自签 TLS)
```

`gallery-server.py` = 一个进程同时做静态文件服务 + `/v1/*` 代理:
manifest 里 'oai' 的 base 已改为 `http://localhost:8099/v1`,与页面**同源**,
所以浏览器**不需要勾"使用中转"**(那个复选框上游作者本来就强制隐藏了,见
`forge/index.html:451` 的 `display:none !important`),也没有任何跨域问题。

> 为什么走 18864:公网域名 llm-center.modelbest.co 从本服务器直连不通(本地
> DNS 解析到内网 10.88.1.54 无路由;走 7890 代理 TLS 失败)。`127.0.0.1:18864`
> 是同一后端的本机网关(同 key),自签证书需 RELAY_INSECURE=1。
> 外网操作(git clone 等)按用户要求用 `https_proxy=http://127.0.0.1:7890`。
> relay 不存任何 key,浏览器里填的 Authorization 原样透传。

## 浏览器里的操作步骤(forge 页面)

1. 打开 `http://localhost:8099/forge/index.html`(本服务器 IP 直达也行:
   `http://10.20.40.150:8099/forge/index.html`)。**旧页面开着的话先刷新**,
   manifest 是 no-store 拉取的,刷新即生效。
2. 服务商选 **OpenAI(llm-center 本地代理)**。模型清单已含
   gpt-image-2.5-sunburst / gpt-image-2.5-flare(尺寸映射原生支持,无需改代码)。
   **页面必须从 `http://localhost:8099` 打开**(SSH 端口转发),manifest base 是
   绝对地址 `http://localhost:8099/v1`——不能用相对路径 `/v1`:PDF 直传通道
   (openai_responses)里有 `new URL(base)`,相对路径会抛
   "Failed to construct 'URL': Invalid URL" 必崩(2026-12-08 实测)。
3. **不需要**选任何中转——base 已同源写进 manifest。
4. Key 在 🔑(服务密钥)框里粘贴自己的 llm-center key(只存浏览器
   localStorage,不落盘)。
5. 🎨 **生成方式**卡片里点 **生图** 标签页(默认在"矢量图"页,那页看不到
   图像模型!)→ 下拉框选 `gpt-image-2.5-sunburst` / `gpt-image-2.5-flare`,
   并出现比例/分辨率选择。
   配 key 后下拉框还会并入 /v1/models 实时清单(glm-5.3-mb、
   deepseek-v4.1-flash-mb 等可用于参考图分析)。

### 尺寸对照(aspect-ratio.mjs 内置,gpt-image-2/2.5)

| 分辨率 | 16:9 | 3:2 | 4:3 | 1:1 |
|---|---|---|---|---|
| 1K | 1280x720 | 1152x768 | 1024x768 | 1024x1024(2.5 为 1280x960 / 1152x1152) |
| 2K | 2048x1152 | 2304x1536 | 2048x1536 | 2048x2048 |
| 4K | 3840x2160 | 3456x2304 | 3200x2400 | 2816x2816 |

实测(12-08):2.5-sunburst @1280x720 约 20s、@2048x1152 约 11s;
2.5-flare @1024x1024 约 17s。**b64 注入**:上游 12 月起默认返回 CDN `url`
(img2.lsyzzzz.com),浏览器拉不到该 CDN 就会报 `image decode failed`——
`gallery-server.py` 会自动注入 `response_format:"b64_json"`:
- JSON 的 `/v1/images/generations`(无参考图)
- multipart 的 `/v1/images/edits`(**带参考图**时 forge 走这个端点)
注入后一律返回 `data[0].b64_json`(两种端点均实测,合法 PNG)。
注意:edits 上游会拒绝退化的小图(16x16 测试图 500),真实参考图正常。
**模型清单补充**:网关按根名路由图像模型但 `/v1/models` 不列它们,forge 会误报
「不在你 Key 实时拉取到的可用列表里」;代理会在 `/v1/models` 响应里补上
gpt-image-2.5-sunburst / gpt-image-2.5-flare(可用环境变量 GALLERY_IMAGE_MODELS
改列表),误报消失且模型出现在「你的账号已开通」分组。

## 重启/停止本服务器上的服务

一键启动(推荐,与 `~/start-claude.sh` 同款模式:预检 llm-san/隧道/上游,
key 走 `GALLERY_API_KEY` 环境变量,浏览器打开页面自动填充 🔑 框):

```bash
bash ~/start-gallery.sh              # 启动/重启(自动杀旧实例)
START_CLAUDE_DRYRUN=1 bash ~/start-gallery.sh   # 只检查不启动
kill <pid>                            # 停止(或脚本里的 ps/awk 法,勿用 pkill -f)
```

日志:`~/.gallery-server.log`(旧路径 /data/home/nieyuntao/tmp/gallery_http.log 已弃用)。
`/api/key` 只对 loopback Host(`http://localhost:8099` 打开页面)开放且不带 CORS
头,其他网站无法通过浏览器偷读;用服务器 IP 直开页面时不自动填 key,需手动粘贴。

## 在你自己电脑上跑(不依赖本服务器)

```bash
# 你自己的电脑能直连 llm-center(curl 实测过),一个进程即可:
python3 gallery-server.py          # 默认上游 https://llm-center.modelbest.co,监听 8099
# 浏览器开 http://localhost:8099/forge/index.html,不用填任何中转,直接贴 key。
# (旧版 modelbest-relay.py 保留作纯 CORS 中转备用,新架构下不再需要。)
```

## 已验证的接口(2026-12-08,经 gallery-server.py → 18864 网关)

- `GET /forge/data/manifest.json` → 200,含 'oai' 配置(base `/v1` 相对路径)
- `GET /v1/models`(带 key)→ 200,100 个模型(图像模型不在清单里但 root 名可直接路由)
- `OPTIONS /v1/images/generations` → 204 + `Access-Control-Allow-Origin: *`
- `POST /v1/images/generations`(2.5-sunburst @1280x720/2048x1152/1024x1024;
  2.5-flare @1024x1024;均经 b64 注入)→ 200,b64_json,尺寸与请求一致
- `POST /v1/images/generations`(gpt-image-2)→ 503 上游无渠道;gpt-image-1 → 不存在
- `POST /v1/chat/completions`(glm-5.3-mb)→ 200

## PDF / 论文解析(第一步"上传论文")注意事项(12-08)

- 解析模型必须选**视觉模型**:`glm-5.3-mb`(实测收图正常)、gpt-6.x 系列;
  `deepseek-v4.1-flash-mb` 无视觉能力,解析 PDF 必失败。
- 通道顺序:文档直传 → 本地文本 → 页面图像。本后端的 /v1/responses 不支持
  `input_file` 部件(实测 400),所以**文档直传永远会失败一次**并自动降级到
  本地文本(pdf.js 在浏览器里抽文本)——这是正常行为,不是故障。
- 若报"API Key 无效或已过期":先在 🔑 框重新粘贴 modelbest key 再试
  (服务器侧同 key 实测全部 200;报 401 基本是浏览器里 key 陈旧/输错)。

## 流水线 API(2026-12-09)

人工只在 forge UI 里挑选参考图(第 2 步,大图模式可直接勾选),点参考图区的
「**⬇ 导出已选用例(JSON)**」按钮得到 refIds 数组 + 元数据;之后由任意外部
模型/agent 接管(比如直接读项目代码写图 prompt),调用本服务器的 API 出图:

```
GET  /api/help                     # 端点自述
GET  /api/refs/{id}                # 单张用例元数据 + 图片 URL
POST /api/refs   {"ids":[...]}     # 批量元数据(missing 列出无效 id)
POST /api/draft                    # 出图(key 走 Authorization 头,不落盘)
POST /api/draft?format=binary      # 直接返回 PNG 字节
```

`/api/draft` 请求体(JSON):
```json
{
  "prompt": "……",                    // 必填
  "refIds": ["icml2025-1463"],       // 可选 ≤10,作为风格参考走 /images/edits
  "refImages": [{"name":"x.png","b64":"..."}],  // 可选,原始图代替 refIds
  "model": "gpt-image-2.5-sunburst", // 可选,默认此值
  "size": "1280x720",                // 可选;或 ratio+resolution
  "ratio": "16:9", "resolution": "1K",
  "n": 1, "strict_size": false       // strict_size=true 禁用 1K 自动降级
}
```
响应:上游 JSON + `refs_used` + `request`(实际 size/requested_size)+ 可选
`warning`。

**重要:2K/4K 上游只回 CDN 外链**(2026-12-09 实测,与端点/模型/response_format
无关,CDN 本环境不可达),**仅 1K 尺寸返回图片数据**。因此:
- `/api/draft` 在 2K/4K 得到 url-only 时自动按比例降到 1K 重试一次并加 warning
  (`strict_size: true` 可禁);
- forge UI 默认分辨率已由 overlay 改为 1K,手动选 2K/4K 会显示警告。

实测:无参考 62s(2K 降级含两次调用)/ 12s(1K binary);带 2 张参考 27s。

## 本地扩展 3:第 4 步改为手动开始(2026-12-09)

原行为:生图成功后页面立刻自动滚到第 4 步卡并自动开始整图识别(1-3 分钟视觉
调用)。现在:生图后**视图停留在第 3 步结果**(图 + 下载按钮),第 4 步卡顶部显示
「**开始第 4 步:编辑并导出**」按钮;点击后才真正发出识别请求并滚到第 4 步。
实现:overlay 的第三层 fetch 补丁——生图响应 OK 时抑制 card4 自动滚动 8 秒;
自动识别请求(按 editableScenePrompt 特征串识别)被**挂起暂不发**,点击按钮才
放行;停止(abort)、手动「重新识别」按钮(#reconBtn)、直接上传位图到第 4 步
等路径不受影响;被新一次生成替代的挂起请求自动作废。Node 桩测试 5 项全过。

## 本地扩展 2:出图语言选项(2026-12-09)

「🎨 生成方式」切到**生图**标签后,比例/分辨率旁边会出现「**图内文字**」选择:
**自动(不翻译)/ 中文 / English**。选择语言后,生成时 overlay 会先把 prompt 经
同源 chat 接口(glm-5.3-mb,用 🔑 框里的 key 和当前分析模型)翻译成目标语言,
并在译文后追加"图内所有文字必须用目标语言"的指令;prompt 里若写了"中文标注"
之类指定文字语言的说法也会被改写成目标语言。带参考图的 multipart edits 请求同
样处理。「自动」则完全不改写。翻译失败/超时(90s)自动回退用原 prompt,不阻塞
出图。翻译后另需约 5-20 秒。选项存 localStorage(ff_img_lang)。

## 本地扩展:大图模式内直接勾选参考图(2026-12-08)

`forge/forge-overlay.js` 是我们自己的扩展(不在 workflow lock 清单内),由
`gallery-server.py` 在响应 `/forge/index.html` 时动态注入(`</body>` 前加一个
`<script defer>`,磁盘上的 index.html 保持原样、git 干净)。功能:查看大图
(lightbox)左上角出现「+ 选为参考 / ✓ 已选」勾选按钮,直接勾选/取消,不用
退出大图再回小图里找。实现方式是在对应卡片上派发一次标准点击,复用页面原有的
选择逻辑(10 张上限、计数、已选列表都正确更新);卡片未渲染时用 figures.json
解析 id 后点击临时隐藏卡片。**用别的静态服务器(如 python -m http.server)起
仓库时该功能不会生效**,必须走 gallery-server.py。

## 注意

- 仓库的 `AGENTS.md` / `.github/forge-workflow-lock.json` 锁定 Step 3/4 实现代码
  (index.html、aspect-ratio.mjs 等),本次**未改动任何锁定文件**;
  `forge/data/manifest.json` 本来就不在锁清单里,是官方预留的配置面。
- `node scripts/check-forge-workflow-lock.mjs` 在**未做任何改动的原始 clone**
  上也会失败(git stash 验证过)——上游作者提交的 lock baseline 与仓库内容
  本身不一致,与我们的修改无关。
- "使用中转"复选框在 UI 里被上游作者强制隐藏(index.html:451
  `display:none !important`),只在 cors:false 的 provider 上自动展开;
  这正是我们改成同源代理、绕开整个中转 UI 的原因。
