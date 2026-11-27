# 安装和更新

[README 安装教程](../README.md#install) 提供从零开始的操作步骤。本页汇总部署选项。

## 直接安装

在登录 AdMob 的同一浏览器配置中安装并启用 [Tampermonkey](https://www.tampermonkey.net/)，允许脚本访问 AdMob。打开 [安装 / 更新链接](https://raw.githubusercontent.com/Hawkiethehawk/admob-batch-creator/main/dist/admob-batch-creator.user.js)，在官方安装页面核对脚本名和版本后安装。刷新 AdMob 页面，确认面板出现。

浏览器提示需要“允许用户脚本”或开发者模式时，在扩展管理页按提示开启。后台页面应使用中文。

## 从文件安装

下载仓库中的 [dist/admob-batch-creator.user.js](../dist/admob-batch-creator.user.js)，在 Tampermonkey 控制面板的“实用工具”区域通过文件导入，确认脚本启用。校验值见 [SHA256SUMS.txt](../dist/SHA256SUMS.txt)。

## 构建或团队分发

需要修改源码时，使用 Node.js 24+，在仓库根目录运行 `npm ci` 和 `npm run build`。只分发构建后的单个 `.user.js` 文件即可。可以通过文件导入、本地 HTTP 服务或团队静态 HTTPS 地址安装；运行脚本不需要部署后端服务。

## 更新与存储

覆盖更新原脚本，再刷新 AdMob。预设、预设组和历史保存在当前浏览器配置的脚本存储中；另一个浏览器配置不会自动获得这些数据。更新前先暂停执行中的任务并保留已有结果，更新后按原 ID 核验未决项。

## 页面范围

脚本匹配 `https://admob.google.com/*`、`https://apps.admob.com/*`。进入“所有应用”会读取完整分页；进入某个应用的“广告单元”页则识别当前应用。登录和应用管理仍通过 AdMob 页面完成。
