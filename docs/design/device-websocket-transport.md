# 设备通道改走 WebSocket（与网页同端口）

**状态：** 已确认，实现中（分支 `feat/device-websocket`）  
**日期：** 2026-12-05

## 1. 目标与约束

### 目标

1. 设备连接改走 WebSocket，与网页**共用同一个 HTTP 端口**，不再单独开设备端口（原 `DEVICE_PORT` / 30443）。
2. 网页和设备可以一起放在 Nginx 后面，Nginx 用公网域名证书做 HTTPS 终结；设备配置里写 `wss://xxx.com/device/connect`，不带端口。
3. 安全不低于原方案：双向认证、前向保密、防重放和防乱序、服务端数据库泄露不能冒充设备、daemon 程序下发不可被替换。

### 约束

- Nginx 为网页做 TLS 终结后，**外层 TLS 在 Nginx 处就被拆开**，不能再用它校验 `pin` 或客户端证书。设备身份和加密必须在 Nginx 之后、端侧与服务 Pod 之间端到端完成。
- 设备上 daemon 的 stdin/stdout 走的帧协议保持不变。
- **不做历史兼容**：原设备端口直接移除。已安装的设备需要重新下载安装包（或把 `device.json` 的 `server` 改成新地址并换上新版程序）。`pin`、本机密钥和设备绑定关系不变，不用重新绑定。

## 2. 方案：WebSocket 里跑端到端 TLS

分四层，从外到内：

| 层 | 作用 | 端点 |
| --- | --- | --- |
| 外层 TLS（`wss`） | 过公网、过 Nginx；只是运输，不承担身份 | 端侧 ↔ Nginx（公网 CA 证书） |
| WebSocket | 与网页共用端口；二进制消息承载字节流，消息边界没有含义 | 端侧 ↔ 服务 Pod 的 HTTP 端口 |
| 内层 TLS 1.3 | 双向认证、加密、前向保密、记录序号 | 端侧 ↔ 服务 Pod（端到端，Nginx 看不到明文） |
| 帧协议 | `HELLO` / `WELCOME` / `OPEN` / `DATA` / `CLOSE` / `PING` … | 不变 |

```text
端侧 superpi-device
  └─ wss://xxx.com/device/connect ──▶ Nginx（HTTPS 终结，转发 Upgrade）
                                        └─ ws://服务Pod:8080/device/connect
                                              └─ 内层 TLS 1.3：
                                                   端侧校验 pin = SHA-256(identity.pem 证书)
                                                   服务端校验设备客户端证书 → admit(指纹, code)
                                                   └─ 帧协议
```

内层 TLS 就是原设备端口上的那套，配置不变：服务端用 `identity.pem`，端侧用本机生成的 `device.key` / `device.crt`，`pin` 和一次性 `code` 的含义也不变。变的只是 TLS 跑在什么连接上：从「直连的 TCP」换成「WebSocket 承载的字节流」。

没有 Nginx 时（例如局域网内直连），设备也可以写 `ws://服务地址:8080/device/connect`。外层不加密不影响安全，因为身份和加密都由内层 TLS 负责。

## 3. 评审中提出的问题如何解决

| 问题 | 本方案的处理 |
| --- | --- |
| 服务端数据库泄露即可冒充所有设备 | 服务端只存设备证书指纹和 `code` 的哈希，没有设备私钥，也没有共享密钥。数据库泄露不能冒充设备。`identity.pem` 泄露可以冒充服务端，与原方案相同，需要按密钥文件保护 |
| 没有前向保密 | 内层 TLS 1.3 每次连接用 ECDHE 协商会话密钥，长期私钥泄露也解不开历史流量 |
| 重放、乱序、丢帧；GCM nonce 管理 | TLS 记录层自带序号和 AEAD，每次连接换新密钥，不需要应用层管理 nonce |
| 绑定应答丢失后设备卡死 | 长期密钥是端侧连接前自己生成的。绑定成功即记下指纹；`WELCOME` 丢了，端侧用同一把私钥重连，按指纹直接放行，不再需要 `code` |
| daemon 下发可被替换 | daemon 的哈希宣告和文件分片都在内层 TLS 里，Nginx 和链路上的人都改不了 |
| `sk` 多余 | 不引入 `ak` / `sk` / 下发的 AES Key。设备编号相当于 `ak`，本机私钥同时承担 `sk` 和 AES Key 的角色 |
| `code` 可被离线暴力破解 | `code` 只在内层 TLS 里传，链路上截不到；而且仍是 24 字节随机数、24 小时有效、只能用一次 |

## 4. 接口

服务 Pod 的 HTTP 端口上有两个 WebSocket 升级路径。它们在登录鉴权和租户转发之前处理，不读 cookie，也不走 `/api` 的 Pod 间转发。其他路径的升级请求一律回 404。

| 路径 | 谁来连 | 内层 TLS 客户端证书 | 之后 |
| --- | --- | --- | --- |
| `GET /device/connect` | 设备 | 设备自己的证书 | 设备逻辑：`HELLO` → `admit` → `WELCOME` → 帧 |
| `GET /device/peer` | 另一个服务 Pod（`superpi-device pipe`） | 服务自己的证书（`identity.pem`） | Pod 间逻辑：一行请求 `{device, args}`，之后是 daemon 的字节流 |

两个路径各自只收对应的证书：`/device/connect` 上出示服务证书、`/device/peer` 上出示其他证书，都直接断开。路径分开也让 Nginx 可以只把 `/device/connect` 暴露到公网。

升级请求的限制：

- 带 `Origin` 头的请求回 403。设备程序不发这个头，浏览器一定会发，这样网页里的脚本连不上来。
- 升级完成后 15 秒内必须完成内层 TLS 握手和 `HELLO`（沿用 `GREETING`），否则断开。
- 单条 WebSocket 消息上限 1 MB（与 `MAX_FRAME` 同级），不启用压缩。
- 最近 15 秒内完成升级、仍未断开的连接最多 512 条，超出回 503。正常连接在 15 秒内要么完成认证、要么被超时断开，所以这个数就是「同时处于握手中」连接数的上限，用来防止有人占着连接不完成握手。设备收到 503 后按原有退避重连。

## 5. 服务端实现

- 用 `ws` 包的 `noServer` 模式，接在 `serveApp` 那个 `http.Server` 的 `upgrade` 事件上：`serveApp` 新增 `upgrade` 选项，`DeviceHub.upgrade(request, socket, head)` 按路径分派，不认识的路径返回 false，由 `serveApp` 回 404。
- 用 `createWebSocketStream` 把 WebSocket 转成 Node 的 `Duplex`，以 `connection` 事件交给 `DeviceHub` 的 `tls.Server`（每个路径一个，证书配置相同）。`secureConnection` 之后的设备逻辑和 Pod 间逻辑不变。
- WebSocket 关闭时主动销毁这个 `Duplex`。否则内层 TLS 只收到 `end`、不会触发 `close`，设备不会被标记为离线。
- `DeviceHub` 不再自己监听端口。
- `Fleet.connection` 生成的 `pipe` 命令用 `--server ws://<pod>:<PORT>/device/peer`，本 Pod 用 `ws://127.0.0.1:<PORT>/device/peer`。Pod 之间在集群内用明文 `ws` 即可，因为内层 TLS 已经认证并加密。
- 安装包里 `device.json` 的 `server` 写成 `DEVICE_URL`。
- 进程退出顺序：先停止接受新连接，关闭租户，再断开设备连接，最后等 HTTP 服务器关闭（已升级的连接也算在 HTTP 服务器的连接里，必须先断开设备）。

### 服务端配置

| 变量 | 含义 |
| --- | --- |
| `DEVICE_URL` | 写进安装包的设备地址，`wss://域名/device/connect` 或 `ws://主机:端口/device/connect`。设置了它才启用设备通道 |
| `PEER_URL` | 不变。Pod 间地址 `http://{pod}:8080`；设备的 Pod 间路径由它换成 `ws://` 加 `/device/peer` |

`DEVICE_PORT`、`DEVICE_ADDRESS` 删除。部署脚本的 `SUPERPI_DEVICE_PORT` 和设备 NodePort（`superpi-devices`）删除，改为可选的 `SUPERPI_DEVICE_URL`：

- 不填：`ws://$SUPERPI_SERVER:$SUPERPI_PORT/device/connect`，设备直连网页的 NodePort。
- 填 `wss://域名/device/connect` 或其他 `ws://…/device/connect`：原样写入，用于前面有 Nginx 的情况。
- 填 `none`：不开放设备连接。

部署脚本每次执行都会删除旧的 `superpi-devices` 服务，释放原来的设备 NodePort。

## 6. 端侧实现

- `server` 字段只接受 `wss://…` 和 `ws://…`；其他写法在读取配置时报错，提示重新下载安装包。
- 拨号：用 `github.com/coder/websocket` 建立 WebSocket，`websocket.NetConn` 包装成 `net.Conn`，再用原有的 `tls.Config`（`pin` 校验加客户端证书）做 `tls.Client`，之后是原有的帧循环。`run`、`install`、`pipe` 三个命令都走同一个拨号函数。
- 读消息上限设为 16 MB（服务端单条消息不超过 1 MB，这里留余量），握手超时 15 秒。
- 外层 `wss` 按普通 HTTPS 规则校验 Nginx 的公网证书（系统 CA 加域名）。这一层失败只会导致连不上，不影响安全，因为身份由内层负责。
- 心跳沿用内层的 `PING`（15 秒）。它是 WebSocket 上的应用数据，也能让 Nginx 和负载均衡认为连接仍然活跃。
- 连接程序从此有一个第三方依赖 `github.com/coder/websocket`（无传递依赖，自带 `NetConn` 适配）。

## 7. Nginx 配置要点

```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' close; }

server {
    listen 443 ssl;
    server_name xxx.com;
    # ssl_certificate / ssl_certificate_key：公网域名证书

    # 设备：WebSocket，长连接
    location /device/connect {
        proxy_pass http://<服务内网地址>:<SUPERPI_PORT>;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_read_timeout 120s;      # 必须大于服务端 45 秒的静默断开时间
        proxy_send_timeout 120s;
        proxy_buffering off;
    }

    # Pod 间路径只在集群内用，不对公网开放
    location /device/peer { return 404; }

    # 网页，含 /api/events 的长连接推送
    location / {
        proxy_pass http://<服务内网地址>:<SUPERPI_PORT>;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 120s;
        proxy_buffering off;
        client_max_body_size 0;       # 上传文件的大小由服务自己限制；Nginx 默认 1 MB 会挡住上传
    }
}
```

`/device/connect` 不能被任何 HTTP 层的鉴权或 WAF 改写消息体；Nginx 只负责转发升级后的字节。

## 8. 风险

| 风险 | 应对 |
| --- | --- |
| 已安装设备失联 | 不做兼容是已确认的取舍；升级后在「设备」面板重新下载安装包 |
| 两层 TLS 的开销 | 握手多一次，数据多一层加密；设备通道的数据量下可以忽略 |
| Nginx 或云负载均衡空闲超时太短 | 超时时间设为大于 45 秒；验收时专门测一段长时间空闲 |
| 公网证书过期导致外层连不上 | 与网页共用证书，按网页证书统一续期；不影响身份 |
| 升级接口暴露在公网 | 身份全部靠内层 TLS；加握手超时、并发上限和消息大小限制 |
| `identity.pem` 泄露 | 可以冒充服务端，与原方案相同；文件权限 0600，纳入备份和访问控制 |

## 9. 验证

| 级别 | 内容 |
| --- | --- |
| L0 | `npm run check`；`go vet` |
| L1 | `server` 写法的校验；升级路径分派、`Origin` 拒绝、路径与证书不符时断开；大块数据、半关闭、异常断开 |
| L2 | `tests/devices/device.spec.ts`：安装包里是 `ws://` 地址；绑定、命令、文件、换 Pod、删除设备；`pin` 不对时拒绝；`code` 用过时拒绝；Pod 间经 `/device/peer` 转到持有连接的 Pod |
| L2 | 本地起一个 Nginx 做 HTTPS 终结：设备经 `wss://` 连上；空闲 2 分钟不断开；命令和文件读写正常 |
| L3 | 网页「设备」面板：下载的安装包里是 `DEVICE_URL`；设备显示在线，「测试连接」成功 |
