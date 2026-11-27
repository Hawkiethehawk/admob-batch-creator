# 验证说明（0.6.0）

本页说明检查范围与复现方式。示例和测试夹具使用测试身份；浏览器配置、账号清单、逐行真实 ID 和本地运行记录不属于公开教程。

## 检查命令

使用 Node.js 24+，在仓库根目录运行：

```bash
npm ci
npm run typecheck
npm test
npm run build
node --check dist/admob-batch-creator.user.js
```

也可运行 `node scripts/verify.mjs` 依次执行类型、测试、构建与语法检查。0.6.0 对应 510 项逻辑、DOM 和运行时检查；输出见 [完整测试记录](test-results-0.6.0.txt)。

## 隔离浏览器回归

```bash
npx playwright install chromium
npm run test:browser
```

当前入口为 `tests/serial.browser.mjs`，使用实际构建包、页面适配器、Web Locks 和 2.5 秒提交间隔，后端为模拟服务。覆盖以下场景：

| 场景 | 核对内容 |
| --- | --- |
| 多应用混合任务 | 两个同名应用分别执行 22 条配置，共 44 条；按应用及行顺序完成，单页执行，逐项核对格式、竞价、底价和 ID |
| 多计划历史 | 历史选择、分页、显示筛选；一次复制完整 147 行五列，其中缺失 ID 的行保留；CSV 及只读补充行为 |
| 中断恢复 | 取得原 ID 后模拟核验失败，刷新恢复、按原 ID 核验、继续剩余任务，原任务不重复提交 |

[浏览器检查结果](../tests/serial-browser-results-0.6.0.json) 记录对应构建的 SHA-256 和通过情况。旧 `tests/browser.mjs` 保留历史并行机制用例，当前 `test:browser` 使用串行入口。

## 应用与预设回归

- 完整应用分页、延迟行渲染、同名应用、显式 ID 冲突和首次空广告单元页。
- 预设保存 / 覆盖 / 载入，组只引用已有预设，绑定后禁止删除，确认前变化检测和任务快照。
- 单页执行顺序、取消与停止、已知 ID 恢复、持久化归属和提交许可。
- 历史多选去重、请求 / 实际字段、筛选范围、CSV 和全量五列复制。

构建文件与 [SHA256SUMS.txt](../dist/SHA256SUMS.txt) 应保持一致。隔离回归不能替代每个使用环境对实际页面结构和登录状态的核对；适配边界见 [adapter-limitations.md](adapter-limitations.md)。
