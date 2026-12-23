# ClassHub 集成

工作区通过 `/LLM/` 进入，使用 ClassHub 登录和当前班级名单进行鉴权。仅管理员可管理供应商及模型配置。初始模型包括 DeepSeek V4.1 Flash 1017 Uncensored、GPT-6.2 Astra、GPT-6.2 Sol、GPT-6.1 Sol、GPT-6.1 Terra、GPT-6 Luna 和 GPT Image 2.6 Sunburst。选择器中的 **Astra6.2** 和 **Sol6.2** 分别通过 OpenAI 官方 Responses API 调用 `gpt-6.2-astra` 和 `gpt-6.2-sol`。

本地运行需要独立启动工作区：在 `uniclub-backend/.env` 中设置随机的 `LLM_GATEWAY_SECRET`（至少 32 字符），再启动 ClassHub 后端与前端，并在本目录运行 `npm run start:classhub`。可通过 `LLM_OPENAI_API_KEY` 和 `LLM_VENICE_API_KEY` 配置供应商；不要将密钥提交到代码仓库。工作区只监听本机 8090 端口。

工作区会在 `data/` 中保存用户对话与配置，应为其单独设置持久目录并纳入备份。管理界面中的供应商配置保存在工作区数据库内。

允许使用的模型来自管理员配置的各供应商“模型 ID”列表。列表为空时不会开放该供应商的模型；管理员可按需修改该列表。

已有工作区会在启动时为旧版默认 OpenAI 列表补充这两款模型。已自定义列表的管理员可在 OpenAI 官方 Responses 连接中添加对应的模型 ID。

`deploy/ecs/push.sh` 会构建并发布工作区，服务器使用独立的容器运行环境。首次部署前需在 `/opt/classhub/shared/llm.env` 配置网关密钥、供应商密钥和线上地址，并在持久目录 `/opt/classhub/shared/llm/venice-proxy/` 配置 Linux 代理内核及节点。对话和配置保存在该持久目录中，纳入现有备份；原压缩包中的账户和对话不会自动导入。
