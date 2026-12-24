# ClassHub 集成

工作区通过 `/LLM/` 进入，使用 ClassHub 登录和当前班级名单进行鉴权。仅管理员可管理供应商及模型配置。初始模型包括 DeepSeek V4.1 Flash 1017 Uncensored、GPT-6.2 Astra、GPT-6.2 Sol、GPT-6.1 Sol、GPT-6.1 Terra、GPT-6 Luna 和 GPT Image 2.6 Sunburst。选择器中的 **Astra6.2** 和 **Sol6.2** 分别通过 OpenAI 官方 Responses API 调用 `gpt-6.2-astra` 和 `gpt-6.2-sol`。

本地运行需要独立启动工作区：在 `uniclub-backend/.env` 中设置随机的 `LLM_GATEWAY_SECRET`（至少 32 字符），再启动 ClassHub 后端与前端，并在本目录运行 `npm run start:classhub`。可通过 `LLM_OPENAI_API_KEY` 和 `LLM_VENICE_API_KEY` 配置供应商；不要将密钥提交到代码仓库。工作区只监听本机 8090 端口。

工作区会在 `data/` 中保存用户对话与配置，应为其单独设置持久目录并纳入备份。管理界面中的供应商配置保存在工作区数据库内。

允许使用的模型来自管理员配置的各供应商“模型 ID”列表。列表为空时不会开放该供应商的模型；管理员可按需修改该列表。

已有工作区会在启动时为旧版默认 OpenAI 列表补充这两款模型。已自定义列表的管理员可在 OpenAI 官方 Responses 连接中添加对应的模型 ID。

`deploy/ecs/push.sh` 会构建并发布工作区，服务器使用独立的容器运行环境。首次部署前需在 `/opt/classhub/shared/llm.env` 配置网关密钥、供应商密钥和线上地址，并在持久目录 `/opt/classhub/shared/llm/venice-proxy/` 配置 Linux 代理内核及节点。对话和配置保存在该持久目录中，纳入现有备份；原压缩包中的账户和对话不会自动导入。

## 工作区用量与站内额度

ClassHub 模式按站内用户 ID 与站内助手共用滚动 24 小时 100,000 token 额度。工作区请求上限为每人同时 1 个、每分钟 8 次、滚动 24 小时 30 次，全站同时最多 8 个。每次回复最多 4096 token。图片每次 1 张，按 10,000 token 预留，单账户最多保留 20 个生成文件、合计 50 MiB，单个最多 8 MiB。仅允许可计量的模型请求。

工作进程使用短时签名在本机访问 Node 的 `/api/llm/quota`。默认回调到 `127.0.0.1:5050`，自定义端口可设置 `LLM_QUOTA_URL` 指向该机回环地址的同一路径，不经过公网代理。网关和工作进程须共享 `LLM_GATEWAY_SECRET`。额度预留成功后才访问供应商。可核实的用量按实际值结算，缺少用量的请求按预留值占用额度，后台不会将其伪报为服务商实测值。额度服务不可用时停止转发。
