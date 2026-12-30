# st-webdav-sync

适用于 **SillyTavern** 与 **TauriTavern** 的轻量级、零运行时依赖 WebDAV 聊天记录与世界书同步器。

- **零构建原生 ESM**：直接通过酒馆原生「安装扩展」填入 Git 仓库地址即可安装，无需 `npm run build`。
- **坚果云深度优化**：单 `manifest.json.gz` 零 `PROPFIND` 协议 + 全量 Gzip 压缩（通常节省 75%~85% 上传流量）+ 请求间隔限速 + `503` 限流退避与断点续传。
- **跨平台通用**：同时支持 TauriTavern、原版 SillyTavern（纯前端模式），以及可选的跨平台 Node.js 后端插件（Windows / macOS / Linux / Docker / Termux），支持**关掉网页也能在每天固定时间（如 `05:00`）无人值守自动同步**。
- **安全不丢数据**：三方哈希比对、默认「保留双方冲突副本」、默认「安全删除模式」、缺失角色卡检测、旧网页标签页防覆盖保护。

---

## 一、运行模式与兼容矩阵

| 运行模式 | 适用环境 | 安装方式 | 特点 |
| :--- | :--- | :--- | :--- |
| **纯前端 + `/proxy` 代理** | TauriTavern（全平台）、开启 `enableCorsProxy: true` 的原版 ST | 酒馆原生扩展安装器一键安装 | 免部署反代绕过坚果云 CORS；通过持久化 `/api/*` 读写完整数据（不受 TauriTavern 窗口化聊天加载影响） |
| **纯前端 + 直连 / 自定义反代** | 自建 WebDAV（Alist/Nextcloud/NAS 已配 CORS）或自建反代 | 酒馆原生扩展安装器一键安装 | 不依赖 `/proxy` 或后端插件 |
| **前端 + 跨平台后端插件联动** | 任意平台原版 ST（开启 `enableServerPlugins: true`） | 前端一键安装 + 运行 `server-plugin/install.mjs` | Node 直连无 CORS、内置每日定时调度（默认 `05:00`）、后台日志与防旧页面覆盖 |

## 二、同步范围

- **单聊记录**（含完整 `chat_metadata`：变量、总结、绑定世界书、扩展状态等）
- **群组定义与群聊记录**（成对同步，避免对端群聊打不开）
- **世界书（World Info）**
- **角色卡 PNG（可选，默认关闭）**：勾选「角色卡 PNG（默认关闭）」后以原始无损 `.png` 直接上传（不做二次 Gzip，因为 PNG 本身已压缩，且方便直接手动下载/导入），并可在同一次同步内先拉取缺失角色卡再拉取对应单聊。
- 远端采用扁平 ASCII 路径 + 标准 `.gz` / `.png` 格式（文本随时可用 `gunzip` / 7-Zip 手动解压还原为原生 `.jsonl` / `.json`）：

```text
/dav/st-sync/
├── manifest.json.gz     # 全局索引（哈希、逻辑路径映射、消息数、墓碑）
├── .sync.lock           # 并发软锁
└── blobs/               # 扁平化压缩对象与可选角色卡 PNG
    ├── ch_*.png         # 角色卡（默认关闭，开启后原样上传）
    ├── c_*.jsonl.gz     # 单聊
    ├── g_*.json.gz      # 群组配置
    ├── gc_*.jsonl.gz    # 群聊
    └── w_*.json.gz      # 世界书
```

> 默认**不同步**图片/附件和角色卡 PNG（避免迅速耗尽坚果云每月上传额度）。若未开启角色卡同步且对端缺少对应角色卡，同步报告会明确列出缺失的角色卡名，提醒你手动补导入或按需开启角色卡同步。

---

## 三、坚果云 WebDAV 准备

1. 登录坚果云网页版，手动新建一个用于同步的文件夹（例如 `st-sync`）。
2. 进入 **账户信息 → 安全选项 → 第三方应用管理**，创建一个应用并生成**应用密码**（注意：**不要填登录密码**）。
3. WebDAV 地址填写：`https://dav.jianguoyun.com/dav/st-sync/`。

---

## 四、安装指南

### 1. 安装前端 UI 扩展（TauriTavern & 原版 ST 通用）

1. 打开酒馆 → **扩展 (Extensions)** → **安装扩展 (Install Extension)**。
2. 填入本仓库的 Git URL，点击安装。
3. 刷新界面后，在扩展设置面板展开 **WebDAV 聊天同步**。面板分为三页：
   - **运行状态**：查看当前状态、快捷同步、**检查后端**（标题右侧直接显示 `已安装` / `未安装` / `TT无需安装`，点击才展开详情）、**检查更新**（拉取 GitHub 最新版本号）、**WebDAV 连接情况**、**坚果云月度流量**（选择坚果云时显示上传/下载进度条与剩余流量，支持手动校准并经 `manifest.json.gz` 多端共享）与 **运行日志**。
   - **同步策略**：配置同步范围（单聊/群组与群聊/世界书/可选角色卡 PNG）、冲突策略、请求间隔、安全删除、前端自动同步，以及后端插件每日定时任务（默认 `05:00`）。
   - **WebDAV 设置**：下拉预配置了坚果云、InfiniCLOUD、Koofr、Yandex Disk、pCloud (US/EU)、Alist/OpenList、Nextcloud 模板以及最下方的「自定义」，并配有 **同步文件夹名称** 输入框（自动拼接最终同步地址并实时预览）。
4. 在 **WebDAV 设置** 页选择服务商、填写同步文件夹名称（如 `st-sync`）、账号与**应用密码**，先点击 **测试连接**（TauriTavern 首次请求 `/proxy` 会弹窗询问是否允许访问对应域名，点击允许即可）。
5. 回到 **运行状态** 页，建议先点 **预览变更** 查看清单，再点 **全量/增量同步**。

### 2. 安装可选跨平台后端插件（仅原版 ST 需要无人值守定时同步时）

1. 在 SillyTavern 的 `config.yaml` 中开启：
   ```yaml
   enableServerPlugins: true
   ```
2. 在本仓库目录下执行（Windows / macOS / Linux / Docker 通用）：
   ```bash
   node server-plugin/install.mjs <你的 SillyTavern 根目录路径>
   ```
   该脚本会把 `core/` 与 `server-plugin/` 复制到 `<SillyTavern>/plugins/st-webdav-sync/` 并生成入口 `index.mjs`（升级时会保留原有 `config.json` 与 `state/`）。
3. 重启 SillyTavern。
4. 打开网页端 **WebDAV 聊天同步** 面板，顶部徽章会自动变为 **`SillyTavern（已联动跨平台后端插件 ✓）`**；在后端区域勾选「启用每日定时同步」、设置时间（默认 `05:00`），点击 **保存到后端插件** 即可。

---

## 五、常见问题

- **坚果云报 `503` / `BlockedTemporarily` 怎么办？**
  免费版坚果云限制 600 次请求 / 30 分钟。本插件已采用零 `PROPFIND` 协议 + 默认 `260ms` 请求间隔 + 自动退避重试；若初次同步超大历史仍触发限流，插件会自动保存断点并中止，等待 30 分钟后再点同步即可无缝续传，**不会重复上传已完成的文件**。
- **为什么同步报告提示「本机缺少以下角色卡」？**
  单聊记录依附于角色卡存在。为节省网盘流量默认不同步角色卡 PNG，请在对端导入相应角色卡后重新点一次同步。
- **发生冲突会覆盖聊天吗？**
  默认策略为 **保留双方副本**：远端版本会另存为 `<原名> [conflict-YYYYMMDD-HHmmss]`，本地当前版本原样保留并推送，两份都不会丢失。
- **密码安全吗？**
  前端默认勾选「密码仅保存在本设备 `localStorage`」，不会随酒馆 `settings.json` 导出或同步。后端插件密码仅保存在本机 `plugins/st-webdav-sync/server-plugin/config.json`，`GET /config` 接口不会回显明文密码。

## 六、开发与测试

```bash
npm test
```

使用 Node.js 内置测试运行器（`node --test`），零第三方依赖。
