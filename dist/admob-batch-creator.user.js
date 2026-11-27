// ==UserScript==
// @name         AdMob Batch Creator
// @namespace    local.admob-batch-creator
// @version      0.6.0
// @description  中文 AdMob 多应用串行创建、预设组、混合广告类型及核验导出
// @match        https://admob.google.com/*
// @match        https://apps.admob.com/*
// @run-at       document-end
// @noframes
// @sandbox      DOM
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        GM_setClipboard
// @grant        GM_getTab
// @grant        GM_saveTab
// ==/UserScript==

"use strict";
(() => {
  // workspace:src/types.ts
  var STATUS_ZH = { pending: "待执行", filling: "填表中", submitting: "提交中", verifying: "核验中", success: "成功", failed: "明确失败", uncertain: "结果不确定", "created-unverified": "已创建但配置待核验", exists: "已存在", conflict: "冲突", stopped: "已停止" };
  var FORMAT_ZH = { interstitial: "插页式", "app-open": "开屏", native: "信息流（原生高级广告）", banner: "横幅", rewarded: "激励广告", "rewarded-interstitial": "插页式激励广告" };
  var standardMedia = ["文字、图片和富媒体", "视频"];
  var MEDIA_DEFAULTS = {
    banner: standardMedia,
    interstitial: standardMedia,
    "app-open": standardMedia,
    native: ["图片", "视频"],
    rewarded: ["视频", "广告连播", "互动式"],
    "rewarded-interstitial": ["视频", "互动式"]
  };
  var REWARD_DEFAULT = { amount: "1", item: "Reward" };
  var MODE_ZH = { manual: "人工指定底价", auto: "由 Google 优化", disabled: "已停用" };

  // workspace:src/history.ts
  function summarizeBatch(batch) {
    return {
      id: batch.id,
      format: batch.format,
      mode: batch.mode ?? "manual",
      phase: batch.phase,
      createdAt: batch.createdAt,
      startedAt: batch.startedAt ?? batch.confirmedAt,
      completedAt: batch.completedAt,
      total: batch.tasks.length,
      succeeded: batch.tasks.filter((task) => ["success", "exists"].includes(task.status)).length
    };
  }
  function batchElapsed(batch, now = Date.now()) {
    if (!batch.startedAt || !batch.completedAt && batch.phase === "done") return "未知";
    const start = Date.parse(batch.startedAt), end = batch.completedAt ? Date.parse(batch.completedAt) : now;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return "未知";
    return `${((end - start) / 1e3).toFixed(1)} 秒${batch.completedAt ? "" : "（进行中）"}`;
  }

  // workspace:src/core.ts
  function normalizeDecimal(value) {
    const input = String(value).trim();
    if (!/^[0-9]+(?:\.[0-9]+)?$/.test(input)) {
      throw new Error("底价须为非负十进制数字；不要包含货币符号、千分位、指数或逗号小数点");
    }
    const [whole, fraction = ""] = input.split(".");
    const integer = whole.replace(/^0+(?=\d)/, "");
    const digits = fraction.replace(/0+$/, "");
    return digits ? `${integer}.${digits}` : integer;
  }
  function decimalEqual(left, right) {
    try {
      return normalizeDecimal(left) === normalizeDecimal(right);
    } catch {
      return false;
    }
  }
  var MAX_NAME_LENGTH = 80;
  function detectDelimiter(text) {
    let quoted = false;
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (char === '"') {
        if (quoted && text[index + 1] === '"') index += 1;
        else quoted = !quoted;
      } else if (!quoted && char === "	") return "	";
      else if (!quoted && (char === "\r" || char === "\n")) {
        if (text.slice(0, index).trim()) break;
      }
    }
    return ",";
  }
  function readRecords(text, delimiter) {
    const records = [];
    let field = "", fields = [], errors = [];
    let quoted = false, closed = false, line = 1, recordLine = 1;
    const finish = () => {
      fields.push(field);
      if (fields.some((v) => v.trim() !== "") || errors.length) records.push({ line: recordLine, fields, errors });
      field = "";
      fields = [];
      errors = [];
      closed = false;
    };
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (quoted) {
        if (char === '"') {
          if (text[index + 1] === '"') {
            field += '"';
            index += 1;
          } else {
            quoted = false;
            closed = true;
          }
        } else if (char === "\r" || char === "\n") {
          if (char === "\r" && text[index + 1] === "\n") index += 1;
          field += "\n";
          line += 1;
        } else field += char;
        continue;
      }
      if (char === delimiter) {
        fields.push(field);
        field = "";
        closed = false;
      } else if (char === "\r" || char === "\n") {
        if (char === "\r" && text[index + 1] === "\n") index += 1;
        finish();
        line += 1;
        recordLine = line;
      } else if (char === '"') {
        if (field === "" && !closed) quoted = true;
        else {
          errors.push("引号位置无效；含分隔符的字段请用双引号包围");
          field += char;
        }
      } else if (closed) {
        errors.push("闭合引号后出现多余字符");
        field += char;
      } else field += char;
    }
    if (quoted) errors.push("字段双引号未闭合");
    finish();
    return records;
  }
  function parseInput(text, options = {}) {
    const manual = !options.mode || options.mode === "manual";
    const maxNameLength = Math.min(MAX_NAME_LENGTH, options.maxNameLength ?? MAX_NAME_LENGTH);
    if (!Number.isInteger(maxNameLength) || maxNameLength < 1) throw new Error("名称长度限制无效");
    const cleaned = text.replace(/^\uFEFF/, "");
    const records = readRecords(cleaned, detectDelimiter(cleaned));
    const headerName = /^(广告位名称|广告单元名称|名称|ad\s*unit\s*name)$/i;
    const headerFloor = /^(底价|底价usd|底价[（(]usd\s*[/／]\s*千次展示[）)]|floor(?:\s*usd)?)$/i;
    if (records[0]?.fields.length === 2 && headerName.test(records[0].fields[0].trim()) && headerFloor.test(records[0].fields[1].trim()) && !records[0].errors.length) records.shift();
    else if (!manual && records[0]?.fields.length === 1 && headerName.test(records[0].fields[0].trim()) && !records[0].errors.length) records.shift();
    const rows = records.map((record) => {
      const [name = "", rawFloor = ""] = record.fields;
      const errors = [...new Set(record.errors)];
      if (record.fields.length !== 2 && (manual || record.fields.length !== 1)) errors.push(`应为${manual ? "两列" : "名称一列或名称、底价两列"}，实际为 ${record.fields.length} 列`);
      if (!name.trim()) errors.push("广告位名称不能为空");
      if (name !== name.trim()) errors.push("名称前后存在空白，请明确修正");
      if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(name)) errors.push("名称包含不支持的控制字符");
      if (name.length > maxNameLength) errors.push(`名称超过限制 ${maxNameLength} 个字符，未截断`);
      let floor = rawFloor;
      if (manual) {
        if (!rawFloor.trim()) errors.push("缺失底价");
        else {
          try {
            floor = normalizeDecimal(rawFloor);
          } catch (error) {
            errors.push(error.message);
          }
        }
      }
      return { line: record.line, name, floor, errors };
    });
    return rows;
  }
  function matchesFloor(actual, floor, mode = "manual") {
    return actual.mode === mode && (mode !== "manual" || actual.currency === "USD" && actual.floor !== void 0 && decimalEqual(actual.floor, floor));
  }
  function matchesRequestedConfiguration(actual, floor, mode = "manual", partnerBidding = false) {
    return partnerBidding ? actual.partnerBidding === true && actual.mode === "partner-bidding" : actual.partnerBidding !== true && matchesFloor(actual, floor, mode);
  }
  function classifyLookup(lookup, identity, format, name, floor, mode = "manual") {
    if (!lookup.complete) return { status: "uncertain", reason: lookup.reason || "已有广告位读取不完整，不能判定不存在" };
    const matches = lookup.matches.filter((match) => match.name === name);
    if (matches.length === 0) return { status: "pending", reason: "已完整检查，未发现同名广告位" };
    if (matches.length > 1) return { status: "uncertain", reason: "存在多个同名广告位，需人工核验" };
    const actual = matches[0];
    if (actual.publisherId !== identity.publisherId || actual.appId !== identity.appId) return { status: "uncertain", reason: "同名结果所属发布商或应用无法确认", actual };
    if (!actual.unitId || !/^ca-app-pub-\d{16}\/\d{10}$/.test(actual.unitId) || !actual.unitId.startsWith(`ca-app-${identity.publisherId}/`)) return { status: "uncertain", reason: "未获得可核对的真实广告位 ID", actual };
    if (actual.format && actual.format !== format) return { status: "conflict", reason: "同名广告位的广告格式不同", actual };
    if (actual.mode && actual.mode !== mode) return { status: "conflict", reason: "同名广告位的底价模式不同", actual };
    if (mode === "manual" && actual.currency && actual.currency !== "USD") return { status: "conflict", reason: "同名广告位底价币种不是 USD", actual };
    if (mode === "manual" && actual.floor !== void 0 && !decimalEqual(actual.floor, floor)) return { status: "conflict", reason: "同名广告位底价金额不同或无法解释", actual };
    if (!actual.verified || actual.format !== format || !matchesFloor(actual, floor, mode)) return { status: "uncertain", reason: "同名广告位配置未完整核验", actual };
    return { status: "exists", reason: "已有同名、同格式、同底价配置广告位，跳过创建", actual };
  }
  var ALLOWED = {
    pending: ["filling", "exists", "conflict", "uncertain", "failed", "stopped"],
    filling: ["submitting", "pending", "failed", "stopped", "uncertain", "exists", "conflict"],
    submitting: ["verifying", "uncertain", "created-unverified"],
    verifying: ["success", "exists", "uncertain", "created-unverified", "conflict"],
    success: [],
    exists: [],
    conflict: ["verifying"],
    failed: ["pending", "stopped", "verifying"],
    uncertain: ["verifying", "created-unverified", "failed"],
    "created-unverified": ["verifying"],
    stopped: ["pending", "verifying"]
  };
  var FINAL = /* @__PURE__ */ new Set(["success", "failed", "created-unverified", "exists", "conflict", "stopped", "uncertain"]);
  function transition(task, status, reason = "") {
    if (task.status !== status && !ALLOWED[task.status].includes(status)) throw new Error(`不允许的任务状态转换：${task.status} → ${status}`);
    if (task.intentAt && ["pending", "filling", "failed", "stopped"].includes(status)) throw new Error("已有提交意图，必须核验，不能重新创建或断言失败");
    if (status === "submitting" && (!task.assignmentId || !task.workerId || !task.intentAt)) throw new Error("提交前必须持久化提交意图与任务归属");
    if (status === "success") {
      const actual = task.actual;
      if (!actual?.verified || !actual.unitId || !/^ca-app-pub-\d{16}\/\d{10}$/.test(actual.unitId) || !actual.publisherId || !actual.appId || !actual.unitId.startsWith(`ca-app-${actual.publisherId}/`) || !actual.appId.startsWith(`ca-app-${actual.publisherId}~`) || actual.name !== task.name || !actual.format || !matchesRequestedConfiguration(actual, task.floor, task.mode ?? "manual", task.partnerBidding)) {
        throw new Error("实际保存配置与广告位 ID 尚未完整核验，不能标记成功");
      }
    }
    task.status = status;
    task.reason = reason;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    task.logs.push({ at: now, step: status, message: reason });
    if (FINAL.has(status)) task.finishedAt = now;
    else delete task.finishedAt;
    return task;
  }
  function newId() {
    return globalThis.crypto.randomUUID();
  }
  function createBatch(rows, identity, format, concurrency, execution, sourceUrl, controllerId, mode = "manual", partnerBidding = false) {
    if (partnerBidding) mode = "disabled";
    if (!["manual", "auto", "disabled"].includes(mode)) throw new Error("不支持的底价模式");
    if (!Array.isArray(rows) || !rows.length) throw new Error("请输入至少一条广告位");
    for (const row of rows) {
      if (!row || !Array.isArray(row.errors) || row.errors.length) throw new Error("输入存在行级错误，请先修正");
      if (typeof row.name !== "string" || !row.name.trim() || row.name !== row.name.trim() || row.name.length > MAX_NAME_LENGTH || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(row.name)) throw new Error(`第 ${row.line} 行广告位名称无效或超过 ${MAX_NAME_LENGTH} 个字符`);
      if (!Number.isSafeInteger(row.line) || row.line < 1) throw new Error("输入原始行号无效");
      if (typeof row.floor !== "string") throw new Error(`第 ${row.line} 行底价须为十进制字符串`);
      if (mode === "manual") normalizeDecimal(row.floor);
    }
    if (!/^pub-\d{16}$/.test(identity.publisherId) || !/^ca-app-pub-\d{16}~\d{10}$/.test(identity.appId) || !identity.appId.startsWith(`ca-app-${identity.publisherId}~`)) throw new Error("发布商 ID 或应用 ID 无效或不匹配");
    if (![1, 2, 3, 4, 5].includes(concurrency)) throw new Error("并发数必须为 1、2、3、4 或 5");
    if (!Object.hasOwn(FORMAT_ZH, format)) throw new Error("不支持的广告格式");
    if (partnerBidding && format === "rewarded-interstitial") throw new Error("插页式激励广告不支持合作平台出价");
    if (!["tabs", "single", "paged"].includes(execution)) throw new Error("不支持的执行模式");
    if (typeof controllerId !== "string" || !controllerId.trim()) throw new Error("主控标识不能为空");
    return {
      schema: 1,
      id: newId(),
      identity: structuredClone(identity),
      format,
      mode,
      partnerBidding,
      currency: "USD",
      concurrency: execution === "tabs" ? concurrency : 1,
      execution,
      sourceUrl,
      phase: "draft",
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      canaryPassed: false,
      controllerId,
      tasks: rows.map((row) => ({ id: newId(), line: row.line, name: row.name, mode, ...partnerBidding ? { partnerBidding: true } : {}, floor: mode === "manual" ? normalizeDecimal(row.floor) : "", status: "pending", reason: "", attempts: 0, logs: [] }))
    };
  }
  function spreadsheetText(value) {
    let text = value === void 0 || value === null ? "" : String(value);
    if (/^[\s\u0000-\u001F]*[=+\-@]/.test(text) || /^[\t\r\n]/.test(text)) text = `'${text}`;
    return text;
  }
  function csvCell(value) {
    return `"${spreadsheetText(value).replace(/"/g, '""')}"`;
  }
  function exportCsv(batch, filter = "all") {
    const success = /* @__PURE__ */ new Set(["success", "exists"]);
    const tasks = batch.tasks.filter((task) => filter === "all" || (filter === "success" ? success.has(task.status) : !success.has(task.status)));
    const records = [["原始行号", "发布商ID", "应用名称", "App ID", "广告位名称", "广告格式", "请求底价模式", "请求底价USD", "实际底价模式", "实际底价", "实际币种", "广告位ID", "状态", "原因", "完成时间", "批次ID", "批次开始时间", "批次结束时间", "批次总耗时", "请求合作平台出价", "实际合作平台出价", "计划ID", "预设组ID", "预设组名称", "来源预设ID", "来源预设名称", "历史信息核对时间", "历史信息核对说明"]];
    const timing = summarizeBatch(batch);
    for (const task of tasks) {
      const partner = task.partnerBidding ?? batch.partnerBidding ?? false, mode = task.mode ?? batch.mode ?? "manual";
      records.push([task.line, batch.identity.publisherId, batch.identity.appName, batch.identity.appId, task.name, FORMAT_ZH[task.format ?? batch.format], partner ? "不适用（合作平台出价）" : MODE_ZH[mode], partner ? "" : task.floor, task.actual?.mode === "partner-bidding" ? "不适用（合作平台出价）" : task.actual?.mode, task.actual?.floor, task.actual?.currency, task.actual?.unitId, STATUS_ZH[task.status], task.reason, task.finishedAt, batch.id, timing.startedAt, timing.completedAt, batchElapsed(timing), partner ? "是" : "否", task.actual?.partnerBidding === void 0 ? "未读取" : task.actual.partnerBidding ? "是" : "否", batch.planId, batch.presetGroupId, batch.presetGroupName ?? "未关联预设组", task.presetId, task.presetName ?? "未记录", task.historyCheckedAt, task.historyCheckError]);
    }
    return `\uFEFF${records.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r
`;
  }
  function copyDetailedResults(batches) {
    const cell = (value) => {
      const text = spreadsheetText(value);
      return /[\t\r\n"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const rows = [["应用名称", "广告位类型", "出价方式", "广告位名称", "广告位ID"]];
    for (const batch of batches) for (const task of batch.tasks) {
      const actual = task.actual;
      const valid = !!actual?.unitId && new RegExp("^ca-app-" + batch.identity.publisherId + "/\\d{10}$").test(actual.unitId) && (!actual.appId || actual.appId === batch.identity.appId);
      const partner = actual?.partnerBidding ?? (actual?.mode === "partner-bidding" ? true : task.partnerBidding ?? batch.partnerBidding ?? false);
      rows.push([batch.identity.appName, FORMAT_ZH[(valid ? actual?.format : void 0) ?? task.format ?? batch.format] ?? "未知", partner ? "bidding" : "waterfall", (valid ? actual?.name : void 0) ?? task.name, valid ? actual.unitId : ""]);
    }
    if (rows.length === 1) throw new Error("没有可复制的任务记录");
    return rows.map((row) => row.map(cell).join("	")).join("\r\n");
  }

  // workspace:src/adapter.ts
  var ZH = {
    gridLabel: ["广告单元"],
    publisher: ["发布商 ID", "发布商ID"],
    appId: ["应用 ID", "应用ID", "AdMob 应用 ID"],
    appName: ["应用名称", "当前应用"],
    units: ["广告单元"],
    add: ["添加广告单元"],
    create: ["创建广告单元"],
    name: ["广告单元名称", "输入广告单元名称"],
    advanced: ["高级设置"],
    manual: ["人工指定底价"],
    auto: ["由 Google 优化", "Google 优化"],
    disabled: ["已停用"],
    floorGroup: ["有效每千次展示费用底价"],
    floor: ["输入全球有效每千次展示费用底价", "全局底价", "全球底价"],
    format: ["广告格式"],
    unitId: ["广告单元 ID", "广告单元ID"],
    mode: ["底价模式"],
    amount: ["全局底价"],
    currency: ["底价币种", "币种"],
    banner: ["横幅广告", "横幅"],
    interstitial: ["插页式广告", "插页式", "插屏"],
    rewarded: ["激励广告", "激励"],
    "rewarded-interstitial": ["插页式激励广告", "激励插页式广告", "插页式激励", "激励插页式"],
    "app-open": ["开屏广告", "开屏"],
    native: ["原生高级广告", "原生广告", "原生"],
    next: ["转到下一页", "下一页"],
    first: ["转到首页", "第一页"],
    back: ["返回", "转到广告单元列表"]
  };
  var FORMAT_LABELS = {
    banner: ZH.banner,
    interstitial: ZH.interstitial,
    rewarded: ZH.rewarded,
    "rewarded-interstitial": ZH["rewarded-interstitial"],
    "app-open": ZH["app-open"],
    native: ZH.native
  };
  var FORMAT_PAGE = {
    banner: "横幅广告",
    interstitial: "插页式广告",
    rewarded: "激励广告",
    "rewarded-interstitial": "插页式激励广告",
    "app-open": "开屏广告",
    native: "原生高级广告"
  };
  var PUBLISHER_RX = /^pub-\d{16}$/;
  var APP_RX = /^ca-app-pub-(\d{16})~(\d{10})$/;
  var UNIT_RX = /^ca-app-pub-(\d{16})\/(\d{10})$/;
  var ANY_APP_RX = /ca-app-pub-\d{16}~\d{10}/;
  var ANY_UNIT_RX = /ca-app-pub-\d{16}\/\d{10}/;
  var SESSION_IDENTITY = "abc:live-identity:";
  var DEFAULT_MEDIA_TYPES = MEDIA_DEFAULTS.interstitial;
  var PARTNER_BIDDING_LABEL = "我目前在另一中介平台（而非 AdMob）上将此广告单元用于实时出价。";
  var AdapterError = class extends Error {
    code;
    fatal;
    actual;
    constructor(code, message, fatal = true, actual) {
      super(message);
      this.name = "AdapterError";
      this.code = code;
      this.fatal = fatal;
      this.actual = actual;
    }
  };
  var txt = (e) => (e?.textContent ?? "").replace(/\s+/g, " ").trim();
  function fieldText(element, preserveWhitespace = false) {
    if (!element) return "";
    const copy = element.cloneNode(true);
    for (const icon of copy.querySelectorAll("help-tooltip-icon, material-icon, .material-icons, .material-icons-extended")) icon.remove();
    const value = copy.textContent || "";
    return (preserveWhitespace ? value : value.replace(/\s+/g, " ")).trim();
  }
  var compact = (s) => s.replace(/[：:\s]/g, "");
  var sameLabel = (s, labels) => labels.some((x) => compact(s) === compact(x));
  var containsLabel = (s, labels) => labels.some((x) => compact(s).includes(compact(x)));
  function displayedDecimal(value) {
    if (!/^(?:\d+|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d+)?$/.test(value)) return void 0;
    return normalizeDecimal(value.replace(/,/g, ""));
  }
  function inputMatchesValue(input, expected) {
    if (input.value === expected || decimalEqual(input.value, expected)) return true;
    const displayed = input.tagName === "INPUT" && input.closest("manual-ecpm-floor-input") ? displayedDecimal(input.value) : void 0;
    return displayed !== void 0 && decimalEqual(displayed, expected);
  }
  function visible(e) {
    if (!e.isConnected || e.closest('[hidden],[aria-hidden="true"],inert')) return false;
    const view = e.ownerDocument.defaultView;
    for (let node2 = e; node2; node2 = node2.parentElement) {
      const style2 = view?.getComputedStyle(node2);
      if (style2?.display === "none" || style2?.visibility === "hidden" || style2?.visibility === "collapse") return false;
    }
    return true;
  }
  function elements(scope, selector) {
    return [...scope.querySelectorAll(selector)].filter(visible);
  }
  function one(candidates, step) {
    const deduped = [...new Set(candidates)];
    if (deduped.length !== 1) throw new AdapterError("STRUCTURE", `${step}：找到 ${deduped.length} 个候选控件，已停止，需适配当前页面`);
    return deduped[0];
  }
  function enabled(e) {
    return !e.hasAttribute("disabled") && e.getAttribute("aria-disabled") !== "true" && !e.classList.contains("is-disabled");
  }
  function accessibleName(e) {
    const refs = e.getAttribute("aria-labelledby")?.split(/\s+/).map((id) => txt(e.ownerDocument.getElementById(id))).join(" ");
    return (e.getAttribute("aria-label") || refs || e.labels?.[0]?.textContent || txt(e)).trim();
  }
  function click(e, step) {
    if (!visible(e) || !enabled(e)) throw new AdapterError("STRUCTURE", `${step}：控件不可见或不可操作`);
    e.click();
  }
  function labelledInputs(scope, labels) {
    return elements(scope, 'input:not([type="hidden"]),textarea').filter((e) => containsLabel(accessibleName(e), labels));
  }
  function required(value, message) {
    if (value === void 0 || value === null || value === "") throw new AdapterError("STRUCTURE", message);
    return value;
  }
  var OTHER_CURRENCY = /\b(?:CNY|RMB|EUR|GBP|HKD|CAD|AUD|NZD|SGD|JPY|TWD|KRW|INR|BRL|MXN|CHF|SEK|NOK|DKK|PLN|TRY|RUB|ZAR)\b|人民币|欧元|港元|加元|澳元|新加坡元|日元|英镑|韩元|印度卢比|雷亚尔|比索|瑞士法郎|CN¥|HK\$|CA\$|A\$|[¥￥€£₩₹₽]/i;
  function currencyOf(input) {
    const container = input.closest("manual-ecpm-floor-input") || input.closest("material-input") || input.closest("label") || input.parentElement;
    const local = container ? container : input;
    const text = [accessibleName(input), txt(local)].join(" ");
    if (OTHER_CURRENCY.test(text)) throw new AdapterError("CURRENCY", "底价输入控件的币种不是 USD 或包含冲突币种");
    return "USD";
  }
  function scaled(s, scale) {
    const [whole, fraction = ""] = s.split(".");
    return BigInt(whole + fraction.padEnd(scale, "0"));
  }
  function checkConstraints(input, value) {
    const normalized = normalizeDecimal(value);
    const min = input.getAttribute("min");
    const max = input.getAttribute("max");
    const step = input.getAttribute("step");
    const candidates = [normalized, min, max, step === "any" ? null : step].filter((x) => !!x).map(normalizeDecimal);
    const scale = Math.max(0, ...candidates.map((x) => (x.split(".")[1] || "").length));
    const actual = scaled(normalized, scale);
    if (min && actual < scaled(normalizeDecimal(min), scale)) throw new AdapterError("ROW", `底价小于页面允许的最小值 ${min}`, false);
    if (max && actual > scaled(normalizeDecimal(max), scale)) throw new AdapterError("ROW", `底价大于页面允许的最大值 ${max}`, false);
    const actualStep = step || (input.type === "number" ? "1" : "any");
    if (actualStep !== "any") {
      const stepScale = Math.max(scale, (actualStep.split(".")[1] || "").length);
      const stepInteger = scaled(normalizeDecimal(actualStep), stepScale);
      if (stepInteger <= 0n || (scaled(normalized, stepScale) - scaled(min ? normalizeDecimal(min) : "0", stepScale)) % stepInteger !== 0n) throw new AdapterError("ROW", `底价不符合页面的小数精度/步长 ${actualStep}`, false);
    }
  }
  function formatFrom(s) {
    if (!s) return void 0;
    const value = s.trim();
    return Object.keys(FORMAT_LABELS).find((format) => FORMAT_LABELS[format].includes(value));
  }
  function formatFromCell(s) {
    if (!s) return void 0;
    const exact = formatFrom(s);
    if (exact) return exact;
    const labels = Object.entries(FORMAT_LABELS).flatMap(([format, aliases]) => aliases.filter((label) => label.length > 2).map((label) => ({ format, label }))).sort((a, b) => b.label.length - a.label.length);
    let remaining = s;
    const matches = /* @__PURE__ */ new Set();
    for (const { format, label } of labels) {
      if (!remaining.includes(label)) continue;
      matches.add(format);
      remaining = remaining.replaceAll(label, " ");
    }
    return matches.size === 1 ? [...matches][0] : void 0;
  }
  function routeAppId(doc) {
    const match = doc.location?.pathname.match(/\/v2\/apps\/(\d{10})(?:\/|$)/);
    return match?.[1];
  }
  function appNameFromPage(doc) {
    const extract = (label) => {
      const match = label.match(/(.+?)(?:中的广告单元|的应用设置|应用概览|的屏蔽控制功能)/);
      return match ? match[1].replace(/^[“”"'‘’\s]+|[“”"'‘’\s]+$/g, "").trim() : "";
    };
    const selected = [];
    for (const el of doc.querySelectorAll('material-list-item.selected[aria-label], material-list-item[aria-selected="true"][aria-label]')) {
      const label = el.getAttribute("aria-label") || "";
      if (!/中的广告单元|的应用设置|应用概览|的屏蔽控制功能/.test(label)) continue;
      const name = extract(label);
      if (name) selected.push(name);
    }
    const selectedNames = [...new Set(selected.filter(Boolean))];
    if (selectedNames.length === 1) return selectedNames[0];
    if (selectedNames.length > 1) throw new AdapterError("IDENTITY", "侧栏出现多个选中的应用，无法确认当前应用");
    const primary = [];
    for (const el of doc.querySelectorAll("span.primary-label")) {
      const value = fieldText(el, true);
      if (value && !/^(AdMob|首页|应用|报告|中介|广告系列|政策中心)$/.test(value)) primary.push(value);
    }
    const primaryNames = [...new Set(primary.filter(Boolean))];
    if (primaryNames.length === 1) return primaryNames[0];
    if (primaryNames.length > 1) throw new AdapterError("IDENTITY", "页面出现多个不同应用名称，无法确认当前应用");
    const labelled = [];
    for (const el of doc.querySelectorAll('material-list-item[aria-label], [role="link"][aria-label]')) {
      const label = el.getAttribute("aria-label") || "";
      if (!/应用设置|应用概览|广告单元/.test(label)) continue;
      const name = extract(label);
      if (name) labelled.push(name);
    }
    const labelledNames = [...new Set(labelled.filter(Boolean))];
    if (labelledNames.length > 1) throw new AdapterError("IDENTITY", "页面出现多个不同应用名称，无法确认当前应用");
    return labelledNames[0] || "";
  }
  function appIdText(doc) {
    const values = [];
    for (const el of elements(doc, "span.copy-chip-text, [aria-label], output, p, div")) {
      if (el.childElementCount > 0) continue;
      const value = txt(el);
      if (ANY_APP_RX.test(value) && value.length <= 80) values.push(value);
    }
    const distinct = [...new Set(values)];
    if (distinct.length > 1) throw new AdapterError("IDENTITY", "页面出现多个不同 App ID，无法确认当前应用");
    return distinct[0];
  }
  function firstUnit(doc) {
    for (const el of elements(doc, 'a[href*="/adunits/"], ad-unit-with-id-cell, .ad-unit-id-container, div.panel-description')) {
      const match = (el.getAttribute("href") || txt(el)).match(ANY_UNIT_RX);
      if (match) return match[0];
    }
    return void 0;
  }
  var AdMobAdapter = class {
    doc;
    timeout;
    openingIdentity;
    prepared;
    submitted = false;
    constructor(doc = document, timeout = 2e4) {
      this.doc = doc;
      this.timeout = timeout;
    }
    applicationsPage() {
      if (!/^\/v2\/apps\/list\/?$/.test(this.doc.location.pathname)) throw new AdapterError("IDENTITY", "请进入“所有应用”页面识别应用");
      const grid = one(elements(this.doc, '[role="grid"][aria-label="应用"]'), "应用列表");
      const apps = elements(grid, '.particle-table-row[role="row"]').map((row) => {
        const idCell = row.querySelector('ess-cell[essfield="app_mgmt_external_id"]');
        const ids = [...new Set(fieldText(idCell).replace(/\s/g, "").match(/ca-app-pub-\d{16}~\d{10}/g) || [])];
        if (ids.length !== 1) throw new AdapterError("IDENTITY", "应用行缺少唯一显式 App ID");
        const match = ids[0].match(APP_RX);
        const nameCell = row.querySelector('ess-cell[essfield="app_mgmt_app"]');
        const appName = fieldText(nameCell?.querySelector(".primary-label-text,.primary-label"), true);
        if (!appName) throw new AdapterError("IDENTITY", "应用行缺少应用名称");
        const storeId = fieldText(row.querySelector('ess-cell[essfield="app_mgmt_store_id"]'), true);
        const platform = fieldText(nameCell?.querySelector(".secondary-label"));
        const publisherId = "pub-" + match[1];
        const link = row.querySelector('a[href*="/adunits/list"]');
        if (link) {
          const url = new URL(link.getAttribute("href"), this.doc.location.href);
          if (url.origin !== this.doc.location.origin || url.pathname !== "/v2/apps/" + match[2] + "/adunits/list" || url.searchParams.has("pub") && url.searchParams.get("pub") !== publisherId) throw new AdapterError("IDENTITY", "应用行的 App ID 与广告单元入口冲突");
        }
        return { publisherId, appId: ids[0], appName, currency: "USD", evidence: ["所有应用列表中的显式 App ID、名称和包名"], storeId, platform };
      });
      if (new Set(apps.map((app) => app.appId)).size !== apps.length) throw new AdapterError("IDENTITY", "当前页出现重复 App ID");
      const pubs = new Set(apps.map((app) => app.publisherId));
      const selectedPublisher = new URL(this.doc.location.href).searchParams.get("pub");
      if (selectedPublisher) {
        if (!PUBLISHER_RX.test(selectedPublisher)) throw new AdapterError("IDENTITY", "当前发布商参数无效");
        pubs.add(selectedPublisher);
      }
      if (pubs.size !== 1) throw new AdapterError("IDENTITY", "应用列表发布商缺失或不一致");
      const next = one(elements(this.doc, '.pager-buttons material-button.next[aria-label="转到下一页"], .pager-buttons button.next[aria-label="转到下一页"]'), "应用列表分页");
      const page = txt(next.parentElement?.parentElement).match(/第\s*(\d+)\s*-\s*(\d+)\s*行[，,]\s*共\s*(\d+)\s*行/);
      if (!page) throw new AdapterError("STRUCTURE", "应用列表缺少明确的分页总数");
      const start = Number(page[1]), end = Number(page[2]), total = Number(page[3]);
      if (!Number.isSafeInteger(total) || total < 0 || end > total || start > end || total > 0 && start < 1) throw new AdapterError("STRUCTURE", "应用分页范围无效");
      return { start, end, total, apps, publisherId: [...pubs][0] };
    }
    readApplications() {
      const page = this.applicationsPage();
      return {
        publisherId: page.publisherId,
        apps: page.apps,
        total: page.total,
        complete: page.apps.length === page.total && (page.total === 0 || page.start === 1 && page.end === page.total)
      };
    }
    async scanApplications() {
      const original = this.doc.location.href;
      let initial = await this.wait(() => {
        try {
          return this.applicationsPage();
        } catch (error) {
          if (!/^\/v2\/apps\/list\/?$/.test(this.doc.location.pathname)) throw error;
          return void 0;
        }
      }, "等待所有应用列表");
      const control = (kind) => one(elements(this.doc, ".pager-buttons material-button." + kind + ", .pager-buttons button." + kind).filter(enabled), "应用列表分页 " + kind);
      const stillHere = () => {
        if (this.doc.location.href !== original) throw new AdapterError("IDENTITY", "扫描期间页面已切换，停止读取应用");
      };
      const settled = async (start, previous = "") => {
        let fingerprint = "", observedAt = 0;
        return this.wait(() => {
          stillHere();
          const page2 = this.applicationsPage();
          if (page2.publisherId !== initial.publisherId || page2.total !== initial.total) throw new AdapterError("IDENTITY", "扫描期间发布商或筛选结果发生变化，请重新识别");
          const ids = page2.apps.map((app) => app.appId).join("|");
          if (page2.start !== start || page2.apps.length !== (page2.total ? page2.end - page2.start + 1 : 0) || ids === previous) {
            fingerprint = "";
            return void 0;
          }
          if (fingerprint !== ids) {
            fingerprint = ids;
            observedAt = Date.now();
            return void 0;
          }
          return Date.now() - observedAt >= 200 ? page2 : void 0;
        }, "等待应用分页内容");
      };
      if (initial.total === 0) return { publisherId: initial.publisherId, apps: [], total: 0, complete: true };
      if (initial.start !== 1) {
        const previous = initial.apps.map((app) => app.appId).join("|");
        click(control("first"), "返回应用列表第一页");
        initial = await settled(1, previous);
      } else initial = await settled(1);
      const apps = /* @__PURE__ */ new Map();
      let page = initial;
      for (let count = 0; count < 1e3; count++) {
        stillHere();
        for (const app of page.apps) {
          if (apps.has(app.appId)) throw new AdapterError("STRUCTURE", "跨页应用重复，不能确认完整应用列表");
          apps.set(app.appId, app);
        }
        if (page.end === page.total) break;
        const nextStart = page.end + 1, previous = page.apps.map((app) => app.appId).join("|");
        click(control("next"), "读取下一页应用");
        page = await settled(nextStart, previous);
      }
      if (apps.size !== initial.total) throw new AdapterError("STRUCTURE", "应用未全部读取，请重新识别");
      stillHere();
      if (page.start !== 1) {
        const previous = page.apps.map((app) => app.appId).join("|");
        click(control("first"), "恢复应用列表第一页");
        await settled(1, previous);
      }
      return { publisherId: initial.publisherId, apps: [...apps.values()], total: initial.total, complete: true };
    }
    async openApplication(target, from) {
      const match = target.appId.match(APP_RX);
      if (!match || target.publisherId !== "pub-" + match[1]) throw new AdapterError("IDENTITY", "目标应用身份无效");
      const current = routeAppId(this.doc), selectedPublisher = new URL(this.doc.location.href).searchParams.get("pub");
      if (selectedPublisher && selectedPublisher !== target.publisherId) throw new AdapterError("IDENTITY", "当前账号与目标发布商不一致");
      if (from && (from.publisherId !== target.publisherId || current !== from.appId.split("~")[1])) throw new AdapterError("IDENTITY", "页面已离开上一个应用，停止自动切换");
      if (!from && current && current !== match[2]) throw new AdapterError("IDENTITY", "当前应用与计划起点不一致，请从所有应用页启动");
      if (!current && !/^\/v2\/apps\/list\/?$/.test(this.doc.location.pathname)) throw new AdapterError("IDENTITY", "当前页面不是可确认的应用列表");
      if (current !== match[2]) {
        await this.routeWithinDocument(
          "/v2/apps/" + match[2] + "/settings?pub=" + target.publisherId,
          () => appIdText(this.doc) === target.appId && appNameFromPage(this.doc) === target.appName,
          "核对目标应用的显式 App ID",
          this.timeout,
          true
        );
        const observed = await this.identify();
        if (observed.appId !== target.appId || observed.publisherId !== target.publisherId) throw new AdapterError("IDENTITY", "应用设置中的身份与目标不一致");
      }
      const path = "/v2/apps/" + match[2] + "/adunits/list?pub=" + target.publisherId;
      await this.routeWithinDocument(path, () => {
        if (!this.identityListReady()) return false;
        return appNameFromPage(this.doc) === target.appName;
      }, "打开计划中的应用", this.timeout, true);
      const identity = await this.identify();
      if (identity.publisherId !== target.publisherId || identity.appId !== target.appId || identity.appName !== target.appName) throw new AdapterError("IDENTITY", "目标应用的实际身份与预览不一致");
      return identity;
    }
    sleep(ms) {
      return new Promise((resolve) => this.doc.defaultView.setTimeout(resolve, ms));
    }
    async wait(fn, step, timeout = this.timeout) {
      const initial = fn();
      if (initial) return initial;
      const view = this.doc.defaultView;
      return new Promise((resolve, reject) => {
        let timer = 0;
        let poll = 0;
        let settled = false;
        const finish = (err, value) => {
          if (settled) return;
          settled = true;
          observer.disconnect();
          view.clearTimeout(timer);
          view.clearInterval(poll);
          err ? reject(err) : resolve(value);
        };
        const observer = new view.MutationObserver(() => {
          if (settled) return;
          try {
            const value = fn();
            if (value) finish(void 0, value);
          } catch (err) {
            finish(err);
          }
        });
        observer.observe(this.doc.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
        poll = view.setInterval(() => {
          if (settled) return;
          try {
            const value = fn();
            if (value) finish(void 0, value);
          } catch (err) {
            finish(err);
          }
        }, 250);
        timer = view.setTimeout(() => finish(new AdapterError("TIMEOUT", `${step}：等待页面条件超时，未确认结果`)), timeout);
      });
    }
    identityFromSession(app) {
      try {
        const raw = this.doc.defaultView?.sessionStorage.getItem(SESSION_IDENTITY + app);
        if (!raw) return void 0;
        const parsed = JSON.parse(raw);
        if (!parsed?.publisherId || !parsed?.appId || !parsed?.appName) return void 0;
        return parsed;
      } catch {
        return void 0;
      }
    }
    saveIdentity(identity, app) {
      try {
        this.doc.defaultView?.sessionStorage.setItem(SESSION_IDENTITY + app, JSON.stringify(identity));
      } catch {
      }
    }
    identityListReady() {
      if (!this.onListRoute() || this.activeForm()) return false;
      if (this.grid() || elements(this.doc, 'material-button,button,[role="button"]').some((control) => sameLabel(accessibleName(control), ZH.add) || sameLabel(fieldText(control), ZH.add))) return true;
      const main2 = this.doc.querySelector('main,[role="main"]');
      return !!main2 && elements(main2, "h1,h2,h3,p,div,span").some((element) => sameLabel(fieldText(element), ["创建广告单元以展示广告"])) && elements(main2, 'material-button,button,[role="button"]').filter((control) => sameLabel(accessibleName(control), ["开始"]) || sameLabel(fieldText(control), ["开始"])).length === 1;
    }
    async identityFromSettings(app, appName) {
      const manual = "当前列表没有可核对的广告位 ID；请打开“应用设置”点击“重新识别”，再返回广告单元页面";
      const loc = this.doc.location;
      const original = loc.href;
      const originalState = this.doc.defaultView.history.state;
      const target = new URL(`/v2/apps/${app}/settings`, original);
      target.search = loc.search;
      const linked = elements(this.doc, 'material-list-item[href],a[href],[role="link"][href]').some((link) => {
        try {
          const url = new URL(link.getAttribute("href"), original);
          return url.origin === loc.origin && url.pathname === target.pathname && /应用设置/.test(accessibleName(link) + fieldText(link));
        } catch {
          return false;
        }
      });
      if (!this.canRouteWithinDocument() || !this.identityListReady() || !linked) throw new AdapterError("IDENTITY", manual);
      let value;
      try {
        await this.routeWithinDocument(target.href, () => {
          const name = appNameFromPage(this.doc);
          if (!name) return false;
          if (name !== appName) throw new AdapterError("IDENTITY", "应用设置页的应用名称发生变化，请重新识别当前应用");
          value = appIdText(this.doc);
          if (!value) return false;
          if (value.match(APP_RX)?.[2] !== app) throw new AdapterError("IDENTITY", "当前 App ID 与当前应用路由不一致");
          return true;
        }, "读取应用设置中的 App ID", this.timeout, true);
      } catch (error) {
        if (error instanceof AdapterError && error.code === "TIMEOUT") throw new AdapterError("IDENTITY", manual);
        throw error;
      } finally {
        if (loc.href === target.href) {
          this.doc.defaultView.history.replaceState(originalState, "", original);
          await this.routeWithinDocument(original, () => this.identityListReady(), "返回当前应用的广告单元页面", this.timeout, true);
        }
      }
      return value;
    }
    async identify() {
      const loc = this.doc.location;
      if (loc && /accounts\.google\.com$/.test(loc.hostname)) throw new AdapterError("LOGIN", "登录已失效，请在原浏览器恢复登录");
      const app = routeAppId(this.doc);
      if (!app) throw new AdapterError("IDENTITY", "当前 URL 中没有可确认的应用路由；请进入目标应用的广告单元页面");
      const snapshot = await this.wait(() => {
        if (routeAppId(this.doc) !== app) throw new AdapterError("IDENTITY", "识别期间应用已切换，请重新识别当前应用");
        const receipt = this.creationReceipt();
        const pageName = appNameFromPage(this.doc);
        if (receipt && pageName && receipt.appName !== pageName) throw new AdapterError("IDENTITY", "创建完成说明与当前页面的应用名称不一致");
        const appName2 = pageName || receipt?.appName;
        if (!appName2) return void 0;
        const appIdTextValue2 = appIdText(this.doc);
        const unit2 = firstUnit(this.doc);
        const cached2 = (this.onCreateRoute() ? this.openingIdentity : void 0) ?? this.identityFromSession(app);
        const cacheUsable = !!cached2 && cached2.appName === appName2 && cached2.appId.endsWith(`~${app}`);
        if (!appIdTextValue2 && !unit2 && !cacheUsable && !this.identityListReady()) return void 0;
        return { appName: appName2, appIdTextValue: appIdTextValue2, unit: unit2, cached: cacheUsable ? cached2 : void 0 };
      }, "等待当前应用身份");
      const { appName, unit, cached } = snapshot;
      let { appIdTextValue } = snapshot;
      if (!appIdTextValue && !unit && !cached) appIdTextValue = await this.identityFromSettings(app, appName);
      let publisherId;
      let appId;
      if (appIdTextValue) {
        const match = appIdTextValue.match(APP_RX);
        if (!match || match[2] !== app) throw new AdapterError("IDENTITY", "当前 App ID 与当前应用路由不一致");
        publisherId = `pub-${match[1]}`;
        appId = appIdTextValue;
      } else if (unit) {
        const unitMatch = unit.match(UNIT_RX);
        if (unitMatch) {
          publisherId = `pub-${unitMatch[1]}`;
          appId = `ca-app-pub-${unitMatch[1]}~${app}`;
        }
      } else if (cached) {
        publisherId = cached.publisherId;
        appId = cached.appId;
      }
      if (!publisherId || !appId || !PUBLISHER_RX.test(publisherId) || !appId.startsWith(`ca-app-${publisherId}~`)) {
        throw new AdapterError("IDENTITY", "当前页面没有可核对的发布商 ID 或广告位 ID；请回广告单元列表重新识别");
      }
      if (!appId.endsWith(`~${app}`)) throw new AdapterError("IDENTITY", "App ID 与当前应用路由不一致");
      const identity = {
        publisherId,
        appId,
        appName,
        currency: "USD",
        evidence: [
          `当前应用路由 ${app}`,
          `当前页面应用名称「${appName}」`,
          appIdTextValue ? "应用设置页显式 App ID" : unit ? "广告位 ID 的发布商前缀与当前应用路由" : "已核对的应用路由、页面应用名称与同一执行页的身份记录",
          "底价币种采用用户已确定的批次 USD 配置，不代表页面字段实测币种"
        ]
      };
      if (routeAppId(this.doc) !== app || (appNameFromPage(this.doc) || this.creationReceipt()?.appName) !== appName) throw new AdapterError("IDENTITY", "识别期间应用已切换，请重新识别当前应用");
      this.saveIdentity(identity, app);
      return identity;
    }
    async identifyCreatePage(expected) {
      const app = this.targetListApp(expected);
      await this.wait(() => {
        if (!this.onCreateRoute() || routeAppId(this.doc) !== app) throw new AdapterError("IDENTITY", "执行页未进入目标应用的创建页");
        const name = appNameFromPage(this.doc);
        if (!name || !this.formatCards().length) return void 0;
        if (name !== expected.appName) throw new AdapterError("IDENTITY", "创建页应用名称与主控不一致");
        return true;
      }, "等待目标应用的广告格式选择页");
      this.openingIdentity = expected;
      try {
        const actual = await this.identify();
        if (actual.appId !== expected.appId || actual.publisherId !== expected.publisherId) throw new AdapterError("IDENTITY", "创建页身份与主控不一致");
        return actual;
      } finally {
        this.openingIdentity = void 0;
      }
    }
    async assertIdentity(identity) {
      const current = await this.identify();
      if (current.publisherId !== identity.publisherId || current.appId !== identity.appId) throw new AdapterError("IDENTITY", "当前发布商或应用与批次不一致，整批暂停");
    }
    grid() {
      const grids = elements(this.doc, 'div.ess-table-canvas[role="grid"], [role="grid"]').filter((e) => /广告单元/.test(e.getAttribute("aria-label") || ""));
      if (grids.length > 1) throw new AdapterError("STRUCTURE", "当前页面存在多个广告单元列表");
      return grids[0];
    }
    onListRoute() {
      return /\/adunits\/list\/?$/.test(this.doc.defaultView?.location.pathname || "");
    }
    onCreateRoute() {
      return /^\/v2\/apps\/\d{10}\/adunits\/create\/?$/.test(this.doc.location.pathname);
    }
    canRouteWithinDocument() {
      return this.doc.location.protocol === "https:" && ["admob.google.com", "apps.admob.com"].includes(this.doc.location.hostname);
    }
    async routeWithinDocument(path, ready, step, timeout = 4e3, replace = false) {
      const target = new URL(path, this.doc.location.href);
      if (!this.canRouteWithinDocument() || target.origin !== this.doc.location.origin || !/^\/v2\/apps\/\d{10}\/(?:settings|adunits\/(?:list|\d{10}\/edit))\/?$/.test(target.pathname)) {
        throw new AdapterError("STRUCTURE", "不能导航到未经核对的应用或广告单元路径");
      }
      const view = this.doc.defaultView;
      if (view.location.href !== target.href) {
        if (replace) view.history.replaceState(view.history.state, "", target.href);
        else view.history.pushState(view.history.state, "", target.href);
      }
      view.dispatchEvent(new view.PopStateEvent("popstate", { state: view.history.state }));
      await this.wait(() => view.location.href === target.href && ready(), step, timeout);
    }
    targetListApp(expected) {
      const current = routeAppId(this.doc);
      const requested = expected?.appId.match(APP_RX);
      if (expected && (!requested || !PUBLISHER_RX.test(expected.publisherId) || `pub-${requested[1]}` !== expected.publisherId)) {
        throw new AdapterError("IDENTITY", "目标应用或发布商 ID 无效，未导航");
      }
      const app = requested?.[2] || current;
      if (!app) throw new AdapterError("IDENTITY", "无法确认目标应用，不能从应用总览猜测返回路径");
      if (current && current !== app) throw new AdapterError("IDENTITY", "当前页面是其他应用，未切换应用或执行提交");
      return app;
    }
    listReady(app) {
      if (!this.onListRoute() || routeAppId(this.doc) !== app) return false;
      if (!this.grid()) return this.identityListReady();
      if (elements(this.doc, "format-creator, .instructions-container .instructions").length || elements(this.doc, "h1,h2").some((heading) => /^(创建|修改)广告单元/.test(fieldText(heading))) || elements(this.doc, 'div.header[aria-label="广告单元 ID"], [role="heading"][aria-label="广告单元 ID"]').length) return false;
      const add = elements(this.doc, 'material-button,button,[role="button"]').filter((control) => sameLabel(accessibleName(control), ZH.add) || sameLabel(fieldText(control), ZH.add));
      if (add.length > 1) one(add, "添加广告单元入口");
      return !!this.searchInput() && add.length === 1;
    }
    async home(expected) {
      await this.backToList(expected);
      if (expected) await this.assertIdentity(expected);
      const search = this.searchInput();
      if (search?.value.trim()) {
        await this.setInput(search, "", "清空广告单元搜索");
        await this.wait(() => !this.searchInput()?.value.trim(), "等待清空广告单元搜索", 1e4).catch(() => void 0);
      }
    }
    footerText() {
      const grid = this.grid();
      const scopes = [grid?.closest('main,[role="main"]'), grid?.parentElement, this.doc.body];
      for (const scope of scopes) {
        const found = txt(scope).match(/第\s*\d+\s*-\s*\d+\s*行[，,]\s*共\s*\d+\s*行/)?.[0];
        if (found) return found;
      }
      return "";
    }
    pageInfo() {
      const match = this.footerText().match(/第\s*(\d+)\s*-\s*(\d+)\s*行[，,]\s*共\s*(\d+)\s*行/);
      return match ? { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) } : void 0;
    }
    searchInput() {
      const grid = this.grid();
      const scopes = [grid?.closest('main,[role="main"]'), this.doc];
      for (const scope of scopes) {
        if (!scope) continue;
        const input = elements(scope, "input").find((e) => /广告单元名称/.test(accessibleName(e)) || /广告单元名称/.test(e.placeholder || ""));
        if (input) return input;
      }
      return void 0;
    }
    searchValue() {
      return this.searchInput()?.value.trim() || "";
    }
    rows() {
      const grid = this.grid();
      if (!grid) return [];
      return elements(grid, 'div.particle-table-row[role="row"]').filter((row) => row.querySelector('ess-cell[essfield="ad-unit-with-id-info"]'));
    }
    rowInfo(row) {
      const cell = row.querySelector('ess-cell[essfield="ad-unit-with-id-info"]');
      const link = cell?.querySelector('a[href*="/adunits/"]');
      const name = fieldText(link, true) || fieldText(cell?.querySelector("ad-unit-with-id-cell")?.firstElementChild, true);
      const unitId = txt(cell).match(ANY_UNIT_RX)?.[0];
      const formatText = txt(row.querySelector('ess-cell[essfield="ad-unit-format"]'));
      if (!name || !unitId) return void 0;
      return { name, unitId, format: formatFromCell(formatText), href: link?.href };
    }
    async waitPageChange(previous, step) {
      await this.wait(() => {
        const rows = this.rows();
        return rows.length && rows.map(txt).join("\n") !== previous;
      }, step);
    }
    savedField(label) {
      const values = [];
      const readableReferencedDescription = (element) => {
        if (!element.isConnected || !element.matches(".panel-description") || element.closest("[hidden],inert")) return false;
        for (let node2 = element; node2; node2 = node2.parentElement) {
          if (node2 !== element && node2.getAttribute("aria-hidden") === "true") return false;
          const style2 = element.ownerDocument.defaultView?.getComputedStyle(node2);
          if (style2?.display === "none" || style2?.visibility === "hidden" || style2?.visibility === "collapse") return false;
        }
        return true;
      };
      const add = (element, explicitlyReferenced = false) => {
        if (!element || !(visible(element) || explicitlyReferenced && readableReferencedDescription(element))) return;
        const value = fieldText(element, label === "广告单元名称");
        if (!value) return;
        if (label === "广告单元 ID") {
          const ids = [...new Set(value.match(/ca-app-pub-\d{16}\/\d{10}/g) || [])];
          values.push(...ids);
        } else values.push(value);
      };
      for (const header of elements(this.doc, 'div.header[aria-label], [role="heading"][aria-label]')) {
        if (!sameLabel(header.getAttribute("aria-label") || "", [label])) continue;
        for (const id of (header.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean)) {
          const value = this.doc.getElementById(id);
          add(value, true);
        }
        const description = header.querySelector(".panel-description");
        add(description);
      }
      const labels = elements(this.doc, '.panel-name, .collapsed-title, [class*="panel-title"], div.header').filter((e) => sameLabel(txt(e), [label]));
      for (const e of labels) {
        const candidates = [
          e.closest("div.header")?.querySelector(".panel-description"),
          e.nextElementSibling?.matches(".panel-description") ? e.nextElementSibling : void 0,
          e.parentElement?.nextElementSibling?.matches(".panel-description") ? e.parentElement.nextElementSibling : void 0
        ];
        candidates.forEach((candidate) => add(candidate));
      }
      const distinct = [...new Set(values)];
      if (distinct.length > 1) throw new AdapterError("VERIFY", `保存后字段“${label}”出现多个不同值，不能确认同一广告单元的配置`);
      return distinct[0];
    }
    savedFloor(raw) {
      if (!raw) return { mode: "unknown", currency: "unknown", verified: false };
      if (/已停用/.test(raw) && !/人工指定底价|Google\s*优化|动态底价/.test(raw)) return { mode: "disabled", currency: "", verified: true };
      if (/Google\s*优化|动态底价/.test(raw) && !/已停用|人工指定底价|全球底价设为/.test(raw)) return { mode: "auto", currency: "", verified: true };
      const amount = raw.match(/[+-]?[\d.,][\d.,\s]*(?:[eE][+-]?\d+)?/)?.[0].trim();
      const floor = amount ? displayedDecimal(amount) : void 0;
      const manual = /全球底价设为|人工指定底价/.test(raw);
      const currency = OTHER_CURRENCY.test(raw) ? "other" : "USD";
      const verified = manual && !!floor && currency === "USD";
      return { mode: manual ? "manual" : "unknown", floor, currency, verified };
    }
    async findRowLink(href) {
      const first = elements(this.doc, '[aria-label="转到首页"], [aria-label="转到第一页"]').filter(enabled);
      if (first.length === 1) {
        const previous = this.rows().map(txt).join("\n");
        click(first[0], "返回列表第一页");
        await this.waitPageChange(previous, "等待列表第一页");
      }
      for (let pages = 0; pages < 200; pages++) {
        const links = elements(this.doc, "a[href]").filter((e) => e.href === href);
        if (links.length === 1) return links[0];
        if (links.length > 1) throw new AdapterError("STRUCTURE", "广告单元详情入口不唯一，已停止");
        const next = elements(this.doc, '[aria-label="转到下一页"], [aria-label="下一页"]');
        if (next.length !== 1 || !enabled(next[0])) break;
        const previous = this.rows().map(txt).join("\n");
        click(next[0], "查找广告单元详情");
        await this.waitPageChange(previous, "等待下一页列表");
      }
      throw new AdapterError("STRUCTURE", "列表中找不到已记录的广告单元详情入口");
    }
    async readUnitDetail(identity, href, expected) {
      click(await this.findRowLink(href), "打开广告单元详情");
      await this.wait(() => !this.onListRoute() && !this.activeForm() && this.savedField("广告单元 ID"), "等待广告单元详情");
      await this.assertIdentity(identity);
      const unitId = this.savedField("广告单元 ID");
      const name = this.savedField("广告单元名称");
      const formatText = this.savedField("广告格式");
      const floorText = this.savedField("有效每千次展示费用底价");
      const parsed = this.savedFloor(floorText);
      const actual = {
        publisherId: identity.publisherId,
        appId: identity.appId,
        name,
        unitId: unitId || expected.unitId,
        format: formatFrom(formatText),
        mode: parsed.mode,
        floor: parsed.floor,
        currency: parsed.currency,
        verified: false
      };
      if (!unitId || unitId !== expected.unitId) throw new AdapterError("VERIFY", "详情页广告位 ID 与列表不一致，不能合并两个单元的配置", true, actual);
      if (!name || name !== expected.name) throw new AdapterError("VERIFY", "详情页名称缺失或与列表不一致", true, actual);
      if (!actual.format || actual.format !== expected.format) throw new AdapterError("VERIFY", "详情页格式缺失或与列表不一致", true, actual);
      actual.verified = parsed.verified;
      await this.backToList(identity);
      return actual;
    }
    async backToList(expected) {
      const view = this.doc.defaultView;
      const app = this.targetListApp(expected);
      const waitForList = async () => {
        try {
          await this.wait(() => this.listReady(app), "等待广告单元列表内容就绪");
        } catch (error) {
          if (this.listReady(app)) return;
          if (!this.onListRoute() || routeAppId(this.doc) !== app) throw error;
          try {
            await this.wait(() => this.listReady(app), "等待已返回的广告单元列表内容就绪");
          } catch (finalError) {
            if (this.listReady(app)) return;
            throw finalError;
          }
        }
      };
      if (this.listReady(app)) return;
      if (this.canRouteWithinDocument()) {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await this.routeWithinDocument(`/v2/apps/${app}/adunits/list`, () => this.listReady(app), "打开目标应用广告单元列表", this.timeout, true);
            return;
          } catch (error) {
            if (this.listReady(app)) return;
            if (!this.onListRoute() || routeAppId(this.doc) !== app || !(error instanceof AdapterError) || error.code !== "TIMEOUT" || attempt === 1) throw error;
          }
        }
      }
      if (this.onListRoute()) {
        await waitForList();
        return;
      }
      if (this.creationReceipt()) {
        const complete = elements(this.doc, 'material-button,button,[role="button"],a[href]').filter((control) => enabled(control) && ["完成", "返回广告单元列表", "转到广告单元列表"].some((label) => sameLabel(accessibleName(control), [label]) || sameLabel(fieldText(control), [label])));
        if (complete.length > 1) throw new AdapterError("STRUCTURE", "创建完成后的返回入口不唯一，未操作");
        if (complete.length === 1) {
          click(complete[0], "完成并返回广告单元列表");
          try {
            await waitForList();
            return;
          } catch {
          }
        }
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        this.targetListApp(expected);
        if (this.onListRoute()) {
          await waitForList();
          return;
        }
        const previous = view.location.href;
        let popped = false;
        const returned = () => {
          popped = true;
        };
        view.addEventListener("popstate", returned);
        try {
          view.history.back();
          await this.wait(() => popped || this.onListRoute() || view.location.href !== previous, "等待返回广告单元列表路由");
        } catch {
        } finally {
          view.removeEventListener("popstate", returned);
        }
        const current = routeAppId(this.doc);
        if (current !== app) throw new AdapterError("IDENTITY", "返回路径已离开目标应用，停止历史回退");
        if (this.onListRoute()) {
          await waitForList();
          return;
        }
        const link = elements(this.doc, "material-list-item[href],a[href]").find((control) => {
          try {
            const url = new URL(control.getAttribute("href"), this.doc.location.href);
            return url.origin === view.location.origin && url.pathname === `/v2/apps/${app}/adunits/list`;
          } catch {
            return false;
          }
        });
        if (link) {
          click(link, "返回广告单元列表");
          await waitForList();
          return;
        }
      }
      throw new AdapterError("STRUCTURE", "无法返回广告单元列表；未提交任何变更");
    }
    async awaitSearchRows(value, timeout = 15e3) {
      try {
        this.grid()?.scrollIntoView({ block: "start", inline: "nearest" });
      } catch {
      }
      const rendered = await this.wait(() => {
        if (this.searchInput()?.value.trim() !== value) return void 0;
        const rows = this.rows();
        const page = this.pageInfo();
        return rows.length > 0 || page && page.total === 0 ? true : void 0;
      }, "等待筛选结果行", timeout).catch(() => false);
      if (!rendered) {
        try {
          this.grid()?.scrollIntoView({ block: "start", inline: "nearest" });
        } catch {
        }
        await this.sleep(700);
      }
      return { rows: this.rows(), page: this.pageInfo() };
    }
    async lookup(identity, name) {
      await this.assertIdentity(identity);
      await this.home(identity);
      if (!this.onListRoute() || !this.grid()) return { complete: false, matches: [], reason: "无法返回广告单元列表，未提交任何变更" };
      await this.wait(() => this.pageInfo(), "等待广告单元列表总数", 15e3).catch(() => void 0);
      const search = this.searchInput();
      if (!search) return { complete: false, matches: [], reason: "未找到广告单元搜索框，无法完成同名查重" };
      await this.setInput(search, name, "按名称搜索广告单元");
      const filtered = await this.awaitSearchRows(name);
      if (this.searchInput()?.value.trim() !== name) return { complete: false, matches: [], reason: "广告单元搜索条件未生效，不能证明查重完整" };
      if (filtered.page?.total === 0) return { complete: true, matches: [] };
      if (!filtered.rows.length) return { complete: false, matches: [], reason: `按名称搜索返回 ${filtered.page?.total ?? "?"} 条，但当前未渲染出广告单元行；AdMob 允许重名，不阻止创建` };
      let resetClicks = 0;
      for (let guard = 0; guard < 200; guard++) {
        const back = elements(this.doc, '[aria-label="转到上一页"], [aria-label="上一页"]').filter(enabled);
        if (back.length > 1) return { complete: false, matches: [], reason: "列表上一页控件不唯一" };
        if (back.length === 0) break;
        const previous = this.rows().map(txt).join("\n");
        click(back[0], "返回列表上一页");
        resetClicks++;
        await this.waitPageChange(previous, "等待列表上一页");
        await this.wait(() => this.pageInfo(), "等待分页总数", 5e3).catch(() => void 0);
      }
      const resetPage = this.pageInfo();
      if (resetPage && resetPage.start !== 1) return { complete: false, matches: [], reason: "无法返回广告单元列表第一页，不能证明查重完整" };
      const matches = [];
      const seen = /* @__PURE__ */ new Set();
      let counted = 0;
      let total;
      for (let pages = 0; pages < 200; pages++) {
        await this.assertIdentity(identity);
        const rows = this.rows();
        const page = this.pageInfo();
        if (page && page.total === 0) return { complete: true, matches: [] };
        if (!rows.length && !page) return { complete: false, matches: [], reason: "列表为空但未声明总行数，不能证明完整" };
        const signature = rows.map(txt).join("\n");
        if (seen.has(signature)) return { complete: false, matches: matches.map((x) => x.match), reason: "列表分页重复或未更新" };
        seen.add(signature);
        counted += rows.length;
        const info = this.pageInfo();
        if (info) total = info.total;
        for (const row of rows) {
          const infoRow = this.rowInfo(row);
          if (!infoRow || infoRow.name !== name) continue;
          matches.push({ href: infoRow.href, match: { publisherId: identity.publisherId, appId: identity.appId, name, unitId: infoRow.unitId, format: infoRow.format, mode: "manual", floor: void 0, currency: "unknown", verified: false } });
        }
        if (total !== void 0 && counted >= total) break;
        const next = elements(this.doc, '[aria-label="转到下一页"], [aria-label="下一页"]');
        if (next.length !== 1 || !enabled(next[0])) return { complete: false, matches: matches.map((x) => x.match), reason: `缺少可核对的列表总数或下一页控件，不能证明分页完整（路由 ${this.doc.defaultView?.location.pathname || "?"}，回退 ${resetClicks} 次至第 ${resetPage?.start ?? "?"} 页，本页 ${rows.length} 行，累计 ${counted}/${total ?? "?"}，下一页 ${next.length}/${next[0] ? enabled(next[0]) : "?"}）` };
        const previous = signature;
        click(next[0], "下一页");
        await this.waitPageChange(previous, "等待下一页列表");
        await this.wait(() => this.pageInfo(), "等待分页总数", 5e3).catch(() => void 0);
      }
      if (total === void 0) return { complete: false, matches: matches.map((x) => x.match), reason: "列表没有声明总行数，不能证明结果完整" };
      if (counted !== total) return { complete: false, matches: matches.map((x) => x.match), reason: "列表总数与已读取行数不一致" };
      const detailed = [];
      for (const found of matches) {
        if (!found.href) {
          detailed.push({ ...found.match, verified: false });
          continue;
        }
        try {
          detailed.push(await this.readUnitDetail(identity, found.href, { name, unitId: found.match.unitId, format: found.match.format }));
        } catch (error) {
          if (error instanceof AdapterError && error.code === "VERIFY") {
            detailed.push({ ...found.match, ...error.actual, verified: false });
            continue;
          }
          return { complete: false, matches: detailed, reason: error.message };
        }
      }
      return { complete: true, matches: detailed };
    }
    activeForm() {
      const roots = elements(this.doc, "format-creator");
      if (roots.length) {
        if (!/\/adunits\/create\/?$/.test(this.doc.location.pathname)) return void 0;
        const formats = elements(this.doc, "div.format-label");
        if (formats.length !== 1 || !formatFrom(txt(formats[0]))) return void 0;
        const creators = roots.filter((root) => elements(root, "ad-unit-form").length === 1 && labelledInputs(root, ["输入广告单元名称", "广告单元名称"]).length === 1 && elements(root, 'material-button.btn-yes, [role="button"]').filter((button) => sameLabel(txt(button), ["创建广告单元"])).length === 1);
        if (creators.length > 1) throw new AdapterError("STRUCTURE", "创建广告单元表单不唯一，已停止");
        return creators[0];
      }
      if (this.formatCards().length) return void 0;
      const title = elements(this.doc, "h1,h2").find((e) => /^创建广告单元$/.test(txt(e)));
      if (title) return title.closest('main,[role="main"],form') || this.doc.body;
      return void 0;
    }
    nameInput(scope) {
      const inputs = elements(scope, 'material-input:not([type]) input[aria-labelledby], material-input:not([type="money64"]) input');
      const named = inputs.filter((e) => containsLabel(accessibleName(e), ["输入广告单元名称", "广告单元名称"]));
      return one(named.length ? named : inputs, "广告单元名称输入框");
    }
    formatLabel() {
      return txt(this.doc.querySelector("div.format-label")) || void 0;
    }
    partnerCheckbox(form) {
      const cards = elements(form, "third-party-bidding-card");
      if (!cards.length) return void 0;
      const card = one(cards, "合作平台出价组件");
      const controls = elements(card, '[role="checkbox"], input[type="checkbox"]').filter((control) => sameLabel(accessibleName(control), [PARTNER_BIDDING_LABEL, "合作平台出价"]) || sameLabel(fieldText(control.querySelector(".bidding-headline")), [PARTNER_BIDDING_LABEL]));
      return one(controls, "合作平台出价复选框");
    }
    partnerChecked(control) {
      if (control.tagName === "INPUT") return control.checked;
      const checked = control.getAttribute("aria-checked");
      if (checked !== "true" && checked !== "false") throw new AdapterError("STRUCTURE", "合作平台出价状态无法读回，未执行提交");
      return checked === "true";
    }
    async setPartnerBidding(form, expected, checkpoint) {
      const control = this.partnerCheckbox(form);
      if (!control) {
        if (expected) throw new AdapterError("ROW", "当前广告格式没有可确认的合作平台出价复选框，不能启用此设置", false);
        return false;
      }
      if (this.partnerChecked(control) !== expected) {
        await checkpoint();
        click(control, expected ? "启用合作平台出价" : "关闭合作平台出价");
        await this.wait(() => {
          const current = this.partnerCheckbox(form);
          return !!current && this.partnerChecked(current) === expected;
        }, "回读合作平台出价");
      }
      return true;
    }
    assertPartnerBidding(form, expected, previouslyPresent) {
      const control = this.partnerCheckbox(form);
      if (!control) {
        if (expected || previouslyPresent) throw new AdapterError("STRUCTURE", "提交前合作平台出价控件缺失，未执行提交");
        return;
      }
      if (this.partnerChecked(control) !== expected) throw new AdapterError("STRUCTURE", "提交前合作平台出价状态发生变化，未执行提交");
    }
    assertSavedPartnerBidding(expected, actual) {
      let value;
      let checked;
      try {
        value = this.savedField("合作平台出价");
        if (/\/adunits\/\d{10}\/edit\/?$/.test(this.doc.location.pathname) && !this.activeForm()) {
          const control = this.partnerCheckbox(this.doc.body);
          if (control && !enabled(control)) checked = this.partnerChecked(control);
        }
      } catch (error) {
        if (error instanceof AdapterError) error.actual = { ...actual, ...error.actual };
        throw error;
      }
      const summaryEnabled = value && sameLabel(value, ["已启用", "启用", "是"]);
      const summaryDisabled = value && sameLabel(value, ["已停用", "停用", "未启用", "否"]);
      if (summaryEnabled || summaryDisabled) actual.partnerBidding = !!summaryEnabled;
      if (checked !== void 0) {
        if (actual.partnerBidding !== void 0 && actual.partnerBidding !== checked) throw new AdapterError("VERIFY", "保存后合作平台出价摘要与复选框冲突，保留 ID 待核验", true, actual);
        actual.partnerBidding = checked;
      }
      if (value !== void 0 && !summaryEnabled && !summaryDisabled || actual.partnerBidding !== void 0 && actual.partnerBidding !== expected || expected && actual.partnerBidding === void 0) {
        throw new AdapterError("VERIFY", "保存后合作平台出价状态缺失、无法识别或与请求不一致，保留 ID 待核验", true, actual);
      }
    }
    assertPlatformDefaults(form) {
      const format = formatFrom(this.formatLabel());
      this.assertRewardDefaults(form, format);
      const expectedMedia = format ? MEDIA_DEFAULTS[format] : DEFAULT_MEDIA_TYPES;
      const mediaCards = elements(form, "ad-media-type-card");
      if (mediaCards.length > 1) throw new AdapterError("STRUCTURE", "广告类型组件不唯一，无法核对默认设置");
      for (const card of mediaCards) {
        const controls = elements(card, '[role="checkbox"], input[type="checkbox"]');
        const labelled = (control, label) => sameLabel(accessibleName(control), [label]) || sameLabel(fieldText(control), [label]);
        if (controls.some((control) => !expectedMedia.some((label) => labelled(control, label)))) {
          throw new AdapterError("STRUCTURE", "广告类型包含当前格式未识别的选项，无法核对默认设置");
        }
        for (const label of expectedMedia) {
          const choice = one(controls.filter((control) => labelled(control, label)), `默认广告类型“${label}”`);
          const checked = choice.tagName === "INPUT" ? choice.checked : choice.getAttribute("aria-checked") === "true";
          if (!checked) throw new AdapterError("STRUCTURE", `广告类型“${label}”未启用，未执行提交`);
        }
      }
      const frequencyCards = elements(form, "frequency-cap-card");
      if (frequencyCards.length > 1) throw new AdapterError("STRUCTURE", "频次上限组件不唯一，无法核对默认设置");
      for (const card of frequencyCards) {
        const control = one(elements(card, '[role="switch"]'), "频次上限开关");
        if (control.getAttribute("aria-checked") !== "false") throw new AdapterError("STRUCTURE", "频次上限未停用，未执行提交");
      }
    }
    assertRewardDefaults(form, format) {
      const cards = elements(form, "reward-settings-card");
      const rewarded = format === "rewarded" || format === "rewarded-interstitial";
      if (!rewarded) {
        if (cards.length) throw new AdapterError("STRUCTURE", "当前广告格式出现不适用的奖励设置，未执行提交");
        return;
      }
      if (!cards.length) {
        const bidding = this.partnerCheckbox(form);
        if (bidding && this.partnerChecked(bidding)) return;
      }
      const card = one(cards, "奖励设置组件");
      const inputs = elements(card, "input,textarea");
      const amount = one(inputs.filter((input) => sameLabel(accessibleName(input), ["输入奖品数量"])), "奖励数量输入框");
      const item = one(inputs.filter((input) => sameLabel(accessibleName(input), ["输入奖品"])), "奖励奖品输入框");
      if (amount.value !== REWARD_DEFAULT.amount || amount.getAttribute("aria-invalid") === "true" || !amount.validity.valid || item.value !== REWARD_DEFAULT.item || item.getAttribute("aria-invalid") === "true" || !item.validity.valid) {
        throw new AdapterError("STRUCTURE", `${FORMAT_PAGE[format]}的奖励设置与平台默认“${REWARD_DEFAULT.amount} ${REWARD_DEFAULT.item}”不一致或无效，未执行提交`);
      }
    }
    counter(scope) {
      const text = txt(scope.querySelector(".counter-container .counter, .counter"));
      const match = text.match(/(\d+)\s*\/\s*(\d+)/);
      return match ? { current: Number(match[1]), max: Number(match[2]) } : void 0;
    }
    errorText(scope) {
      return elements(scope, ".error-text").filter((e) => !e.classList.contains("hidden")).map(txt).filter(Boolean).join("；");
    }
    async setInput(input, value, step) {
      if (!enabled(input) || input.readOnly) throw new AdapterError("STRUCTURE", `${step}：输入控件不可编辑`);
      const view = input.ownerDocument.defaultView;
      input.focus();
      try {
        input.select();
      } catch {
      }
      let inserted = false;
      try {
        inserted = input.ownerDocument.execCommand("insertText", false, value);
      } catch {
        inserted = false;
      }
      if (!inserted || input.value !== value) {
        const proto = input.tagName === "TEXTAREA" ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value").set.call(input, value);
        input.dispatchEvent(new view.InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
        input.dispatchEvent(new view.Event("change", { bubbles: true }));
      }
      await this.sleep(350);
      input.dispatchEvent(new view.Event("change", { bubbles: true }));
      await this.wait(() => inputMatchesValue(input, value), `${step}：等待输入回读`);
      input.blur();
      await this.sleep(250);
      if (!inputMatchesValue(input, value)) throw new AdapterError("ROW", `${step}：页面未接受输入值，未执行提交`, false);
    }
    formatCards() {
      return elements(this.doc, "section.ad-format-card");
    }
    async selectFormat(format, identity) {
      if (!this.onCreateRoute() || !this.formatCards().length) {
        await this.home(identity);
        const add = elements(this.doc, 'material-button,button,[role="button"]').filter((control) => sameLabel(accessibleName(control), ZH.add) || sameLabel(fieldText(control), ZH.add) || !this.grid() && (sameLabel(accessibleName(control), ["开始"]) || sameLabel(fieldText(control), ["开始"])));
        click(one(add, "添加广告单元"), "添加广告单元");
        await this.wait(() => this.formatCards().length > 0, "等待广告格式选择");
      }
      const label = FORMAT_PAGE[format];
      const cards = this.formatCards().filter((card2) => {
        const title = txt(card2.querySelector(".header span") || card2.querySelector(".header"));
        return formatFrom(title) === format;
      });
      const card = one(cards, `定位${label}格式卡片`);
      const button = elements(card, 'material-button.select-button, [role="button"]').filter((e) => formatFrom(accessibleName(e)) === format);
      click(one(button, `选择${label}`), `选择${label}`);
      await this.wait(() => this.activeForm(), `等待${label}创建表单`);
    }
    floorRadio(mode) {
      const groups = elements(this.doc, "ecpm-settings-controls > material-radio-group");
      const group = groups.length ? one(groups, "底价模式主选项组") : void 0;
      const radios = elements(group || this.doc, '[role="radio"], input[type="radio"]').filter((control) => !group || control.closest("material-radio-group") === group);
      const found = radios.filter((control) => {
        const content = [...control.children].find((child) => child.matches("div.content"));
        const labels = content ? [fieldText(content)] : [accessibleName(control), fieldText(control)];
        for (const id of (control.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean)) labels.push(fieldText(this.doc.getElementById(id)));
        if (control.tagName === "INPUT") for (const label of control.labels || []) labels.push(fieldText(label));
        return ZH[mode].some((label) => labels.some((value) => sameLabel(value, [label])));
      });
      return found.length ? one(found, "底价模式选项") : void 0;
    }
    async selectFloorMode(mode, checkpoint) {
      const advanced = elements(this.doc, 'a.advanced-settings-toggle, [role="button"]').filter((e) => containsLabel(txt(e), ["高级设置"]));
      if (advanced.length !== 1) throw new AdapterError("STRUCTURE", "高级设置入口不唯一");
      if ((advanced[0].getAttribute("aria-expanded") || "false") !== "true") {
        click(advanced[0], "展开高级设置");
      }
      const radio = await this.wait(() => this.floorRadio(mode), "等待底价模式选项");
      if (checkpoint) await checkpoint();
      click(radio, "选择底价模式");
      await this.wait(() => radio.getAttribute("aria-checked") === "true" || radio.checked === true, "回读底价模式");
    }
    async manualFloorControl(checkpoint) {
      await this.selectFloorMode("manual", checkpoint);
      const wrap = await this.wait(() => {
        const found = elements(this.doc, "manual-ecpm-floor-input");
        return found.length ? one(found, "全局底价输入组件") : void 0;
      }, "等待底价输入");
      const label = txt(wrap.querySelector(".global-ecpm-input-label"));
      if (!/全球/.test(label) || !/底价/.test(label)) throw new AdapterError("STRUCTURE", "底价组件不是全局底价，已停止");
      const input = one(elements(wrap, "input"), "全局底价输入框");
      if (currencyOf(input) !== "USD") throw new AdapterError("CURRENCY", "底价控件关联币种不是 USD");
      return { wrap, input };
    }
    async prepare(identity, format, name, floor, checkpoint, mode = "manual", partnerBidding = false) {
      this.prepared = void 0;
      this.submitted = false;
      await checkpoint();
      await this.assertIdentity(identity);
      if (!this.activeForm()) await this.selectFormat(format, identity);
      const form = required(this.activeForm(), "未识别到创建广告单元表单");
      await checkpoint();
      await this.assertIdentity(identity);
      const declared = this.formatLabel();
      if (!formatFrom(declared) || formatFrom(declared) !== format) throw new AdapterError("STRUCTURE", `创建表单广告格式“${declared || "未知"}”与请求不一致`);
      const partnerControlPresent = await this.setPartnerBidding(form, partnerBidding, checkpoint);
      const nameInput = this.nameInput(form);
      const counter = this.counter(form.closest("main") || this.doc);
      const maxLength = counter?.max ?? nameInput.maxLength;
      if (maxLength >= 0 && name.length > maxLength) throw new AdapterError("ROW", `名称超过当前页面上限 ${maxLength}，未截断`, false);
      await this.setInput(nameInput, name, "广告单元名称");
      let floorInput;
      if (!partnerBidding) {
        if (mode === "manual") {
          ({ input: floorInput } = await this.manualFloorControl(checkpoint));
          checkConstraints(floorInput, floor);
          await this.setInput(floorInput, normalizeDecimal(floor), "全局底价");
          if (!inputMatchesValue(floorInput, floor)) throw new AdapterError("ROW", "底价输入回读不一致，未执行提交", false);
        } else await this.selectFloorMode(mode, checkpoint);
      }
      const errors = this.errorText(form);
      if (errors) throw new AdapterError("ROW", errors, false);
      if (nameInput.getAttribute("aria-invalid") === "true" || floorInput?.getAttribute("aria-invalid") === "true") throw new AdapterError("ROW", "名称或底价未通过页面校验，未执行提交", false);
      const counterAfter = this.counter(form.closest("main") || this.doc);
      if (counterAfter && counterAfter.current !== name.length) throw new AdapterError("ROW", `名称计数回读为 ${counterAfter.current}/${counterAfter.max}，未执行提交`, false);
      const create = elements(this.doc, 'material-button.btn-yes, [role="button"]').filter((e) => sameLabel(txt(e), ["创建广告单元"]));
      const createButton = one(create, "创建广告单元按钮");
      if (!enabled(createButton)) throw new AdapterError("ROW", "创建广告单元按钮仍不可用，底价或名称未通过页面校验", false);
      this.assertPlatformDefaults(form);
      this.assertPartnerBidding(form, partnerBidding, partnerControlPresent);
      this.prepared = { identity, format, name, floor: !partnerBidding && mode === "manual" ? normalizeDecimal(floor) : "", mode, partnerBidding, partnerControlPresent, nameInput, floorInput, form };
    }
    async submit(beforeClick) {
      const state = this.prepared;
      if (!state || this.submitted) throw new AdapterError("SUBMIT_GUARD", "当前表单未通过准备或已经执行过提交");
      await this.assertIdentity(state.identity);
      const form = this.activeForm();
      if (!form || form !== state.form) throw new AdapterError("STRUCTURE", "提交前表单被替换，需重新预检");
      const nameInput = this.nameInput(form);
      if (nameInput.value !== state.name) throw new AdapterError("STRUCTURE", "提交前名称发生变化");
      if (!state.partnerBidding) {
        const radio = required(this.floorRadio(state.mode), "提交前缺少底价模式选项");
        if (!(radio.getAttribute("aria-checked") === "true" || radio.checked === true)) throw new AdapterError("STRUCTURE", "提交前底价模式发生变化");
        if (state.mode === "manual") {
          const floorWrap = required(this.doc.querySelector("manual-ecpm-floor-input"), "提交前缺少底价组件");
          const floorInput = required(floorWrap.querySelector("input"), "提交前缺少底价输入");
          if (!inputMatchesValue(floorInput, state.floor)) throw new AdapterError("STRUCTURE", "提交前名称或底价发生变化");
          if (currencyOf(floorInput) !== "USD") throw new AdapterError("CURRENCY", "提交前底价币种不是 USD");
          checkConstraints(floorInput, state.floor);
        }
      }
      if (formatFrom(this.formatLabel()) !== state.format) throw new AdapterError("STRUCTURE", "提交前广告格式发生变化");
      const create = elements(this.doc, 'material-button.btn-yes, [role="button"]').filter((e) => sameLabel(txt(e), ["创建广告单元"]));
      const createButton = one(create, "提交前创建按钮");
      if (!enabled(createButton)) throw new AdapterError("ROW", "提交前创建按钮不可用", false);
      this.assertPlatformDefaults(form);
      this.assertPartnerBidding(form, state.partnerBidding, state.partnerControlPresent);
      beforeClick?.();
      this.submitted = true;
      click(createButton, "创建广告单元");
    }
    async verifyById(identity, unitId, name, format, floor, mode = "manual", partnerBidding = false) {
      await this.assertIdentity(identity);
      if (!UNIT_RX.test(unitId) || !unitId.startsWith(`ca-app-${identity.publisherId}/`)) {
        throw new AdapterError("VERIFY", "已知广告位 ID 与当前发布商不匹配", true, { unitId, publisherId: identity.publisherId, appId: identity.appId });
      }
      const app = identity.appId.match(APP_RX);
      const known = unitId.match(UNIT_RX);
      if (!app || !known || app[1] !== known[1] || `pub-${app[1]}` !== identity.publisherId) throw new AdapterError("IDENTITY", "应用和广告单元的发布商不一致");
      const listPath = `/v2/apps/${app[2]}/adunits/list`;
      let directlyOpened = false;
      if (this.canRouteWithinDocument()) {
        const detailPath = `/v2/apps/${app[2]}/adunits/${known[2]}/edit`;
        let fingerprint = "", firstObserved = 0;
        const settled = () => {
          if (this.doc.location.pathname !== detailPath || this.activeForm() || this.savedField("广告单元 ID") !== unitId) {
            fingerprint = "";
            return false;
          }
          const savedName2 = this.savedField("广告单元名称"), savedFormat2 = this.savedField("广告格式");
          const savedFloor = partnerBidding ? void 0 : this.savedField("有效每千次展示费用底价");
          if (savedName2 === void 0 || savedFormat2 === void 0 || !partnerBidding && savedFloor === void 0) {
            fingerprint = "";
            return false;
          }
          const current = JSON.stringify([unitId, savedName2, savedFormat2, savedFloor]);
          if (current !== fingerprint) {
            fingerprint = current;
            firstObserved = Date.now();
            return false;
          }
          return Date.now() - firstObserved >= 200;
        };
        for (let attempt = 0; attempt < 2 && !directlyOpened; attempt++) {
          try {
            await this.routeWithinDocument(detailPath, settled, "按已知 ID 打开保存后配置", this.timeout);
            directlyOpened = true;
          } catch (error) {
            if (settled()) {
              directlyOpened = true;
              break;
            }
            if (!(error instanceof AdapterError) || error.code !== "TIMEOUT" || attempt === 1) break;
            this.targetListApp(identity);
          }
        }
      }
      if (!directlyOpened) {
        await this.home(identity);
        const search = this.searchInput();
        if (!search) throw new AdapterError("VERIFY", "未找到广告单元搜索框，无法按已知 ID 核验");
        await this.setInput(search, unitId, "按已知广告位 ID 搜索");
        try {
          this.grid()?.scrollIntoView({ block: "start", inline: "nearest" });
        } catch {
        }
        const matches = await this.wait(() => {
          if (this.searchInput()?.value.trim() !== unitId) return void 0;
          const exact = this.rows().filter((candidate) => this.rowInfo(candidate)?.unitId === unitId);
          return exact.length ? exact : void 0;
        }, "等待已知广告位 ID 搜索结果", 2e4).catch((error) => {
          if (error instanceof AdapterError && error.code === "TIMEOUT") return [];
          throw error;
        });
        if (matches.length !== 1) throw new AdapterError("VERIFY", "按已知广告位 ID 未找到唯一记录", true, { unitId, publisherId: identity.publisherId, appId: identity.appId });
        const row = matches[0];
        const cell = row.querySelector('ess-cell[essfield="ad-unit-with-id-info"]');
        const clickable = cell?.querySelector('a[href*="/adunits/"], .u-primary-text.u-clickable-link, [role="link"]') || cell || row;
        click(clickable, "打开已知广告位保存后编辑页");
        await this.wait(() => !this.onListRoute() && !this.activeForm() && this.savedField("广告单元 ID"), "等待已知广告位保存后编辑页");
      }
      await this.assertIdentity(identity);
      const savedUnit = this.savedField("广告单元 ID");
      const savedName = this.savedField("广告单元名称");
      const savedFormat = formatFrom(this.savedField("广告格式"));
      const parsed = partnerBidding ? { mode: "partner-bidding", floor: "", currency: "", verified: true } : this.savedFloor(this.savedField("有效每千次展示费用底价"));
      const actual = {
        unitId,
        publisherId: identity.publisherId,
        appId: identity.appId,
        name: savedName,
        format: savedFormat,
        mode: parsed.mode,
        floor: parsed.floor ?? (parsed.mode === "auto" || parsed.mode === "disabled" ? "" : void 0),
        currency: parsed.currency,
        verified: false
      };
      if (savedUnit !== unitId) throw new AdapterError("VERIFY", "保存后编辑页广告位 ID 与已知 ID 不一致", true, actual);
      if (savedName !== name) throw new AdapterError("VERIFY", "保存后广告单元名称与请求不一致", true, actual);
      if (savedFormat !== format) throw new AdapterError("VERIFY", "保存后广告格式与请求不一致", true, actual);
      if (!partnerBidding && (!parsed.verified || !matchesFloor(parsed, floor, mode))) {
        throw new AdapterError("VERIFY", "保存后底价模式或金额与请求不一致", true, actual);
      }
      this.assertSavedPartnerBidding(partnerBidding, actual);
      actual.verified = true;
      try {
        if (directlyOpened) await this.routeWithinDocument(listPath, () => this.listReady(app[2]), "返回广告单元列表", 4e3, true);
        else await this.backToList(identity);
      } catch {
      }
      return actual;
    }
    creationReceipt() {
      const standard = /请使用下面的广告单元\s*ID\s*来集成代码/;
      const partner = /使用以下详细信息在中介平台上映射您的\s*AdMob\s*广告单元/;
      const instructionScopes = elements(this.doc, ".instructions-container .instructions, material-dialog.instructions-dialog .instructions").filter((scope2) => elements(scope2, "ol > li").some((li) => standard.test(txt(li)) || partner.test(txt(li))));
      if (!instructionScopes.length) return void 0;
      const fail = (message) => {
        throw new AdapterError("VERIFY", "创建完成说明：" + message);
      };
      if (instructionScopes.length !== 1) return fail("出现多个成功说明区域，不能确认本次广告单元");
      const scope = instructionScopes[0];
      const rows = elements(scope, "ol > li");
      const partnerRows = rows.filter((li) => partner.test(txt(li)));
      const unitRows = rows.filter((li) => standard.test(txt(li)));
      const appRows = rows.filter((li) => /使用下面这个应用\s*ID\s*完成/.test(txt(li)));
      const isPartner = partnerRows.length > 0;
      if (isPartner ? partnerRows.length !== 1 || unitRows.length > 0 || appRows.length > 0 : unitRows.length !== 1 || appRows.length !== 1) return fail("应用 ID 或广告单元 ID 的说明行不唯一");
      const copyIn = (row) => one(elements(row, "div.copy-button[data-value]"), "创建完成说明复制 ID");
      const card = (copy) => {
        const value = copy.previousElementSibling;
        const id = copy.getAttribute("data-value") || "";
        if (!value || !visible(value) || txt(value) !== id) return fail("复制 ID 与相邻可见文字不一致");
        const images = copy.parentElement ? elements(copy.parentElement, "img[alt]") : [];
        if (images.length !== 1 || !images[0].getAttribute("alt")?.trim()) return fail("ID 卡片缺少唯一名称");
        return { id, name: images[0].getAttribute("alt"), image: images[0] };
      };
      let appCopy, unitCopy;
      if (isPartner) {
        const row = partnerRows[0];
        if (!/AdMob应用ID/.test(compact(txt(row))) || !/AdMob广告单元ID/.test(compact(txt(row)))) return fail("合作平台出价说明缺少 ID 标签");
        const copies = elements(row, "div.copy-button[data-value]");
        const apps = copies.filter((copy) => APP_RX.test(copy.getAttribute("data-value") || ""));
        const units = copies.filter((copy) => UNIT_RX.test(copy.getAttribute("data-value") || ""));
        if (copies.length !== 2 || apps.length !== 1 || units.length !== 1) return fail("合作平台出价说明中的应用 ID 或广告单元 ID 不唯一");
        appCopy = apps[0];
        unitCopy = units[0];
      } else {
        appCopy = copyIn(appRows[0]);
        unitCopy = copyIn(unitRows[0]);
      }
      const unit = card(unitCopy);
      const app = card(appCopy);
      const unitMatch = unit.id.match(UNIT_RX);
      const appMatch = app.id.match(APP_RX);
      if (!unitMatch || !appMatch) return fail("应用 ID 与广告单元 ID 类型或格式不正确");
      if (unitMatch[1] !== appMatch[1] || routeAppId(this.doc) !== appMatch[2]) return fail("发布商或应用与当前应用路由不一致");
      const formats = /* @__PURE__ */ new Set();
      for (const link of elements(isPartner ? partnerRows[0] : unitRows[0], "a[href]")) {
        const url = new URL(link.getAttribute("href"), this.doc.location.href);
        if (url.hostname !== "developers.google.com") continue;
        const match = url.pathname.match(/^\/admob\/(?:android|ios)\/(banner|interstitial|rewarded-interstitial|rewarded|app-open(?:-ads)?|native)(?:\/|$)/);
        if (match) formats.add(match[1] === "app-open-ads" ? "app-open" : match[1]);
      }
      const iconFormat = (unit.image.getAttribute("src") || "").match(/admob_format_(banner|interstitial|rewarded_interstitial|rewarded-interstitial|rewarded|app_open|app-open|native)_icon/);
      if (isPartner && iconFormat) formats.add(iconFormat[1].replaceAll("_", "-"));
      if (formats.size !== 1) return fail("广告单元说明未明确对应唯一广告格式");
      const format = [...formats][0];
      if (iconFormat && iconFormat[1].replaceAll("_", "-") !== format) return fail("广告格式图标与植入指南冲突");
      return { unitId: unit.id, appId: app.id, publisherId: `pub-${unitMatch[1]}`, name: unit.name, appName: app.name, format };
    }
    recoverCreatedId(identity, name, format) {
      const receipt = this.creationReceipt();
      if (!receipt) return void 0;
      if (receipt.publisherId !== identity.publisherId || receipt.appId !== identity.appId || receipt.appName !== identity.appName) {
        throw new AdapterError("VERIFY", "创建完成说明的发布商或应用与本任务不一致");
      }
      if (receipt.name !== name || receipt.format !== format) throw new AdapterError("VERIFY", "创建完成说明的广告单元名称或格式与本任务不一致");
      return receipt.unitId;
    }
    async waitForUnitId() {
      const unitId = await this.wait(() => {
        const receipt = this.creationReceipt();
        if (receipt) return receipt.unitId;
        if (this.onListRoute() || this.activeForm()) return void 0;
        const saved = this.savedField("广告单元 ID");
        if (saved && UNIT_RX.test(saved)) return saved;
        return void 0;
      }, "等待真实广告单元 ID");
      if (!UNIT_RX.test(unitId)) throw new AdapterError("VERIFY", "取得的广告单元 ID 格式无效", true);
      return unitId;
    }
    async verify(identity, format, name, floor, mode = "manual", partnerBidding = false) {
      await this.assertIdentity(identity);
      const unitId = await this.waitForUnitId();
      const partial = { unitId, publisherId: identity.publisherId, appId: identity.appId, verified: false };
      try {
        if (!unitId.startsWith(`ca-app-${identity.publisherId}/`)) throw new AdapterError("IDENTITY", "广告单元 ID 所属发布商不一致");
        if (this.creationReceipt()) {
          if (this.recoverCreatedId(identity, name, format) !== unitId) throw new AdapterError("VERIFY", "创建完成说明的广告单元 ID 发生变化");
          return await this.verifyById(identity, unitId, name, format, floor, mode, partnerBidding);
        }
        if (this.activeForm()) throw new AdapterError("VERIFY", "仍停留在可编辑创建表单，不能作为已保存配置证据");
        const savedUnit = this.savedField("广告单元 ID");
        if (savedUnit !== unitId) throw new AdapterError("VERIFY", "保存后详情的广告单元 ID 与最初取得的 ID 不一致");
        const savedName = this.savedField("广告单元名称");
        const savedFormat = formatFrom(this.savedField("广告格式"));
        const parsed = partnerBidding ? { mode: "partner-bidding", floor: "", currency: "", verified: true } : this.savedFloor(this.savedField("有效每千次展示费用底价"));
        Object.assign(partial, { name: savedName, format: savedFormat, mode: parsed.mode, floor: parsed.floor ?? (parsed.mode === "auto" || parsed.mode === "disabled" ? "" : void 0), currency: parsed.currency });
        if (!savedName || !savedFormat || !partnerBidding && (parsed.mode === "unknown" || mode === "manual" && !parsed.floor)) throw new AdapterError("VERIFY", "已取得 ID，但保存后页面缺少名称、格式或底价字段");
        if (savedName !== name || savedFormat !== format || !partnerBidding && !matchesFloor(parsed, floor, mode)) {
          throw new AdapterError("VERIFY", "已创建，但保存后配置与请求不一致");
        }
        this.assertSavedPartnerBidding(partnerBidding, partial);
        return { ...partial, verified: true };
      } catch (error) {
        if (error instanceof AdapterError) {
          error.actual = { ...partial, ...error.actual || {} };
          throw error;
        }
        throw new AdapterError("VERIFY", "已取得 ID，但保存后的配置无法可靠读取", true, partial);
      }
    }
    diagnostics() {
      const redact = (s) => s.replace(/ca-app-pub-\d{16}[~/]\d+/g, "[已隐去广告ID]").replace(/pub-\d+/g, "[已隐去发布商ID]").replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[已隐去邮箱]");
      const knownLabels = Object.values(ZH).flat();
      const numericAttr = (e, key) => {
        const s = e.getAttribute(key);
        return s && /^(?:\d+(?:\.\d+)?|any)$/.test(s) ? s : void 0;
      };
      const safeLabel = (s) => knownLabels.find((x) => compact(x) === compact(s)) || (s.includes("US$") ? "[关联标签含US$]" : s.includes("USD") ? "[关联标签含USD]" : s.includes("$") ? "[关联标签仅含$]" : "[未在诊断白名单中的文字]");
      const items = elements(this.doc, 'input:not([type="hidden"]),textarea,button,[role="button"],[role="radio"],dt,th,legend').slice(0, 300).map((e) => ({
        tag: e.tagName.toLowerCase(),
        role: ["button", "radio", "textbox", "spinbutton", "rowheader", "columnheader"].includes(e.getAttribute("role") || "") ? e.getAttribute("role") : void 0,
        label: safeLabel(redact(accessibleName(e))),
        type: e.tagName === "INPUT" ? e.type : void 0,
        disabled: !enabled(e),
        min: numericAttr(e, "min"),
        max: numericAttr(e, "max"),
        step: numericAttr(e, "step"),
        maxLength: numericAttr(e, "maxlength")
      }));
      return { adapter: "live-chromium126-2026-11-13", time: (/* @__PURE__ */ new Date()).toISOString(), origin: this.doc.location?.origin, controls: items, omitted: "不导出 URL 路径、查询参数、DOM HTML、输入值、账号 ID、应用名、Cookie、Token、密码或任意页面正文" };
    }
  };

  // workspace:src/gm.ts
  var PREFIX = "abc:v1:";
  var uuid = () => crypto.randomUUID();
  var get = (key, fallback) => GM_getValue(PREFIX + key, fallback);
  function set(key, value) {
    GM_setValue(PREFIX + key, value);
    if (JSON.stringify(GM_getValue(PREFIX + key)) !== JSON.stringify(value)) throw new Error("GM 存储回读不一致，已阻止继续");
  }
  async function tabState() {
    if (typeof GM_getTab !== "function") return {};
    return new Promise((resolve) => {
      let settled = false;
      const finish = (tab) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(tab || {});
      };
      const timer = setTimeout(() => finish({}), 2e3);
      try {
        GM_getTab((tab) => finish(tab));
      } catch {
        finish({});
      }
    });
  }
  async function holdLock(name) {
    if (!navigator.locks) throw new Error("当前环境不支持 Web Locks，无法保证主控互斥；已禁用创建");
    return new Promise((resolve, reject) => {
      navigator.locks.request(name, { ifAvailable: true }, (lock) => {
        if (!lock) {
          reject(new Error("同一发布商账号已有活动主控；请在原主控继续或关闭原主控后恢复"));
          return;
        }
        return new Promise((release) => resolve(release));
      }).catch(reject);
    });
  }
  async function serializeSubmission(publisherId, submit) {
    if (!navigator.locks) throw new Error("当前环境不支持 Web Locks，无法保证账号提交间隔；已禁用创建");
    await navigator.locks.request("admob-batch-submit:" + publisherId, { mode: "exclusive" }, async () => {
      const clockKey = "lastClick:" + publisherId;
      const previous = get(clockKey, void 0);
      const last = previous?.pending ? Date.now() : previous?.at;
      const delay = last === void 0 ? 0 : Math.max(0, 2500 - (Date.now() - last));
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      let armed = false;
      try {
        await submit(() => {
          set(clockKey, { at: Date.now(), pending: true });
          armed = true;
        });
      } finally {
        if (armed) {
          try {
            set(clockKey, { at: Date.now(), pending: false });
          } catch {
          }
        }
      }
    });
  }
  function download(name, text, mime = "text/plain;charset=utf-8") {
    const url = URL.createObjectURL(new Blob([text], { type: mime }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 15e3);
  }
  function sameIdentity(a, b) {
    return a.publisherId === b.publisherId && a.appId === b.appId;
  }

  // workspace:src/serial-job.ts
  function ownsJournal(job, journal) {
    return journal.assignmentId === job.assignmentId && journal.taskId === job.task.id && journal.batchId === job.batch.id;
  }
  function knownId(job, actual) {
    return !!actual?.unitId && /^ca-app-pub-\d{16}\/\d{10}$/.test(actual.unitId) && actual.unitId.startsWith(`ca-app-${job.batch.identity.publisherId}/`);
  }
  function ownsReport(job, report) {
    return report.assignmentId === job.assignmentId && report.taskId === job.task.id && report.workerId === job.workerId;
  }
  function persistStage(job, report) {
    const key = "journal:" + job.assignmentId;
    const previous = get(key, void 0);
    if (!previous || !ownsJournal(job, previous) || !ownsReport(job, report)) throw new Error("执行进度缺少匹配的持久化分配，已阻止覆盖");
    if (previous.state === "done") return;
    const priorId = previous.report?.actual?.unitId;
    if (priorId && report.actual?.unitId && priorId !== report.actual.unitId) throw new Error("本分配已取得不同广告位 ID，保留原 ID 等待核验");
    if (priorId && !report.actual?.unitId) return;
    set(key, { ...previous, report });
  }
  async function performSerialJob(job, adapter, emit, permission) {
    const { batch, task, assignmentId, workerId } = job;
    const journalKey = "journal:" + assignmentId;
    const old = get(journalKey, void 0);
    const report = (r) => emit({ ...r, assignmentId, taskId: task.id });
    if (old) {
      if (!ownsJournal(job, old)) throw new Error("持久化分配属于其他任务或批次，禁止执行或覆盖");
      if (old.state === "done" && old.report) {
        if (!ownsReport(job, old.report)) throw new Error("终态回执与原任务分配不匹配，禁止覆盖");
        await report(old.report);
        return;
      }
      if (old.state === "intent") {
        const actual = old.report && ownsReport(job, old.report) && knownId(job, old.report.actual) ? { ...old.report.actual, verified: false } : void 0;
        await report({ type: "result", status: actual ? "created-unverified" : "uncertain", actual, reason: "执行页在提交意图后恢复，禁止再次点击创建；请核验真实结果" });
        return;
      }
      if (job.kind === "create") {
        await report({ type: "error", status: "failed", reason: "执行页在填表期间恢复；已确认本分配没有提交意图，等待手动重试" });
        return;
      }
    }
    const checkIdentity = async () => {
      const identity = await adapter.identify();
      if (!sameIdentity(identity, batch.identity)) throw Object.assign(new Error("发布商或应用与批次不一致"), { fatal: true });
    };
    const checkpoint = async () => {
      permission();
      await checkIdentity();
    };
    let intent = !!task.intentAt || job.kind === "verify";
    let latestActual = task.actual;
    try {
      await checkIdentity();
      if (job.kind === "verify") {
        if (!task.actual?.unitId) {
          await report({ type: "result", status: "uncertain", reason: "缺少本次创建的广告位 ID，请保留原执行页或录入成功说明中的 ID 后核验" });
          return;
        }
        if (task.actual?.unitId && adapter.verifyById) {
          try {
            const actual3 = await adapter.verifyById(batch.identity, task.actual.unitId, task.name, batch.format, task.floor, batch.mode ?? task.mode ?? "manual", batch.partnerBidding);
            await report({ type: "result", status: actual3.verified ? "success" : "created-unverified", actual: actual3, reason: actual3.verified ? "按已知广告位 ID 核验保存配置一致" : "已取得 ID，保存后配置未完整核验" });
          } catch (error) {
            const e = error;
            await report({ type: "error", status: "created-unverified", actual: e.actual || task.actual, reason: e.message });
          }
          return;
        }
        if (batch.partnerBidding === true) {
          await report({ type: "result", status: "created-unverified", actual: task.actual, reason: "无法按 ID 核验合作平台出价设置，保留已知 ID" });
          return;
        }
        await adapter.home(batch.identity);
        const found = await adapter.lookup(batch.identity, task.name);
        const classification = classifyLookup(found, batch.identity, batch.format, task.name, task.floor, batch.mode ?? task.mode ?? "manual");
        const actual2 = classification.actual;
        const exactKnownId = !!task.actual?.unitId && actual2?.unitId === task.actual.unitId;
        if (task.actual?.unitId && !exactKnownId) {
          await report({ type: "result", status: "created-unverified", actual: task.actual, reason: "同名查询结果与已取得广告位ID不一致，保留原ID等待核验" });
          return;
        }
        await report({ type: "result", status: classification.status === "exists" && exactKnownId ? "success" : "created-unverified", actual: exactKnownId ? actual2 : task.actual, reason: classification.status === "pending" ? "暂未找到记录，不能证明创建失败；继续保留待核验" : classification.reason });
        return;
      }
      await checkpoint();
      set(journalKey, { assignmentId, taskId: task.id, batchId: batch.id, state: "filling" });
      await report({ type: "stage", stage: "filling" });
      await adapter.prepare(batch.identity, batch.format, task.name, task.floor, checkpoint, batch.mode ?? task.mode ?? "manual", batch.partnerBidding);
      await report({ type: "stage", stage: "filling", reason: "表单已读回，等待提交许可" });
      await checkpoint();
      await serializeSubmission(batch.identity.publisherId, async (recordClick) => {
        await checkpoint();
        intent = true;
        await report({ type: "intent" });
        await checkpoint();
        set(journalKey, { assignmentId, taskId: task.id, batchId: batch.id, state: "intent" });
        await adapter.submit(() => {
          permission(true);
          recordClick();
        });
      });
      if (adapter.waitForUnitId) {
        const createdId = await adapter.waitForUnitId().catch(() => void 0);
        if (createdId) {
          if (!knownId(job, { unitId: createdId })) throw new Error("创建说明返回的广告位 ID 与本发布商不符，保留提交意图等待核验");
          const mode = batch.partnerBidding ? "partner-bidding" : batch.mode ?? task.mode ?? "manual";
          latestActual = { unitId: createdId, publisherId: batch.identity.publisherId, appId: batch.identity.appId, name: task.name, format: batch.format, mode, partnerBidding: batch.partnerBidding === true, floor: mode === "manual" ? task.floor : "", currency: mode === "manual" ? "USD" : "", verified: false };
          persistStage(job, { id: uuid(), at: Date.now(), workerId, assignmentId, taskId: task.id, type: "stage", stage: "created", actual: latestActual });
          await report({ type: "stage", stage: "created", actual: latestActual });
        }
      }
      await report({ type: "stage", stage: "verifying", actual: latestActual });
      const actual = await adapter.verify(batch.identity, batch.format, task.name, task.floor, batch.mode ?? task.mode ?? "manual", batch.partnerBidding);
      if (latestActual?.unitId && actual.unitId !== latestActual.unitId) throw Object.assign(new Error("保存后核验返回不同广告位 ID，保留原 ID 等待核验"), { actual: { ...latestActual, verified: false } });
      latestActual = actual;
      await report({ type: "result", status: actual.verified ? "success" : "created-unverified", actual, reason: actual.verified ? "保存后配置核验一致" : "已取得广告位 ID，配置尚未全部核验" });
    } catch (error) {
      const e = error;
      const completed = get(journalKey, void 0);
      if (completed?.state === "done" && completed.report) return;
      let actual = latestActual?.unitId ? e.actual?.unitId && latestActual.unitId !== e.actual.unitId ? { ...latestActual, verified: false } : { ...latestActual, ...e.actual, unitId: latestActual.unitId, verified: false } : e.actual || latestActual;
      if (intent && !actual?.unitId && adapter.recoverCreatedId) {
        try {
          const recovered = adapter.recoverCreatedId(batch.identity, task.name, batch.format);
          if (recovered && /^ca-app-pub-\d{16}\/\d{10}$/.test(recovered) && recovered.startsWith(`ca-app-${batch.identity.publisherId}/`)) {
            actual = { unitId: recovered, publisherId: batch.identity.publisherId, appId: batch.identity.appId, name: task.name, format: batch.format, verified: false };
          }
        } catch {
        }
      }
      const status = actual?.unitId ? "created-unverified" : intent ? "uncertain" : "failed";
      await report({ type: "error", status, reason: e.message, actual, fatal: e.fatal });
    }
  }

  // workspace:src/protocol.ts
  function reportBelongs(report, task, workerId) {
    return !!report.assignmentId && task.workerId === workerId && report.workerId === workerId && report.assignmentId === task.assignmentId && report.taskId === task.id;
  }
  function mayRetry(task) {
    return task.status === "failed" && !task.intentAt && !task.actual?.unitId && task.attempts < 3;
  }
  function needsVerification(task) {
    return !!task.intentAt || ["uncertain", "created-unverified", "submitting", "verifying"].includes(task.status);
  }

  // workspace:src/presets.ts
  var KEY = "preset:";
  var idValid = (id) => /^[\w-]{20,80}$/.test(id);
  var object = (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("预设配置无效");
    return value;
  };
  var csvCell2 = (value) => '"' + value.replaceAll('"', '""') + '"';
  function normalizePresetConfig(value) {
    const data = object(value);
    if (typeof data.format !== "string" || !Object.hasOwn(FORMAT_ZH, data.format) || !["manual", "auto", "disabled"].includes(String(data.mode)) || !["paged", "single"].includes(String(data.execution)) || typeof data.partnerBidding !== "boolean" || typeof data.prefixEnabled !== "boolean" || typeof data.prefix !== "string" || !Array.isArray(data.rows) || data.rows.length > 1e3) throw new Error("预设配置无效");
    if (data.partnerBidding && data.format === "rewarded-interstitial") throw new Error("插页式激励广告不支持合作平台出价");
    if (data.prefixEnabled && (data.partnerBidding || data.mode !== "manual")) throw new Error("只有人工底价模式可以使用名称前缀");
    const rows = data.rows.map((value2) => {
      const row = object(value2);
      if (typeof row.name !== "string" || typeof row.floor !== "string") throw new Error("预设清单无效");
      return { name: row.name, floor: row.floor };
    });
    const config = {
      format: data.format,
      mode: data.mode,
      execution: data.execution,
      partnerBidding: data.partnerBidding,
      prefix: data.prefix,
      prefixEnabled: data.prefixEnabled,
      rows
    };
    if (rows.length) {
      const names = [];
      const text = rows.map((row, index) => {
        let name = row.name;
        if (config.prefixEnabled) {
          if (!config.prefix.trim()) throw new Error("请输入名称前缀");
          try {
            name = config.prefix.trim() + normalizeDecimal(row.floor);
          } catch {
            throw new Error(`第 ${index + 1} 行底价无效，请修正后保存预设`);
          }
        }
        names.push(name);
        return csvCell2(name) + "," + csvCell2(config.partnerBidding ? "" : row.floor);
      }).join("\n");
      const errors = parseInput("广告位名称,底价USD\n" + text, { mode: config.partnerBidding ? "disabled" : config.mode });
      const invalid = errors.find((row) => row.errors.length);
      if (invalid) throw new Error(`第 ${invalid.line - 1} 行：${invalid.errors.join("；")}，请修正后保存预设`);
      if (config.prefixEnabled && new Set(names).size !== names.length) throw new Error("按底价生成的广告位名称重复，请修正后保存预设");
    }
    return config;
  }
  function readPreset(id) {
    if (!idValid(id)) return void 0;
    try {
      const saved = object(get(KEY + id, void 0));
      if (saved.schema !== 1 || saved.id !== id || typeof saved.name !== "string" || !saved.name.trim() || saved.name.length > 60 || typeof saved.createdAt !== "string" || typeof saved.updatedAt !== "string") return void 0;
      return { schema: 1, id, name: saved.name, createdAt: saved.createdAt, updatedAt: saved.updatedAt, config: normalizePresetConfig(saved.config) };
    } catch {
      return void 0;
    }
  }
  function listPresets() {
    return GM_listValues().filter((key) => key.startsWith(PREFIX + KEY)).map((key) => readPreset(key.slice((PREFIX + KEY).length))).filter((value) => !!value).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name));
  }
  function savePreset(name, config, id) {
    name = name.trim();
    if (!name || name.length > 60) throw new Error("预设名称应为 1～60 个字符");
    const previous = id ? readPreset(id) : void 0;
    if (id && !previous) throw new Error("所选预设已不存在，请重新选择");
    if (listPresets().some((preset2) => preset2.name === name && preset2.id !== id)) throw new Error("已有同名预设，请改名或使用“覆盖所选”");
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const preset = {
      schema: 1,
      id: previous?.id ?? uuid(),
      name,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      config: normalizePresetConfig(config)
    };
    set(KEY + preset.id, preset);
    return structuredClone(preset);
  }
  function deletePreset(id) {
    if (!readPreset(id)) throw new Error("所选预设已不存在，请重新选择");
    const bindings = presetBindings(id);
    if (bindings.length) throw new Error("此预设已绑定预设组，不能删除：" + bindings.join("、") + "。请先从组中移除或删除对应预设组。");
    GM_deleteValue(PREFIX + KEY + id);
    if (get(KEY + id, void 0) !== void 0) throw new Error("删除预设未完成，请稍后重试");
  }
  function presetBindings(id) {
    return GM_listValues().filter((key) => key.startsWith(PREFIX + "preset-group:")).flatMap((key) => {
      const group = get(key.slice(PREFIX.length), void 0);
      return group && Array.isArray(group.presetIds) && group.presetIds.includes(id) ? [typeof group.name === "string" ? group.name : "未命名预设组"] : [];
    });
  }

  // workspace:src/serial-model.ts
  var batchKey = (batch) => "batch:" + batch.identity.publisherId + ":" + batch.identity.appId + ":" + batch.id;
  var taskSettings = (batch, task) => ({
    name: task.name,
    floor: task.floor,
    format: task.format ?? batch.format,
    mode: task.mode ?? batch.mode ?? "manual",
    partnerBidding: task.partnerBidding ?? batch.partnerBidding ?? false
  });
  function normalizeGroups(values) {
    if (!Array.isArray(values) || !values.length || values.length > 100) throw new Error("请添加至少一组创建任务");
    const groups = values.map((value) => {
      const normalized = normalizePresetConfig({ ...value, execution: "single" });
      const { execution: _execution, ...group } = normalized;
      const title = value.title;
      const presetId = value.presetId;
      if (presetId !== void 0 && (typeof presetId !== "string" || !/^[\w-]{20,80}$/.test(presetId))) throw new Error("来源预设 ID 无效");
      return { ...group, ...typeof title === "string" && title.trim() ? { title: title.trim().slice(0, 60) } : {}, ...presetId ? { presetId } : {} };
    });
    if (groups.reduce((sum, group) => sum + group.rows.length, 0) > 1e3) throw new Error("每个应用最多创建 1000 条任务");
    return groups;
  }
  function flattenGroups(values) {
    return normalizeGroups(values).flatMap((group) => group.rows.map((row) => ({
      name: group.prefixEnabled ? group.prefix.trim() + normalizeDecimal(row.floor) : row.name,
      floor: !group.partnerBidding && group.mode === "manual" ? normalizeDecimal(row.floor) : "",
      format: group.format,
      mode: group.partnerBidding ? "disabled" : group.mode,
      partnerBidding: group.partnerBidding
    })));
  }
  function validateTargets(values) {
    if (!Array.isArray(values) || !values.length || values.length > 1e3) throw new Error("请选择至少一个应用");
    const apps = values.map((value) => {
      const app = value;
      if (!app || typeof app.publisherId !== "string" || !/^pub-\d{16}$/.test(app.publisherId) || typeof app.appId !== "string" || !new RegExp("^ca-app-" + app.publisherId + "~\\d{10}$").test(app.appId) || typeof app.appName !== "string" || !app.appName.trim() || app.appName !== app.appName.trim()) throw new Error("应用身份无效，请重新识别应用列表");
      return {
        publisherId: app.publisherId,
        appId: app.appId,
        appName: app.appName,
        currency: "USD",
        evidence: [...app.evidence ?? []],
        ...typeof app.storeId === "string" ? { storeId: app.storeId } : {},
        ...typeof app.platform === "string" ? { platform: app.platform } : {}
      };
    });
    if (new Set(apps.map((app) => app.publisherId)).size !== 1) throw new Error("同一任务只能包含同一发布商的应用");
    if (new Set(apps.map((app) => app.appId)).size !== apps.length) throw new Error("应用列表有重复 App ID");
    return apps;
  }
  function createSerialPlan(config, controllerId, sourceUrl) {
    const apps = validateTargets(config.apps), groups = normalizeGroups(config.groups), requests = flattenGroups(groups);
    if (!requests.length) throw new Error("请添加至少一条广告单元任务");
    if (requests.length * apps.length > 2e4) throw new Error("单个计划最多包含 20000 条创建任务");
    const now = (/* @__PURE__ */ new Date()).toISOString(), id = crypto.randomUUID();
    const batches = apps.map((identity) => {
      const [first] = requests;
      const batch = createBatch([{ name: first.name, floor: first.floor, line: 1, errors: [] }], identity, first.format, 1, "single", sourceUrl, controllerId, first.mode, first.partnerBidding);
      const origins = groups.flatMap((group) => group.rows.map(() => ({ presetId: group.presetId, presetName: group.title })));
      batch.tasks = requests.map((request, index) => {
        const checked = createBatch([{ name: request.name, floor: request.floor, line: index + 1, errors: [] }], identity, request.format, 1, "single", sourceUrl, controllerId, request.mode, request.partnerBidding);
        return {
          ...checked.tasks[0],
          format: request.format,
          mode: request.mode,
          partnerBidding: request.partnerBidding,
          ...origins[index].presetId ? { presetId: origins[index].presetId } : {},
          ...origins[index].presetName ? { presetName: origins[index].presetName } : {}
        };
      });
      batch.mixed = new Set(requests.map((request) => JSON.stringify([request.format, request.mode, request.partnerBidding]))).size > 1;
      batch.planId = id;
      batch.phase = "paused";
      batch.createdAt = now;
      batch.startedAt = now;
      batch.confirmedAt = now;
      return batch;
    });
    return { plan: {
      schema: 2,
      id,
      publisherId: apps[0].publisherId,
      apps,
      groups,
      batches: batches.map((batch) => ({ appId: batch.identity.appId, id: batch.id })),
      phase: "paused",
      createdAt: now,
      startedAt: now,
      controllerId,
      cursor: 0,
      reason: "",
      ...config.presetGroupId ? { presetGroupId: config.presetGroupId } : {}
    }, batches };
  }

  // workspace:src/templates.ts
  var convert = (preset) => ({
    schema: 2,
    id: preset.id,
    name: preset.name,
    groups: normalizeGroups([{ ...preset.config, title: preset.name, presetId: preset.id }]),
    createdAt: preset.createdAt,
    updatedAt: preset.updatedAt
  });
  var listTemplates = () => listPresets().map(convert);
  function saveTemplate(name, values, id) {
    const groups = normalizeGroups(values);
    if (groups.length !== 1) throw new Error("单个预设只能保存一种广告配置；请使用预设组组合已有预设");
    return convert(savePreset(name, { ...groups[0], execution: "single" }, id));
  }
  var deleteTemplate = deletePreset;

  // workspace:src/result-filter.ts
  function matchesResult(batch, task, filter = {}) {
    const query = filter.query?.trim().toLowerCase();
    return (!filter.appId || batch.identity.appId === filter.appId) && (!filter.presetGroupId || (batch.presetGroupId ?? "__legacy__") === filter.presetGroupId) && (!filter.format || taskSettings(batch, task).format === filter.format) && (!query || [batch.identity.appName, batch.identity.appId, batch.presetGroupName ?? "", task.presetName ?? "", task.name, task.actual?.unitId ?? ""].join(" ").toLowerCase().includes(query));
  }
  var filterResults = (batches, filter = {}) => batches.map((batch) => ({ ...batch, tasks: batch.tasks.filter((task) => matchesResult(batch, task, filter)) }));

  // workspace:src/workspace-panel.ts
  var style = `
:host{all:initial;font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif;color:#1b2b40;color-scheme:light}*{box-sizing:border-box}button,input,select{font:inherit}button,input,select{border:1px solid #becbdb;border-radius:5px;background:white;padding:6px 8px;color:inherit;min-height:30px}button{cursor:pointer}button:hover:enabled{background:#eef4ff}button:disabled{opacity:.45;cursor:default}button.primary{background:#155db4;color:white}button.danger{color:#b42318}input[type=checkbox]{min-height:0;width:16px;height:16px;flex-shrink:0}input:disabled,select:disabled{background:#f1f4f8}h2,h3,p{margin:0}h2{font-size:15px}h3{font-size:13px}.shell{position:fixed;right:16px;top:64px;z-index:2147483647;width:min(800px,calc(100vw - 32px));max-height:calc(100vh - 80px);border:1px solid #bac9dc;border-radius:10px;background:white;box-shadow:0 8px 36px #12263f33;overflow:hidden}.head{display:flex;align-items:center;gap:10px;padding:10px 14px;background:#f1f6fc}.head h2{flex:1}.body{overflow:auto;max-height:calc(100vh - 130px)}.shell.collapsed{width:260px}.collapsed .body{display:none}section{padding:12px 14px;border-top:1px solid #e1e7ef}.actions{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:8px}.muted{font-size:12px;color:#526884}.notice{white-space:pre-wrap;background:#edf4ff;color:#244f84;padding:9px;border-radius:5px}.notice:empty{display:none}.feedback{position:sticky;top:0;z-index:2;background:white;padding:8px 14px}.app-list{max-height:190px;overflow:auto;margin-top:8px}.app{display:flex;gap:8px;align-items:flex-start;padding:6px;border-bottom:1px solid #e8edf4}.app small{display:block;color:#526884;font-size:11px;overflow-wrap:anywhere}.search{width:100%;margin-top:8px}.config{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px}.field{display:flex;flex-direction:column;gap:4px}.check{display:flex;align-items:center;gap:6px;margin-top:8px}.group{border:1px solid #cbd6e5;border-radius:7px;padding:10px;margin-top:10px}.group summary{cursor:pointer;font-weight:600}.group fieldset{border:0;padding:0;margin:0}.group fieldset:disabled{opacity:.7}.scroll{overflow:auto;max-height:280px;margin-top:8px}table{border-collapse:collapse;width:100%;font-size:12px}td,th{border:1px solid #d9e1eb;padding:5px;overflow-wrap:anywhere}th{background:#f1f5fa;position:sticky;top:0}td input{width:100%;min-width:100px}.input-table td:first-child{width:35px}.input-table td:last-child{width:52px}.error{color:#a52b1d;white-space:pre-wrap}.result-table{min-width:900px}.result-table td:nth-child(7){font-family:Consolas,monospace;min-width:210px}.result-table input{min-width:210px}.result-table .good{color:#17633d}.result-table .bad{color:#a52b1d}.meta{margin:7px 0;color:#526884;font-size:12px}.footer{padding:8px 14px;color:#526884;font-size:11px}dialog{width:min(850px,calc(100vw - 32px));max-height:calc(100vh - 48px);padding:18px;border:1px solid #bac9dc;border-radius:9px;color:inherit}dialog::backdrop{background:#12263f80}dialog .scroll{max-height:42vh}.log{white-space:pre-wrap;font-size:11px;max-height:180px;overflow:auto;background:#f5f7fa;padding:8px}select{max-width:100%}.preset-select{flex:1;min-width:180px}@media(max-width:600px){.shell{right:8px;top:40px;width:calc(100vw - 16px);max-height:calc(100vh - 50px)}.body{max-height:calc(100vh - 100px)}.config{grid-template-columns:1fr}}
`;
  var node = (tag, text, cls) => {
    const element = document.createElement(tag);
    if (text !== void 0) element.textContent = text;
    if (cls) element.className = cls;
    return element;
  };
  var option = (value, text) => {
    const element = node("option", text);
    element.value = value;
    return element;
  };
  var defaultGroup = () => ({ format: "interstitial", mode: "manual", partnerBidding: false, prefix: "", prefixEnabled: false, rows: [] });
  function mountWorkspace(actions) {
    if (document.getElementById("abc-panel-host")) throw new Error("面板已存在");
    const host = node("div");
    host.id = "abc-panel-host";
    const root = host.attachShadow({ mode: "open" });
    root.append(node("style", style));
    const shell = node("aside", void 0, "shell");
    shell.setAttribute("aria-label", "AdMob 批量创建广告位");
    const head = node("header", void 0, "head");
    head.append(node("h2", "AdMob Batch Creator"));
    const collapse = node("button", "收起");
    collapse.setAttribute("aria-expanded", "true");
    collapse.onclick = () => {
      const hidden = shell.classList.toggle("collapsed");
      collapse.textContent = hidden ? "展开" : "收起";
      collapse.setAttribute("aria-expanded", String(!hidden));
    };
    head.append(collapse);
    shell.append(head);
    const body = node("div", void 0, "body");
    shell.append(body);
    root.append(shell);
    document.documentElement.append(host);
    let state = {}, localBusy = false, groups = [defaultGroup()], selected = [], publisher = "";
    let confirmed, appFilter = "", configWasRestored = "";
    let activePresetGroupId = "", groupDraftIds = [], singleDraft = groups;
    const controls = [];
    const locked = () => !!state.plan && state.plan.phase !== "done";
    const busy = () => localBusy || !!state.busy;
    const blocked = () => busy() || locked() || !!state.readOnly || !!confirmed;
    const canEdit = () => !locked() && !state.readOnly && !confirmed;
    const feedback = node("div", void 0, "feedback"), notice = node("div", "", "notice");
    notice.setAttribute("role", "status");
    notice.setAttribute("aria-live", "polite");
    feedback.append(notice);
    body.append(feedback);
    const section = (title) => {
      const element = node("section");
      element.append(node("h3", title));
      body.append(element);
      return element;
    };
    async function invoke(run) {
      if (busy()) return;
      localBusy = true;
      updateControls();
      try {
        await run();
      } catch (error) {
        notice.textContent = error.message;
      } finally {
        localBusy = false;
        updateControls();
      }
    }
    const button = (text, action, run, cls) => {
      const element = node("button", text, cls);
      element.type = "button";
      element.dataset.action = action;
      controls.push(element);
      element.onclick = () => {
        if (!element.disabled) void invoke(run);
      };
      return element;
    };
    const field = (text, control) => {
      const label = node("label", void 0, "field");
      label.append(node("span", text), control);
      return label;
    };
    const appsSection = section("目标应用"), publisherText = node("p", "", "meta"), selectionText = node("p", "", "muted");
    const search = node("input");
    search.type = "search";
    search.className = "search";
    search.placeholder = "按应用名称、包名或 App ID 筛选";
    search.setAttribute("aria-label", "筛选目标应用");
    search.oninput = () => {
      appFilter = search.value.trim().toLowerCase();
      renderApps();
    };
    const appList = node("div", void 0, "app-list");
    const appActions = node("div", void 0, "actions");
    appActions.append(button("重新识别应用", "identify", actions.identify), button("全选识别应用", "apps-all", async () => {
      if (!canEdit()) return;
      selected = (state.catalog?.apps ?? []).map((app) => app.appId);
      renderApps();
      updateControls();
    }), button("清空选择", "apps-clear", async () => {
      if (!canEdit()) return;
      selected = [];
      renderApps();
      updateControls();
    }));
    appsSection.append(publisherText, search, appList, appActions, selectionText);
    const groupSection = section("预设组"), groupSelect = node("select");
    groupSelect.setAttribute("aria-label", "预设组");
    const groupName = node("input");
    groupName.maxLength = 60;
    groupName.setAttribute("aria-label", "预设组名称");
    groupName.placeholder = "给多个已有预设的组合命名";
    const groupPresetSelect = node("select");
    groupPresetSelect.setAttribute("aria-label", "加入预设组的预设");
    const members = node("ol"), groupSource = node("p", "", "meta"), groupActions = node("div", void 0, "actions");
    groupSelect.onchange = () => {
      const saved = state.presetGroups?.find((item) => item.id === groupSelect.value);
      groupName.value = saved?.name ?? "";
      groupDraftIds = [...saved?.presetIds ?? []];
      renderMembers();
      updateControls();
    };
    groupName.oninput = updateControls;
    groupPresetSelect.onchange = updateControls;
    groupActions.append(
      button("新建预设组", "group-new", async () => {
        if (!canEdit()) return;
        groupSelect.value = "";
        groupName.value = "";
        groupDraftIds = [];
        renderMembers();
        updateControls();
      }),
      button("加入组", "group-add-preset", async () => {
        if (!canEdit()) return;
        const id = groupPresetSelect.value;
        if (!state.templates?.some((item) => item.id === id)) throw new Error("请先选择已有预设");
        if (groupDraftIds.includes(id)) throw new Error("该预设已经在组内");
        groupDraftIds.push(id);
        renderMembers();
        updateControls();
      }),
      button("保存预设组", "group-save", async () => {
        if (!canEdit()) return;
        const saved = await actions.savePresetGroup(groupName.value, groupDraftIds, groupSelect.value || void 0);
        groupSelect.value = saved.id;
        groupName.value = saved.name;
        groupDraftIds = [...saved.presetIds];
        renderMembers();
        if (activePresetGroupId === saved.id) {
          groups = resolveGroup(saved.id);
          renderGroups();
        }
        notice.textContent = `已保存预设组「${saved.name}」`;
      }),
      button("使用预设组", "group-use", async () => {
        if (!canEdit()) return;
        const definition = state.presetGroups?.find((item) => item.id === groupSelect.value);
        if (!definition) throw new Error("请先保存或选择预设组");
        if (!activePresetGroupId) singleDraft = structuredClone(groups);
        groups = resolveGroup(definition.id);
        activePresetGroupId = definition.id;
        renderGroups();
        updateControls();
        notice.textContent = `已选择预设组「${definition.name}」，按组内预设顺序执行。`;
      }),
      button("删除预设组", "group-delete", async () => {
        if (!canEdit()) return;
        const id = groupSelect.value;
        await actions.deletePresetGroup(id);
        if (activePresetGroupId === id) {
          activePresetGroupId = "";
          groups = singleDraft;
          renderGroups();
        }
        groupName.value = "";
        groupDraftIds = [];
        renderMembers();
        notice.textContent = "预设组已删除，组内预设已保留";
      })
    );
    groupSection.append(
      field("已保存的预设组", groupSelect),
      field("预设组名称", groupName),
      field("选择已有预设", groupPresetSelect),
      members,
      groupActions,
      node("p", "预设组只引用已有预设并保存顺序；被组引用的预设不可删除。", "muted"),
      groupSource
    );
    const presets = section("创建预设"), presetSelect = node("select");
    presetSelect.className = "preset-select";
    presetSelect.setAttribute("aria-label", "创建预设");
    const presetName = node("input");
    presetName.maxLength = 60;
    presetName.placeholder = "给这一套组合任务命名";
    presetName.setAttribute("aria-label", "预设名称");
    const bindingText = node("p", "", "muted");
    presetSelect.onchange = () => {
      presetName.value = state.templates?.find((item) => item.id === presetSelect.value)?.name ?? "";
      updateControls();
    };
    presetName.oninput = updateControls;
    const load = () => async () => {
      if (!canEdit()) return;
      const preset = state.templates?.find((item) => item.id === presetSelect.value);
      if (!preset) throw new Error("请先选择预设");
      const incoming = normalizeGroups(preset.groups);
      groups = structuredClone(incoming);
      activePresetGroupId = "";
      singleDraft = groups;
      if (!groups.length) groups = [defaultGroup()];
      renderGroups();
      updateControls();
      notice.textContent = `已载入预设「${preset.name}」，请选择目标应用并核对清单。`;
    };
    const presetActions = node("div", void 0, "actions");
    presetActions.append(
      button("载入预设", "preset-load", load()),
      button("保存为新预设", "preset-save", async () => {
        if (!canEdit() || activePresetGroupId) return;
        const saved = await actions.saveTemplate(presetName.value, groups);
        presetSelect.value = saved.id;
        presetName.value = saved.name;
        notice.textContent = `已保存预设「${saved.name}」`;
      }),
      button("覆盖所选", "preset-overwrite", async () => {
        if (!canEdit() || activePresetGroupId) return;
        const saved = await actions.saveTemplate(presetName.value, groups, presetSelect.value);
        presetSelect.value = saved.id;
        notice.textContent = `已保存预设「${saved.name}」`;
      }),
      button("删除预设", "preset-delete", async () => {
        if (!canEdit()) return;
        await actions.deleteTemplate(presetSelect.value);
        presetName.value = "";
        notice.textContent = "预设已删除";
      })
    );
    presets.append(field("已保存的预设", presetSelect), field("预设名称", presetName), presetActions, bindingText);
    const editor = section("预设内容"), groupList = node("div"), editorSummary = node("p", "", "meta"), editorError = node("p", "", "error");
    editor.append(groupList, editorSummary, editorError);
    const singleMode = button("编辑单个预设", "single-edit", async () => {
      if (!canEdit()) return;
      activePresetGroupId = "";
      groups = structuredClone(singleDraft);
      renderGroups();
      updateControls();
    });
    groupSection.append(singleMode);
    const runSection = section("执行任务"), runActions = node("div", void 0, "actions");
    const start = button("开始创建", "start", async () => openPreview(), "primary");
    const pause = button("暂停", "pause", actions.pause), resume = button("继续", "resume", actions.resume);
    const stop = button("停止", "stop", actions.stop, "danger"), verify = button("核验待确认结果", "verify", () => actions.verify(historyValue())), retry = button("重试明确失败项", "retry", actions.retry);
    runActions.append(start, pause, resume, stop, verify, retry);
    runSection.append(node("p", "按所选应用顺序逐个执行，每个应用完成全部任务后再进入下一个。", "muted"), runActions);
    const results = section("执行结果与历史"), history = node("select");
    history.setAttribute("aria-label", "任务历史");
    history.multiple = true;
    history.size = 4;
    history.style.width = "100%";
    history.onchange = () => {
      resultPage = 0;
      void invoke(() => actions.viewHistory(historyValue()));
    };
    const restore = button("恢复所选任务", "history-restore", async () => {
      await actions.restoreHistory(historyValue());
      for (const item of history.options) item.selected = item.value === "";
      await actions.viewHistory("");
      renderResults();
    });
    const enrich = button("补充/复核历史信息", "history-enrich", () => actions.enrichHistory(historyValue(), currentResultFilter()));
    const resultFilters = node("div", void 0, "actions"), resultApp = node("select"), resultGroup = node("select"), resultFormat = node("select"), resultQuery = node("input");
    resultApp.setAttribute("aria-label", "按应用筛选结果");
    resultGroup.setAttribute("aria-label", "按预设组筛选结果");
    resultFormat.setAttribute("aria-label", "按广告类型筛选结果");
    resultQuery.setAttribute("aria-label", "搜索历史名称或 ID");
    resultQuery.placeholder = "搜索广告位名称或 ID";
    resultFormat.append(option("", "所有广告类型"), ...Object.keys(FORMAT_ZH).map((format) => option(format, FORMAT_ZH[format])));
    for (const control of [resultApp, resultGroup, resultFormat]) control.onchange = () => {
      resultPage = 0;
      renderResults();
    };
    resultQuery.oninput = () => {
      resultPage = 0;
      renderResults();
    };
    resultFilters.append(resultApp, resultGroup, resultFormat, resultQuery);
    let resultPage = 0;
    const resultPageSize = 100;
    const meta = node("p", "", "meta"), appProgress = node("div", "", "meta"), resultScroll = node("div", void 0, "scroll");
    const table = node("table", void 0, "result-table"), thead = node("thead"), header = node("tr");
    for (const title of ["应用名称 / AdMob App ID", "预设组 / 批次", "来源预设", "广告位名称", "广告类型", "是否竞价", "请求底价设置", "实际底价设置", "状态", "广告位 ID", "原因 / 信息补充"]) header.append(node("th", title));
    thead.append(header);
    const tbody = node("tbody");
    table.append(thead, tbody);
    resultScroll.append(table);
    const exportActions = node("div", void 0, "actions");
    for (const [filter, label] of [["all", "导出全部"], ["success", "导出成功"], ["exceptions", "导出异常"]]) exportActions.append(button(label, "export-" + filter, () => actions.export(filter, historyValue(), currentResultFilter())));
    exportActions.append(button("一键复制全部（五列）", "copy", () => actions.copy(historyValue())), button("导出脱敏诊断", "diagnostics", actions.diagnostics));
    const pagination = node("div", void 0, "actions"), pageInfo = node("span");
    const previousPage = node("button", "上一页结果"), nextPage = node("button", "下一页结果");
    previousPage.type = nextPage.type = "button";
    previousPage.onclick = () => {
      resultPage = Math.max(0, resultPage - 1);
      renderResults();
    };
    nextPage.onclick = () => {
      resultPage++;
      renderResults();
    };
    pagination.append(previousPage, pageInfo, nextPage);
    const logs = node("details");
    logs.append(node("summary", "查看执行日志"));
    const log = node("pre", "", "log");
    logs.append(log);
    results.append(node("p", "历史可多选计划或批次，重复引用的同一批次只显示一次。", "muted"), history, restore, enrich, meta, appProgress, resultFilters, resultScroll, pagination, exportActions, logs);
    body.append(node("div", "任务和预设保存在当前浏览器配置。停止会保留已有广告单元及提交记录。", "footer"));
    const preview = node("dialog");
    preview.setAttribute("aria-label", "创建预览");
    const previewSummary = node("p", "", "meta"), previewApps = node("div", "", "meta"), previewScroll = node("div", void 0, "scroll");
    const previewTable = node("table"), previewHead = node("thead"), previewHeader = node("tr");
    for (const text of ["广告位名称", "广告格式", "广告类型", "频次上限", "底价", "合作平台出价"]) previewHeader.append(node("th", text));
    previewHead.append(previewHeader);
    const previewBody = node("tbody");
    previewTable.append(previewHead, previewBody);
    previewScroll.append(previewTable);
    const closePreview = () => {
      confirmed = void 0;
      if (preview.open) {
        if (typeof preview.close === "function") preview.close();
        else preview.removeAttribute("open");
      }
      updateControls();
    };
    preview.addEventListener("cancel", (event) => {
      event.preventDefault();
      closePreview();
    });
    const confirm = button("确认创建", "confirm-create", async () => {
      if (!confirmed || locked() || state.readOnly) return;
      const snapshot = structuredClone(confirmed), current = getConfig();
      if (JSON.stringify(snapshot) !== JSON.stringify(current)) {
        closePreview();
        throw new Error("应用或任务配置发生变化，请重新预览");
      }
      closePreview();
      await actions.start(snapshot);
    }, "primary");
    const previewActions = node("div", void 0, "actions");
    previewActions.append(button("取消", "cancel-preview", async () => closePreview()), confirm);
    preview.append(node("h3", "创建预览"), previewSummary, previewApps, previewScroll, previewActions);
    root.append(preview);
    function getConfig() {
      const apps = selected.map((id) => state.catalog?.apps.find((app) => app.appId === id)).filter((app) => !!app);
      return { apps: structuredClone(apps), groups: structuredClone(normalizeGroups(groups)), ...activePresetGroupId ? { presetGroupId: activePresetGroupId } : {} };
    }
    function openPreview() {
      if (locked() || state.readOnly) return;
      const config = getConfig(), requests = flattenGroups(config.groups);
      if (!config.apps.length || !requests.length) throw new Error("请选择应用并填写任务");
      confirmed = structuredClone(config);
      previewSummary.textContent = `${config.apps.length} 个应用 × 每个应用 ${requests.length} 条 = 共 ${config.apps.length * requests.length} 条创建任务`;
      previewApps.replaceChildren(...config.apps.map((app, i) => node("p", `${i + 1}. ${app.appName} · ${app.storeId || app.platform || ""} · ${app.appId}`)));
      previewBody.replaceChildren(...requests.map((request) => {
        const row = node("tr"), media = request.partnerBidding ? "不适用" : MEDIA_DEFAULTS[request.format].join(" + ");
        const frequency = request.partnerBidding || ["banner", "native"].includes(request.format) ? "不适用" : "已停用";
        const floor = request.partnerBidding ? "不适用" : request.mode === "manual" ? request.floor + " USD / 千次" : MODE_ZH[request.mode];
        for (const value of [request.name, FORMAT_ZH[request.format], media, frequency, floor, request.partnerBidding ? "已勾选" : "未勾选"]) row.append(node("td", value));
        return row;
      }));
      if (typeof preview.showModal === "function") preview.showModal();
      else preview.setAttribute("open", "");
      updateControls();
    }
    function renderApps() {
      const catalog = state.catalog;
      publisherText.textContent = catalog ? `发布商 ${catalog.publisherId} · 已识别 ${catalog.apps.length}/${catalog.total} 个应用${catalog.complete ? "" : "（当前页）"}` : "请打开所有应用页或目标应用，识别后选择应用。";
      appList.replaceChildren();
      for (const app of catalog?.apps ?? []) {
        if (appFilter && ![app.appName, app.appId, app.storeId ?? "", app.platform ?? ""].join(" ").toLowerCase().includes(appFilter)) continue;
        const label = node("label", void 0, "app"), check = node("input");
        check.type = "checkbox";
        check.checked = selected.includes(app.appId);
        check.disabled = blocked();
        check.setAttribute("aria-label", `选择应用 ${app.appName} ${app.appId}`);
        check.dataset.appId = app.appId;
        check.onchange = () => {
          if (blocked()) return;
          selected = check.checked ? [...selected, app.appId] : selected.filter((id) => id !== app.appId);
          updateControls();
        };
        const text = node("span", app.appName);
        text.append(node("small", [app.platform, app.storeId, app.appId].filter(Boolean).join(" · ")));
        label.append(check, text);
        appList.append(label);
      }
      selectionText.textContent = `已选择 ${selected.length} 个应用。按选择顺序执行。`;
    }
    function renderGroups() {
      editor.hidden = !!activePresetGroupId;
      const definition = state.presetGroups?.find((item) => item.id === activePresetGroupId);
      groupSource.textContent = activePresetGroupId ? `当前任务使用预设组「${definition?.name ?? "已确认的预设组"}」：${groups.map((group) => `${group.title ?? FORMAT_ZH[group.format]} ${group.rows.length} 条`).join(" → ")}` : "";
      groupList.replaceChildren();
      groups.forEach((group, groupIndex) => {
        const number = groupIndex + 1, card = node("details", void 0, "group");
        card.open = true;
        card.append(node("summary", `${group.title || FORMAT_ZH[group.format]} · ${group.rows.length} 条`));
        const content = node("fieldset");
        content.dataset.editor = "";
        content.disabled = blocked();
        card.append(content);
        const config = node("div", void 0, "config"), format = node("select"), mode = node("select");
        format.setAttribute("aria-label", `第 ${number} 组广告格式`);
        mode.setAttribute("aria-label", `第 ${number} 组底价模式`);
        for (const key of Object.keys(FORMAT_ZH)) format.append(option(key, FORMAT_ZH[key]));
        format.value = group.format;
        for (const key of ["manual", "auto", "disabled"]) mode.append(option(key, MODE_ZH[key]));
        mode.value = group.mode;
        const partner = node("input");
        partner.type = "checkbox";
        partner.checked = group.partnerBidding;
        partner.setAttribute("aria-label", `第 ${number} 组合作平台出价`);
        partner.disabled = group.format === "rewarded-interstitial";
        mode.disabled = group.partnerBidding || group.prefixEnabled;
        const prefixEnabled = node("input");
        prefixEnabled.type = "checkbox";
        prefixEnabled.checked = group.prefixEnabled;
        prefixEnabled.setAttribute("aria-label", `第 ${number} 组批量应用前缀`);
        const prefix = node("input");
        prefix.value = group.prefix;
        prefix.setAttribute("aria-label", `第 ${number} 组名称前缀`);
        prefixEnabled.disabled = prefix.disabled = group.partnerBidding || group.mode !== "manual";
        format.onchange = () => {
          group.format = format.value;
          if (group.format === "rewarded-interstitial") group.partnerBidding = false;
          renderGroups();
          updateControls();
        };
        mode.onchange = () => {
          group.mode = mode.value;
          if (group.mode !== "manual") group.prefixEnabled = false;
          renderGroups();
          updateControls();
        };
        partner.onchange = () => {
          group.partnerBidding = partner.checked;
          if (partner.checked) group.prefixEnabled = false;
          renderGroups();
          updateControls();
        };
        prefixEnabled.onchange = () => {
          group.prefixEnabled = prefixEnabled.checked;
          renderGroups();
          updateControls();
        };
        const partnerLabel = node("label", void 0, "check");
        partnerLabel.append(partner, node("span", "合作平台出价"));
        const prefixLabel = node("label", void 0, "check");
        prefixLabel.append(prefixEnabled, node("span", "按底价自动命名"));
        config.append(field("广告格式", format), field("底价模式", mode), partnerLabel, prefixLabel, field("名称前缀", prefix));
        content.append(config);
        const scroll = node("div", void 0, "scroll"), inputTable = node("table", void 0, "input-table"), inputHead = node("thead"), inputHeader = node("tr");
        for (const title of ["行", "广告位名称", "底价 USD/千次", "操作"]) inputHeader.append(node("th", title));
        inputHead.append(inputHeader);
        const inputBody = node("tbody");
        inputTable.append(inputHead, inputBody);
        scroll.append(inputTable);
        content.append(scroll);
        const generated = [];
        const updateNames = () => {
          for (const { input, index } of generated) {
            let floor = group.rows[index].floor;
            try {
              floor = normalizeDecimal(floor);
            } catch {
            }
            input.value = group.prefixEnabled ? group.prefix.trim() + floor : group.rows[index].name;
          }
        };
        group.rows.forEach((row, rowIndex) => {
          const tr = node("tr"), name = node("input"), floor = node("input");
          name.value = row.name;
          floor.value = row.floor;
          name.readOnly = group.prefixEnabled;
          name.setAttribute("aria-label", `第 ${number} 组第 ${rowIndex + 1} 行广告位名称`);
          floor.setAttribute("aria-label", `第 ${number} 组第 ${rowIndex + 1} 行底价 USD`);
          floor.disabled = group.partnerBidding || group.mode !== "manual";
          generated.push({ input: name, index: rowIndex });
          name.oninput = () => {
            row.name = name.value;
            updateControls();
          };
          floor.oninput = () => {
            row.floor = floor.value;
            updateNames();
            updateControls();
          };
          const nameCell = node("td"), floorCell = node("td"), removeCell = node("td");
          nameCell.append(name);
          floorCell.append(floor);
          const remove = node("button", "删除");
          remove.type = "button";
          remove.setAttribute("aria-label", `删除第 ${number} 组第 ${rowIndex + 1} 行`);
          remove.onclick = () => {
            if (blocked()) return;
            group.rows.splice(rowIndex, 1);
            renderGroups();
            updateControls();
          };
          removeCell.append(remove);
          tr.append(node("td", String(rowIndex + 1)), nameCell, floorCell, removeCell);
          inputBody.append(tr);
        });
        updateNames();
        prefix.oninput = () => {
          group.prefix = prefix.value;
          updateNames();
          updateControls();
        };
        const actionsRow = node("div", void 0, "actions");
        const localButton = (text, run) => {
          const element = node("button", text);
          element.type = "button";
          element.onclick = () => {
            if (blocked()) return;
            run();
            renderGroups();
            updateControls();
          };
          return element;
        };
        actionsRow.append(localButton("增加一行", () => group.rows.push({ name: "", floor: "" })));
        content.append(actionsRow);
        groupList.append(card);
      });
    }
    function renderResults() {
      const viewing = historyValue(), batches = viewing ? state.viewedBatches ?? [] : state.batches ?? [], allTasks = batches.flatMap((batch) => batch.tasks.map((task) => ({ batch, task })));
      const appChoice = resultApp.value, groupChoice = resultGroup.value;
      const appOptions = [...new Map(batches.map((batch) => [batch.identity.appId, batch.identity])).values()];
      resultApp.replaceChildren(option("", "所有应用"), ...appOptions.map((app) => option(app.appId, app.appName + " · " + app.appId)));
      resultApp.value = appOptions.some((app) => app.appId === appChoice) ? appChoice : "";
      const groupOptions = [...new Map(batches.map((batch) => [batch.presetGroupId ?? "__legacy__", batch.presetGroupName ?? "未关联预设组"])).entries()];
      resultGroup.replaceChildren(option("", "所有预设组"), ...groupOptions.map(([id, name]) => option(id, name)));
      resultGroup.value = groupOptions.some(([id]) => id === groupChoice) ? groupChoice : "";
      const tasks = allTasks.filter(({ batch, task }) => matchesResult(batch, task, currentResultFilter()));
      const success = tasks.filter(({ task }) => task.status === "success" || task.status === "exists").length;
      const phase = state.plan?.phase === "running" ? "执行中" : state.plan?.phase === "paused" ? "已暂停" : state.plan?.stoppedAt ? "已停止" : "已结束";
      meta.textContent = allTasks.length ? `${viewing ? "历史任务" : phase} · 筛选结果 ${success}/${tasks.length} 成功 · 共 ${allTasks.length} 条${state.plan && !viewing ? " · 计划 " + state.plan.id : ""}` : "暂无任务结果";
      appProgress.replaceChildren(...batches.map((batch) => node("p", `${batch.identity.appName}：${batch.tasks.filter((task) => ["success", "exists"].includes(task.status)).length}/${batch.tasks.length} 成功`)));
      resultPage = Math.min(resultPage, Math.max(0, Math.ceil(tasks.length / resultPageSize) - 1));
      previousPage.disabled = resultPage === 0;
      nextPage.disabled = (resultPage + 1) * resultPageSize >= tasks.length;
      pageInfo.textContent = tasks.length ? `${resultPage * resultPageSize + 1}–${Math.min(tasks.length, (resultPage + 1) * resultPageSize)} / ${tasks.length}` : "0 条";
      tbody.replaceChildren(...tasks.slice(resultPage * resultPageSize, (resultPage + 1) * resultPageSize).map(({ batch, task }) => {
        const request = taskSettings(batch, task), tr = node("tr");
        const requested = request.partnerBidding ? "不适用（竞价）" : request.mode === "manual" ? "人工底价 · " + request.floor + " USD / 千次" : MODE_ZH[request.mode];
        const actual = task.actual, saved = !actual?.mode ? "未读取" : actual.mode === "partner-bidding" ? "不适用（竞价）" : actual.mode === "manual" ? `人工底价 · ${actual.floor ?? "未知金额"} ${actual.currency ?? "未知币种"} / 千次` : MODE_ZH[actual.mode] ?? "未知模式";
        const status = node("td", STATUS_ZH[task.status], ["success", "exists"].includes(task.status) ? "good" : ["failed", "uncertain", "created-unverified"].includes(task.status) ? "bad" : "");
        const idCell = node("td", task.actual?.unitId || "—");
        if ((viewing ? state.plan?.phase !== "running" : state.plan?.phase === "paused") && task.intentAt && !task.actual?.unitId && ["uncertain", "created-unverified", "submitting", "verifying"].includes(task.status)) {
          const input = node("input");
          input.dataset.observedId = batch.identity.publisherId;
          input.setAttribute("aria-label", `${batch.identity.appName} ${task.name} 已观察到的广告位 ID`);
          input.placeholder = "成功说明中的广告位 ID";
          const record = node("button", "记录 ID 并核验");
          record.type = "button";
          record.dataset.action = "record-observed-id";
          record.disabled = true;
          input.oninput = updateControls;
          record.onclick = () => {
            if (!record.disabled) void invoke(() => actions.recordId(batch.id, task.id, input.value.trim()));
          };
          idCell.append(input, record);
        }
        const appCell = node("td", batch.identity.appName);
        appCell.append(node("p", batch.identity.appId, "muted"));
        const groupCell = node("td", batch.presetGroupName ?? "未关联预设组");
        groupCell.append(node("p", batch.id, "muted"));
        const bidding = node("td", request.partnerBidding ? "是" : "否");
        bidding.append(node("p", "实际：" + (actual?.partnerBidding === void 0 ? "未读取" : actual.partnerBidding ? "是" : "否"), "muted"));
        tr.append(appCell, groupCell, node("td", task.presetName ?? "未记录"), node("td", task.name), node("td", FORMAT_ZH[request.format] ?? "未知"), bidding, node("td", requested), node("td", saved), status, idCell, node("td", [task.reason, task.historyCheckError, task.historyCheckedAt ? "信息核对：" + new Date(task.historyCheckedAt).toLocaleString() : ""].filter(Boolean).join("\n")));
        return tr;
      }));
      log.textContent = tasks.flatMap(({ batch, task }) => task.logs.map((entry) => `${entry.at} [${batch.identity.appName} / ${task.name}] ${STATUS_ZH[entry.step] ?? entry.step} ${entry.message}`)).slice(-200).join("\n");
    }
    function historyValue() {
      return [...history.selectedOptions].map((option2) => option2.value).filter(Boolean).join("|");
    }
    function currentResultFilter() {
      return { appId: resultApp.value || void 0, presetGroupId: resultGroup.value || void 0, format: resultFormat.value || void 0, query: resultQuery.value.trim() || void 0 };
    }
    function updateControls() {
      const isBlocked = blocked();
      let error = "", count = 0;
      try {
        count = flattenGroups(groups).length;
      } catch (reason) {
        error = reason.message;
      }
      editorError.textContent = error;
      editorSummary.textContent = `${groups.length} 组 · 每个应用 ${count} 条 · 总计 ${count * selected.length} 条`;
      selectionText.textContent = `已选择 ${selected.length} 个应用。按选择顺序执行。`;
      for (const element of controls) element.disabled = busy();
      for (const element of [presetSelect, presetName, search]) element.disabled = isBlocked;
      for (const element of groupList.querySelectorAll("fieldset")) element.disabled = isBlocked;
      for (const element of appList.querySelectorAll("input")) element.disabled = isBlocked;
      start.disabled = isBlocked || !!historyValue() || !!error || !count || !selected.length;
      for (const action of ["apps-all", "apps-clear", "preset-load", "preset-save", "preset-overwrite", "preset-delete"]) {
        const element = controls.find((button2) => button2.dataset.action === action);
        element.disabled = isBlocked;
        if (action.startsWith("preset-") && !["preset-save"].includes(action)) element.disabled ||= !presetSelect.value;
        if (["preset-save", "preset-overwrite"].includes(action)) element.disabled ||= !presetName.value.trim() || !!error;
        if (["preset-save", "preset-overwrite"].includes(action)) element.disabled ||= !!activePresetGroupId;
      }
      const bindings = (state.presetGroups ?? []).filter((group) => group.presetIds.includes(presetSelect.value)).map((group) => group.name);
      const deletePresetButton = controls.find((button2) => button2.dataset.action === "preset-delete");
      deletePresetButton.disabled ||= bindings.length > 0;
      deletePresetButton.title = bindings.length ? "被预设组引用：" + bindings.join("、") : "";
      bindingText.textContent = bindings.length ? "已绑定预设组：" + bindings.join("、") + "。此预设不能删除。" : "";
      for (const element of [groupSelect, groupName, groupPresetSelect]) element.disabled = isBlocked;
      for (const element of members.querySelectorAll("button")) element.disabled = isBlocked;
      for (const action of ["group-new", "group-add-preset", "group-save", "group-use", "group-delete", "single-edit"]) {
        const element = controls.find((button2) => button2.dataset.action === action);
        element.disabled = isBlocked;
        if (["group-use", "group-delete"].includes(action)) element.disabled ||= !groupSelect.value;
        if (action === "group-add-preset") element.disabled ||= !groupPresetSelect.value;
        if (action === "group-save") element.disabled ||= !groupName.value.trim() || groupDraftIds.length < 2;
        if (action === "single-edit") element.disabled ||= !activePresetGroupId;
      }
      pause.disabled ||= state.readOnly || state.plan?.phase !== "running";
      const unresolved2 = (state.batches ?? []).some((batch) => batch.tasks.some((task) => ["uncertain", "created-unverified", "submitting", "verifying"].includes(task.status)));
      resume.disabled ||= state.readOnly || !!historyValue() || state.plan?.phase !== "paused" || !!state.plan?.stoppedAt || unresolved2;
      const canVerifyHistory = !!historyValue() && (state.viewedBatches ?? []).some((batch) => batch.tasks.some((task) => !["success", "exists"].includes(task.status) && !!task.intentAt));
      stop.disabled ||= state.readOnly || !locked();
      verify.disabled ||= state.readOnly || (historyValue() ? state.plan?.phase === "running" || !canVerifyHistory : state.plan?.phase !== "paused" || !unresolved2);
      enrich.disabled ||= state.readOnly || state.plan?.phase === "running" || !(historyValue() ? state.viewedBatches : state.batches)?.some((batch) => batch.tasks.some((task) => !!task.actual?.unitId));
      retry.disabled ||= state.readOnly || state.plan?.phase !== "paused" || !(state.batches ?? []).some((batch) => batch.tasks.some((task) => task.status === "failed" && !task.intentAt && !task.actual?.unitId && task.attempts < 3));
      confirm.disabled = busy() || !confirmed || locked() || !!state.readOnly;
      history.disabled = busy() || !!confirmed;
      for (const input of tbody.querySelectorAll("input[data-observed-id]")) {
        input.disabled = busy() || !!state.readOnly || state.plan?.phase === "running";
        const record = input.nextElementSibling;
        record.disabled = input.disabled || !new RegExp("^ca-app-" + input.dataset.observedId + "/\\d{10}$").test(input.value.trim());
      }
      restore.disabled ||= !historyValue() || historyValue().includes("|") || locked() || !!state.readOnly;
    }
    function resolveGroup(id) {
      const definition = state.presetGroups?.find((item) => item.id === id);
      if (!definition) throw new Error("所选预设组不存在");
      return normalizeGroups(definition.presetIds.flatMap((presetId) => {
        const preset = state.templates?.find((item) => item.id === presetId);
        if (!preset) throw new Error("预设组中的预设已不存在，请先修复此组");
        return preset.groups;
      }));
    }
    function renderMembers() {
      members.replaceChildren(...groupDraftIds.map((id, index) => {
        const preset = state.templates?.find((item2) => item2.id === id), item = node("li", preset ? `${preset.name} · ${preset.groups.reduce((sum, group) => sum + group.rows.length, 0)} 条` : "预设不存在");
        const local = (text, run) => {
          const button2 = node("button", text);
          button2.type = "button";
          button2.disabled = blocked();
          button2.onclick = () => {
            if (blocked()) return;
            run();
            renderMembers();
            updateControls();
          };
          return button2;
        };
        item.append(
          local("上移", () => {
            if (index) [groupDraftIds[index - 1], groupDraftIds[index]] = [groupDraftIds[index], groupDraftIds[index - 1]];
          }),
          local("下移", () => {
            if (index < groupDraftIds.length - 1) [groupDraftIds[index + 1], groupDraftIds[index]] = [groupDraftIds[index], groupDraftIds[index + 1]];
          }),
          local("移出组", () => {
            groupDraftIds.splice(index, 1);
          })
        );
        return item;
      }));
    }
    renderGroups();
    renderApps();
    updateControls();
    return { getConfig, destroy: () => host.remove(), update(patch) {
      state = { ...state, ...patch };
      if (patch.notice !== void 0) notice.textContent = patch.notice;
      if (patch.catalog) {
        if (publisher && publisher !== patch.catalog.publisherId) {
          selected = [];
          closePreview();
        }
        publisher = patch.catalog.publisherId;
        selected = selected.filter((id) => patch.catalog.apps.some((app) => app.appId === id));
        if (patch.selectCurrent && !selected.length && patch.catalog.apps.length === 1) selected = [patch.catalog.apps[0].appId];
        renderApps();
      }
      if (patch.restoreConfig && configWasRestored !== JSON.stringify(patch.restoreConfig)) {
        groups = structuredClone(patch.restoreConfig.groups);
        activePresetGroupId = patch.restoreConfig.presetGroupId ?? "";
        selected = patch.restoreConfig.apps.map((app) => app.appId);
        configWasRestored = JSON.stringify(patch.restoreConfig);
        renderGroups();
        renderApps();
      }
      if (patch.templates) {
        const value = presetSelect.value;
        presetSelect.replaceChildren(option("", "请选择预设"), ...patch.templates.map((item) => option(item.id, item.name)));
        presetSelect.value = patch.templates.some((item) => item.id === value) ? value : "";
        const memberValue = groupPresetSelect.value;
        groupPresetSelect.replaceChildren(option("", "请选择已有预设"), ...patch.templates.map((item) => option(item.id, item.name)));
        groupPresetSelect.value = memberValue;
        renderMembers();
      }
      if (patch.presetGroups) {
        const value = groupSelect.value;
        groupSelect.replaceChildren(option("", "新建或选择预设组"), ...patch.presetGroups.map((item) => option(item.id, item.name)));
        groupSelect.value = patch.presetGroups.some((item) => item.id === value) ? value : "";
        renderMembers();
      }
      if (patch.history) {
        const values = new Set(historyValue().split("|"));
        history.replaceChildren(option("", "当前计划"), ...patch.history.map((item) => option(item.id, item.label)));
        for (const item of history.options) item.selected = values.has(item.value);
        if (![...history.selectedOptions].some((item) => item.value)) history.options[0].selected = true;
      }
      if (patch.batches || patch.plan || patch.viewedBatches) renderResults();
      updateControls();
    } };
  }

  // workspace:src/preset-groups.ts
  var validId = (id) => typeof id === "string" && /^[\w-]{20,80}$/.test(id);
  function listPresetGroups() {
    return GM_listValues().filter((key) => key.startsWith(PREFIX + "preset-group:")).flatMap((key) => {
      const saved = get(key.slice(PREFIX.length), void 0);
      if (!saved || saved.schema !== 1 || !validId(saved.id) || key !== PREFIX + "preset-group:" + saved.id || typeof saved.name !== "string" || !saved.name.trim() || saved.name.length > 60 || !Array.isArray(saved.presetIds) || saved.presetIds.length < 2 || saved.presetIds.length > 100 || !saved.presetIds.every(validId) || new Set(saved.presetIds).size !== saved.presetIds.length || typeof saved.createdAt !== "string" || typeof saved.updatedAt !== "string") return [];
      return [{ schema: 1, id: saved.id, name: saved.name, presetIds: [...saved.presetIds], createdAt: saved.createdAt, updatedAt: saved.updatedAt }];
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name));
  }
  function resolvePresetGroup(id) {
    const definition = listPresetGroups().find((item) => item.id === id);
    if (!definition) throw new Error("所选预设组不存在");
    const presets = listPresets();
    const groups = definition.presetIds.map((presetId) => {
      const preset = presets.find((item) => item.id === presetId);
      if (!preset) throw new Error(`预设组「${definition.name}」包含已不存在的预设，请先修复此组`);
      return { ...preset.config, title: preset.name, presetId: preset.id };
    });
    return { definition, groups: normalizeGroups(groups) };
  }
  function savePresetGroup(name, presetIds, id) {
    name = name.trim();
    if (!name || name.length > 60) throw new Error("预设组名称应为 1～60 个字符");
    if (!Array.isArray(presetIds) || presetIds.length < 2 || presetIds.length > 100 || !presetIds.every(validId) || new Set(presetIds).size !== presetIds.length) throw new Error("预设组至少包含两个不同的已有预设");
    const presets = listPresets();
    if (presetIds.some((id2) => !presets.some((preset) => preset.id === id2))) throw new Error("只能将已有预设加入预设组，请先保存单个预设");
    const catalog = listPresetGroups(), previous = id ? catalog.find((item) => item.id === id) : void 0;
    if (id && !previous) throw new Error("所选预设组已不存在");
    if (catalog.some((item) => item.name === name && item.id !== id)) throw new Error("已有同名预设组");
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const saved = { schema: 1, id: previous?.id ?? uuid(), name, presetIds: [...presetIds], createdAt: previous?.createdAt ?? now, updatedAt: now };
    set("preset-group:" + saved.id, saved);
    return structuredClone(saved);
  }
  function deletePresetGroup(id) {
    if (!listPresetGroups().some((item) => item.id === id)) throw new Error("所选预设组不存在");
    GM_deleteValue(PREFIX + "preset-group:" + id);
    if (get("preset-group:" + id, void 0) !== void 0) throw new Error("删除预设组未完成");
  }
  async function catalogMutation(run) {
    if (!navigator.locks) throw new Error("当前环境不支持配置互斥，无法安全修改预设");
    return navigator.locks.request("admob-preset-catalog", { mode: "exclusive" }, run);
  }

  // workspace:src/serial-controller.ts
  var planKey = (publisher, id) => "plan:" + publisher + ":" + id;
  var validId2 = (value) => /^[\w-]{20,80}$/.test(value);
  var finished = (task) => ["success", "exists"].includes(task.status);
  var unresolved = (task) => !finished(task) && needsVerification(task);
  var SerialController = class {
    id = uuid();
    panel;
    plan;
    batches = [];
    catalog;
    currentIdentity;
    release;
    lockedPublisher = "";
    busy = false;
    pumping = false;
    readOnly = false;
    disposed = false;
    viewed = [];
    interval;
    adapter;
    constructor(adapter) {
      this.adapter = adapter;
    }
    async init() {
      this.panel = mountWorkspace({
        identify: () => this.action(() => this.identify()),
        start: (config) => this.action(() => this.start(config)),
        pause: async () => this.pause("用户暂停"),
        resume: () => this.action(() => this.resume()),
        stop: async () => this.stop(),
        verify: (historyId) => this.action(() => this.verify(historyId)),
        retry: () => this.action(() => this.retry()),
        recordId: (batchId, taskId, id) => this.action(() => this.recordId(batchId, taskId, id)),
        enrichHistory: (id, filter) => this.action(() => this.enrichHistory(id, filter)),
        saveTemplate: async (name, groups, id) => {
          this.requireEditable();
          const saved = await catalogMutation(() => saveTemplate(name, groups, id));
          this.refreshTemplates();
          return saved;
        },
        deleteTemplate: async (id) => {
          this.requireEditable();
          await catalogMutation(() => deleteTemplate(id));
          this.refreshTemplates();
        },
        savePresetGroup: async (name, ids, id) => {
          this.requireEditable();
          const saved = await catalogMutation(() => savePresetGroup(name, ids, id));
          this.refreshTemplates();
          return saved;
        },
        deletePresetGroup: async (id) => {
          this.requireEditable();
          await catalogMutation(() => deletePresetGroup(id));
          this.refreshTemplates();
        },
        viewHistory: (id) => this.action(() => this.viewHistory(id)),
        restoreHistory: (id) => this.action(() => this.restoreHistory(id)),
        export: async (filter, id, viewFilter) => this.export(filter, id, viewFilter),
        copy: async (id) => this.copy(id),
        diagnostics: async () => this.diagnostics()
      });
      this.refreshTemplates();
      try {
        await this.identify();
        await this.load();
      } catch (error) {
        this.notice(error.message);
      }
      this.interval = setInterval(() => {
        if (this.plan?.phase === "running") void this.pump();
      }, 1200);
      window.addEventListener("beforeunload", this.unload);
    }
    unload = () => {
      if (!this.readOnly && this.plan?.phase === "running") this.pause("页面已离开，恢复后先核验再继续");
    };
    destroy() {
      this.unload();
      this.disposed = true;
      if (this.interval) clearInterval(this.interval);
      window.removeEventListener("beforeunload", this.unload);
      this.release?.();
      this.release = void 0;
      this.panel.destroy();
    }
    notice(message) {
      this.panel.update({ notice: message });
    }
    refreshTemplates() {
      this.panel.update({ templates: listTemplates(), presetGroups: listPresetGroups() });
    }
    requireEditable() {
      if (this.plan && this.plan.phase !== "done" || this.readOnly || this.pumping) throw new Error("请先结束或恢复当前任务");
    }
    publish() {
      if (this.viewed.length) this.viewed = this.viewed.map((batch) => this.batches.find((current) => batchKey(current) === batchKey(batch)) ?? batch);
      this.panel.update({ plan: this.plan, batches: this.batches, readOnly: this.readOnly, ...this.viewed.length ? { viewedBatches: this.viewed } : {} });
    }
    async action(run) {
      if (this.busy) throw new Error("上一操作仍在进行");
      this.busy = true;
      this.panel.update({ busy: true });
      try {
        await run();
      } finally {
        this.busy = false;
        this.panel.update({ busy: false });
      }
    }
    async acquire(publisher) {
      if (this.release && this.lockedPublisher === publisher) return;
      if (this.release) {
        this.release();
        this.release = void 0;
      }
      this.release = await holdLock("admob-batch-controller:" + publisher);
      this.lockedPublisher = publisher;
      this.readOnly = false;
    }
    releaseWhenIdle() {
      if (!this.pumping && (!this.plan || this.plan.phase === "done")) {
        this.release?.();
        this.release = void 0;
      }
    }
    assertActiveAvailable(publisher, acceptedPlanId, acceptedBatchId) {
      const active = get("active:" + publisher, void 0);
      if (active?.planId) {
        const other = get(planKey(publisher, active.planId), void 0);
        if (other && other.phase !== "done" && other.id !== acceptedPlanId) throw new Error("此发布商还有未完成计划，请先恢复或停止原计划");
      } else if (active?.appId && active.id) {
        const old = this.readBatch(publisher, active.appId, active.id);
        if (old.phase !== "done" && old.id !== acceptedBatchId) throw new Error("此发布商还有旧批次待处理，请在任务历史中恢复原批次");
      }
    }
    savePlan() {
      if (this.plan) {
        set(planKey(this.plan.publisherId, this.plan.id), this.plan);
        this.publish();
      }
    }
    saveBatch(batch) {
      set(batchKey(batch), batch);
      const index = this.batches.findIndex((current) => batchKey(current) === batchKey(batch));
      if (index >= 0) this.batches[index] = batch;
      this.viewed = this.viewed.map((current) => batchKey(current) === batchKey(batch) ? batch : current);
      this.publish();
    }
    readBatch(publisher, appId, id) {
      if (!validId2(id)) throw new Error("批次 ID 无效");
      const batch = get("batch:" + publisher + ":" + appId + ":" + id, void 0);
      if (!batch || batch.schema !== 1 || batch.id !== id || batch.identity.publisherId !== publisher || batch.identity.appId !== appId) throw new Error("未找到对应应用的批次记录");
      return batch;
    }
    async identify() {
      if (this.plan?.phase === "running" || this.pumping) throw new Error("当前计划正在执行，请先暂停再识别应用");
      if (/^\/v2\/apps\/list\/?$/.test(location.pathname)) {
        if (!this.adapter.scanApplications) throw new Error("当前页面暂不支持识别应用列表");
        this.notice("正在读取所有应用及分页…");
        this.catalog = await this.adapter.scanApplications();
        this.currentIdentity = void 0;
        this.panel.update({ catalog: this.catalog });
        this.notice(`已识别 ${this.catalog.apps.length} 个应用，请选择目标应用。`);
      } else {
        const identity = await this.adapter.identify();
        this.currentIdentity = identity;
        this.catalog = { publisherId: identity.publisherId, apps: [identity], total: 1, complete: true };
        this.panel.update({ catalog: this.catalog, selectCurrent: true });
        this.notice("已识别当前应用；在所有应用页可以选择多个应用。");
      }
      this.refreshHistory();
    }
    refreshHistory() {
      if (!this.catalog) return;
      const publisher = this.catalog.publisherId, history = [];
      for (const key of GM_listValues()) {
        if (key.startsWith(PREFIX + "plan:" + publisher + ":")) {
          const plan = get(key.slice(PREFIX.length), void 0);
          if (plan?.schema === 2 && validId2(plan.id)) history.push({ id: "plan:" + plan.id, label: `${plan.presetGroupName ?? "单预设计划"} · ${plan.apps.length} 个应用 · ${plan.phase === "done" ? "已结束" : "待处理"} · ${plan.createdAt} · ${plan.id}`, at: plan.createdAt });
        } else if (key.startsWith(PREFIX + "batch:" + publisher + ":")) {
          const batch = get(key.slice(PREFIX.length), void 0);
          if (batch?.schema === 1 && !batch.planId && validId2(batch.id)) history.push({
            id: "batch:" + batch.identity.appId + ":" + batch.id,
            label: `${batch.identity.appName} · 旧批次 ${batch.tasks.filter(finished).length}/${batch.tasks.length} 成功 · ${batch.id}`,
            at: batch.createdAt
          });
        }
      }
      this.panel.update({ history: history.sort((a, b) => b.at.localeCompare(a.at)).map(({ id, label }) => ({ id, label })) });
    }
    async load() {
      if (!this.catalog) return;
      const id = get("latest-plan:" + this.catalog.publisherId, void 0);
      if (!id || !validId2(id)) return;
      const saved = get(planKey(this.catalog.publisherId, id), void 0);
      if (!saved || saved.schema !== 2 || saved.id !== id || saved.publisherId !== this.catalog.publisherId) return;
      validateTargets(saved.apps);
      normalizeGroups(saved.groups);
      if (!Array.isArray(saved.batches) || saved.batches.length !== saved.apps.length || saved.batches.some((ref, index) => ref.appId !== saved.apps[index].appId) || new Set(saved.batches.map((ref) => ref.id)).size !== saved.batches.length) throw new Error("计划的应用顺序或批次归属损坏，已阻止执行");
      const requests = flattenGroups(saved.groups);
      const batches = saved.batches.map((ref, index) => {
        const batch = this.readBatch(saved.publisherId, ref.appId, ref.id);
        if (batch.planId !== saved.id || batch.identity.appName !== saved.apps[index].appName || batch.tasks.length !== requests.length || batch.tasks.some((task, line) => JSON.stringify(taskSettings(batch, task)) !== JSON.stringify(requests[line]))) throw new Error("批次任务与已确认的计划不一致，已阻止执行");
        return batch;
      });
      this.batches = batches;
      this.plan = saved;
      if (saved.phase !== "done") {
        try {
          await this.acquire(saved.publisherId);
        } catch {
          this.readOnly = true;
          this.publish();
          this.notice("此发布商的任务正在其他页面处理；本页只读显示记录。");
          return;
        }
        this.plan.controllerId = this.id;
        this.plan.phase = "paused";
        for (const batch of this.batches) if (batch.phase !== "done") {
          batch.controllerId = this.id;
          batch.phase = "paused";
          this.recoverBatch(batch);
          this.saveBatch(batch);
        }
        const next = this.batches.findIndex((batch) => !batch.tasks.every(finished));
        this.plan.cursor = next < 0 ? this.batches.length : next;
        this.savePlan();
        const apps = validateTargets(this.plan.apps);
        this.catalog = { publisherId: saved.publisherId, apps, total: apps.length, complete: true };
        this.panel.update({ catalog: this.catalog, restoreConfig: { apps, groups: saved.groups, ...saved.presetGroupId ? { presetGroupId: saved.presetGroupId } : {} } });
        this.notice("已恢复原计划并暂停。已有提交或 ID 的任务先核验，点击继续才执行未提交的任务。");
      }
      this.publish();
      this.refreshHistory();
    }
    recoverBatch(batch) {
      for (const task of batch.tasks) {
        if (finished(task)) continue;
        const journal = task.assignmentId ? get("journal:" + task.assignmentId, void 0) : void 0;
        const command = task.workerId ? get("command:" + task.workerId, void 0) : void 0;
        const owned = journal?.assignmentId === task.assignmentId && journal?.taskId === task.id && journal?.batchId === batch.id;
        if (owned && journal?.report && reportBelongs(journal.report, task, task.workerId ?? "")) {
          if (journal.report.actual?.unitId && !task.actual?.unitId) task.actual = { ...journal.report.actual, verified: false };
          if (journal.state === "done" && ["result", "error"].includes(journal.report.type)) this.applyTerminal(batch, task, journal.report);
        }
        if (finished(task)) continue;
        if (task.intentAt || owned && journal?.state === "intent" || command?.grant) {
          if (!task.intentAt) task.intentAt = (/* @__PURE__ */ new Date()).toISOString();
          this.markUncertain(task, task.actual?.unitId ? "created-unverified" : "uncertain", "检测到原提交记录，先按原 ID 核验，禁止重新创建");
        } else if (task.actual?.unitId) this.markUncertain(task, "created-unverified", "已取得原 ID，保存配置待核验");
        else if (task.assignmentId && !["failed", "stopped", "conflict"].includes(task.status)) {
          if (owned && journal?.state === "filling" && !command?.grant && task.workerId?.startsWith("single:")) transition(task, "failed", "原单页已结束，匹配填表记录无提交意图、许可或结果，可手动重试");
          else this.markUncertain(task, "uncertain", "原分配证据尚未完整，保留原记录等待核验");
        }
        if (task.workerId && command) set("command:" + task.workerId, { ...command, seq: command.seq + 1, grant: void 0, blocked: "原计划已恢复，旧分配禁止再次提交" });
      }
    }
    async start(config) {
      this.requireEditable();
      if (!this.catalog) throw new Error("请先识别应用");
      if (config.groups.length > 1 && !config.presetGroupId) throw new Error("多个预设必须先保存为预设组再执行");
      const built = createSerialPlan(config, this.id, location.href);
      if (built.plan.publisherId !== this.catalog.publisherId || config.apps.some((app) => !this.catalog.apps.some((known) => known.appId === app.appId && known.appName === app.appName && known.publisherId === app.publisherId))) throw new Error("预览中的应用不在当前已识别列表，请重新识别");
      await this.acquire(built.plan.publisherId);
      try {
        if (config.presetGroupId) await catalogMutation(() => {
          const source = resolvePresetGroup(config.presetGroupId);
          if (JSON.stringify(source.groups) !== JSON.stringify(normalizeGroups(config.groups))) throw new Error("预设组内容已更新，请重新载入并确认预览");
          built.plan.presetGroupName = source.definition.name;
          for (const batch of built.batches) {
            batch.presetGroupId = source.definition.id;
            batch.presetGroupName = source.definition.name;
          }
        });
        this.assertActiveAvailable(built.plan.publisherId);
        for (const batch of built.batches) set(batchKey(batch), batch);
        this.plan = built.plan;
        this.batches = built.batches;
        this.savePlan();
        set("latest-plan:" + this.plan.publisherId, this.plan.id);
        this.plan.phase = "running";
        this.savePlan();
        this.setActive();
        this.refreshHistory();
        this.notice("计划已开始：按应用顺序逐条创建并核验。");
        void this.pump();
      } finally {
        this.releaseWhenIdle();
      }
    }
    setActive() {
      if (!this.plan) return;
      const batch = this.batches[this.plan.cursor];
      if (batch) {
        set("active:" + this.plan.publisherId, { appId: batch.identity.appId, id: batch.id, planId: this.plan.id });
        set("latest:" + batch.identity.publisherId + ":" + batch.identity.appId, batch.id);
      }
    }
    async ensureApp(batch) {
      if (!this.currentIdentity || !sameIdentity(this.currentIdentity, batch.identity)) {
        if (!this.adapter.openApplication) throw new Error("当前环境不支持切换目标应用");
        this.currentIdentity = await this.adapter.openApplication(batch.identity, this.currentIdentity);
      }
      const actual = await this.adapter.identify();
      if (!sameIdentity(actual, batch.identity) || actual.appName !== batch.identity.appName) throw new Error("当前账号或应用与计划不一致，已暂停");
      this.currentIdentity = actual;
    }
    async pump() {
      if (this.pumping || this.disposed || this.readOnly || !this.plan || this.plan.phase !== "running") return;
      this.pumping = true;
      try {
        while (!this.disposed && this.plan?.phase === "running") {
          const batch = this.batches[this.plan.cursor];
          if (!batch) {
            this.plan.phase = "done";
            this.plan.completedAt = (/* @__PURE__ */ new Date()).toISOString();
            this.plan.reason = "全部应用任务已完成";
            this.savePlan();
            GM_deleteValue(PREFIX + "active:" + this.plan.publisherId);
            this.release?.();
            this.release = void 0;
            this.refreshHistory();
            this.notice("所有应用的任务已完成，请核对并导出结果。");
            break;
          }
          if (batch.tasks.every(finished)) {
            batch.phase = "done";
            batch.completedAt ??= (/* @__PURE__ */ new Date()).toISOString();
            this.saveBatch(batch);
            this.plan.cursor++;
            this.savePlan();
            this.setActive();
            continue;
          }
          if (batch.tasks.some((task2) => !finished(task2) && task2.status !== "pending")) {
            this.pause("存在失败或待核验结果，处理后再继续");
            break;
          }
          const task = batch.tasks.find((task2) => task2.status === "pending" && !task2.assignmentId && !task2.intentAt && !task2.actual?.unitId);
          if (!task) {
            this.pause("存在原任务归属，禁止重复派发");
            break;
          }
          await this.ensureApp(batch);
          if (this.plan.phase !== "running") break;
          batch.controllerId = this.id;
          batch.phase = "running";
          this.saveBatch(batch);
          await this.execute(batch, task);
        }
      } catch (error) {
        this.pause(error.message);
      } finally {
        this.pumping = false;
        if (this.plan?.phase === "done") {
          this.release?.();
          this.release = void 0;
        }
        this.publish();
      }
    }
    permission(batch, task, job, beforeClick) {
      const plan = this.plan && get(planKey(this.plan.publisherId, this.plan.id), void 0);
      const stored = get(batchKey(batch), void 0), command = get("command:" + job.workerId, { seq: 0 });
      const assigned = stored?.tasks.find((row) => row.id === task.id);
      if (!plan || plan.id !== this.plan?.id || plan.controllerId !== this.id || plan.phase !== "running" || this.plan.phase !== "running" || !stored || stored.controllerId !== this.id || stored.phase !== "running" || assigned?.assignmentId !== job.assignmentId || assigned.workerId !== job.workerId || command.job?.assignmentId !== job.assignmentId || command.job.task.id !== task.id || command.blocked) throw new Error("计划已暂停、停止或归属变化，未点击创建");
      if ((beforeClick || task.intentAt) && (!command.grant || command.grant.assignmentId !== job.assignmentId || command.grant.expires <= Date.now())) throw new Error("提交许可缺失或过期，未点击创建");
    }
    async execute(batch, task) {
      const request = taskSettings(batch, task), workerId = "single:" + this.id;
      task.assignmentId = uuid();
      task.workerId = workerId;
      task.attempts++;
      const job = { batch: {
        id: batch.id,
        identity: structuredClone(batch.identity),
        format: request.format,
        mode: request.mode,
        partnerBidding: request.partnerBidding,
        controllerId: this.id,
        phase: "running"
      }, task: structuredClone(task), assignmentId: task.assignmentId, workerId, kind: "create" };
      this.saveBatch(batch);
      set("command:" + workerId, { seq: 1, job });
      await performSerialJob(job, this.adapter, async (data) => {
        const report = { ...data, id: uuid(), at: Date.now(), workerId };
        if (!reportBelongs(report, task, workerId)) throw new Error("本地回执与任务分配不匹配");
        if (report.type === "intent") {
          this.permission(batch, task, job);
          if (task.intentAt || task.actual?.unitId) throw new Error("本任务已有提交记录，禁止重复许可");
          const identity = await this.adapter.identify();
          this.permission(batch, task, job);
          if (!sameIdentity(identity, batch.identity) || identity.appName !== batch.identity.appName) throw new Error("提交前应用身份不一致");
          task.intentAt = (/* @__PURE__ */ new Date()).toISOString();
          transition(task, "submitting", "提交意图已持久化");
          this.saveBatch(batch);
          const command = get("command:" + workerId, { seq: 0 });
          set("command:" + workerId, { ...command, seq: command.seq + 1, ack: report.id, grant: { assignmentId: job.assignmentId, expires: Date.now() + 1e4 } });
        } else if (report.type === "stage") {
          this.mergeActual(task, report.actual);
          const prior = get("journal:" + job.assignmentId, void 0);
          if (prior && prior.state !== "done" && (!prior.report?.actual?.unitId || report.actual?.unitId)) set("journal:" + job.assignmentId, { ...prior, report });
          if (report.stage === "filling") transition(task, "filling", report.reason);
          else if (report.stage === "verifying" || report.stage === "created") transition(task, "verifying", report.stage === "created" ? "已记录本次真实 ID" : report.reason);
          this.saveBatch(batch);
        } else if (report.type === "result" || report.type === "error") {
          set("journal:" + job.assignmentId, { assignmentId: job.assignmentId, taskId: task.id, batchId: batch.id, state: "done", report });
          this.applyTerminal(batch, task, report);
          this.saveBatch(batch);
          const command = get("command:" + workerId, { seq: 0 });
          set("command:" + workerId, { ...command, seq: command.seq + 1, ack: report.id, grant: void 0 });
          if (!finished(task) && this.plan?.phase === "running") this.pause(task.reason || "存在待处理结果");
        }
      }, (beforeClick) => this.permission(batch, task, job, beforeClick));
    }
    mergeActual(task, actual) {
      if (!actual) return;
      if (task.actual?.unitId && actual.unitId && task.actual.unitId !== actual.unitId) throw new Error("回执返回了不同 ID，保留原 ID 等待核验");
      task.actual = { ...task.actual, ...actual, ...task.actual?.unitId ? { unitId: task.actual.unitId } : {} };
    }
    verificationState(task, reason) {
      if (task.status === "pending" || task.status === "filling") transition(task, "uncertain", reason);
      if (task.status !== "verifying") transition(task, "verifying", reason);
    }
    markUncertain(task, status, reason) {
      if (finished(task)) return;
      if (status === "created-unverified" && !["submitting", "verifying", "uncertain", "created-unverified"].includes(task.status)) this.verificationState(task, reason);
      transition(task, status, reason);
    }
    applyTerminal(batch, task, report) {
      if (finished(task)) return;
      this.mergeActual(task, report.actual);
      const request = taskSettings(batch, task), actual = task.actual;
      task.format = request.format;
      task.mode = request.mode;
      task.partnerBidding = request.partnerBidding;
      const verified = report.status === "success" && !!actual?.verified && actual.name === task.name && actual.format === request.format && new RegExp("^ca-app-" + batch.identity.publisherId + "/\\d{10}$").test(actual.unitId ?? "") && sameIdentity(actual, batch.identity) && matchesRequestedConfiguration(actual, task.floor, request.mode, request.partnerBidding);
      if (verified) {
        this.verificationState(task, "读取保存配置");
        transition(task, "success", report.reason || "保存后配置核验一致");
      } else if (actual?.unitId) this.markUncertain(task, "created-unverified", report.reason || "已取得 ID，配置待核验");
      else if (task.intentAt || report.status === "uncertain") this.markUncertain(task, "uncertain", report.reason || "提交结果待核验");
      else if (task.status !== "stopped") transition(task, "failed", report.reason || "尚未提交，任务失败");
    }
    pause(reason) {
      if (!this.plan || this.readOnly || this.plan.phase === "done") return;
      this.plan.phase = "paused";
      this.plan.reason = reason;
      for (const batch of this.batches) if (batch.phase === "running") {
        batch.phase = "paused";
        this.saveBatch(batch);
      }
      this.savePlan();
      this.notice(reason);
    }
    async resume() {
      if (!this.plan || this.plan.phase !== "paused" || this.plan.stoppedAt) throw new Error("当前计划不能继续");
      if (this.pumping) throw new Error("正在收集原任务结果，请稍后继续");
      if (this.batches.some((batch) => batch.tasks.some((task) => unresolved(task) || task.status === "failed" || task.status === "conflict"))) throw new Error("请先核验已有提交，或重试明确失败项");
      await this.acquire(this.plan.publisherId);
      this.plan.controllerId = this.id;
      for (const batch of this.batches) if (batch.phase !== "done") {
        batch.controllerId = this.id;
        this.saveBatch(batch);
      }
      this.plan.phase = "running";
      this.plan.reason = "";
      this.savePlan();
      this.setActive();
      this.notice("计划已继续，只执行尚未提交的任务。");
      void this.pump();
    }
    stop() {
      if (!this.plan || this.readOnly || this.plan.phase === "done") return;
      const now = (/* @__PURE__ */ new Date()).toISOString();
      this.plan.phase = "done";
      this.plan.stoppedAt = now;
      this.plan.completedAt = now;
      this.plan.reason = "用户停止";
      this.savePlan();
      for (const batch of this.batches) {
        batch.stopRequestedAt = now;
        batch.phase = "done";
        batch.completedAt ??= now;
        for (const task of batch.tasks) {
          if (task.status === "pending" && !task.assignmentId && !task.intentAt && !task.actual?.unitId) transition(task, "stopped", "用户停止，尚未执行");
          if (task.workerId && task.assignmentId) {
            const command = get("command:" + task.workerId, void 0);
            if (command?.job?.assignmentId === task.assignmentId) set("command:" + task.workerId, { ...command, seq: command.seq + 1, grant: void 0, blocked: "计划已停止" });
          }
        }
        this.saveBatch(batch);
      }
      GM_deleteValue(PREFIX + "active:" + this.plan.publisherId);
      this.refreshHistory();
      this.notice("已停止。已有 ID 和提交记录保留，未决结果可在历史中核验。");
      if (!this.pumping) {
        this.release?.();
        this.release = void 0;
      }
    }
    async retry() {
      if (!this.plan || this.plan.phase !== "paused" || this.pumping || this.readOnly) throw new Error("请先暂停并收齐结果");
      let count = 0;
      for (const batch of this.batches) {
        for (const task of batch.tasks) if (mayRetry(task)) {
          task.assignmentId = void 0;
          task.workerId = void 0;
          transition(task, "pending", "明确未提交，等待用户继续");
          count++;
        }
        this.saveBatch(batch);
      }
      this.notice(`已准备 ${count} 条明确未提交的重试任务，请点击继续。`);
    }
    historyBatches(id) {
      if (!this.catalog) throw new Error("请先识别当前发布商");
      if (id.includes("|")) {
        const ids = [...new Set(id.split("|"))];
        if (ids.length > 100) throw new Error("一次最多选择 100 个历史条目");
        return [...new Map(ids.flatMap((id2) => this.historyBatches(id2)).map((batch) => [batchKey(batch), batch])).values()];
      }
      if (id.startsWith("plan:")) {
        const plan = get(planKey(this.catalog.publisherId, id.slice(5)), void 0);
        if (!plan || plan.schema !== 2 || plan.publisherId !== this.catalog.publisherId || !validId2(plan.id)) throw new Error("历史计划无效");
        return plan.batches.map((ref) => this.readBatch(plan.publisherId, ref.appId, ref.id));
      }
      const match = id.match(/^batch:(ca-app-pub-\d{16}~\d{10}):([\w-]{20,80})$/);
      if (!match) throw new Error("请选择有效历史任务");
      return [this.readBatch(this.catalog.publisherId, match[1], match[2])];
    }
    async viewHistory(id) {
      this.viewed = id ? this.historyBatches(id) : [];
      this.panel.update({ viewedBatches: this.viewed });
    }
    async restoreHistory(id) {
      if (id.includes("|")) throw new Error("请选择一个计划或批次进行恢复");
      this.requireEditable();
      const batches = this.historyBatches(id);
      if (batches.every((batch) => batch.phase === "done")) throw new Error("所选历史任务已结束，可查看、核验或导出");
      await this.acquire(batches[0].identity.publisherId);
      try {
        this.assertActiveAvailable(batches[0].identity.publisherId, id.startsWith("plan:") ? id.slice(5) : void 0, id.startsWith("batch:") ? batches[0].id : void 0);
        if (id.startsWith("plan:")) {
          const plan = get(planKey(batches[0].identity.publisherId, id.slice(5)), void 0);
          set("latest-plan:" + plan.publisherId, plan.id);
          await this.load();
          return;
        }
        const batch = batches[0], groups = batch.tasks.map((task) => {
          const request = taskSettings(batch, task);
          return { ...request, prefix: "", prefixEnabled: false, rows: [{ name: task.name, floor: task.floor }] };
        });
        const created = createSerialPlan({ apps: [batch.identity], groups }, this.id, location.href);
        this.plan = {
          ...created.plan,
          startedAt: batch.startedAt ?? batch.confirmedAt ?? created.plan.startedAt,
          ...batch.stopRequestedAt ? { stoppedAt: batch.stopRequestedAt } : {},
          batches: [{ appId: batch.identity.appId, id: batch.id }]
        };
        this.batches = [batch];
        batch.controllerId = this.id;
        batch.planId = this.plan.id;
        batch.execution = "single";
        batch.concurrency = 1;
        batch.phase = "paused";
        this.recoverBatch(batch);
        this.saveBatch(batch);
        this.savePlan();
        set("latest-plan:" + this.plan.publisherId, this.plan.id);
        this.setActive();
        this.panel.update({ restoreConfig: { apps: [batch.identity], groups } });
        this.refreshHistory();
        this.notice("已恢复原批次，先核验已有提交后再继续；原 ID 和分配保留。");
      } finally {
        this.releaseWhenIdle();
      }
    }
    async verify(historyId = "") {
      if (this.pumping || this.plan?.phase === "running" || this.readOnly) throw new Error("请先暂停并收齐原执行结果");
      const batches = historyId ? this.historyBatches(historyId) : this.batches;
      if (!batches.length) throw new Error("没有可核验的任务");
      await this.acquire(batches[0].identity.publisherId);
      try {
        if (historyId) this.viewed = batches;
        for (const batch of batches) {
          for (const task of batch.tasks.filter(unresolved)) {
            const id = task.actual?.unitId;
            if (!id) continue;
            const request = taskSettings(batch, task);
            this.verificationState(task, "只读核验已知广告位 ID");
            this.saveBatch(batch);
            try {
              await this.ensureApp(batch);
              if (!this.adapter.verifyById) throw new Error("当前页面无法按 ID 核验");
              const actual = await this.adapter.verifyById(batch.identity, id, task.name, request.format, task.floor, request.mode, request.partnerBidding);
              if (actual.unitId !== id) throw new Error("核验返回不同 ID，保留原 ID");
              this.applyTerminal(batch, task, { id: uuid(), workerId: task.workerId ?? "", at: Date.now(), type: "result", status: actual.verified ? "success" : "created-unverified", actual, reason: "已按原 ID 核验保存配置" });
            } catch (error) {
              this.markUncertain(task, "created-unverified", "只读核验失败：" + error.message);
            }
            this.saveBatch(batch);
          }
        }
        this.publish();
        this.notice("只读核验完成。未取得 ID 的任务继续保留；核验通过后由你点击继续。");
      } finally {
        this.releaseWhenIdle();
      }
    }
    async enrichHistory(historyId = "", filter = {}) {
      if (this.pumping || this.plan?.phase === "running" || this.readOnly) throw new Error("请先暂停创建任务，再补充历史信息");
      const batches = historyId ? this.historyBatches(historyId) : this.batches;
      if (!batches.length) throw new Error("没有可补充的历史任务");
      await this.acquire(batches[0].identity.publisherId);
      let checked = 0, failed = 0;
      const total = batches.reduce((sum, batch) => sum + batch.tasks.filter((task) => task.actual?.unitId && matchesResult(batch, task, filter)).length, 0);
      try {
        if (historyId) this.viewed = batches;
        for (const batch of batches) {
          if (!batch.identity.appName) {
            const known = this.catalog?.apps.find((app) => sameIdentity(app, batch.identity));
            if (known) batch.identity.appName = known.appName;
          }
          for (const task of batch.tasks.filter((task2) => matchesResult(batch, task2, filter))) {
            const id = task.actual?.unitId;
            if (!id) continue;
            const request = taskSettings(batch, task);
            this.notice(`正在只读补充历史信息 ${checked + 1}/${total}：${batch.identity.appName} / ${task.name}`);
            try {
              if (!batch.identity.appName) throw new Error("应用名称缺失，请先在所有应用页重新识别");
              await this.ensureApp(batch);
              if (!this.adapter.verifyById) throw new Error("当前页面不支持按 ID 核验");
              const actual = await this.adapter.verifyById(batch.identity, id, task.name, request.format, task.floor, request.mode, request.partnerBidding);
              if (!actual.verified || actual.unitId !== id || actual.name !== task.name || actual.format !== request.format || !sameIdentity(actual, batch.identity) || !matchesRequestedConfiguration(actual, task.floor, request.mode, request.partnerBidding)) throw new Error("保存后的配置与原请求不一致，保留历史原值");
              if (finished(task)) {
                task.actual = actual;
                task.format = request.format;
                task.mode = request.mode;
                task.partnerBidding = request.partnerBidding;
              } else {
                this.verificationState(task, "只读补充原 ID 信息");
                this.applyTerminal(batch, task, { id: uuid(), workerId: task.workerId ?? "", at: Date.now(), type: "result", status: "success", actual, reason: "已按原 ID 补充并核验保存信息" });
              }
              delete task.historyCheckError;
            } catch (error) {
              failed++;
              task.historyCheckError = error.message;
            }
            task.historyCheckedAt = (/* @__PURE__ */ new Date()).toISOString();
            checked++;
            this.saveBatch(batch);
          }
        }
        this.notice(`历史信息补充结束：已核对 ${checked} 条，${failed} 条未能补充；原 ID 和创建记录保留。`);
      } finally {
        this.releaseWhenIdle();
      }
    }
    async recordId(batchId, taskId, id) {
      if (this.pumping || this.plan?.phase === "running" || this.readOnly) throw new Error("请先暂停再录入 ID");
      const batch = [...this.batches, ...this.viewed].find((batch2) => batch2.id === batchId), task = batch?.tasks.find((task2) => task2.id === taskId);
      if (!batch || !task || !task.intentAt || !unresolved(task) || !new RegExp("^ca-app-" + batch.identity.publisherId + "/\\d{10}$").test(id)) throw new Error("任务或广告位 ID 无效");
      if (task.actual?.unitId && task.actual.unitId !== id) throw new Error("已有不同的原 ID，禁止覆盖");
      await this.acquire(batch.identity.publisherId);
      task.actual = { ...task.actual, unitId: id, publisherId: batch.identity.publisherId, appId: batch.identity.appId, verified: false };
      this.markUncertain(task, "created-unverified", "已记录成功说明中的 ID，等待核验");
      this.saveBatch(batch);
      const history = this.viewed.includes(batch) && !this.batches.includes(batch) ? "batch:" + batch.identity.appId + ":" + batch.id : "";
      await this.verify(history);
    }
    export(filter, historyId = "", viewFilter = {}) {
      const batches = filterResults(historyId ? this.historyBatches(historyId) : this.batches, viewFilter);
      if (!batches.length) throw new Error("没有可导出的结果");
      const csv = batches.map((batch, index) => {
        const part = exportCsv(batch, filter);
        return index ? part.slice(part.indexOf("\r\n") + 2) : part;
      }).join("");
      download("AdMob-" + (historyId ? "history" : this.plan?.id ?? batches[0].id) + "-" + filter + ".csv", csv, "text/csv;charset=utf-8");
    }
    copy(historyId = "") {
      const batches = historyId ? this.historyBatches(historyId) : this.batches;
      GM_setClipboard(copyDetailedResults(batches), "text");
      const count = batches.reduce((sum, batch) => sum + batch.tasks.length, 0);
      this.notice(`已一次性复制 ${batches.length} 个应用批次、${count} 条任务的全部五列信息。未取得 ID 的单元格留空。`);
    }
    diagnostics() {
      download("AdMob-diagnostics-" + Date.now() + ".json", JSON.stringify({ schema: 2, at: (/* @__PURE__ */ new Date()).toISOString(), phase: this.plan?.phase, counts: this.batches.map((batch) => batch.tasks.reduce((counts, task) => {
        counts[task.status] = (counts[task.status] ?? 0) + 1;
        return counts;
      }, {})), page: this.adapter.diagnostics() }, null, 2), "application/json;charset=utf-8");
    }
  };

  // workspace:src/main.ts
  function saveTab(state) {
    try {
      if (typeof GM_saveTab === "function") GM_saveTab(state);
    } catch {
    }
  }
  async function initializeTab(href) {
    const marker = new URL(href).searchParams.get("__admob_batch_worker");
    const state = await tabState();
    if (marker && /^[\w-]{20,80}$/.test(marker)) {
      state.abcWorkerId = marker;
      saveTab(state);
    }
    if (!state.abcTabId) {
      state.abcTabId = uuid();
      saveTab(state);
    }
    return state;
  }
  async function main() {
    if (window.top !== window.self || document.getElementById("abc-panel-host") || document.getElementById("abc-batch-creator") || document.getElementById("abc-worker-status")) return;
    const adapter = new AdMobAdapter();
    if (new URL(location.href).searchParams.has("__admob_batch_worker")) {
      const status = document.createElement("div");
      status.id = "abc-worker-status";
      status.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:2147483647;padding:12px;background:#edf4ff;color:#244f84;font:14px sans-serif";
      status.textContent = "这是旧版执行页。请保留已有成功说明，在主页面历史任务中按原 ID 核验。新版任务统一在当前页串行执行。";
      document.body.append(status);
    } else await new SerialController(adapter).init();
  }
  void main().catch((error) => {
    const box = document.createElement("div");
    box.id = "abc-batch-creator";
    box.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:2147483647;padding:16px;background:#fff1f0;border:1px solid #cc3333;color:#8b1111;max-width:420px;font:14px sans-serif";
    box.textContent = "AdMob Batch Creator 启动受阻：" + error.message;
    document.body.append(box);
  });
})();
