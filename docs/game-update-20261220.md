# 2026-12-20 游戏数据更新（mainscene 75c03 / mcRes a679a）

> 不是新版游戏客户端说明，只是记录这次 `core/src/gameConfig` 与私有数据站 `www/` 的更新来源、各文件变化和验证范围。流程依据见 [game-update-checklist.md](game-update-checklist.md)。

## 1. 数据来源

QQ 端小游戏被 QQEX 自动解包（无需手工反编译）：

- 解包目录：`%APPDATA%\QQEX\miniapp\temps\miniapp_src\1112386029_3_9905aed7852e943510d7f121ec9ae3ec\`
- `src\settings.5eb48.json`：CDN `https://cdn-resource.nqf.qq.com/release/`，`mainscene: 75c03`、`extraRes: 51b9d`、`mcRes: a679a` 等；`tsdk/tsdk.wasm` 为 QQ TSDK（未采用，见第 5 节）。
- 农场/收藏配置：`node tools/download-game-config.js --source <解包目录> --output <临时目录>`，根目录 8 个 JSON + `allconfig/` 190 个文件。
- 牧场配置：`mcRes` bundle 的配置在 `mcconfig/*`（`download-game-config.js` 只扫 `config/*`），用与主站相同的 Base64 + XOR 解码与 `TextAsset` 提取方式从 `remote/mcRes/import/...` 下载到仓库外。`mcRes/config.a679a.json` 的 `mcconfig` 共 98 项、49 个不同配置名（每项在 manifest 里出现两次，`asset` 分别为 1/2；实际成功解码的是装配后的文档）；仓库只取代码实际读取的 10 个。
- 图标：`node tools/download-game-images.js --input <农场配置目录> --output <临时目录> --source <解包目录>`，结果 `1620 downloaded / 115 failed`。失败均为历史遗留：`PATH_NOT_FOUND` 63、`PATH_AMBIGUOUS` 10、`UNMAPPABLE_NO_IMAGE_FIELD` 42；本次新增 id 全部下载成功。

## 2. 内置配置变化

| 文件 | 旧 | 新 | 说明 |
| --- | --- | --- | --- |
| `ItemInfo.json` | 1305 | **1398** | 官方 1388 条，`build-game-data.cjs --update-bundled` 按 id 合并保留内置独有 10 条（旧展台与展台惊喜礼包）；新增 93 条：黑布林种子 20017、黑布林果实 40017、邀友活动兑换券 1050、川蜀零食（101641–101664，含重复 id 对应不同档位文案）、小熊猫/穿山甲/雉鸡/安哥拉兔/袋鼠/猴子/长颈鹿/羚羊及幼崽/巨大形态等 |
| `Plant.json` | 346 | **347** | 新增「黑布林」1020017（种子 20017，果 40017×10，6 阶段各 8640 秒，1 季，经验 1440）；已有作物 297 条字段更新 |
| `Illustrated.json` | 352 | **361** | +9 条，已有条目 341 条字段更新 |
| `BuffCfg.json` | 63 | **93** | 官方 87 条 + 保留内置旧值 6 条（1005、1007–1011） |
| `Goods.json` | 204 | **212** | +8 条，8 条字段更新 |
| `MutantEffect.json` / `Land.json` / `RoleLevel.json` | 18 / 24 / 280 | 不变 | 与官方一致 |

旧展台 610201–610206、610301–610303 与 101614 在官方 CDN 数据中已不存在，但仍在仓库内置的 `ItemInfo.json` 中（合并保留）；对应旧图标也保留。`collections/CollectionPedestal` 则按官方新数据更新为 3 个展台（见下），所以「藏品 → 场景展示」只认 610100 / 610211 / 610312。

`Collections/*` 来自主 bundle `allconfig`：

| 文件 | 旧 | 新 | 说明 |
| --- | --- | --- | --- |
| `CollectionItem` | 36 | 36 | 条目数不变，字段重排并去掉 `offsetY`（官方不带该字段） |
| `CollectionPedestal` | 8 | **3** | 仅 610100（默认）/ 610211 / 610312；`category` 由字符串 `"1"` 变为数字 `1`，新增 `offsetY`（610312 为 20，其余 null） |
| `CollectionScoreReward` | 22 | **23** | 新增 23 级（分数 448900，`rewards: null`） |
| `CollectionSeries` | 5 | **6** | 新增 3002「蜀不胜数」；`wish_cooldown` 86400 → 172800；`category` 变为数字 |
| `CollectionStarLevelNeed` | 25 | **30** | 新增 3002 的 5 档；4/5 星的 `items_need` 需求下调 |
| `CollectionParams` | 3 | 3 | RULE 的图片高度 1065 → 1240 |

`collections.ts` 读配置时 `Number(row.category) === 1`，字符串/数字皆可；`offsetY` 前端未读取。

## 3. 牧场配置（mcRes）

| 文件 | 旧 | 新 |
| --- | --- | --- |
| `ranch/MCItemInfo.json` | 1176 | **1388** |
| `ranch/MCAnimalConfig.json` | 28 | **36**（+小熊猫 60017、穿山甲 60018、雉鸡 60019、安哥拉兔 60020、袋鼠 70013、猴子 70014、长颈鹿 70015、羚羊 70016；已有 28 条补充 `shine_item_id`、`camera_zoom`、`stage_scale` 等字段） |
| `ranch/MCAnimalMutation.json` | 27 | **35** |
| `ranch/MCMutantInfo.json` | 1 | **2**（新增「闪耀」） |
| `ranch/MCFacilityConfig.json` | 37 | **44**（+7 个设施；3 条补 `next_facility_id`） |
| `ranch/MCTask.json` | 518 | **546**（+28 条成长任务，9 条字段调整） |
| `ranch/BigFarmLevel.json` | 65 | **90** 级（1–65 值不变，与旧版逐条相等） |
| `MCCanConfig` / `MCRanchFacilityConfig` / `MCRanchWeightTier` | 不变 | 内容语义一致，仅重新格式化 |

`ranch/MCItemInfo.json` 官方版本**不含**旧展台等 10 个仅内置条目（与主 `ItemInfo.json` 的保留策略不同），即牧场道具表是官方原始 1388 条。`MCAnimalConfig` 等按官方 2 空格缩进写入。

## 4. 图标

- 内置 `seed_images_named/seed_images/`：1547 → **1647**（+100 新增，由 `build-game-data.cjs --update-bundled` 只补缺图；39 张内容变化的官方图另行覆盖：100013、101502、2165–2169、40107、610100、700001–700006、710001–710006、720001–720006、730001–730006、740001–740006）。新增图标包括 1020017/20017/40017（黑布林三张同图）、101629–101664（BD 礼包与川蜀零食）、1060017–1060020 等新牧场物品。
- 私有数据站 `local-cloud-data/www/`：由更新后的内置配置经 `build-game-data.cjs --out` 生成，版本 `2026.12.20-f46793`、`contentHash f46793325745`，`counts: plants 347 / seeds 255 / fruits 254 / items 1398 / icons 1647`；只替换 `www/`，`token`、`tls/` 与脚本哈希前后不变。

## 5. 没有改的

- **TSDK**：新包 `tsdk.wasm` 为 `v3.9.0.1797585980`、161134 字节、sha256 `f8c532f8a58ef6bd4db16de31d1713a5bdbc1df77bfe8f74465b392e6a61e0b3`。临时替换后 `core/tests/tsdk-runtime.test.js` 的「QQ host inputs reproduce the complete audited credential byte vector」失败（新 wasm 生成的凭据字节与旧常量不同），未做真机登录验证，已回退 `tsdk.wasm`、`tsdk-runtime.ts`、测试与编译产物到上游版本。微信 TSDK 仍在加密 wxapkg 内，未动。
- `config.ts` 默认客户端版本保持 `1.18.2.25_20261218`（上游未改；新包 `project.config.json` 里项目名仍是 `client_1.18.2.25`，game.js 中也未找到更新的完整版本串）。
- `pending-content.json`、proto、`allconfig` 中其余配置均未进仓库。

## 6. 验证

- JSON 全部可解析；新写入文件换行 LF、UTF-8 无 BOM。
- `pnpm -C core test`：584 项，583 通过，1 失败——`wx-login-device.test.js` 的文件权限断言在 Windows 上 `stat.mode & 0o777` 为 `0666`（Linux 语义下 chmod 0600 才为 `0600`），与数据无关，未在 Linux 复跑。
- `pnpm -C web test` 98/98；`vue-tsc -b` 无输出；`web build` 成功。
- 私有数据站实测：无 token 401、带 token 200、越权路径 404；真实同步服务首次 `changed:true` 写入 5 个数据文件、二次 `changed:false`，新进程读到 `version 2026.12.20-f46793`、`noToken:false`、`builtin:false`，`getPlantById(1020017)` 为「黑布林」、`getItemById(20017)` 为「黑布林种子」。
- 未用真号验证，未在群晖实机安装。
