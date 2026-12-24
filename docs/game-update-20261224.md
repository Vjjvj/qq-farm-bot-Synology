# 2026-12-24 游戏数据更新（mainscene afb62 / mcRes 1bc64）

> 记录本次仓库内置 `core/src/gameConfig` 与私有数据站 `local-cloud-data/www/` 的更新来源、差异与验证范围；流程依据见 [game-update-checklist.md](game-update-checklist.md)。

## 1. 来源与范围

- QQ 端解包目录：`%APPDATA%\QQEX\miniapp\temps\miniapp_src\1112386029_3_f3faeb7857955fe4da7169179f79c137`，其中 `src/settings.7817f.json` 指向官方 CDN `https://cdn-resource.nqf.qq.com/release/`，`mainscene: afb62`、`extraRes: 158ca`、`mcRes: 1bc64`（`project.config.json` 的 `projectname` 为 `client_1.18.3.27`）。
- 农场配置：使用仓库 `tools/download-game-config.js` 拉取主包 `mainscene@afb62` 的根目录 8 个配置与 `allconfig/` 204 个文件到本地临时目录，随后由 `fnos/scripts/build-game-data.cjs --update-bundled` 按 id 字段合并进仓库内置表（保留仓库内置独有条目与独占字段）。
- 牧场配置：`mcRes@1bc64` 的清单中只有 9 个代码实际读取的配置（`MCItemInfo`、`MCAnimalConfig`、`MCAnimalMutation`、`MCMutantInfo`、`MCFacilityConfig`、`MCTask`、`MCCanConfig`、`MCRanchFacilityConfig`、`MCRanchWeightTier`）；`BigFarmLevel` 在本次 `mcRes` 已不在 `mcconfig/*` 中，其主包 `allconfig/BigFarmLevel.json` 内容未变（仍为 90 级），仓库保留原文件。其余未读取的 `mcconfig/*` 分析素材不入库。
- 图标：通过 `tools/download-game-images.js` 从官方 CDN 下载本次配置引用的图标到仓库外临时目录；只补内置缺失图片，不覆盖已有图片。

> 注：以上下载、构建与临时校验均在仓库外的临时工作目录完成，未入库，验证后已清理。

## 2. 内置配置变化

| 文件 | 旧 | 新 | 说明 |
| --- | --- | --- | --- |
| `ItemInfo.json` | 1398 | **1418** | 官方 1408 条合并内置独有旧条目后 1418；新增 20 个 id：星尘 1055、祈愿券 1056、有福同享礼包 1059、雪乡头像框 2170、雪球 10024、扫雪 10025、雪乡种子礼包 101628、雪乡围炉 200000、雪乡围炉小屋 201014、雪乡围炉木牌 202014、雪乡围炉栅栏 203014、雪乡盆栽 204014、雪乡围炉狗屋 205014、雪乡围炉仓库 206014、雪乡围炉街道 207014、雪乡围炉围栏 208014、梦幻雪乡 209003、雪乡铭牌 401014、雪乡信纸 501001、雪落琉璃 610314 |
| `Plant.json` | 347 | 347 | 条目数不变 |
| `Illustrated.json` | 361 | 361 | 条目数不变 |
| `BuffCfg.json` | 93 | 93 | 官方 87 条 + 内置保留 6 条旧值（1005、1007–1011），条目数不变 |
| `MutantEffect.json` | 18 | **19** | 新增 id=19「雪乡」（雪乡围炉活动概率触发） |
| `Goods.json` | 212 | 212 | 内容无变化 |
| `ranch/MCItemInfo.json` | 1388 | **1408** | 与官方 mcRes 1408 条一致 |

`ranch/` 其余 8 个读取配置（`MCAnimalConfig` 36、`MCAnimalMutation` 35、`MCMutantInfo` 2、`MCFacilityConfig` 44、`MCTask` 546、`MCCanConfig`、`MCRanchFacilityConfig`、`MCRanchWeightTier`）与官方一致；`BigFarmLevel`（90 级）主包数据未变，保持原文件。

`collections/`：`CollectionPedestal.json` 新增第 4 个底座 `610314`「雪落琉璃」（`category: 1`、`offsetY: 30`）；其余 Collection 配置与官方一致。

## 3. 图标

- 下载结果：官方图标 1680 张成功（与旧内置逐字节比对：1620 张相同，60 张为内置原先缺图，**无已存在图标被替换**），60 张新增写入内置目录，内置数 1647 → **1707**；下载失败 75 个为历史缺失/不可映射资源（`PATH_NOT_FOUND` 63、`PATH_AMBIGUOUS` 10、`UNMAPPABLE_NO_IMAGE_FIELD` 2），不影响新 id。补入的 60 张为本次新物品/底座图标（1055–610314）及此前缺失的川蜀相关图标（1700001–1700020、140101011–140105022 共 40 张）。
- 植物图标：无缺图植物（347 株均可取到图标）。

## 4. 私有本地数据站

`local-cloud-data/www/` 由新版配置重新生成并替换（只替换 `www/`，`token`、`tls/`、脚本及 `install-on-nas.sh` 哈希未变）：

- 版本：`2026.12.24-c76709`，`contentHash: c76709aa561f`，`source: { wxapkg: "afb62" }`。
- 计数：`plants 347 / plantable 247 / seeds 255 / fruits 254 / items 1418 / icons 1707`。
- 5 个数据文件与全部 1707 张图标的 SHA-256 均与 `game-data.json` 清单一致；`browse.json` 的条目描述不再含原始富文本标签（沿用上游清理逻辑）。
- 仅在本机回环临时端口（非 3443）实测：无凭据 401、带 token 清单与具体数据文件/新增图标 200、越权路径 404；测试进程已停止。**未改动 NAS 上任何文件，未重启任何套件或服务。**

## 5. 未改动的部分

- TSDK：解包目录带出的 QQ `tsdk/tsdk.wasm` 为新版本（161137 字节，SHA-256 `6a55fae4…`），与仓库现有 `tsdk.wasm` 不同；本次仅做数据更新，未替换 TSDK、未改 `tsdk-runtime.ts` 与测试常量。微信 `tsdk-wx.wasm` 未动（上游 12-24 已将其更新到 `v3.9.0.1798014665`）。
- 客户端默认版本：解包项目名 `client_1.18.3.27`，上游 `c5580ae` 已将 QQ/微信默认版本对齐 `1.18.3.27_20261223`；本次未单独改 `config.ts`。
- `Land.json`、`RoleLevel.json`、`pending-content.json`、proto、其余 `allconfig` 分析素材未入库。
