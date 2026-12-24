# 安装与运行

## 这套服务由什么组成

用户在个人助手的主聊天发送消息。**Router** 判断每条消息属于哪个任务，程序发送回执。**Worker** 负责完成任务、澄清和交付，也可以派出**子代理**并行工作。Router、Worker、子代理都是 `@earendil-works/pi-durable` 里的对话，每一步都落盘。

```
用户 ── Router（每个用户一个对话，不执行任何命令）
          │  Engine：任务的规则和状态
          ▼
        任务（每个任务一个 Harness）
          ├─ Worker：任务的主对话，位置在任务开始时确定，之后不变
          └─ 子代理：最多 SUPERPI_SUBAGENTS 个，每个在指定的“机器 + 目录”上工作
```

读写文件、执行命令都发生在**机器**上，由 `@earendil-works/pi-env` 的 daemon 完成；对话本身（模型调用、每一步的记录）始终在服务 Pod 里。机器有两种，区别只在服务怎么够到那台机器上的 daemon。服务从不主动连接用户自己的电脑，也不保存任何能登录用户电脑的密钥：

| 机器 | 是什么 | 怎么连 | 什么时候用 |
| --- | --- | --- | --- |
| `cloud`（云端环境） | 部署自带，每个用户一个隔离的 Linux 工作区 | 服务 Pod 用 SSH 连执行 Pod | 没有指定机器的任务默认在这里执行 |
| 设备 | 用户自己的电脑，装了连接程序 | 电脑主动连到服务器的网页端口（WebSocket，里面是端到端 TLS），不需要开放任何端口 | 任务涉及那台电脑或上面的文件时，Worker 派子代理过去 |

部署后集群里有两组 Pod：

| | 服务 Pod（`superpi`） | 执行 Pod（`superpi-exec`） |
| --- | --- | --- |
| 运行的东西 | 网页、Engine、所有对话 | sshd，以及用户任务的命令 |
| 模型的 key、用户数据 | 有 | 没有 |
| 能访问的网络 | 模型、其他 Pod；网页和设备经入口代理进来 | 只有公网和域名解析 |
| 安全配置 | 默认 seccomp，无任何权限 | 无任何权限；关闭 seccomp 和 AppArmor、使用独立的用户命名空间（bwrap 建沙箱需要） |

服务 Pod 里不执行任何用户命令。

入口代理 `superpi-proxy` 使用两个 Nginx 副本，配置在 `deploy/proxy/nginx.conf`。浏览器和设备通过 `SUPERPI_PORT` 访问其中任一副本，由它转给就绪的服务 Pod。

- 网页请求、文件上传下载和 `/api/events` 的事件推送原样转发，不缓冲，不限制上传大小（大小由服务自己限制）。
- `/device/connect` 转发 WebSocket 升级，设备的长连接经过它；`/device/peer` 是 Pod 之间互相找设备用的，从外面访问一律 404。
- 来源地址由它填进 `X-Forwarded-For`（请求自带的同名头被覆盖），服务 Pod 按这个地址计算短信、图形验证码、密码尝试的限制（`PROXIED=1`）。
- 网络策略保证只有入口代理和服务 Pod 自己能连到服务 Pod 的 8080 端口，集群里的其他 Pod 伪造不了来源地址；入口代理只能访问服务 Pod 和域名解析。
- 它以普通用户运行、根文件系统只读、不记录访问日志（地址里有用户的文件名）。

入口代理现在只提供 HTTP。对公网提供服务之前必须加上 HTTPS（域名和证书）：否则密码、登录 Cookie 在网络上是明文。设备连接里面那层 TLS 不受影响，但网页受影响。

## 部署到服务器

### 前提

- 服务器上已部署单节点 Kubernetes，登录用户能用 `kubectl` 和 `sudo`。支持 K3s 自带的 containerd，以及用 kubeadm 安装、节点上有 `ctr` 的 containerd 集群。
- `deploy/install.sh` 在 K3s 上用 `k3s ctr`。在 kubeadm 上，它从 `/var/lib/kubelet/instance-config.yaml` 读取运行时地址，把镜像导入 `k8s.io` 命名空间。DGX Spark 使用 `/run/superpi-k8s/containerd.sock`，由 `superpi-containerd.service` 管理。可用 `sudo crictl images` 核对镜像。
- 安装用的机器上有 Docker、`git`、`ssh`，能 SSH 到服务器，CPU 架构和服务器一致（镜像在本机构建后传过去）。
- 所有 Pod 都在这一台服务器上：它们共用服务器上的目录。
- 要提供云端环境（`SUPERPI_EXEC_PODS` 不为 0），集群还需要支持 Pod 的用户命名空间（`hostUsers: false`）、`procMount: Unmasked` 和网络策略，并且节点允许 `/usr/bin/bwrap` 创建用户命名空间。DGX Spark 在 Ubuntu 内核 6.17 上验证过 K3s v1.36.5（containerd 2.3.4）和 kubeadm Kubernetes v1.36.8（containerd 2.2.1、Calico v3.33.1）。

### 安装、升级、改参数

都是同一条命令：

```bash
cp .env.example .env      # 第一次：填写服务器地址、用户名、密码、模型的 key，按需调整其余参数
deploy/install.sh         # 可以带一个参数指定别的配置文件：deploy/install.sh prod.env
```

脚本做的事：

1. 检查 `.env` 里的参数和服务器上的端口占用。
2. 构建服务镜像并导入服务器；执行镜像只在 `deploy/exec/` 有变化时重新构建；入口代理用官方的 `nginx` 镜像，服务器上没有时从本机带过去。
3. 创建数据目录、备份目录、工作目录，并设好属主和权限。
4. 第一次安装时生成执行 Pod 用的两对 SSH 密钥，存成集群里的 Secret。
5. 应用全部资源，等待滚动更新完成。参数有变化时服务 Pod 逐个重启，进行中的任务由其他 Pod 接手；`deploy/proxy/nginx.conf` 有变化时入口代理换新（新的就绪后旧的才退出，网页和设备的长连接会断开并自动重连）。

### 单节点弹性部署

应用和执行层各由一个 HPA 独立控制。服务 Pod 共享节点本地的 SQLite 租约库，按 StatefulSet 名称前缀发现同组副本。每 5 秒登记一次心跳，30 秒失效。退出时立即撤销登记，其他副本仍可通过过期的任务租约找到已退出的持有者。此布局依赖同一台机器上的 `hostPath`。增加节点前需重新设计存储、镜像分发和调度约束。

首次启用前，确认 Metrics Server、Prometheus Operator 和 Prometheus 可用。Prometheus 应在 `monitoring` 命名空间运行，具有标签 `app.kubernetes.io/name=prometheus`，并发现应用命名空间下的 PodMonitor。两个工作负载在内部端口 9091 提供聚合数值。入口代理不转发该端口。

先检查 `kubectl get apiservice | grep custom.metrics`。已有适配器时，合并 [指标映射](deploy/adapter-values.yaml) 中的两条指标规则，保留集群已有的其他配置。空集群使用下列 Helm 配置。根据现有 Prometheus Service 调整 URL，并准备由集群信任的 CA 签发、包含 `superpi-metrics.monitoring.svc` 的服务证书。私钥和证书保存在仓库外。

```bash
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm upgrade --install superpi-metrics prometheus-community/prometheus-adapter \
  --version 5.3.0 -n monitoring --atomic --wait -f deploy/adapter-values.yaml \
  --set tls.enable=true --set-file tls.ca="$TLS_DIR/ca.pem" \
  --set-file tls.certificate="$TLS_DIR/tls.pem" --set-file tls.key="$TLS_DIR/tls.key"
kubectl wait --for=condition=Available apiservice/v1beta1.custom.metrics.k8s.io --timeout=120s
```

设置 `SUPERPI_AUTOSCALE=1` 后运行安装脚本。DGX 的应用范围为 2–6，执行范围为 2–8，代理固定为 2。部署时保留已扩出的副本。关闭弹性模式后安装脚本会移除对应的 HPA 和 PodMonitor，恢复配置的固定副本数。

| 触发指标 | 每个副本的初始目标 |
| --- | --- |
| 应用 `superpi_active_tenants` | 活跃用户数达到配置容量的 70%，容量 8 时目标为 5.6 |
| 执行 `superpi_running_commands` | 4 个占用 SSH 命令通道的会话。一个 pi-env daemon 内部可以执行多项操作 |
| 两层的 CPU | 每副本平均 2 核。HPA 采用业务指标和 CPU 建议值中较大的副本数 |

Prometheus 每 10 秒采样。HPA 每 30 秒最多增 2 个，缩容稳定窗口 300 秒，每 120 秒最多减 1 个。采样、调度和容器启动需要时间，突发流量仍可能出现 503。最大副本数限定扩容范围，主机的 CPU、内存和磁盘仍由全部工作负载共享。

服务 Pod 收到终止信号后停止收新连接，最多等待 10 秒让当前工作结束，再通过原有租约移交未完成的任务。执行 Pod 的 preStop 先停止接收新命令，再等待现有会话释放共享文件锁，最长 1800 秒。执行 Pod 总终止宽限为 1860 秒。客户端断开、超时或强制删除仍可能中断命令。排查时先区分正常退出与异常重启。

```bash
kubectl -n super-pi get hpa,sts,deploy,podmonitor
kubectl -n super-pi describe hpa superpi superpi-exec
kubectl -n super-pi get events --field-selector=reason=SuccessfulRescale
kubectl get --raw '/apis/custom.metrics.k8s.io/v1beta1/namespaces/super-pi/pods/*/superpi_active_tenants'
kubectl get --raw '/apis/custom.metrics.k8s.io/v1beta1/namespaces/super-pi/pods/*/superpi_running_commands'
```

刚发布时可能短暂显示 `<unknown>`。若持续没有数据，依次检查 PodMonitor 选择范围、抓取目标、适配器日志及其服务证书。变更版本前记录 HPA 和镜像，回退时先解除 HPA 控制，再一起还原镜像、配置和副本。旧应用使用静态 `PEERS`，需同步还原名单。

### 参数

`.env` 里的每个参数都必须填写，`.env.example` 里有默认值和注释。`.env` 含有密码和 key，不进仓库。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `SUPERPI_SERVER`、`SUPERPI_SERVER_USER`、`SUPERPI_SERVER_PASSWORD` | 无 | 服务器地址和登录信息；密码用于 SSH 和 sudo |
| `SUPERPI_SSH_INTERFACE` | 空 | 仅 Mac 发布连接使用。指定 en0 时通过该网卡访问服务器，默认使用系统路由 |
| `SUPERPI_SSH_HOST_KEY_ALIAS` | 空 | 使用 known_hosts 中已核验的主机记录进行严格校验，连接目标仍为 SUPERPI_SERVER |
| `SUPERPI_AUTOSCALE` | 0 | 设为 1 开启 HPA，依赖上述自定义指标 |
| `SUPERPI_PODS` | 2 | 服务副本数，弹性模式下为下限 |
| `SUPERPI_MAX_PODS`、`SUPERPI_EXEC_MAX_PODS` | 6、8 | 应用和执行层的弹性副本上限 |
| `SUPERPI_CAPACITY` | 8 | 每个服务 Pod 的活跃用户容量 |
| `SUPERPI_WORKERS` | 6 | 每个用户最多同时运行的 Worker 数（一个任务一个）；超出的任务排队 |
| `SUPERPI_SUBAGENTS` | 4 | 每个任务同时最多有几个子代理；Worker 归档一个不再需要的，才能再派一个 |
| `SUPERPI_DAILY_USD` | 5 | 每个用户每天的模型费用上限（美元）。Router、Worker、子代理、项目的负责人和成员、记忆的每次模型调用都按模型标价记到这个用户当天的用量里（一天按 UTC 算，北京时间早上 8 点起）；到了上限，当天不再接这个用户新的消息、不再开始新的任务，已经在做的会做完。不填就不限制。用户在「账号」里能看到自己当天的用量 |
| `SUPERPI_IDLE_SECONDS` | 5 | 用户没有进行中的事多少秒后从内存里释放 |
| `SUPERPI_CPU_REQUEST`、`SUPERPI_CPU_LIMIT`、`SUPERPI_MEMORY_REQUEST`、`SUPERPI_MEMORY_LIMIT` | 250m、2、256Mi、1Gi | 每个服务 Pod 的资源申请值和上限 |
| `SUPERPI_DATA_DIR` | `/data/superpi` | 服务器上的数据目录 |
| `SUPERPI_BACKUP_DIR` | `/data/superpi-backup` | 服务器上的备份目录 |
| `SUPERPI_BACKUP_SCHEDULE`、`SUPERPI_TIMEZONE`、`SUPERPI_BACKUP_KEEP` | 每天 3 点、`Asia/Shanghai`、7 | 备份时间（cron 格式）、时区、保留份数 |
| `SUPERPI_EXEC_PODS` | 2 | 执行副本数，弹性模式下为下限，0 表示不提供云端环境 |
| `SUPERPI_EXEC_CPU_REQUEST`、`SUPERPI_EXEC_CPU_LIMIT`、`SUPERPI_EXEC_MEMORY_REQUEST`、`SUPERPI_EXEC_MEMORY_LIMIT` | 250m、4、256Mi、8Gi | 每个执行 Pod 的资源；所有用户的命令共用 |
| `SUPERPI_WORK_DIR` | `/data/superpi-work` | 服务器上存放用户云端文件的目录；必须在数据目录和备份目录之外 |
| `SUPERPI_PORT` | 30080 | 对外端口（入口代理的端口），网页和设备共用，范围 30000–32767 |
| `SUPERPI_DEVICE_URL` | `ws://<SUPERPI_SERVER>:<SUPERPI_PORT>/device/connect` | 设备访问服务的地址，写进安装包。设备和网页共用 `SUPERPI_PORT`；入口前面还有一层做 HTTPS 时填 `wss://<域名>/device/connect`；改了它之后只对新下载的安装包生效；`none` 表示不开放设备连接 |
| `SUPERPI_NAMESPACE` | `super-pi` | Kubernetes 命名空间。换命名空间、端口和目录可以在一台服务器上并存多套 |
| `SUPERPI_ADMIN_PHONES` | 无 | 管理员的手机号，多个用逗号分隔；管理员可以查看、停用、删除成员 |
| `SUPERPI_SMS_URL`、`SUPERPI_SMS_SECRET` | 无 | 发验证码的短信网关的地址，和调用它用的密钥 |
| `SUPERPI_SMS_DAILY` | 1000 | 整套服务一天最多发出的验证码短信条数 |
| `DEEPSEEK_API_KEY`、`OPENAI_API_KEY`、`LLM_*` | 无；`LLM_DEFAULT` 为 `deepseek/deepseek-flash` | 各家模型的 key，和哪个位置（Router、Worker、子代理、记忆）用哪个模型、思考多深；写法见 `.env.example` 的「模型」一节和下面「服务进程读的环境变量」。DeepSeek 的 key 也给搜索、网页抓取、OCR 三个工具用，按次计费 |

生效中的参数（不含密钥）可以在服务器上查看：`kubectl -n super-pi get configmap superpi -o yaml`。

## 使用

打开 `http://<服务器地址>:<SUPERPI_PORT>`。没有登录的浏览器被带到登录页。

### 登录

一个成员就是一个用户（租户），用手机号（中国大陆）识别。任何人都可以注册：

- **短信验证码登录**：输入手机号和图形验证码，收到 6 位短信验证码（5 分钟内有效，输错 5 次作废）。没有注册过的手机号验证后自动注册。
- **密码登录**：用手机号或用户名加密码。连续输错 5 次，这个账号的密码登录锁定 15 分钟，短信验证码登录不受影响。
- **忘记密码**：用图形验证码和短信验证码设置新密码，其它浏览器上的登录全部退出。

**图形验证码**。获取短信验证码（登录、忘记密码）之前，要先输入图片里的 4 个字符（不分大小写，不含容易混淆的 0、1、I、O）。一张图 5 分钟内有效，回答一次就作废，答对答错都换一张；点图片也换一张。同一个来源地址一分钟最多取 60 张。已经登录的人做二次确认时发短信不需要图形验证码。

**完善资料**。第一次登录的人（包括用 `people.ts add` 预先添加的）进入页面之前要填一次资料：用户名（3–32 位，字母、数字、下划线或中文，不能全是数字，不分大小写，不能和别人重复）、昵称、密码（至少 8 位）和确认密码、邮箱、工作单位，以及选填的了解渠道。填完后其它浏览器上的登录全部退出。没填完的人打开页面会回到这一步；离登录超过 10 分钟还没填的，要重新登录再填。

登录后浏览器拿到一个签名的 cookie，脚本读不到它；服务端只保存令牌的 SHA-256 哈希。30 天没有使用的登录自动失效。每个人在“账号”面板里看到自己登录过的浏览器，可以逐个结束，结束后那个浏览器立刻退出。

**二次确认**。添加设备、下载设备安装包、把设备交给项目、设置或修改密码，要求这次登录在最近 10 分钟内验证过身份（刚登录算验证过）；否则页面弹出“验证身份”，用短信验证码或密码确认后继续。

**短信的限制**。同一个手机号 60 秒一条、一天 10 条；同一个来源地址一小时 20 条；整套服务一天不超过 `SUPERPI_SMS_DAILY` 条。登录失败时不透露手机号是否注册过。

**管理员**是 `SUPERPI_ADMIN_PHONES` 里列出的手机号，不存在数据库里，改配置后重新运行安装命令即生效。管理员在“账号”面板里看到所有成员，可以停用、启用、删除：停用后对方立刻退出登录，不能再登录；删除后这个手机号再登录就是一个新成员。停用和删除都不动成员的数据（`<数据目录>/<用户 id>`）。

部署的人还可以在任意一个服务 Pod 上运行：

```bash
kubectl -n super-pi exec superpi-0 -- node --no-warnings src/people.ts <命令>
```

| 命令 | 作用 |
| --- | --- |
| `list` | 列出成员：id、手机号、是否管理员、是否停用、登录数、昵称、用户名 |
| `add --phone <手机号> [--name <名字>] [--id <用户 id>]` | 预先添加一个成员；`--id` 指定一个已有用户目录的 id，让这个手机号接着用那个用户的数据 |
| `token --person <id> [--label <说明>]` | 给程序用的令牌，请求时放在 `Authorization: Bearer <令牌>` 里；只显示这一次 |

### 消息输入

主对话、任务和项目使用同一个输入框。输入或粘贴 Markdown 时，标题、加粗和行内代码会直接显示排版效果。粘贴网页或文档时，字号会归入页面的标题或行内大小档位，外部字体和颜色不会带入。选中一段文字后按 `⌘B` 或 `Ctrl+B` 可切换加粗，`Shift+Enter` 换行，`Enter` 发送。

### 页面上的面板

- **任务**：每个任务的状态、结果和子代理。点开一个任务（或对话里它的卡片）是和它的 Worker 的对话：Worker 做过的每一步（思考、工具调用和结果，折叠着）、它告诉你的话，和你对它说的话在同一条流里，任务进行中会跟着更新。在这里写的话直接交给这个任务的 Worker，不经过助手：它正忙时做完手上这一步就看到，任务已结束或被你停止时由这句话接着做；回答只出现在这里，对话里只更新任务卡片。Worker 认为这句话不是它的事时交回给助手，助手在对话里回答。子代理的过程只能看。
- **机器**、**账号**。

### 研究项目

首次打开项目默认显示「团队对话」。切到「研究树」后，左侧显示任务分支、阶段回看和对应的成果与过程，右侧继续在同一个群聊中发消息。手机窄屏上下排列。浏览器按项目记住上次选用的视图。草稿、引用与指定成员在切换视图时保留，刷新页面会清空未发送的草稿。

选中节点可核对相关任务、答复、交付物和研究判断。回看旧阶段时，群聊仍显示最新消息。引用答复、链接或成果后，可在输入框取消引用，发送时会把带时间或版本的引用文字附在问题后。答复引用的外部链接只表示出处。已答复、假设得到支持和多份成果相互印证需要分别核对。点击项目名可管理约束、团队、预算和证据。

新建项目后，在「研究概览」设定研究问题和约束，或直接在对话里给负责人发消息。负责人可以按需创建常驻成员或临时复核成员。常驻成员保留本项目内的对话。一次性成员使用新的对话，工作结束后按任务号归档。用户可直接联系常驻成员，在「团队与资源」中调整空闲成员的位置、授权设备、归档和恢复会话。

- 「研究概览」可以回看历史版本。研究约束由用户维护。变更后，在途任务按派工时的判据收尾，未开始的旧派工退回负责人重新判断。授权和传输限制始终以当前设置为准。遇到版本冲突时请保留当前草稿，核对最新版本再合并。
- 若负责人填写了主结论，概览和历史版本中的证据状态就对应这句话。例如「有证据支持」可以指证据支持“未达到验收标准”。其他结论和适用范围保留在正文。旧记录仍按原样展示。
- 手动保存内容完全相同的已有版本会保留原判断。改写正文或更换研究约束后，新版回到「待验证」，旧主结论、依据和反证留在历史版本中。负责人要标记一条判断受质疑，须引用反证。概览根据该版本的引用显示「有正反证据」或「有反证」。缺少可用快照时需要重新核对来源。
- 负责人和常驻成员能看到各自任务对应的研究记录。只改约束或设备授权时，系统可以单独更新这些信息。临时成员的上下文不自动包含研究正文和已有结论，派工说明和所选附件仍可能透露已有结论。
- 忘记决定写在哪一版时，可以让负责人按原文中的站点名、签单号或关键词查本项目历版正文、主要结论和研究约束。负责人用 `document(query)` 查找区分大小写的连续字符串，按版本号可读全文。检索会返回已扫描的版本范围，每版最多展示一段预览。有 `nextBefore` 时仍有旧版本待查。历史约束只供回顾，当前权限和派工口径照常生效。
- 「成果与证据」能下载快照、查看方法与来源、引用文本片段追问、导出 JSON 清单。导出包含对话与文件位置，分享前请检查。快照需要分别下载。发给负责人的新附件按原件存档。直接发给成员的附件不会自动进入成果目录。
- 展开成果的「查看影响范围」可查已声明直接或间接使用该快照的交付物，以及当前研究记录引用的依据和反证。仅收到快照不会建立使用关系。成员在原机读取的输入另按同一设备授权、相对路径和可选校验值比较。原机信息由成员声明，系统不会为此上传原文件。仅凭同名、缺少引用或校验值相同都无法判定实验是否独立。查询不会触发重算。修订成果如果声明引用了上一次交接的副本，且暂存路径中的快照编号、文件名和校验值都吻合，界面会单列「成员报告使用了匹配的快照副本」。这类声明不能独立证明实际使用，也不会向后传播为间接依赖。
- 「研究过程」按任务定位当时的会话和执行设备。成员忙碌时收到的问题若只获得原任务的最终报告，会显示「未单独答复」。同一成员同时处理多项请求时，交付、同伴提问和作业检查点均需指明归属。
- 单独停止成员也会停止它的队列。移除成员或撤销设备授权时，受影响的负责人派工会汇总通知负责人。主动停止整个项目不会触发新派工。已提交的外部作业需要在来源系统核对，关联重试不会自动核验或取消外部作业。
- 成员用 `wait` 保存作业号或进度文件时，请勿包含凭据。到计划检查时间，若原设备无响应，系统从该时刻起最多再等 24 小时。任务页显示截止时间，已开始等待重连的任务沿用原期限。期间可追问或停止。原设备恢复并通过授权和响应检查后，成员会继续核对实际回执。等待期间系统不会自动重新提交作业。超时后成员收到「设备离线、外部状态未知」。
- 普通等待未填写作业引用时，不启动上述重连等待。继续同一份作业时，显式关联重试会沿上次交接找回最近的引用，重新检查来源授权，并阻止两名成员同时接手同一个检查点。
- 设备写入审批有 24 小时有效期，授权弹窗显示截止时间。服务重启保留原截止时间。超时后该步骤不会执行。单实例部署请保持 `POD_NAME` 和 `DATA_DIR` 稳定，重启后的服务才能在没有浏览器访问时认回原实例的在途任务。异常退出后需等旧租约失效。
- 项目累计预算按本版本启用后的模型计价估算。项目和账户均允许新工作时才会派工。已启动的任务仍可能产生费用。

同机成员共享项目目录。临时成员需要在创建它的负责人回合里接单。带快照的临时成员从本次独立输入目录开始工作，直接在该目录交付文件。上级目录可能仍可读取。严格独立复核应使用已经限制文件和命令访问的独立环境，简报和输入中也应避免透露预期结果。成员可以在自己的项目目录交付文件快照（单份最多 100 MiB），也可仅登记原机引用。跨机交接由系统按版本校验后放入独立输入目录，设备撤权不会追回已交付副本。若不希望从个人设备上传成果，在「研究概览」编辑研究约束，勾选「个人设备仅登记原机引用」。它限制成果工具，无法隔离 Shell、模型输入或网络，敏感资料应使用受控的设备环境。

`LLM_LEAD` 与 `LLM_MEMBER` 未填写时沿用 `LLM_WORKER`。`LLM_PERSONAL_WORKER` 只覆盖个人任务。原项目 Planner 的配置已退出使用。

### 技能

一个技能是一个带 `SKILL.md` 的目录，开头的 `description` 说明什么时候用。任务里的 Worker 和子代理在提示词里看到每个技能的名称和描述，用 `skills_read` 读全文。仓库 `skills/` 下的是内置技能，随镜像发布；`<数据目录>/<用户 id>/skills` 下的是这个人自己的技能，同名时以自己的为准。页面上目前没有查看和编写技能的入口。

`SKILL.md` 开头的元数据用两个独立的 `---` 行包围。`description` 支持单行和常用的 YAML 多行写法（`>`、`|` 以及附带 `+` 或 `-` 的形式）。多行描述的内容需用空格缩进，索引会将各行合并为一行，保留正文供 `skills_read` 按需读取。

```yaml
---
name: deliveries
description: >-
  按仓库登记规则核对发货清单，
  汇总不同状态的数量。
---
```

个人技能写入和单份附属文件读取上限为 64 KiB。技能正文与文件列表编码成 JSON 后若超过工具返回预算，会明确报错，可以拆分手册或精简文件清单。

### 长时间运行的程序

Worker 和子代理用 `terminal` 工具在所在机器上开终端，运行不会自己结束的程序（服务、监听、交互式工具），往里输入、读取输出。终端属于任务：任务结束时关闭，服务 Pod 重启时也会丢失。有程序在终端里运行的用户不会被释放。

任务结束后还要继续运行的程序，只能放在用户自己的机器上，由 Worker 用 `nohup … &` 之类的方式在后台启动。云端环境里不行：用户的沙箱随连接建立和结束，用户的任务都做完、被释放后，里面的进程全部结束，只有文件留下。

### 任务在哪里执行

任务开始时确定它所在的机器和目录，之后不变：有云端环境时是 `cloud`，否则是用户第一台已信任的机器。Worker 可以把子代理派到用户任何一台已信任机器的任何已有目录上，所以“在我的 Mac 上做某事”由 Worker 派一个子代理到 Mac 上完成。

- 机器之间网络不通，数据由 Worker 和子代理在消息里传递。
- 没有云端环境、也没有已信任机器的用户只能和 Router 对话。
- 任务所在的机器离线时任务排队，机器回来后自动开始。

页面右侧的“任务”面板显示每个任务所在的机器，以及它的每个子代理：名字、所在的机器和目录、正在做什么。

### 接入自己的电脑：安装连接程序

在页面左下角的“机器”面板里：

1. 在“添加设备”里填一个名称（工作目录可以不填，默认是那台电脑上的 `~/sciencelab`）。
2. 在设备卡片上选那台电脑的系统，点“下载安装包”。
3. 把安装包拷到那台电脑上，用要让任务使用的那个系统账号运行：
   - Linux、macOS：`tar xzf superpi-device-<名称>-<系统>.tar.gz && sh superpi-device-<名称>/install.sh`
   - Windows：解压后双击 `install.cmd`。
4. 安装程序先连一次服务器，成功后把自己装到 `~/.superpi-device/`（Windows 是 `%LOCALAPPDATA%\superpi-device\`），设成随系统启动，并等后台启动的程序连上服务器；没连上会说明原因在哪里看。面板里这台设备变成“在线”，点“测试连接”确认。

首次保存设备设置或更换目录后，服务会在设备在线时后台更新「机器概况」。也可以在设备面板手动刷新。采集进度和结果只在设备面板显示，不会创建会话或出现在近期工作里。在这台设备上工作的智能体可以读取最近一次成功采集的概况，刷新失败时会保留原有内容。

之后这台电脑开机联网就会自己连上来；连接断了会自动重连。卸载：在那台电脑上运行 `~/.superpi-device/superpi-device uninstall`，并在面板里删除设备。

**身份和加密**

- 安装包里有四样东西：服务器的设备地址、服务器证书的指纹、这台设备的编号、一个一次性注册码。注册码 24 小时内有效，只能用一次；服务端只保存它的哈希。每次点“下载安装包”都会生成新的注册码，之前下载的作废。
- 连接程序第一次启动时在那台电脑上生成自己的密钥（`device.key`，不会离开那台电脑）。第一次连接时用注册码把这把密钥绑定到设备；之后每次连接都要证明自己持有这把密钥，注册码不再有用。把安装包拷到第二台电脑上会被拒绝。
- 连接走网页的同一个端口，经过入口代理：外面是 WebSocket（`ws://`，或者前面有 HTTPS 时的 `wss://`），里面是连接程序和服务 Pod 之间端到端的 TLS 1.3，入口代理等中间环节看不到内容。连接程序只认安装包里那个指纹对应的服务器证书，其他证书一律不连；服务器证书在第一次启动时自动生成，保存在数据目录的 `devices/identity.pem`。
- 入口代理对 `/device/connect` 转发 WebSocket 升级，读超时 120 秒（服务端 45 秒没有消息就断开，设备每 15 秒发一次心跳）。在它前面再加一层代理做 HTTPS 时，那一层也要这样配置，示例见 `docs/design/device-websocket-transport.md`。
- 在面板里删除设备后，那台电脑上的连接程序再也连不上（在线的连接最多 15 秒后被断开）。换电脑或重装系统：重新下载安装包再安装一次，新电脑的密钥会替换旧的。
- 装了连接程序的电脑，等于允许这套服务以安装者的身份在上面执行任意命令。请用权限合适的账号安装。

**各系统的情况**

| 系统 | 自动启动方式 | 说明 |
| --- | --- | --- |
| Linux | systemd 用户服务；以 root 安装则是系统服务 | 非 root 安装后如果提示无法保持登录（linger），退出登录后连接会断，按提示运行一次 `sudo loginctl enable-linger <用户>`。没有 systemd 的环境要自己运行 `~/.superpi-device/superpi-device run` |
| macOS | 登录项（LaunchAgent） | 用户登录后启动。服务器在本地网络上时，macOS 15 及以后第一次会询问是否允许 `superpi-device` 访问本地网络，点“允许”后才连得上（没允许时日志里是 `no route to host`）；之后可以在“系统设置 › 隐私与安全性 › 本地网络”里更改 |
| Windows | 当前用户的开机启动项 | **尚未在真机上验证。** 命令通过 Git Bash 执行，需要先安装 Git for Windows；pi-env 在 Windows 上不支持交互式终端（`terminal` 工具不可用） |

连接程序的日志在安装目录的 `device.log`。

## 云端执行环境

`SUPERPI_EXEC_PODS` 个执行 Pod 共用服务器上的工作目录 `SUPERPI_WORK_DIR`，每个用户在里面有一个子目录。

**隔离**。服务 Pod 通过 SSH（端口 2222）连接执行 Pod，连接时带上用户 ID。执行 Pod 的 sshd 对每个连接强制执行 `deploy/exec/enter`，它用 bwrap 建一个沙箱，pi-env 的 daemon 和用户的命令都运行在沙箱里。沙箱里：

- 只有镜像自带的程序（只读）和这个用户自己的目录（挂载为 `/home/user`，工作目录是 `/home/user/workspace`）。
- 看不到别的用户的目录、sshd 的密钥、别的连接的进程。
- 没有任何权限，也无法获得权限。
- 连接断开时，沙箱里的所有进程一起结束。

**网络**。由两样东西共同保证，两者都只对执行 Pod 生效：

- 网络策略 `superpi-exec`（IPv4）：只允许服务 Pod 从 2222 端口进来；出去只放行域名解析和公网地址，集群、服务器、内网都访问不到。
- 初始化容器 `deploy/exec/ipv4-only`：去掉 Pod 网络里的 IPv6 地址。纯 IPv4 的集群仍会给每个 Pod 一个 IPv6 链路本地地址，通过它能访问到节点本身（K8s API、kubelet、sshd），而网络策略管不到这条路。sshd 启动前会检查 Pod 里确实没有 IPv6 地址，否则拒绝启动。

**密钥**。两对 SSH 密钥在第一次安装时生成，只保存在集群的 Secret 里（`superpi-exec-host`、`superpi-exec-client`），不落在安装机器上，也不进仓库。服务 Pod 只有登录用的私钥，执行 Pod 只有自己的主机密钥。

**镜像**。`deploy/exec/Dockerfile`：python3（含 pip、venv）、node、git、ripgrep、编译工具等。用户用 pip、npm 装的东西留在自己的目录里。要增减工具就改这个文件，再运行 `deploy/install.sh`。

**目前的限制**：

- 隔离的是文件和进程，不是网络：同一个执行 Pod 里的用户共用网络命名空间。一个用户的任务在 `127.0.0.1` 上启动的服务，落在同一个 Pod 上的其他用户的任务可以访问到。对不互信的用户开放之前需要先解决这一点。
- 所有用户的命令共用执行 Pod 的 CPU 和内存，没有单个用户的上限。
- 工作目录不在定时备份范围内。

## 数据

服务器上有三个目录，都是普通目录，删除部署或命名空间不会删除它们：

| 目录 | 内容 | 属主、权限 |
| --- | --- | --- |
| `SUPERPI_DATA_DIR` | 所有用户的聊天、任务、对话、机器登记和私钥；设备登记和服务器的设备证书 | 10001，0700 |
| `SUPERPI_BACKUP_DIR` | 数据目录的定时副本 | 10001，0700 |
| `SUPERPI_WORK_DIR` | 用户在云端环境里的文件 | 10002，0700 |

数据目录的结构：

```
<SUPERPI_DATA_DIR>/
  leases.sqlite                    哪个 Pod 正在运行哪个用户
  accounts.sqlite                  成员（手机号、用户名、昵称、邮箱、工作单位、了解渠道、密码的 scrypt 哈希）、登录（只有令牌的哈希）、还没用掉的短信验证码和图形验证码（只有哈希）、发送和输错的计数、给 cookie 签名的密钥
  devices/devices.sqlite           所有用户的设备：名称、绑定的密钥指纹、注册码的哈希、连接在哪个 Pod 上、设备报告的系统和工作目录
  devices/identity.pem             服务器在设备连接里用的私钥和证书，0600。丢失或更换后，所有设备都要重新下载安装包
  <用户ID>/                        权限 0700
    engine.sqlite                  Engine 的状态：任务、Router 的决定、聊天时间线、每个任务的子代理名单
    router/state.sqlite            用户和 Router 的那一个对话
    tickets/<任务ID>/state.sqlite  一个任务里 Worker 和子代理的对话，逐步保存
    projects/<项目ID>/PROJECT.md   旧项目的初始文档，新修订存入 engine.sqlite
    projects/<项目ID>/evidence/    项目快照，索引随项目会话持久化
    projects/<项目ID>/state.sqlite 项目团队的持久化会话、聊天和研究树
    memory/memory.sqlite           跨任务的记忆：每个任务的记录、用户档案、用户要求记住的事
    skills/<技能名>/SKILL.md       这个用户自己写的技能
    ssh/config                     连接云端环境时带上这个用户的 ID
    ssh/known_hosts                执行 Pod 的主机公钥
```

工作目录的结构：`<SUPERPI_WORK_DIR>/<用户ID>/home/` 是沙箱里的 `/home/user`，`<用户ID>/tmp/` 是沙箱里的 `/tmp`。

一个用户同一时刻只由一个服务 Pod 打开。任务的 Harness 只在任务有事要做时打开，停下后关闭。

### 启用研究团队

开发环境从空的数据目录和工作目录启动。新版不导入旧 Planner 的聊天、工单、角色和摘要，也不会生成旧项目归档。仅包含个人任务、项目表为空的旧库可继续使用。发现不兼容的旧项目时，该租户会在恢复任务前停止打开并提示使用新目录，服务不会自行删除数据库。

开发时清空一次测试数据与日常的记忆功能相互独立。重启会保留当前团队和个人记忆。复用旧的远端画像绑定会重新加载对应画像，测试时应使用独立绑定或留空。

### 备份与恢复

备份任务按 `SUPERPI_BACKUP_SCHEDULE` 把整个数据目录复制到 `<备份目录>/<时间>/`。数据库由 SQLite 导出，是某一时刻的一致状态；超过保留份数的最旧副本自动删除。备份和数据在同一台服务器上，防误删，不防磁盘或整机故障。

```bash
kubectl -n super-pi create job --from=cronjob/superpi-backup backup-now     # 立即备份一次
# 恢复：停掉服务 Pod，用某一份副本替换数据目录，再启动
kubectl -n super-pi scale statefulset superpi --replicas=0
sudo rm -rf /data/superpi && sudo cp -a /data/superpi-backup/<时间> /data/superpi
kubectl -n super-pi scale statefulset superpi --replicas=<SUPERPI_PODS>
```

## 出故障时的行为

| 情况 | 结果 |
| --- | --- |
| 服务 Pod 死掉或被升级 | 别的 Pod 从各个状态库里最近的一步接着运行，包括被打断的子代理；被打断的命令由 Worker 或子代理决定是否重做 |
| 执行 Pod 退出 | 正常退出时等待现有会话完成。异常退出可能打断命令，已写入的工作文件保留 |
| 用户的机器连不上 | 子代理派不过去，Worker 把连接错误如实告诉用户；任务本身所在的机器连不上时任务排队 |
| 设备断线或关机 | 同上；设备上正在执行的命令随连接结束而中止。设备重新连上后（可能连到另一个 Pod）自动恢复可用 |
| 持有设备连接的服务 Pod 死掉或被升级 | 设备几秒内重连到别的 Pod；正在那台设备上执行的命令中断，由 Worker 或子代理决定是否重做 |

在 DGX Spark 上实测：强杀正在运行用户的服务 Pod，90 秒后任务完成（其中 40 秒是重做被打断的命令）；删除正在执行命令的执行 Pod，任务 47 秒完成（命令本身 30 秒）。

## 资源参考

在 DGX Spark 上实测：

- 空闲的服务 Pod 60–70 MB，空闲的执行 Pod 约 7 MB。
- 8 个用户同时各跑一个带 2 个子代理的任务（24 个对话），都落在一个服务 Pod 上：该 Pod 内存峰值 219 MB，两个执行 Pod 峰值 49 MB 和 31 MB，全部任务在 16–37 秒内完成。
- 服务 Pod 第一次连接云端环境（含上传 pi-env 的 daemon）约 0.6 秒，之后每条命令的往返 2–3 毫秒。

测试任务很轻。任务输出很大时服务 Pod 的内存会更高；执行 Pod 的占用取决于用户运行什么。

## 常用命令

```bash
kubectl -n super-pi get pods -o wide                      # 4 个 superpi-N、2 个 superpi-exec-… 和 1 个 superpi-proxy-…
kubectl -n super-pi logs superpi-0                        # 服务 Pod 的日志
kubectl -n super-pi logs deploy/superpi-exec              # 执行 Pod 的 sshd 日志
kubectl -n super-pi logs deploy/superpi-proxy             # 入口代理的错误日志
curl http://<服务器地址>:30080/api/health                  # 回答的 Pod 和它正在运行的用户数
kubectl delete namespace super-pi                         # 卸载；三个目录留在服务器上
```

## 本地运行

本地运行只有一个服务进程，没有云端环境，任务只能在登记的机器上执行。

```bash
docker compose --env-file ~/.config/super-pi/env up --build -d
open http://localhost:18080
```

`~/.config/super-pi/env` 里至少要有模型相关变量。只用 DeepSeek 时写 `DEEPSEEK_API_KEY` 就够；用别的模型见下表的 `LLM_` 变量。可选：`SUPERPI_PORT`（主机端口，默认 18080）、`SUPERPI_DATA_DIR`（数据目录的绝对路径，不设则用 Docker volume）、`DEVICE_URL`（设备连接的地址，如 `ws://<主机>:18080/device/connect`）、`ADMIN_PHONES`、`SMS_URL`、`SMS_SECRET`（不设短信网关时，验证码只写进容器日志：`docker compose logs pod`）、`PROXIED`。

不用 Docker 也可以直接运行：`DEEPSEEK_API_KEY=... DATA_DIR=/tmp/superpi-data PORT=18081 node src/main.ts`。

服务进程读这些环境变量（部署时由 `deploy/install.sh` 根据 `.env` 设置）：

| 变量 | 默认值 | 含义 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | 用 DeepSeek 的模型时必填 | DeepSeek 的 key，也是 `web_search`、`web_fetch`、`ocr` 调 DeepSeek 应用接口用的 key；不设置时没有这三个工具 |
| `OPENAI_API_KEY` | 用 OpenAI 的模型时必填 | OpenAI 的 key |
| `LLM_DEFAULT` | `deepseek/deepseek-flash` | 所有位置默认用的模型，写作 `provider/模型名` 或 `provider/模型名:思考强度`。provider 是 `deepseek`、`openai`、`local`；不写思考强度就用模型支持的最低一档（能关就关） |
| `LLM_ROUTER`、`LLM_WORKER`、`LLM_SUBAGENT`、`LLM_LEAD`、`LLM_MEMBER`、`LLM_MEMORY` | 空（用 `LLM_DEFAULT`；子代理、项目的负责人和成员用 Worker 的） | 分别给 Router、Worker、子代理、项目的负责人、项目的成员、记忆指定模型，写法同上 |
| `LLM_PERSONAL_WORKER` | 空，沿用 `LLM_WORKER` | 只覆盖个人任务的 Worker。例如 `openai/gpt-6.3-astra:high`，需设置 `OPENAI_API_KEY`。项目负责人、成员和子代理保留各自配置 |
| `SUPERPI_ROUTER_DIRECT` | `0` | 个人 Router 负责新建、续办、停止和重试。设为 `1` 恢复旧版直答权限 |
| `TDAI_CONFIG`、`TDAI_CORE_KEY`、`TDAI_KNOWLEDGE_KEY` | 空 | [按租户绑定记忆资产](src/memory/assets.ts)。`profileAuthority` 设为 `tencent` 时先[离线迁移画像](src/migrate-memory.ts)。受管画像失去绑定会暂停使用，回退前须显式恢复 |
| `SUPERPI_LOCAL_RECALL` | `0` | `1` 在新个人任务没有明确引用时，允许本地检索至多两条近期任务线索。不会触发远端记忆请求 |
| `LLM_LOCAL_URL`、`LLM_LOCAL_KEY` | 空 | OpenAI 兼容接口（如自建的 sglang、vLLM）的地址和 key，地址写到 `/v1`；这个接口上的模型写作 `local/模型名`。没有鉴权的服务可以不填 key |
| `LLM_LOCAL_CONTEXT`、`LLM_LOCAL_MAX_TOKENS` | `128000`、`32768` | 这个接口上模型的上下文长度和单次回复上限 |
| `LLM_LOCAL_THINKING`、`LLM_LOCAL_IMAGES` | `0`、`0` | 模型会不会思考、能不能看图（`1` 或 `0`）。会思考时用 OpenAI 的 `reasoning_effort` 控制强度（`minimal`、`low`、`medium`、`high`、`xhigh`），不思考时发 `none` |
| `LLM_LOCAL_PRICE` | `0,0,0` | 每百万 token 的价格：输入、输出、缓存命中的输入，只用于统计费用 |
| `DATA_DIR` | `/var/lib/superpi` | 数据目录 |
| `PORT` | `8080` | HTTP 端口 |
| `POD_NAME` | 主机名 | 租约里记的持有者，也是其他 Pod 访问它用的名字 |
| `PEER_PREFIX` | 空 | Kubernetes 使用 `superpi-` 动态发现同组编号副本，优先于静态列表 |
| `PEERS` | 空 | 静态部署使用的 Pod 名字，逗号分隔 |
| `METRICS_PORT`、`DRAIN_MS` | 空、0 | 应用的内部指标端口和退出前等待毫秒数，集群中分别为 9091、10000 |
| `PEER_URL` | `http://{pod}:8080` | 按名字访问另一个 Pod 的地址 |
| `CAPACITY` | `8` | 这个进程同时运行的用户数 |
| `WORKERS` | `6` | 每个用户同时运行的 Worker 数 |
| `SUBAGENTS` | `4` | 每个任务同时最多的子代理数 |
| `DAILY_USD` | 空（不限制） | 每个用户每天的模型费用上限（美元），必须大于 0 |
| `HIBERNATE_MS` | `5000` | 用户没有进行中的事多久后被释放 |
| `DEVICE_URL` | 空（不开放设备连接） | 设备访问服务的地址，`ws://…/device/connect` 或 `wss://…/device/connect`，写进安装包。设备连到 `PORT` 上的这个路径；Pod 之间经 `PEER_URL` 的 `/device/peer` 转到持有设备连接的 Pod |
| `DEVICE_PROGRAMS` | 仓库的 `device/bin/` | 各系统的连接程序所在的目录 |
| `SKILLS_DIR` | 仓库的 `skills/` | 内置技能的目录 |
| `ADMIN_PHONES` | 空 | 管理员的手机号，逗号分隔 |
| `SMS_URL`、`SMS_SECRET` | 空 | 短信网关的地址和密钥；没有 `SMS_URL` 时验证码只写进这个进程的日志，供开发用 |
| `SMS_DAILY` | `1000` | 一天最多发出的验证码短信条数 |
| `PROXIED` | 空 | 填 `1` 表示请求经过反向代理，来源地址取 `X-Forwarded-For` 的最后一项；没有代理时不要填。部署到服务器时由安装脚本设为 `1` |
| `CLOUD_HOST` | 空（没有云端环境） | 执行 Pod 的 SSH 地址，`主机:端口` |
| `CLOUD_KEY`、`CLOUD_HOST_KEY` | 有 `CLOUD_HOST` 时必填 | 登录执行 Pod 用的私钥文件路径；执行 Pod 的主机公钥 |
| `CLOUD_USER`、`CLOUD_FOLDER` | `user`、`/home/user/workspace` | 登录执行 Pod 的用户名；云端环境里任务开始的目录 |

## 开发

```bash
npm ci
npm run check   # 类型检查
npm test        # 不需要数据库、网络或模型：模型用 pi-ai 的脚本化 provider，机器用本机目录代替
npm run build:editor   # 更改编辑器依赖或 scripts/editor.js 后，重新生成 web/vendor/codemirror.min.js
npm run build:device   # 用 Docker 里的 Go 编译连接程序（六个系统）到 device/bin/，并运行它的测试
```

`tests/devices/device.spec.ts` 用真实的连接程序和 pi-env 的 daemon 在本机走完整条路径（安装包、注册、命令、文件、换 Pod、删除）；`device/bin/` 里没有本机系统的连接程序时这个文件被跳过，所以先运行一次 `npm run build:device`。

代码的位置：

| 路径 | 内容 |
| --- | --- |
| `src/core/`、`src/app/` | Engine：任务的规则、状态和存储 |
| `src/cell/` | 一个用户的运行时：Router、执行器、对话（`agents.ts`）、子代理（`subagents.ts`、`reporter.ts`、`roster.ts`，照 p3 的 `plugins/harness`）、机器（`machines.ts`）、提示词 |
| `src/cell/activity.ts` | 任务在做什么：从 Harness 的任务图算出进行中、等待、失败、结束（照 p3 的 `harness/activity.ts`） |
| `src/cell/files.ts`、`src/cell/transcript.ts`、`src/cell/terminals.ts` | 用户看的文件、任务过程，和 `terminal` 工具（照 p3 的 `plugins/files`、`transcript`、`terminals`） |
| `src/skills.ts`、`skills/` | 技能和内置技能（照 p3 的 `plugins/prompt`） |
| `src/accounts/` | 账号：成员（`accounts.ts`）、登录和二次确认（`sign-ins.ts`）、短信验证码（`codes.ts`）、图形验证码和它的图片（`captcha.ts`）、次数限制（`limits.ts`）、密码（`passwords.ts`）、短信网关（`sms.ts`）、接口（`routes.ts`） |
| `src/people.ts` | 部署的人用的命令：列出成员、预先添加成员、生成给程序用的令牌 |
| `src/project/` | 持久化研究团队、成员工具和研究树 |
| `src/cell/pod.ts`、`src/db/lease.ts`、`src/http.ts`、`src/main.ts` | 一个服务 Pod：租约、用户的打开和释放、HTTP 接口 |
| `src/devices/` | 设备：登记和身份（`store.ts`）、服务器证书（`identity.ts`）、设备的 WebSocket 接入和通道（`hub.ts`）、安装包（`package.ts`）、从任意 Pod 到设备上 daemon 的路（`fleet.ts`） |
| `device/` | 连接程序（Go，只用标准库）：`run` 保持连接并按服务端的要求启动 daemon，`install` / `uninstall` 安装和卸载，`pipe` 是服务 Pod 自己用的转接 |
| `src/tools/` | Worker 和子代理的内置工具：`web_search`、`web_fetch`、`ocr`（在服务 Pod 里调 DeepSeek 的应用接口；`ocr` 的文件从对话所在的机器读来），超过 256 KB 的结果存到对话所在机器的临时目录 |
| `src/backup.ts` | 备份程序 |
| `web/` | ScienceLab 页面。登录页和主对话空白页共用 `brand.js`、`knot.png` 和 `style.css` 中的主题与背景，`auth-fields.js` 提供登录和再次验证身份时共用的输入控件，登录表单独有的样式在 `sign-in.css`。旧实验台 `lab.js` 和 `vendor/three.min.js` 已不再加载。 |
| `deploy/install.sh`、`deploy/exec/` | 部署脚本；执行 Pod 的镜像、sshd 配置和进入沙箱的脚本 |
| `docs/super-agent/` | 原型（dsh-superagent）的设计文档 |

`pi-durable`、`pi-env`、`pi-ai`、`chord`、`pi-schema` 锁定在 1.10.0。`pi-durable` 标注为实验性，升级前要重新跑全部测试并在服务器上验证。

`src/core/`、`src/app/`、`src/kv.ts`、`src/infra/health.ts` 来自 `dsh-superagent-prototype` 提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`；`src/cell/{messages,cards,tools,prompts}.ts` 按原型改写。
