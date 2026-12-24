# ClassHub 量化材料云函数接入

服务器和两个云函数必须配置相同的服务端鉴权密钥。任何缺失、过短或不匹配的密钥都会使请求失败。浏览器只接收由服务器授权的单对象短期地址，不接收运行角色密钥。网站作业提交使用独立的存储适配器，不走本协议。

## 管理员如何配置

打开网站 **管理后台 → 量化材料 → 存储配置**，填写并保存：

| 网页字段 | 对应参数 |
| --- | --- |
| 存储桶 | `COS_CONFIG.Bucket` / `COS_BUCKET` |
| 地域 | `COS_CONFIG.Region` / `COS_REGION` |
| COS 地址 | `COS_CONFIG.Endpoint` / `COS_ENDPOINT` |
| 上传目录 | `COS_CONFIG.UploadDirectory`、`DIRECTORY_PREFIX` / `COS_UPLOAD_DIRECTORY` |
| 上传凭证云函数 | `TOKEN_ENDPOINT` / `SCF_TOKEN_ENDPOINT` |
| 下载云函数根地址 | `FUNCTION_URL` / `SCF_FUNCTION_URL` |

下载根地址无需附加路径；网站自动调用 `/list` 与 `/download`。上传 Endpoint 必须是所填桶和地域对应的 HTTPS COS 域名。目录支持最多 4 层 ASCII 字母、数字、下划线和短横线。

网站将配置原子保存到 `uniclub-backend/.quantification-storage.json`，文件权限为 0600，并已加入 `.gitignore`。保存后立即生效，重启网站也会保留。原有 `.env` 不会被改写。旧配置中已经停用的云函数鉴权字段在读取时忽略，下次正常保存时只写入六项存储配置；无需数据库迁移。部署或迁移网站时应将这个私有文件纳入受控备份，并赋予后端账号读取/写入权限。

当前部署应由一个网站后端进程管理配置；已有文件或未清理上传时不允许直接更换桶/地域。修改目录只作用于新上传，确认旧上传及下载旧材料时使用数据库记录中的旧目录；云角色应仍允许访问这些历史目录。

## 服务端信任配置和升级顺序

1. 在运维环境中分别确认上传和下载函数的 HTTPS 根地址。网站服务器设置 `CLASSHUB_TRUSTED_SCF_TOKEN_ENDPOINT` 与 `CLASSHUB_TRUSTED_SCF_FUNCTION_URL`。只使用环境变量部署时也可由 `SCF_TOKEN_ENDPOINT` 与 `SCF_FUNCTION_URL` 提供初始信任地址。网页配置只能匹配受信地址。禁止重定向。
2. 网站后端和两个函数设置同一份高强度随机值 `CLASSHUB_SCF_AUTH_SECRET`，至少 32 个字符。函数分别配置固定的 `COS_BUCKET`、`COS_REGION` 和逗号分隔的 `COS_QUANTIFICATION_PREFIXES`，包括实际在用的历史目录。活动图片只许使用独立的 `activity/` 前缀。不要将密钥、带签名的链接或运行凭据写入日志、VITE 变量或仓库。
3. 新部署使用协议 3。上传函数为 Python 入口 `index.main_handler`，须在与云端一致的 Linux/Python 环境把 `upload-token/requirements.txt` 的依赖打入包或依赖层。下载函数在 `download/` 中执行 `npm ci --omit=dev` 和 `chmod +x scf_bootstrap`，部署包以该目录内容为根。仅授予运行角色各自所需的桶和目录访问权限，保留 COS 私有读写。应用层鉴权始终生效。
4. 从已开启鉴权的协议 2 迁移时，可先在网站服务器设置 `CLASSHUB_SCF_ALLOW_SECURED_V2=true` 并更新后端。该兼容模式只接受固定端点且明确声明 `secured: true` 的版本 2，旧上传函数的临时凭据只供后端签名。两个函数均切换到协议 3 后去掉此开关并重启后端。不得回退到无鉴权函数。
5. 在后台点击“检查已保存配置”。此操作核实受保护的上传服务及列表接口，不会修改存储桶。使用独立测试桶验证直传、确认、下载和拒绝访问。配置变更前保留上一版受保护函数和服务器配置供回滚。若旧环境曾允许匿名访问，应检查访问日志，撤销仍有效的暴露凭据并轮换相关密钥。

## 上传、确认与下载流程

网站后端先核验登录身份、收集期和上传会话所有权，再向上传函数申请精确的单对象 PUT 或分片地址。新材料以 `上传目录/原文件名.zip` 保存，不再写入多层 ID/staging 路径。上传角色只执行写入和分片操作。

确认提交通过下载函数 `/download` 的签名地址执行有界 Range GET，取得总大小、ETag 和 ZIP 目录结构；GET 签名不用于 HEAD。读取由下载角色授权，不再要求上传角色具有 HeadObject、GetObject 或 PutObjectCopy 权限。平铺文件已经位于正式路径，核验后直接保存网站提交记录。

旧版本的 staging 上传仍可重新确认：网站流式读取下载签名地址，再使用上传角色签名的 PUT 恢复到原文件名。旧对象保留；确认成功后材料列表不重复显示旧副本。没有批量迁移、删除或修改原有学生材料。

COS 中已有同名文件时提示修改文件名；网站签名带 `x-cos-forbid-overwrite`，保护原材料。上传对象绑定本次上传编号，避免其他账号通过同名文件冒认提交。分片初始化同样绑定该编号并设置禁止覆盖。

后台“存储桶材料”直接通过 `/list` 获取当前目录全部 ZIP，支持刷新、搜索、排序、选择和单个/批量下载。文件列表无需班级名单、注册账号映射或数据库提交记录。名单提交情况单独显示，用于统计已提交和未提交人数；桶内历史文件不会按文件名被自动认定为某位学生的正式提交。

## 运行角色与 COS 跨域

- 上传角色：PutObject，以及 InitiateMultipartUpload、UploadPart、ListParts、CompleteMultipartUpload、AbortMultipartUpload 等已有上传操作。无需为确认提交添加读取、复制或删除权限。
- 下载角色：GetBucket、HeadObject、GetObject，覆盖当前目录和保留的历史目录。
- 腾讯云运行角色提供的三项临时环境凭证保持原机制。
- COS 维持私有读写；浏览器跨域规则允许实际网站 Origin、PUT，以及 Content-Type、x-cos-acl、x-cos-forbid-overwrite、x-cos-meta-classhub-upload。继续使用原 COS SDK 模式时保留 Authorization、x-cos-security-token 的允许规则。
- SCF 模式“清理过期上传”处理网站过期会话与未完成分片，COS 中的材料保留。原 COS 模式的清理和封存逻辑保留。

## 协议 3

网站后端对全部请求发送 `X-ClassHub-Service-Auth`。函数不接收网站登录令牌。上传端 GET 只返回协议标识和已校验的目标信息。POST 只处理指定前缀内的上传签名、初始化、列分片、完成、取消及旧材料恢复。上传签名绑定路径、字节数和类型，有效期 300 秒。活动图片单张最多 10 MiB，量化 ZIP 每片最多 20 MiB，最多 25 片。旧材料恢复只允许后端向平铺 ZIP 目标写入最多 500 MiB。

下载端 `/list` 限量化目录，`/download` 只为限定路径中存在的对象签发 300 秒 GET 地址。网站根据提交记录决定访问权，再校验返回地址的协议、存储桶域名、完整对象路径及签名参数。所有响应禁止缓存。

见[活动图片存储说明](../../../docs/activity-v2/ACTIVITY_V2_COS.md)。本地单元测试不改动真实 COS 或业务记录，不能替代云端版本、角色和跨域配置验收。
