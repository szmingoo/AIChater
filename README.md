# AIChat 本地聊天

在同一个会话里用 LM Studio 聊天，用 FastSD CPU 生图和改图。文本正文通过 SSE 分片返回。生图和改图会显示排队、处理状态和完成结果，页面刷新后可以重新打开会话。

## 启动

需要 Docker Desktop。双击项目根目录的 [start.bat](start.bat)（等价于 `docker compose up -d`），会启动 AIChat 应用容器（3190）、Milvus 和 MinIO；应用容器等 Milvus、MinIO 健康后自动启动，并随 Docker 引擎恢复。

本机开发时也可以先 `npm ci`，再运行 `npm start`（当前终端）或 `./start.ps1`（后台），或用 `./start-all.ps1` 依次检查 Milvus、MinIO、LM Studio、FastSD 和 AIChat。

访问 [AIChat](http://127.0.0.1:3190)。聊天使用本机的 LM Studio，生图和改图使用本机的 FastSD CPU。容器里的应用通过 `host.docker.internal:1234` 访问 LM Studio，访问 FastSD 用 `host.docker.internal:8178`；在 Linux 上由 `extra_hosts` 的 `host-gateway` 提供该地址。

| 服务 | 默认地址 | 模型 |
| --- | --- | --- |
| LM Studio | `http://127.0.0.1:1234/v1` | `minicpm-v-4.6` |
| FastSD CPU API | `http://127.0.0.1:8178/api` | `/models/flux3-image-klein-int4-ov` |
| FastSD CPU 网页 | [127.0.0.1:7860](http://127.0.0.1:7860/) | 共用同一份模型文件 |

如果 LM Studio 没有开启本地 API，可在其开发者页面启动服务，或运行 `lms server start`。FastSD CPU 的 Compose 配置使用相邻 `FastSD-CPU` 目录中的源码和已下载的模型。可以在 `.env` 中设置 `FASTSD_SOURCE_DIR` 和 `FASTSD_MODELS_DIR` 指定 Windows 上的文件夹。模型和 HTTP 端口也可以通过 `.env` 覆盖：

```dotenv
PORT=3190
LM_STUDIO_URL=http://127.0.0.1:1234/v1
LM_STUDIO_MODEL=minicpm-v-4.6
FASTSD_URL=http://127.0.0.1:8178/api
FASTSD_MODEL=/models/flux3-image-klein-int4-ov
FASTSD_API_PORT=8178
FASTSD_WEBUI_PORT=7860
```

启用 LM Studio API 鉴权时可设置 `LM_STUDIO_API_KEY`。可通过 `CHAT_DATA_DIR` 更换 SQLite 数据目录，默认是项目内的 `data`。直接运行 node 时服务只监听本机回环地址；容器里监听 `0.0.0.0`，由 Compose 映射到 `127.0.0.1:3190`。

## 一键启动和 Docker Desktop 联动

在 PowerShell 中运行 `./start-all.ps1`，依次检查并启动 Milvus、MinIO、LM Studio API 和两个模型、FastSD CPU 的 API 和网页、AIChat。已经就绪的服务会复用。全部启动后访问 [AIChat](http://127.0.0.1:3190)。

两个 FastSD CPU 容器都使用 `restart: unless-stopped`，Docker Desktop 引擎启动后会自动恢复。手动停止过容器时，可用 `docker compose up -d fastsd-api fastsd-webui` 再次启动。

不注册开机自启的计划任务。Milvus 和 MinIO 容器声明了 `restart: unless-stopped`，Docker Desktop 启动后容器会自动恢复，不需要额外脚本。想连本机 LM Studio、FastSD CPU 和 AIChat 一起检查并启动时，运行 `./start-all.ps1`。

7860 的 FastSD CPU 网页改为**本机运行**，不再使用 Docker：双击项目根目录的 [start-fastsd.bat](start-fastsd.bat) 即可启动（等价于用 `d:\code\FastSD-CPU\tools\env` 的 Python 在 `tools\source\fastsdcpu-main` 下执行 `src\app.py -w`，监听 `127.0.0.1:7860`，端口已占用时不会重复启动）。日志写入 `data\fastsd-webui.log`。`compose.yaml` 里 `fastsd-api`、`fastsd-webui` 的服务定义保留但已不再使用，不要用 `docker compose up` 启动它们。

启动记录在 `data/startup.log`，AIChat 输出在 `data/server*.log`。可运行 `docker compose logs fastsd-api fastsd-webui` 查看 FastSD CPU 日志。如果移动了 LM Studio，可设置用户环境变量 `AICHAT_LM_STUDIO_EXE`。

## 多轮改图

1. 在默认的「自动」模式输入「生成一张红色陶瓷杯的照片」。
2. 图片出来后，在同一会话输入「改成蓝色」。服务把上一张图的原始 JPEG 字节编码成 Base64，和这次输入的指令一起发给 FastSD CPU 的 `edit_image`。
3. 再输入「把手去掉」会基于蓝杯继续修改。若要从红杯开始另一条修改路线，点红杯下方的「基于此图修改」。

每轮成图和它使用的原图关系都会保存在会话中。也可通过输入框左下角手动选择「文字」「生图」或「改图」。文字模式把本会话的文字上下文传给 LM Studio。FastSD CPU 每次生成一张 512 × 512 图片，CPU 耗时视模型和机器而定。

## 图片存储

JPEG 保存在 AIChat 专用的 MinIO 私有桶 `aichat-images`。SQLite 保存会话、原图引用和 MinIO 对象键。改图时服务端从 MinIO 读取原图并发送给 FastSD CPU。

Docker Compose 项目名是 `aichat`，持久卷名是 `aichat_minio-data`。MinIO API 在 `http://127.0.0.1:9310`，控制台在 [http://127.0.0.1:9311](http://127.0.0.1:9311)。本机的 `.env` 保存 S3 地址 `MINIO_ENDPOINT`、桶名 `MINIO_BUCKET`，以及控制台和 SDK 共用的 `MINIO_ACCESS_KEY` 和 `MINIO_SECRET_KEY`。在新机器部署时，请先在 `.env` 设置随机凭据，再启动 Docker Compose。若修改 `MINIO_API_PORT`，同步调整 `MINIO_ENDPOINT`。

`imageUrl` 和 `downloadUrl` 是有效期 24 小时的 MinIO 签名地址。重新查询会话可刷新链接。默认地址只能在本机打开。

## 技能

在聊天输入框点「附技能包」，选择 `SKILL.md`、技能文件夹、ZIP 或 ZIP 格式的 `.skill` 文件并发送。检查回复里的预览后，点「确认安装」或在同一会话回复「确认安装」。可以从 Codex、Cursor、WorkBuddy 等平台复制包含 `SKILL.md` 的技能目录。导入时读取 YAML 中的 `name` 和 `description`，并保存正文及 `references/`、`assets/`、`templates/` 中支持的文本资料。技能按账号保存，同名重新导入会更新该技能。

AIChat 先用名称和描述自动匹配，命中后把技能正文和参考资料交给本地模型，并在回复上方显示技能名称。也可在输入开头用 `$技能名` 指定，或发送「查看已安装技能」查询当前账号的技能。技能支持文字回复和生图提示，调解话术的原文直出由知识库直接处理。平台专用插件、终端命令和导入包里的可执行脚本需要各自平台的运行环境。对 Cursor 的 `.mdc` 项目规则，可先整理成带 `name` 和 `description` 的 `SKILL.md`。

也可以直接发送「帮我生成一个整理周报的技能」。LM Studio 在对话里返回可编辑的 `SKILL.md` 草稿，编辑完后点「确认安装」。

## 调解话术知识库

例如输入「邻居晚上太吵，我该怎么和他说？」或「调解开场怎么说？给我两句原话」。应用会用 BGE-small-zh-v1.5 检索，并把匹配的 Excel 条目交给本地 LM Studio 组织答案。明确要求原话时，直接返回表里的原句。展开回答下方的「调解话术参考」可以看到原文、工作表和行号。「换个更委婉的说法」等追问会沿用当前调解场景。普通聊天和生图请求直接走各自的流程。

Milvus 在 Docker Desktop 中运行，地址为 `http://127.0.0.1:19530`，使用持久卷 `aichat_milvus-data`。应用通过 `aichat_mediation` 集合别名进行余弦相似度检索，Top K 为 3。经过相关性过滤后，本轮可能使用少于 3 条片段。需要重新导入或换电脑时，先启动 Milvus，再准备向量模型并导入：

```powershell
npm ci
docker compose up -d milvus
lms get 'https://huggingface.co/CompendiumLabs/bge-small-zh-v1.5-gguf' --gguf --yes
lms load text-embedding-bge-small-zh-v1.5 --gpu off --identifier text-embedding-bge-small-zh-v1.5 --yes
npm run rag:import -- 'D:/LenovoQMDownload/基层矛盾纠纷调解通用话术.xlsx'
```

省略文件参数会使用上面的默认位置，也可通过 `.env` 中的 `RAG_WORKBOOK` 指定。新集合导入并校验成功后，应用才切换到该集合。可用 `LM_STUDIO_EMBEDDING_MODEL` 更换向量模型，改后需要重新导入。若从旧版升级，`npm run rag:import -- --from-sqlite` 可复用 `data/knowledge.sqlite` 内已有的向量。

可通过 `MILVUS_URL`、`MILVUS_DB`、`MILVUS_COLLECTION` 和 `MILVUS_TOKEN` 连接自定义的 Milvus。若改用 Compose 的 `MILVUS_PORT`，同步更新 `MILVUS_URL`。

## 接口

打开 [AIChat](http://127.0.0.1:3190) 可登录或注册。注册成功会直接进入聊天页。右上角显示当前用户名，可在这里退出登录。每个账号拥有自己的会话、消息和图片入口。

`npm run auth:admin` 可从标准输入或 `AICHAT_ADMIN_PASSWORD` 创建本地 `admin` 账号，并将旧版中尚未归属的会话交给它。重复运行会保留现有密码。密码以带盐的 scrypt 哈希存储。

- `POST /api/auth/register` 或 `POST /api/auth/login` 接收 `{ "username": "用户名", "password": "密码" }`，返回 `user` 并设置会话 Cookie。客户端在后续请求中携带该 Cookie。
- `GET /api/auth/session` 返回当前 `user`，未登录时返回 `null`。`POST /api/auth/logout` 撤销当前会话。
- `POST /api/conversations` 接收 `{ "prompt": "第一条消息" }`，创建会话。
- `GET /api/conversations` 返回会话列表。`GET /api/conversations/{id}` 返回会话及所有轮次。
- `PATCH /api/conversations/{id}` 接收 `{ "title": "新名称" }`，更新当前账号的会话名。`DELETE /api/conversations/{id}` 删除会话及其消息，并异步清除 MinIO 中关联的图片。正在处理的会话返回 `409`。
- `GET /api/skills` 列出本账号的技能。`POST /api/skills` 接收 `{ "files": [{ "path": "SKILL.md", "content": "…" }] }` 或 `{ "archive": "BASE64" }`。`POST /api/skills/draft` 接收 `{ "prompt": "技能要求" }`，返回草稿 `content`。启用的技能通过 SSE `skill` 事件返回，并随轮次保存。
- `POST /api/conversations/{id}/messages` 接收 `{ "prompt": "改成蓝色", "mode": "auto" }`。可传入 `sourceImageId` 指定同一会话的原图轮次。响应为 SSE，先发出 `accepted`，接着发送 `mode`、`status` 及文本 `delta` 或 `image`，最后发送 `done` 或 `error`。图片事件及最终轮次包含 MinIO 的 `imageUrl` 和 `downloadUrl`。调解话术请求在正文前另发 `sources`，会话历史会保留参考条目。
- 同一消息接口可用 `skillBundle` 附上与 `POST /api/skills` 格式相同的技能包，`done.turn.skillInstall` 返回待确认预览。可通过 `skillConfirmationId` 指定同一会话中的预览轮次，携带编辑后的 `skillDraft` 安装生成的技能。安装成功时发出 `skill-installed` 事件，包含原预览轮次的 `turnId` 和更新后的 `skillInstall`。
- `GET /api/images/{id}` 会重定向到新签发的 MinIO 图片链接。加上 `?download=1` 获取下载链接。

### 接入 Bencher

在 Bencher 的 AIChater 业务里，给每个评测接口的请求头填入登录会话的 `Cookie: aichat_session=<值>`。AIChater 会使用该账号的澄清配置和知识库权限。配置 Cookie 时移除请求上的 Authorization 头，登录会话过期后更新 Cookie。容器部署可使用 `http://host.docker.internal:3190`。可通过 AIChater 的 `AICHAT_EVALUATION_HOSTS` 配置调用地址，默认包含 `localhost`、`127.0.0.1` 和 `host.docker.internal`。

同一轮对话的首问和澄清续答共用 `traceId`。SSE 的 `clarification_required`、`done` 和 `error` 事件携带 `spans`，Bencher 可用 `parentSpanId` 展示模型、检索和工具调用的层级。Span 保存在本地 SQLite，`/api/traces/{traceId}` 沿用业务轨迹的账号权限。

现有 Bearer Token 接入继续可用。账号评测 Token 使用对应用户的数据，通过 `AICHAT_EVALUATION_TOKEN` 配置的服务 Token 使用独立评测账号。

| 请求 | 用途 |
| --- | --- |
| `POST /api/evaluation/conversations` | 接收 `{"prompt":"会话名称"}`，返回 `conversation.id`。 |
| `POST /api/evaluation/conversations/{id}/messages` | 接收与页面聊天相同的消息请求体，直接返回 SSE。 |
| `GET /api/evaluation/images/{turnId}` | 读取评测账号生成的 JPEG。图片轮次的 `turn.imageUrl` 指向此接口。 |

创建会话路径使用上表第一条，提交路径使用 `/api/evaluation/conversations/{{session.conversation.id}}/messages`。结果方式选「SSE（提交请求直接返回）」，成功和失败事件分别填 `done`、`error`。文字和图片分别映射到 `turn.text`、`turn.imageUrl`，图片编码选「同源 URL」。

### 澄清交互

点击侧栏底部的账号区域，在菜单中打开「澄清规则」查看列表。可新增规则，也可在对应行编辑或删除规则。新增和编辑在表单弹窗中保存，删除需要确认。在「澄清配置」选择业务规则或混合模式，通过「澄清规则」下拉列表勾选一条或多条规则。列表显示前五条，其余可滚动查看。勾选后页面显示规则名称。启用并保存配置后，发送消息会自动检查所选规则。规则适用于文本答问，无需挂载知识库。若提问已经包含任一「有效回复关键词」，会跳过对应规则。多条规则命中时按管理页的列表顺序澄清。

新增和编辑规则时填写规则名称、触发关键词、问句和回复方式等内容。选择规则后，点击「澄清配置」中回显的规则名称，即可设置该规则的触发时机、命中方式和有效回复关键词。点击「确定」后，通过「保存澄清配置」应用修改。所选规则的触发关键词以规则页最近保存的值为准，聊天的新一轮会使用这些值匹配。「默认触发时机」和「默认命中方式」用于初始化新规则，已有规则沿用各自的设置。

聊天需要澄清时，问句和编号选项显示在当前消息内。点击选项即可提交，允许自由输入时可在同一张卡片内填写回复。有选项时，自由输入框标为「其他」。点击卡片右上角的 × 可切回普通聊天。原消息中的「回复澄清」可继续待回复的问题。

在「澄清规则」点击「导入」，可下载 Excel 可打开的 CSV 模板。每行填写一条规则，必填列为「规则名称」「业务问句」「触发关键词」。关键词用逗号分隔，固定选项可在同一单元格内换行或用分号分隔。未填写触发时机或命中方式时，使用「澄清配置」中已保存的默认值。可拖入或选择 CSV、XLSX 文件，Excel 文件读取第一张工作表。导入后每条规则回显为待保存的一行，点击「保存导入规则」后即可在「澄清配置」中选择使用。

每条规则可以启用「关键词优先，模型语义匹配兜底」。关键词未命中时，模型从开启了语义匹配的规则里选择语义一致且需要澄清的一条。结果中的 `matchSource` 为 `keyword` 或 `semantic`。需要结果稳定的回归用例可使用关键词匹配。

例如新增「确认通知对象」，触发关键词填「写通知，起草公告」，问句填「这份通知发给谁？」，固定选项填「全体员工」和「门店负责人」。发送「帮我写通知，周五暂停营业」即可测试。有效回复关键词也填这两项时，「帮我给门店负责人写通知」会直接执行。

| 配置 | 可选方式 |
| --- | --- |
| 判断方式 | 「业务规则」使用配置好的业务规则。「模型判断」自动判断是否需要澄清并生成问句，有合适的选项时同时提供选项与自定义输入。混合模式命中所选规则时按规则澄清，未命中时直接由 AI 回答。 |
| 规则触发时机 | 每条业务规则可选择「开始执行任务前」「执行中」或「开始执行任务前或执行中」。普通文本答问的执行中澄清发生在任务准备及可选检索之后、生成回答之前。一轮内已经得到有效回复的规则会跳过后续检查。 |
| 问题来源 | 业务固定问句、模型润色业务问句、模型生成问句。新建或编辑采用模型生成问句的规则时，备用业务问句可留空，生成失败时使用通用问句。 |
| 选项来源 | 业务固定选项、模型生成选项。 |
| 回复方式 | 仅选择、仅自由输入、选择或自定义输入。 |
| 继续追问 | 按配置继续追问或结束当前任务，每轮最多 1–10 次。达到上限且仍需追问时，任务以明确的错误提示结束。 |

当消息需要澄清时，SSE 发出 `clarification_required` 并结束该次响应。事件包含 `conversationId`、`turnId`、`clarificationId`、`questionKey`、`question`、`options` 和 `allowFreeText`。每个选项包含临时 `id`、文案 `label` 和业务值 `value`。回复时向同一个消息接口提交如下请求之一。

```json
{"clarificationId":"本次事件返回的 ID","answer":{"optionId":"本次选项返回的 ID"}}
```

```json
{"clarificationId":"本次事件返回的 ID","answer":{"text":"6 月 1 日到 6 月 15 日"}}
```

回复后沿用原来的 `turnId`，继续返回 SSE。连续追问会生成新的 `clarificationId`，完成后收到 `done`。订单查询的候选数和实际命中的订单号可从 `done` 事件的 `process` 读取。提交 `{"clarificationId":"…","cancel":true}` 可以结束待澄清任务。

澄清事件的 `phase` 标识「执行前」或「执行中」，取值为 `before_execution` 或 `during_execution`。订单查询出现多笔匹配时，先发出 `execution_step`，其中 `step.name` 为 `order:search`，再发出带 `candidateCount` 的澄清事件。选定订单后以原轮次继续，最终过程包含 `order:query` 及命中的订单号。

调解话术的 `sources` 事件包括 `sources`（检索来源）和 `modelSources`（实际交给模型的片段）。`done.turn` 和会话查询的 `turns` 同样包含这两个字段。`modelSources` 按发送给 LM Studio 的顺序排列，每项包含 `chunkId`、从 1 开始的 `position`、原始正文 `text`、`category` 和 `scenario`。片段 ID 由工作簿、工作表和片段内容生成，相同片段重新导入后 ID 一致。

直接返回表内原话时，`sources` 提供带 `chunkId` 的片段，`modelSources` 为 `[]`。普通对话和升级前未记录模型片段的轮次返回 `modelSources: null`。

文本上游使用 LM Studio 的 [Chat Completions API](https://lmstudio.ai/docs/developer/openai-compat/chat-completions)。图片上游使用本机 FastSD CPU 的 `/api/generate`。
