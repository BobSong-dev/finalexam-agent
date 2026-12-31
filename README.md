# 期末星图 · Finalexam Agent

[![CI](https://github.com/BobSong-dev/finalexam-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/BobSong-dev/finalexam-agent/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Next.js](https://img.shields.io/badge/Next.js-16.3.0-black.svg)](https://nextjs.org/)
[![Node](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](https://nodejs.org/)

面向大学生的中文复习工作区：把课程资料保存在自己控制的数据目录中，用真实 AI 提取可追溯考点、生成练习、记录掌握度并重排复习计划。

## AI Agent Skills（免部署，直接在 Claude Code / Cursor / Codex 使用）

如果你不想自托管 Web 应用，现在可以直接通过 [Agensi](https://www.agensi.io/creators/bob-song) 在 **Claude Code、Cursor、Codex、Gemini CLI** 等 Agent 中免费调用两个独立 Skill（支持中英文，覆盖高校期末与 AWS / CKA / CFA / PMP 等考证）：

- **[FinalExam Pro（免费）](https://www.agensi.io/skills/finalexam-pro)**：多资料综合（含 PPTX 演讲者备注与 DOCX 表格提取、SHA-256 去重）、防泄露诊断测验与限时模拟考、高自信盲区检测、单调递增考前急救排期（5–15 分钟 Sprint）、本地进度持久化，以及一键导出 Markdown 复习报告、错题本、Anki TSV 与离线互动 HTML 考前作战看板。
- **[FinalExam Lite（免费）](https://www.agensi.io/skills/finalexam-lite)**：面向单份讲义 / PDF / 课件的 5–10 分钟可追溯复习提纲，带精确页码/幻灯片出处与闭卷自测。

当前发行版是**可上线的单工作区 self-hosted 应用**。它不依赖演示种子数据，真实主链路为：

> 创建课程 → 上传原始资料 → 真实 AI 分析 → 课程综合 → 练习与自评 → 掌握度更新 → 计划重排

没有真实 AI 配置时，应用会保留资料并明确显示“待分析”，不会生成假考点、假题目或假成功状态。

## 已实现能力

- 课程创建、编辑、删除；考试日期、优先级、教师、学期均为真实持久化字段。
- 私有资料上传、流式落盘、扩展名与文件签名校验、大小限制、SHA-256 去重、下载、删除和失败重试。
- PDF、PPT/PPTX、DOC/DOCX、JPG、PNG、WEBP 的真实 AI 分析；支持 OpenAI Responses、Files API、Base64 文件输入以及 PDF 文本兼容 fallback。
- 结构化 JSON Schema 校验、来源定位、警告、课程级综合、AI 临时文件清理、`store: false` 隐私设置。
- 练习判分（单选字母/文字/选项正文、填空多答案与数学符号归一、简答自评）、自评、掌握度更新、练习历史、证据驱动的计划重排。练习题由会话抽取，只对本次题目判分；知识点掌握度独立持久化，重新分析资料不会重置它。
- 重新生成计划会真实调用 AI：依据已识别考点、考试临近度与每日可用时间生成 7 天计划，服务端强制每个任务不超过当日容量；未配置 AI 时明确降级为本地排期并在响应和界面中标注，不会把算法结果伪装成 AI 输出。
- 每日可用时间编辑；计划不会超过容量，完成状态持久化；未完成的前期任务会进入“错过的任务”记录而不是被静默丢弃。
- 个人资料支持时区（计划窗口按学习者时区滚动）与每日计划开始时间（影响全部任务起始时刻）。
- 个人资料保存与学校邮箱 OTP 验证。OTP 只有在真实邮件 provider 返回 2xx 后才会被标记为已发送。
- 校内互助真实流程：提交授权与隐私确认 → 待审核 → 管理员审核（含审核队列与举报处理接口）→ 幂等积分账本 → 同校同课程解锁 → 私有下载 → 举报记录。没有审核通过的资料时目录显示为空，不展示假数据。
- 工作区数据导出：个人资料页可下载完整 JSON 备份（含资料元数据、分析与练习记录）；上传文件本身按“数据与备份”章节方式随数据目录备份。
- 生产安全基线：逐请求 nonce 的 CSP（`script-src` 不再使用 `unsafe-inline`）、HSTS、Origin 校验、请求限流（不信任可伪造的转发头）、上传体积前置拦截与上传/AI 分离的重任务池、AI 请求超时、非 root Docker（cap_drop ALL）、原子写入、健康写入探测、敏感存储字段不返回浏览器。
- 长资料分块分析（按页切块 → 逐块抽取 → 合并去重），40 万字级的 PDF 不会再因为超上下文而只能得到一句笼统失败。
- 同一份文件（SHA-256 相同）再次上传时直接复用已有分析，不重复消耗额度。
- 间隔复习排程：答错 1 天后再练、答对逐步拉长间隔（上限 60 天），到期知识点会变成计划里的「间隔复习」任务。
- 人工校正：可确认「需确认」的分析、忽略不可信的考点、修正题目的正确答案；工作区可整份导出与导入。
- 深色模式与设计 token（正文最小 12px、文字对比度满足 WCAG AA，E2E 中用 axe 校验）。
- 确定性风险引擎（考试临近 / 进度落后 / 容量超排 / 高频未练，考试已过自动降为提示）+ AI 风险解读（只解释不产生事实）+ 计划抢救（预览零写入、应用带 CAS 防陈旧）。
- 练习 Agent：简答 AI 判级（失败回退 pending、提交永不阻塞）、提交后 AI 学习诊断与自适应行动建议（确定性候选 + AI 排序）。
- 学习记忆层：7 路确定性学习信号（优势/薄弱/错题模式/信心校准/节奏/复习负担/趋势）、AI 长期学习画像（指纹门控，事实未变不重复调用）、Tutor 上下文底座。
- 个性化 Tutor Agent：基于掌握度/最近错题/学习画像/风险的答疑；citation 只能引用服务端 evidence 的 sourceId（幻觉即整条无效）；evidence 摘录确定性选取并真正进入上下文；citation 可点击深链到资料详情并高亮；练习错题处可「问 Tutor」；会话线程 bounded（16 条/线程、20 线程、64KB）。
- 主动学习：deterministic 提醒引擎（消费风险引擎，LLM 不决定是否提醒）+ Overview 今日提醒条；每日/每周学习简报邮件（事实层确定性、AI 导语可选、发送成功才记幂等锚点、偏好默认全关）；`POST /api/cron/digest` 由部署平台定时调用（需 `FINALE_CRON_SECRET`）。
- 日历订阅：`GET /api/calendar.ics?token=...` 把未来任务与考试导出为 RFC5545 ICS（UTC 形式、稳定 UID、75 八位组折叠）；高熵订阅 token 只存哈希、可随时撤销、只授权日历读取。
- AI 质量基线：`npm run eval:ai`（mock/contract，零网络）与 `FINALE_EVAL_LIVE=1` 的 live 模式；`eval:ai:baseline` 保存 live 指标基线，`eval:ai:compare` 对比通过率与 promptVersion 漂移。

## 运行边界

- 一个运行实例对应一个本地工作区，默认不提供多租户账户隔离；资料不会自动上传到第三方。
- PostgreSQL、对象存储、分布式队列不是当前默认运行时依赖。`db/schema.sql` 是多用户迁移的事务/RLS 设计起点，而不是已经连接的数据库。
- 本地 JSON 存储适合单实例 self-hosted。若要横向扩展或服务多个互不信任的用户，必须先迁移到数据库 + 私有对象存储 + 分布式队列，并在网关启用 HTTPS、登录、审计和分布式限流。
- 校内互助虽然有完整的本地审核/积分/解锁流程，但单工作区不等同于多租户 SaaS；管理员 token、学校域名映射和邮件服务必须由部署者真实配置。

## 项目结构

```
app/                 # Next.js App Router：页面、视图与 API 路由
  api/               # 服务端 API（课程/资料/AI/练习/互助/健康检查等）
  views/             # 各页面视图组件
  modals/            # 模态框组件
  home-client.tsx    # 首页客户端组件
lib/                 # 核心逻辑：AI 分析、计划引擎、工作区存储、安全中间件等
db/schema.sql        # 多用户迁移的数据库 schema 设计起点（当前未连接）
docs/                # 生产优化规划（单机 self-hosted）
scripts/             # HTTP 冒烟测试与备份校验脚本
tests/               # 单元与集成测试（node --test）
app/hooks/           # 客户端状态：工作区、AI 会话、练习、模态框、页签选择
app/components/      # 可复用界面组件（资料卡、题卡、上传区、侧栏等）
tests/e2e/           # Playwright 浏览器端到端测试（含 mock provider）
data/                # 本地数据目录（默认，已被 .gitignore 忽略）
docker-compose.yml   # Docker 自托管编排（init-data + finale-agent）
Dockerfile           # 非 root 多阶段镜像
```

## 本地启动

要求：Node.js 22+、npm。

```powershell
npm ci
Copy-Item .env.example .env.local
npm run dev
```

打开 [http://localhost:3000](http://localhost:3000)。生产验收建议使用：

```powershell
npm run lint           # ESLint（含 React Hooks 规则）
npm run format:check   # Prettier 格式检查
npm run typecheck
npm test               # 单元与集成测试（node --test）
npm run build
npm run test:http      # 基于 standalone 产物的 HTTP 冒烟（自带 mock provider）
npm run test:e2e       # Playwright 浏览器端到端（构建后运行，自带 mock provider）
npm run eval:ai        # AI 契约评测（mock 模式，零网络；失败退出非 0）
# FINALE_EVAL_LIVE=1 npm run eval:ai            # live 评测（需真实 Key，报告退出码恒 0）
# FINALE_EVAL_LIVE=1 npm run eval:ai:baseline   # 保存 live 指标基线到 evals/baselines/
# npm run eval:ai:compare                       # 最新运行 vs baseline 对比
```

浏览器端到端测试使用 `tests/e2e/support/server.mjs` 启动一个固定的 mock AI provider 与 standalone 应用，
覆盖「建课 → 上传 → 分析 → 综合 → 练习 → 计划」主链路，以及侧栏键盘可达性与 axe 可访问性检查；
不需要任何真实密钥。

## 配置真实 AI

在 `.env.local` 中配置服务端 Key，或在页面“AI 设置”中输入当前浏览器会话 Key：

```dotenv
OPENAI_API_KEY=你的密钥
OPENAI_MODEL=gpt-5-mini
```

会话 Key 只写入 `sessionStorage`，关闭浏览器会话后清除；不会进入 `workspace.json`、上传目录或日志。生产环境只有在可信私有主机上显式设置 `AI_ALLOW_UNAUTHENTICATED_SERVER_KEY=true` 才会使用服务端 Key。

兼容服务地址填写 API 根地址，例如 `https://api.openai.com/v1`，不能填写具体的 `/responses` 或 `/files` endpoint。生产环境默认拒绝浏览器指定的自定义地址；若启用 `AI_ALLOW_CUSTOM_BASE_URL=true`，仍必须由反向代理执行 SSRF 防护和限流。浏览器指定自定义地址时必须同时提供本次会话 Key，服务端环境 Key 绝不会被转发到浏览器指定的主机；管理员配置的 `OPENAI_BASE_URL` 仍可与服务端 Key 配套使用。

如果网关明确拒绝文档上传的 `purpose`，应用会尝试内联文件，再按需尝试本地文本提取。个别考点、题型或练习题不符合格式时，页面会提示跳过的数量，保留通过校验的内容。资料分析缺少必要字段或所有返回的考点都无法验证时，仍会提示重试。

个人资料中的 AI 用量按返回的模型响应计数，包括分块分析、简答题批改、学习诊断和建议。模型响应即使未通过解析也会计入。文件上传和删除不计入模型响应，未返回的 token 用量无法推算，实际计费以服务商账单为准。

练习草稿按课程保存在当前标签页的 `sessionStorage` 中，刷新可恢复。练习会话自抽题起有效 45 分钟，提交或放弃后清除对应草稿。数学填空保留小数点、正负号、括号等结构，兼容常见减号写法，等价的不同表达式需要在参考答案中用 `|` 明确列出。题目、解析及 Tutor 支持用 `$...$` 或 `\\(...\\)` 标记 TeX 公式。

计划重排保留当前七天窗口内的已完成记录。新任务按学习者所在时区从可用时段开始，今天的最早时间向上取整到 15 分钟，时间不足时在考试日前寻找后续空位。

上传后服务端会边写磁盘边计算文件签名和 SHA-256，再在用户明确发起分析时发送给 AI。正常 Files API 链路直接从磁盘流式发送；只有兼容服务不支持文件接口时才使用 Base64/PDF 文本回退。分析失败会将资料标记为“失败”，保留原始文件并允许重试；不会用本地 demo 或伪造结果兜底。

工作区导入使用独立的 64 MiB 流式限额。应用会在解析 multipart 前拒绝没有 `Content-Length`、格式错误或超过 55 MB 的请求，并将上传与资料分析串行放入同一个进程内重任务池。其余普通 JSON 请求由 1 MB 的 Proxy 缓冲上限保护。生产反向代理仍应设置同等或更严格的硬请求体上限；不要把 Node 服务直接暴露到公网。

## 学习提醒 / 简报邮件 / 日历订阅

- 邮件通道复用 `EMAIL_PROVIDER_URL` / `EMAIL_PROVIDER_TOKEN`（同邮箱验证的 provider 协议：`POST {to, subject, text, purpose}`）。
- 在「个人资料 → 主动学习通知」开启每日/每周简报（默认全关；`riskAlerts` 控制简报是否包含高风险段）。邮件正文含关闭入口，事实层全部确定性生成，AI 导语仅是可选增强。
- 定时发送：由部署平台调用 `POST /api/cron/digest`（请求头 `x-cron-secret: $FINALE_CRON_SECRET`，secret 至少 16 字符；未配置时端点返回 503）。推荐每天一次，例如：

  ```cron
  0 8 * * * curl -fsS --data '' -H "x-cron-secret: $FINALE_CRON_SECRET" http://127.0.0.1:3000/api/cron/digest
  ```

  同一天/同一 ISO 周幂等，重复调用安全；发送成功才记录锚点，失败下次重试。

- 日历订阅：学习计划页「订阅日历」生成只读订阅地址（`/api/calendar.ics?token=...`）；token 只存哈希、重新生成即撤销旧地址。
- 可选 `FINALE_PUBLIC_BASE_URL`：配置后简报邮件的关闭入口会附带应用直达链接。

## 邮箱验证与校内互助配置

邮箱验证码不是本地回显或固定验证码。配置一个真实的邮件 HTTP provider：它需要接受如下 JSON 并返回 2xx：

```json
{
  "to": "student@example.edu",
  "subject": "期末星图邮箱验证码",
  "text": "...",
  "purpose": "finale-email-verification"
}
```

```dotenv
EMAIL_PROVIDER_URL=https://mail.example.com/send
EMAIL_PROVIDER_TOKEN=仅放在服务器环境变量
AUTH_OTP_SECRET=至少 32 个随机字符
SCHOOL_EMAIL_DOMAINS=example.edu=示例大学
FINALE_ENABLE_COMMUNITY=true
COMMUNITY_ADMIN_TOKEN=随机管理员 bearer token
```

邮箱验证成功后，只有匹配 `SCHOOL_EMAIL_DOMAINS` 的学校域名才会获得学校边界验证；否则只记录邮箱验证，不开放校内资料共享。管理员通过 `Authorization: Bearer <COMMUNITY_ADMIN_TOKEN>` 调用审核接口：

```http
POST /api/shared/moderate
Content-Type: application/json
Authorization: Bearer <token>

{"materialId":"...","decision":"approve","quality":"已核验"}
```

审核通过才发放一次贡献积分；解锁和积分扣除使用稳定幂等键，重复请求不会重复扣款或发放。

管理员的完整审核入口（同样使用 bearer token）：

```http
GET  /api/shared/moderation/queue
POST /api/shared/reports/:id/resolve
Content-Type: application/json
Authorization: Bearer <token>

{"resolution":"已下架该资料并撤销解锁"}
```

`moderation/queue` 返回待审核资料列表、未处理举报列表和当前可解锁资料数量；`reports/:id/resolve` 幂等关闭一条举报并记录处理说明。这两个接口仅存在于服务端，不会出现在页面或公开工作区数据中。

## Docker 自托管

```powershell
Copy-Item .env.example .env
# 编辑 .env，至少设置持久数据卷；需要 AI/邮箱/互助时再配置对应真实服务

docker compose --env-file .env up --build -d
Invoke-WebRequest http://localhost:3000/api/health
docker compose ps
docker compose logs -f finale-agent
```

Docker 默认绑定 `127.0.0.1`，应用以 UID `1001` 非 root 用户运行，`finale-data` volume 持久化 `workspace.json` 和 `uploads/`。只有在外层已完成 HTTPS、认证、限流和 Origin 配置后，才将 `FINALE_BIND_HOST` 改为 `0.0.0.0`，并设置 `FINALE_ALLOWED_ORIGINS`。

进程内限流默认不信任 `x-forwarded-for`/`x-real-ip`（客户端可以伪造这些头绕过限流）；使用反向代理时应设置 `FINALE_TRUST_PROXY=true`，并让代理覆盖（剥离）入站的转发头。

## 数据与备份

数据目录由 `FINALE_DATA_DIR` 指定，默认为项目下的 `data/`；Docker 中固定为 `/app/data`。健康检查会真实创建、读取并删除临时探测文件，不会在响应中暴露路径、密钥或本地文件名。

Compose 默认会给卷名加上项目名前缀（例如 `fianlexam_finale-data`）。不要使用 `docker run -v finale-data:/data`：它可能创建一个同名空卷并生成“成功但没有用户数据”的备份。下面通过 `docker compose run ... init-data` 复用当前部署实际挂载的卷，不改变现有卷名，也不会触发数据迁移。

### 导入 JSON 与自动备份

- 工作区导入限制为 64 MiB，其他普通 JSON 接口仍为 1 MiB。反向代理需要为 `/api/workspace/import` 单独放行对应体积。JSON 只包含资料索引，跨机器迁移请优先使用下方完整冷备份。导入前会核对上传文件的大小和 SHA-256，缺失或不匹配时拒绝覆盖。
- 导入前快照 `workspace.pre-import-*.json` 会持续保护所引用的文件，直到移除对应快照。需要永久清理资料时，请同时检查这些快照和外部备份。移除快照前先确认已保存可恢复的完整备份。恢复会清除旧练习会话和过期的后台任务。
- Compose 的 `backup` 服务默认每天生成一次归档，保留最近 14 组。归档、`.sha256` 和 `.files.sha256` 均在 `finale-backups` 卷中，三件套与下方恢复流程兼容。备份时需要额外解压空间。工作区写入发生在备份期间时会重试，重大操作前仍建议执行冷备份。

### 冷备份

先停止应用写入，再生成归档、逐文件 SHA-256 清单和归档 SHA-256。示例使用 Bash，默认把备份写到仓库外的同级 `finale-backups/`，避免原始资料进入 Git 或 Docker 构建上下文；也可通过 `FINALE_BACKUP_DIR` 指定另一绝对路径：

```bash
set -eu
backup_dir="${FINALE_BACKUP_DIR:-$(cd .. && pwd)/finale-backups}"
mkdir -p "$backup_dir"
backup_dir="$(cd "$backup_dir" && pwd)"
backup_name="finale-data-$(date -u +%Y%m%dT%H%M%SZ).tgz"

docker compose stop finale-agent
docker compose run --rm --no-deps \
  -e BACKUP_NAME="$backup_name" \
  -v "$backup_dir:/backup" \
  init-data sh -c '
    set -eu
    test -s /data/workspace.json
    if find /data -type l -print -quit | grep -q .; then
      echo "Refusing to back up a data directory containing symbolic links." >&2
      exit 1
    fi
    (cd /data && find . -type f -print | LC_ALL=C sort | while IFS= read -r file; do sha256sum "$file"; done) > "/backup/$BACKUP_NAME.files.sha256"
    tar -czf "/backup/$BACKUP_NAME" -C /data .
    tar -tzf "/backup/$BACKUP_NAME" >/dev/null
    tar -tzf "/backup/$BACKUP_NAME" | grep -qx "./workspace.json"
    sha256sum "/backup/$BACKUP_NAME" > "/backup/$BACKUP_NAME.sha256"
  '

node scripts/verify-backup.mjs "$backup_dir/$backup_name"
docker compose start finale-agent
```

`verify-backup.mjs` 会流式校验归档哈希、实际解压并解析 gzip/tar，拒绝不安全路径、链接和特殊条目，再将归档内全部常规文件与逐文件 SHA-256 清单精确核对（包括非空的 `workspace.json`）。只有看到 `Backup verified` 才把归档和两个 `.sha256` 文件作为一组保存。若任一步失败，应用会保持停止状态；查明原因后再执行 `docker compose start finale-agent`。

### 恢复

恢复会替换当前工作区。先按上面的冷备份流程保存一份恢复前快照，然后选择要恢复的归档；归档、`.sha256` 和 `.files.sha256` 必须位于同一目录。以下过程先在卷内暂存并逐文件校验，全部通过后才替换当前数据：

```bash
set -eu
backup_dir="${FINALE_BACKUP_DIR:-$(cd .. && pwd)/finale-backups}"
backup_dir="$(cd "$backup_dir" && pwd)"
backup_name="finale-data-20260824T010203Z.tgz" # 改成实际文件名

node scripts/verify-backup.mjs "$backup_dir/$backup_name"
docker compose stop finale-agent
docker compose run --rm --no-deps \
  -e BACKUP_NAME="$backup_name" \
  -v "$backup_dir:/backup:ro" \
  init-data sh -c '
    set -eu
    archive="/backup/$BACKUP_NAME"
    sha256sum -c "$archive.sha256"
    tar -tzf "$archive" >/dev/null
    tar -tzf "$archive" | grep -qx "./workspace.json"
    if tar -tzf "$archive" | grep -Eq "(^/|(^|/)\.\.(/|$))"; then
      echo "Refusing to restore an archive containing an unsafe path." >&2
      exit 1
    fi

    staging="/data/.restore-staging-$$"
    mkdir "$staging"
    tar -xzf "$archive" -C "$staging"
    test -s "$staging/workspace.json"
    (cd "$staging" && sha256sum -c "$archive.files.sha256")

    find /data -mindepth 1 -maxdepth 1 ! -path "$staging" -exec rm -rf -- {} +
    for item in "$staging"/* "$staging"/.[!.]* "$staging"/..?*; do
      [ -e "$item" ] || continue
      mv "$item" /data/
    done
    rmdir "$staging"
    chown -R 1001:1001 /data
  '

docker compose start finale-agent
curl --fail --silent --show-error http://127.0.0.1:${PORT:-3000}/api/health
```

校验或暂存失败时不要启动应用，也不要手动删除 `.restore-staging-*`；先保留现场并使用恢复前快照排查。备份包含原始资料、答案和学习记录，应加密保存，并将校验文件与归档一起保管。

## API

- `GET/PATCH /api/workspace`：读取工作区，更新个人资料（含时区、每日计划开始时间）和每日可用时间；`GET /api/workspace/export` 下载完整 JSON 备份（限流 + Origin 校验）。
- `POST /api/courses`、`PATCH/DELETE /api/courses/:id`：课程生命周期。
- `POST /api/materials`、`GET/DELETE /api/materials/:id`、`GET /api/materials/:id/download`：私有资料生命周期。
- `POST /api/materials/:id/analyze`、`POST /api/courses/:id/synthesize`：真实 AI 分析与综合。
- `POST /api/practice/sessions`、`POST /api/assessments/submit`、`PATCH /api/tasks/:id`、`POST /api/plan/generate`：练习会话、判分、任务和计划。练习会话由服务端按薄弱知识点与近期错题抽题，提交时**只对本次题目判分**（简答题优先自评，未自评且 AI 未判级时不计分）。`plan/generate` 在配置了 AI 时真实调用模型生成计划（响应 `generatedBy: "ai"`），未配置时按本地规则排期（`generatedBy: "schedule"`）并在界面中明确标注；传 `background: true` 时返回 202 并写回结果。
- `POST /api/auth/otp/request`、`POST /api/auth/otp/verify`：真实邮件验证；邮件服务未配置时返回明确的 503。
- `GET /api/shared/catalog`、`POST /api/shared/contribute`、`POST /api/shared/moderate`、`POST /api/shared/unlock`、`POST /api/shared/report`、`GET /api/shared/:id/download`：校内互助审核、积分、解锁和下载。
- `GET /api/shared/moderation/queue`、`POST /api/shared/reports/:id/resolve`：管理员审核队列与举报处理（bearer token 保护，不进页面）。
- `GET /api/ai/status`：当前 AI 配置状态（是否检测到服务端 Key、默认模型、自定义地址是否允许）。
- 练习提交的简答 AI 判分共享 15 秒预算。已保存的练习立即返回，若包含 `feedbackAttemptId`，使用 `GET /api/assessments/submit?attemptId=...` 获取后台诊断和建议。结果最多保留 10 分钟、50 条，重启后不保留。作答记录仍持久化，使用 `GET /api/assessments/:id` 查看逐题作答。工作区仅下发判级和是否作答，资料考点证据由 `GET /api/materials/:id?detail=1` 按需读取。
- `GET /api/jobs`：轮询用的轻量进度探针（任务阶段、失败记录与内容 signal），不返回分析内容。
- `POST /api/workspace/import`：用导出的 JSON 整份恢复工作区；导入前自动另存 `workspace.pre-import-<时间>.json`。
- `PATCH /api/insights/:id`：忽略/恢复一个考点（只影响展示、抽题与排期）。
- `PATCH /api/questions/:id/answer`：修正某道题的正确答案，之后的判分与错题回顾都以修正值为准。
- `POST /api/materials/:id/confirm`：确认标记为「需确认」的 AI 分析结果。
- `POST /api/plan/missed`：把错过的任务作为到期复习重新排进计划（仍受每日容量限制）。
- `GET /api/live`：轻量进程存活探针，供 Docker 使用，不访问工作区磁盘。
- `GET /api/health`：深度读取 + 写入探测；存储不可用返回 `503`，适合作为就绪检查。

所有写接口都会校验输入；浏览器写请求会校验 Origin，AI、上传、OTP、互助和状态变更接口带有进程内限流。多实例部署仍必须在反向代理配置分布式限流和审计。

## 迁移到多用户服务的生产清单

当前单工作区运行时已经把数据边界、对象 key 隐藏、幂等账本、审核状态和接口契约固定下来。真正面向多租户前，还必须把以下实现迁移到共享基础设施并验证：

1. 身份认证后的 `user_id/school_id/course_id` 全链路作用域与 PostgreSQL RLS。
2. 私有对象存储和短时签名 URL；禁止应用服务器直接暴露宿主机路径。
3. 持久化后台队列、重试、超时、死信与横向 worker，而不是把长时间 AI 调用绑在 Web 请求上。
4. 独立的病毒扫描、OCR/视觉处理、去重和内容安全服务；不通过“分析成功”推断授权或无恶意。
5. 事务化幂等积分账本、解锁撤销、举报审核、管理员审计和邮件退订。
6. HTTPS、会话安全、CSRF/Origin 策略、分布式限流、配额、监控和密钥轮换。

这些迁移项不会在没有真实基础设施时被页面伪装成已经启用。
