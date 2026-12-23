# Mac 单人开发环境

从仓库根目录运行 `./deploy/mac/local.sh`。脚本使用 Docker 的 `colima` 上下文、Compose 项目 `super-pi-mac` 和本机配置 `~/.config/super-pi/env`。请勿把 DGX 的 `.env` 用在这里。

| 操作 | 命令 |
| --- | --- |
| 启动或更新容器 | `./deploy/mac/local.sh up` |
| 检查健康状态 | `./deploy/mac/local.sh ps` |
| 停止服务并保留数据 | `./deploy/mac/local.sh stop` |
| 重启应用以加载后端改动 | `./deploy/mac/local.sh restart pod` |
| 备份应用数据 | `./deploy/mac/local.sh backup` |
| 缺少镜像时构建 | `./deploy/mac/local.sh build` |

先启动 Colima。打开 [本机服务](http://127.0.0.1:18080/)，选择密码登录。未设置短信网关时，开发验证码只写到应用日志，手机不会收到短信。日志和完整的 Compose 配置可能包含敏感信息。

需要真机收码时，在本机的 `~/.config/super-pi/env` 中配置 `SMS_URL`、`SMS_SECRET` 和可选的每日发送上限 `SMS_DAILY`，运行 `./deploy/mac/local.sh up` 使环境变量生效。此后点击获取验证码会将手机号提交给短信网关，可能产生费用。网关受理只代表提交成功，实际送达以手机为准。首次使用新手机号登录会创建独立账号。

应用只读挂载仓库的 `web/` 和 `src/`。修改网页后刷新即可。修改后端后重启应用。构建命令以当前 Git 提交生成应用镜像，从 `deploy/exec/` 生成执行镜像。只改网页时可以用 `MAC_POD_IMAGE=super-pi:7b25624 ./deploy/mac/local.sh up` 继续使用已有镜像。

## Cloud 和设备

Cloud 在非特权 Linux 容器内运行。SSH 端口仅供 Compose 网络使用。这个开发配置使用 Docker 隔离，所有本地账号共享一个 Cloud 工作区。它不提供 DGX 上按用户划分的 bwrap 沙箱，请限单人使用，保持网页只监听回环地址。

Mac 设备以当前 macOS 用户权限执行命令。工作目录是任务起始目录，不能替代操作系统的访问控制。需要保留其他环境的设备连接时，避免直接运行网页上的默认安装命令，它会替换默认连接。独立连接要使用单独的设备配置、密钥、工作目录及 LaunchAgent。

## 本机存储

应用数据、Cloud 文件、两端 SSH 密钥和备份分别保存在以 `super-pi-mac_` 开头的 `data`、`work`、`client`、`host` 和 `backups` 卷内。手动备份保留最近 7 份应用数据，范围不含 Cloud 工作目录、Mac 文件和 SSH 密钥。删除 Colima 数据盘也会失去备份。
