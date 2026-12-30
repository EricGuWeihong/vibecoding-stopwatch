# 素材许可证（Asset Licenses）

本仓库的**代码**使用根目录 [LICENSE](LICENSE)（MIT）。下表列出的**角色美术素材**不适用 MIT，
而是各自的 Creative Commons 非商用许可证：**不可商用**；转载、修改或再分发时须保留署名和许可证说明。

固件目录 [firmware/vibecoding-stopwatch/](firmware/vibecoding-stopwatch/) 中来自 M5Stack 上游的文件
（含其图标、表盘图片与字体转换结果）随上游 MIT 许可证分发，见
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 1. 作者自制角色：CC BY-NC 4.0

- 许可证：知识共享 署名-非商业性使用 4.0 国际（CC BY-NC 4.0）
- 全文：<https://creativecommons.org/licenses/by-nc/4.0/legalcode>（摘要：<https://creativecommons.org/licenses/by-nc/4.0/>）
- 署名：EricGuWeihong，vibecoding-stopwatch 项目
- **不可商用。**

| 文件 | 内容 |
|---|---|
| `firmware/vibecoding-stopwatch/main/assets/images/pet_codex_redpanda.c` | Codex 宠物：红熊猫，100×140 GIF 动画（以 C 数组形式存放） |
| `firmware/vibecoding-stopwatch/main/assets/images/pet_claude_buddy.c` | Claude 宠物：像素猫头鹰，100×140 GIF 动画，由 `claude-buddy.png` 生成 |
| `simulator/src/assets/claude-buddy.png` | 像素猫头鹰原图 |
| `simulator/src/assets/codex-pet.png` | 模拟器早期使用的蓝白像素猫 |
| `simulator/src/assets/pets/codex-redpanda.gif`、`claude-buddy.gif` | 从上面两个固件 C 数组原样提取的 GIF，供模拟器显示 |

生成这些资源的转换脚本（`firmware/vibecoding-stopwatch/tools/convert_claude_buddy_pet.py`、
`convert_codex_pet.py`）是代码，按 MIT 许可；脚本的**输出**仍属于上表素材。

## 2. 鲸鱼娘（DSH 宠物）：CC BY-NC-SA 4.0

- 许可证：知识共享 署名-非商业性使用-相同方式共享 4.0 国际（CC BY-NC-SA 4.0），沿用原作许可证
- 全文：<https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode>（摘要：<https://creativecommons.org/licenses/by-nc-sa/4.0/>）
- **不可商用**；衍生作品必须以相同许可证共享。
- 署名：
  - 动画来自 <https://github.com/PC2005-cloud/dsh-pet>（该项目代码为 MIT）；
  - 角色为社区对 DeepSeek「大肥鱼」的二次创作，**不是 DeepSeek 官方形象**；
  - 原型「溟月」作者：B 站 @上善无形；女仆版设计：B 站 @ZipZipPipe。

| 文件 | 内容 |
|---|---|
| `firmware/vibecoding-stopwatch/main/assets/images/pet_dsh_whale.c` | 待机挥手动画 |
| `firmware/vibecoding-stopwatch/main/assets/images/pet_dsh_whale_tap.c` | 点按反应动画（开心跳 + 爱心） |
| `simulator/src/assets/pets/dsh-whale.gif` | 从 `pet_dsh_whale.c` 原样提取的 GIF，供模拟器显示 |

两个文件由 `firmware/vibecoding-stopwatch/tools/convert_dsh_whale_pet.py` 从 dsh-pet 的 `assets/webm/` 片段
转换并调色得到。脚本本身是 MIT 代码；它的输出继承 CC BY-NC-SA 4.0。

## 3. 随代码按 MIT 分发的图片

以下图片是项目文档的一部分，按根目录 MIT 许可证分发：

- `docs/ui/mockups/`：UI 设计稿（借助 AI 图像生成工具制作，已去除生成元数据）；
- `docs/ui/audit/`、`docs/ui/qa/`：模拟器与设计稿的截图、对比图；
- `docs/images/readme/`：README 用的模拟器截图（示例数据）；
- `firmware/vibecoding-stopwatch/main/assets/images/icon_vibe_coding.c`：VibeCoding 应用图标。

截图和设计稿中如果出现上面第 1、2 节的角色形象，这些形象本身仍受第 1、2 节的许可证约束。

## 4. 不在仓库中的素材

仓库不包含任何第三方角色或游戏形象。如果你在本机用私有素材替换 Claude 宠物
（见 [README](README.md#本地私有素材覆盖)），该文件位于被 Git 忽略的
`firmware/vibecoding-stopwatch/main/assets/images/local/`，不会被提交，也不受本文件约束——
请自行确认你有权使用它。

## 5. 商标

Claude、Anthropic、Codex、OpenAI、DeepSeek、M5Stack 等名称是各自权利人的商标。
本项目是非官方个人项目，与上述公司没有关联，素材许可证也不授予任何商标权。
