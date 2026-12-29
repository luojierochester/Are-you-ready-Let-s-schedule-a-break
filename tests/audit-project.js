/**
 * 《齐了么》微信小程序 v2.0 全仓静态合规与 Page/Component 深度契约审计脚本
 * 零外部依赖，严格覆盖 7 大类真机暗礁、自定义组件双向契约、v2.0 文案红线与安全门禁
 * 运行方式：node D:\微信小程序\tests\audit-project.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const IGNORE_DIRS = new Set(['node_modules', '.git', 'design', 'tests', 'docs']);
const REQUIRED_COMPONENTS = ['components/place-picker', 'components/profile-sheet'];
const EXPECTED_APPID = 'wxc4041a89d181963a';
const EXPECTED_AMAP_BASE_URL = 'https://restapi.amap.com';

const errors = [];
const warnings = [];
const checks = [];

function recordPass(title, detail) {
  checks.push({ ok: true, title, detail: detail || '' });
}

function recordError(title, detail) {
  errors.push({ title, detail });
  checks.push({ ok: false, title, detail });
}

function recordWarning(title, detail) {
  warnings.push({ title, detail });
}

function rel(filePath) {
  return path.relative(ROOT, filePath).replace(/\\/g, '/');
}

function walkFiles(dir, extFilter, customIgnoreDirs) {
  const out = [];
  const ignore = customIgnoreDirs || IGNORE_DIRS;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.isDirectory()) {
      if (ignore.has(entry.name)) continue;
      out.push(...walkFiles(path.join(dir, entry.name), extFilter, ignore));
    } else if (entry.isFile()) {
      const full = path.join(dir, entry.name);
      if (!extFilter || extFilter.test(entry.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete',
  'new', 'else', 'do', 'yield', 'await'
]);

/**
 * 移除 JS 注释（// 与 /* *\/），严格保留行号、字符串字面量与正则字面量
 */
function stripJsComments(code) {
  let out = '';
  let i = 0;
  const len = code.length;
  let canRegex = true;

  while (i < len) {
    const ch = code[i];
    const next = i + 1 < len ? code[i + 1] : '';

    // 字符串字面量
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = code[i];
        out += c;
        if (c === '\\' && i + 1 < len) {
          out += code[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      canRegex = false;
      continue;
    }

    // 单行注释
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && code[i] !== '\n') i++;
      continue;
    }

    // 多行注释（保留换行符以保持行号精确）
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }

    // 正则字面量
    if (ch === '/' && canRegex) {
      out += ch;
      i++;
      let inClass = false;
      while (i < len && code[i] !== '\n') {
        const c = code[i];
        out += c;
        if (c === '\\' && i + 1 < len) {
          out += code[i + 1];
          i += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          i++;
          while (i < len && /[a-z]/i.test(code[i])) {
            out += code[i];
            i++;
          }
          break;
        }
        i++;
      }
      canRegex = false;
      continue;
    }

    // 标识符或关键词
    if (/[A-Za-z_$]/.test(ch)) {
      let word = ch;
      i++;
      while (i < len && /[\w$]/.test(code[i])) {
        word += code[i];
        i++;
      }
      out += word;
      canRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      continue;
    }

    // 数字
    if (/[0-9]/.test(ch)) {
      out += ch;
      i++;
      while (i < len && /[0-9a-fA-FxXoObB._]/.test(code[i])) {
        out += code[i];
        i++;
      }
      canRegex = false;
      continue;
    }

    // 空白不改变 canRegex
    if (/\s/.test(ch)) {
      out += ch;
      i++;
      continue;
    }

    out += ch;
    if (ch === ')' || ch === ']') {
      canRegex = false;
    } else if (ch === '}' || ch === '(' || ch === '[' || ch === ',' || ch === ';' ||
               ch === ':' || ch === '?' || ch === '=' || ch === '!' || ch === '&' ||
               ch === '|' || ch === '^' || ch === '~' || ch === '+' || ch === '-' ||
               ch === '*' || ch === '%' || ch === '<' || ch === '>' || ch === '/') {
      canRegex = true;
    }
    i++;
  }
  return out;
}

/**
 * 移除 CSS 注释，保留换行符以保持行号 100% 精确
 */
function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

/**
 * 移除 WXML 注释，保留换行符以保持行号 100% 精确
 */
function stripWxmlComments(wxml) {
  return wxml.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
}

function lineNumberAt(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

function kebabToCamel(str) {
  return String(str || '').replace(/-([a-zA-Z0-9])/g, (_, ch) => ch.toUpperCase());
}

/**
 * 解析 usingComponents 中的路径为项目相对无扩展名路径（例如 components/place-picker/place-picker）
 */
function resolveComponentRefPath(ownerJsonRelPath, targetSpec) {
  const clean = String(targetSpec || '').trim().replace(/\\/g, '/');
  if (!clean) return '';
  let abs;
  if (clean.startsWith('/')) {
    abs = path.join(ROOT, clean.slice(1));
  } else {
    abs = path.resolve(path.dirname(path.join(ROOT, ownerJsonRelPath)), clean);
  }
  return rel(abs).replace(/\.(json|js|wxml|wxss)$/i, '');
}

/**
 * 提取 JS 代码中所有字符串字面量（用于检查用户可见文案，排除 require 路径）
 */
function extractStringLiterals(strippedJs) {
  const out = [];
  const len = strippedJs.length;
  let i = 0;
  while (i < len) {
    const ch = strippedJs[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      const startIdx = i;
      i++;
      let val = '';
      while (i < len) {
        const c = strippedJs[i];
        if (c === '\\' && i + 1 < len) {
          val += c + strippedJs[i + 1];
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        val += c;
        i++;
      }
      // 判断紧邻前方是否为 require(
      const before = strippedJs.slice(Math.max(0, startIdx - 24), startIdx);
      const isRequireArg = /\brequire\s*\(\s*$/.test(before);
      out.push({ value: val, index: startIdx, isRequireArg });
    } else {
      i++;
    }
  }
  return out;
}

// =========================================================================
// Rule 1: 全仓 JSON 合法性 + 工程配置 + 组件声明 + 私钥安全核查
// =========================================================================
function auditJsonConfigAndSecurity() {
  const jsonFiles = walkFiles(ROOT, /\.json$/i);
  let jsonOk = true;
  const parsedMap = {};

  for (const jf of jsonFiles) {
    try {
      parsedMap[rel(jf)] = JSON.parse(fs.readFileSync(jf, 'utf8'));
    } catch (err) {
      jsonOk = false;
      recordError('JSON 解析失败', rel(jf) + ': ' + err.message);
    }
  }
  if (jsonOk) {
    recordPass('Rule 1.1 全仓 JSON 合法性', '共 ' + jsonFiles.length + ' 个 .json 文件 100% 合法可解析');
  }

  // 1.2 app.json 配置与页面四件套
  const appJson = parsedMap['app.json'];
  if (!appJson || !Array.isArray(appJson.pages) || appJson.pages.length === 0) {
    recordError('app.json 校验', '缺少合法的 pages 数组');
    return { pages: [], components: [], parsedMap };
  }

  let appJsonCfgOk = true;
  if (appJson.componentFramework !== 'glass-easel') {
    appJsonCfgOk = false;
    recordError('app.json 框架配置', '期望 componentFramework 为 glass-easel，实际为 ' + appJson.componentFramework);
  }
  if (appJson.style !== 'v2') {
    appJsonCfgOk = false;
    recordError('app.json 样式版本', '期望 style 为 v2，实际为 ' + appJson.style);
  }
  if (appJson.lazyCodeLoading !== 'requiredComponents') {
    appJsonCfgOk = false;
    recordError('app.json 按需注入', '期望 lazyCodeLoading 为 requiredComponents，实际为 ' + appJson.lazyCodeLoading);
  }
  if (!appJson.window || appJson.window.navigationStyle !== 'custom') {
    appJsonCfgOk = false;
    recordError('app.json 导航栏配置', '期望 window.navigationStyle 为 custom');
  }
  if (appJsonCfgOk) {
    recordPass('Rule 1.2 app.json 架构配置', 'glass-easel + style:v2 + lazyCodeLoading:requiredComponents + custom nav');
  }

  const requiredExts = ['.js', '.wxml', '.wxss', '.json'];
  let pageFilesOk = true;
  for (const pagePath of appJson.pages) {
    for (const ext of requiredExts) {
      const target = path.join(ROOT, pagePath + ext);
      if (!fs.existsSync(target)) {
        pageFilesOk = false;
        recordError('页面文件缺失', pagePath + ext + ' 不存在');
      }
    }
  }

  // 检查 pages/ 目录下是否存在未注册孤儿页面
  const registeredDirs = new Set(appJson.pages.map((p) => path.dirname(p).replace(/\\/g, '/')));
  const pagesRoot = path.join(ROOT, 'pages');
  if (fs.existsSync(pagesRoot)) {
    const subDirs = fs.readdirSync(pagesRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const d of subDirs) {
      const candidate = 'pages/' + d.name;
      if (!registeredDirs.has(candidate)) {
        pageFilesOk = false;
        recordError('孤儿页面目录', candidate + ' 未在 app.json 中注册');
      }
    }
  }
  if (pageFilesOk) {
    recordPass('Rule 1.3 页面路径与 app.json 一致性', appJson.pages.length + ' 个页面四件套齐全，0 孤儿页面');
  }

  // 1.4 自定义组件扫描 + usingComponents 真实性与 component:true 核验 (EDGE-04)
  const components = [];
  const componentsRoot = path.join(ROOT, 'components');
  let compStructOk = true;

  if (fs.existsSync(componentsRoot)) {
    const compDirs = fs.readdirSync(componentsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const d of compDirs) {
      const compBase = 'components/' + d.name + '/' + d.name;
      components.push(compBase);
      for (const ext of requiredExts) {
        const target = path.join(ROOT, compBase + ext);
        if (!fs.existsSync(target)) {
          compStructOk = false;
          recordError('自定义组件文件缺失', compBase + ext + ' 不存在');
        }
      }
      const cJson = parsedMap[compBase + '.json'];
      if (!cJson || cJson.component !== true) {
        compStructOk = false;
        recordError('自定义组件声明缺失', compBase + '.json 必须声明 "component": true');
      }
    }
  }

  for (const reqDir of REQUIRED_COMPONENTS) {
    const name = path.basename(reqDir);
    const expectedBase = reqDir + '/' + name;
    if (components.indexOf(expectedBase) === -1) {
      compStructOk = false;
      recordError('核心自定义组件缺失', '缺少必备自定义组件 ' + expectedBase);
    }
  }

  // 校验全部页面与组件的 usingComponents 目标存在且声明 component: true
  const usingOwners = appJson.pages.concat(components);
  let totalUsingRefs = 0;
  for (const ownerBase of usingOwners) {
    const ownerJsonRel = ownerBase + '.json';
    const ownerJson = parsedMap[ownerJsonRel];
    const usingMap = ownerJson && ownerJson.usingComponents && typeof ownerJson.usingComponents === 'object'
      ? ownerJson.usingComponents
      : {};
    for (const tagName of Object.keys(usingMap)) {
      totalUsingRefs++;
      const refPath = resolveComponentRefPath(ownerJsonRel, usingMap[tagName]);
      for (const ext of requiredExts) {
        if (!fs.existsSync(path.join(ROOT, refPath + ext))) {
          compStructOk = false;
          recordError(
            'usingComponents 目标文件缺失',
            ownerJsonRel + ' 声明 "' + tagName + '": "' + usingMap[tagName] + '"，缺失 ' + refPath + ext
          );
        }
      }
      const targetJson = parsedMap[refPath + '.json'];
      if (!targetJson || targetJson.component !== true) {
        compStructOk = false;
        recordError(
          'usingComponents 目标非组件',
          ownerJsonRel + ' 引用的 ' + refPath + '.json 未声明 "component": true'
        );
      }
    }
  }
  if (compStructOk) {
    recordPass(
      'Rule 1.4 自定义组件完整性与 usingComponents 校验',
      components.length + ' 个组件四件套及 component:true 齐全，' + totalUsingRefs + ' 处 usingComponents 引用全部有效'
    );
  }

  // 1.5 project.config.json 校验
  const proj = parsedMap['project.config.json'];
  if (!proj) {
    recordError('project.config.json', '文件缺失');
  } else {
    let projOk = true;
    if (proj.appid !== EXPECTED_APPID) {
      projOk = false;
      recordError('project.config.json AppID 不匹配', '期望 ' + EXPECTED_APPID + '，实际为 ' + proj.appid);
    }
    const ignores = (proj.packOptions && Array.isArray(proj.packOptions.ignore)) ? proj.packOptions.ignore : [];
    const ignoreVals = new Set(ignores.map((x) => x && x.value));
    for (const mustIgnore of ['design', 'tests', 'docs']) {
      if (!ignoreVals.has(mustIgnore)) {
        projOk = false;
        recordError('project.config.json 打包配置', 'packOptions.ignore 必须排除 ' + mustIgnore + ' 目录');
      }
    }
    const libVer = String(proj.libVersion || '');
    const verParts = libVer.split('.').map((n) => parseInt(n, 10));
    if (verParts.length < 2 || verParts[0] < 3 || (verParts[0] === 3 && verParts[1] < 7)) {
      projOk = false;
      recordError('project.config.json 基础库版本', 'libVersion 应 >= 3.7.0 以对齐 glass-easel，当前为 ' + libVer);
    }
    if (projOk) {
      recordPass('Rule 1.5 project.config.json 校验', 'appid=' + proj.appid + '，libVersion=' + libVer + '，已忽略 design/docs/tests');
    }
  }

  // 1.6 config/env.js 校验
  try {
    const envCfg = require(path.join(ROOT, 'config/env.js'));
    let envOk = true;
    if (!envCfg.CLOUD_ENV_ID || typeof envCfg.CLOUD_ENV_ID !== 'string' || !envCfg.CLOUD_ENV_ID.trim()) {
      envOk = false;
      recordError('config/env.js 校验', 'CLOUD_ENV_ID 不能为空');
    }
    if (!envCfg.AMAP_KEY || typeof envCfg.AMAP_KEY !== 'string' || envCfg.AMAP_KEY.trim().length < 16) {
      envOk = false;
      recordError('config/env.js 校验', 'AMAP_KEY 缺失或格式异常');
    }
    if (envCfg.AMAP_BASE_URL !== EXPECTED_AMAP_BASE_URL) {
      envOk = false;
      recordError('config/env.js 校验', 'AMAP_BASE_URL 期望为 ' + EXPECTED_AMAP_BASE_URL + '，实际为 ' + envCfg.AMAP_BASE_URL);
    }
    if (envOk) {
      recordPass('Rule 1.6 config/env.js 云环境与高德配置', 'CLOUD_ENV_ID + AMAP_KEY + AMAP_BASE_URL 全部就绪');
    }
  } catch (err) {
    recordError('config/env.js 加载失败', err.message);
  }

  // 1.7 .gitignore 规则与私钥零泄露安全核查
  let secOk = true;
  const gitignorePath = path.join(ROOT, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    secOk = false;
    recordError('.gitignore 缺失', '项目根目录缺少 .gitignore');
  } else {
    const giLines = fs.readFileSync(gitignorePath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    const giSet = new Set(giLines);
    for (const rule of ['*.key', 'private.*.key', 'project.private.config.json']) {
      if (!giSet.has(rule)) {
        secOk = false;
        recordError('.gitignore 安全规则缺失', '.gitignore 必须屏蔽 ' + rule);
      }
    }
  }

  // 遍历整个仓库工作区（仅排除 .git 和 node_modules），严禁存在任何 .key 私钥文件
  const allWorkspaceFiles = walkFiles(ROOT, null, new Set(['.git', 'node_modules']));
  for (const f of allWorkspaceFiles) {
    const rPath = rel(f);
    if (/\.key$/i.test(rPath) || /(^|\/)private\.[^/]+\.key$/i.test(rPath)) {
      secOk = false;
      recordError('私钥文件泄露高危告警', '检测到严禁保留在仓库内的私钥文件: ' + rPath);
    }
    // 检查代码与配置文件中是否误硬编码私钥块
    if (/\.(js|json|wxml|wxss|md|txt)$/i.test(rPath) && rPath !== 'tests/audit-project.js') {
      const content = fs.readFileSync(f, 'utf8');
      if (/-----BEGIN\s+(?:RSA\s+)?PRIVATE\s+KEY-----/.test(content)) {
        secOk = false;
        recordError('私钥内容硬编码泄露', rPath + ' 中检测到 PRIVATE KEY 内容');
      }
    }
  }
  if (secOk) {
    recordPass('Rule 1.7 .gitignore 与私钥零泄露核查', '屏蔽 *.key / private.*.key / project.private.config.json，全目录 0 个 .key 文件');
  }

  return { pages: appJson.pages, components, parsedMap };
}

// =========================================================================
// Rule 2: 全仓 JS 语法、require 路径与循环依赖检查
// =========================================================================
function auditJsSyntaxAndDeps() {
  const jsFiles = walkFiles(ROOT, /\.js$/i);
  const graph = new Map();
  let syntaxOk = true;
  let reqOk = true;

  for (const jf of jsFiles) {
    const src = fs.readFileSync(jf, 'utf8');
    const relPath = rel(jf);
    try {
      new vm.Script(src, { filename: relPath });
    } catch (err) {
      syntaxOk = false;
      recordError('JS 语法错误', relPath + ': ' + err.message);
    }

    const stripped = stripJsComments(src);
    const deps = [];
    const reqRe = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m;
    while ((m = reqRe.exec(stripped)) !== null) {
      const targetSpec = m[1];
      let resolved = path.resolve(path.dirname(jf), targetSpec);
      if (!fs.existsSync(resolved) && fs.existsSync(resolved + '.js')) {
        resolved = resolved + '.js';
      } else if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() && fs.existsSync(path.join(resolved, 'index.js'))) {
        resolved = path.join(resolved, 'index.js');
      }
      if (!fs.existsSync(resolved)) {
        reqOk = false;
        recordError('require 目标不存在', relPath + ' 引用了不存在的模块: ' + targetSpec);
      } else {
        deps.push(rel(resolved));
      }
    }
    graph.set(relPath, deps);
  }

  if (syntaxOk) {
    recordPass('Rule 2.1 全仓 JS 语法编译校验', '共 ' + jsFiles.length + ' 个 .js 文件（含组件）0 语法错误');
  }
  if (reqOk) {
    recordPass('Rule 2.2 require 路径完整性', '全部本地模块引用路径 100% 存在');
  }

  // DFS 检测循环依赖
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map();
  const stack = [];
  let hasCycle = false;

  function dfs(node) {
    color.set(node, GRAY);
    stack.push(node);
    const neighbors = graph.get(node) || [];
    for (const next of neighbors) {
      const c = color.get(next) || WHITE;
      if (c === GRAY) {
        hasCycle = true;
        const cycleStart = stack.indexOf(next);
        recordError('循环依赖', stack.slice(cycleStart).concat([next]).join(' -> '));
      } else if (c === WHITE) {
        dfs(next);
      }
    }
    stack.pop();
    color.set(node, BLACK);
  }

  for (const node of graph.keys()) {
    if ((color.get(node) || WHITE) === WHITE) {
      dfs(node);
    }
  }
  if (!hasCycle) {
    recordPass('Rule 2.3 循环依赖检查', '全仓依赖图无环 (DAG)');
  }

  return jsFiles;
}

// =========================================================================
// Rule 3: 零废弃 API & 零 iOS 日期字符串坑 & 零 ctx.roundRect & 零 btoa/atob/Buffer
// =========================================================================
function auditForbiddenApis(jsFiles) {
  const forbiddenPatterns = [
    { name: 'wx.getSystemInfoSync', re: /\bgetSystemInfoSync\b/ },
    { name: 'wx.getSystemInfo', re: /\bgetSystemInfo\b/ },
    { name: 'wx.getUserProfile', re: /\bgetUserProfile\b/ },
    { name: 'wx.getUserInfo', re: /\bgetUserInfo\b/ },
    { name: 'wx.createCanvasContext', re: /\bcreateCanvasContext\b/ },
    { name: 'wx.saveImageToPhotosAlbum', re: /\bsaveImageToPhotosAlbum\b/ },
    { name: 'wx.shareFileMessage', re: /\bshareFileMessage\b/ },
    { name: 'ctx.roundRect (不兼容老机型)', re: /\.roundRect\s*\(/ },
    { name: 'new Date("...") iOS 日期陷阱', re: /new\s+Date\s*\(\s*['"`]/ },
    { name: 'btoa (小程序不可用)', re: /\bbtoa\b/ },
    { name: 'atob (小程序不可用)', re: /\batob\b/ },
    { name: 'Buffer (小程序不可用)', re: /\bBuffer\b/ }
  ];

  let allClean = true;
  for (const jf of jsFiles) {
    const raw = fs.readFileSync(jf, 'utf8');
    const code = stripJsComments(raw);
    for (const rule of forbiddenPatterns) {
      const m = rule.re.exec(code);
      if (m) {
        allClean = false;
        recordError('禁用 API / 陷阱命中', rel(jf) + ':' + lineNumberAt(code, m.index) + ' 命中 ' + rule.name);
      }
    }
  }

  if (allClean) {
    recordPass('Rule 3 废弃 API / iOS 日期坑 / ctx.roundRect / btoa·atob·Buffer 扫描', '全仓 ' + jsFiles.length + ' 个 JS 文件 0 命中');
  }
}

// =========================================================================
// Rule 4: WXSS 合规与 Apple HIG 视觉底线（含 app.wxss / pages/* / components/*）
// =========================================================================
function isColoredGlowShadow(shadowVal) {
  // 禁止主按钮彩色发光阴影：检查带非零模糊半径且带彩色（非纯黑/纯白/中性灰）的阴影
  const parts = shadowVal.split(/,(?![^(]*\))/);
  for (const part of parts) {
    const seg = part.trim();
    if (!seg || seg === 'none') continue;
    // 明确拦截蓝色发光
    if (/rgba?\(\s*0\s*,\s*122\s*,\s*255/i.test(seg) || /#007aff/i.test(seg)) {
      return true;
    }
    // 检查其它带模糊半径的彩色 rgba(r,g,b,a)（r/g/b 不全相等）
    const rgbaM = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(seg);
    if (rgbaM) {
      const r = Number(rgbaM[1]);
      const g = Number(rgbaM[2]);
      const b = Number(rgbaM[3]);
      const isNeutral = (r === g && g === b);
      // 提取数值 token 判断是否有模糊半径（第 3 个长度值 > 0）
      const nums = seg.replace(/rgba?\([^)]*\)/gi, '').match(/-?\d+(?:\.\d+)?(?:rpx|px)?/gi) || [];
      const blur = nums.length >= 3 ? parseFloat(nums[2]) : 0;
      if (!isNeutral && blur > 0) {
        return true;
      }
    }
  }
  return false;
}

function auditWxss(pages, components) {
  const wxssFiles = walkFiles(ROOT, /\.wxss$/i);
  const wxssTextMap = {};
  let starOk = true;
  let glowOk = true;
  let fontOk = true;

  for (const wf of wxssFiles) {
    const raw = fs.readFileSync(wf, 'utf8');
    const css = stripCssComments(raw);
    const rPath = rel(wf);
    wxssTextMap[rPath] = css;

    // 4.1 零 * 通配符选择器
    const selectorRe = /(^|}|;)\s*([^{};]+)\{/g;
    let sm;
    while ((sm = selectorRe.exec(css)) !== null) {
      const selector = sm[2].trim();
      if (/(^|[\s,>+~])\*($|[\s,>+~.:[#])/.test(selector)) {
        starOk = false;
        recordError('glass-easel 禁止 * 选择器', rPath + ':' + lineNumberAt(css, sm.index) + ' 命中选择器: ' + selector);
      }
    }

    // 4.2 零主按钮彩色发光阴影
    const shadowRe = /box-shadow\s*:([^;]+);/gi;
    let shm;
    while ((shm = shadowRe.exec(css)) !== null) {
      const val = shm[1];
      if (isColoredGlowShadow(val)) {
        glowOk = false;
        recordError('彩色发光阴影违规', rPath + ':' + lineNumberAt(css, shm.index) + ' 命中: box-shadow:' + val.trim());
      }
    }

    // 4.3 font-size 严禁 < 24rpx（以及 < 12px）
    const fontRpxRe = /font-size\s*:\s*(\d+(?:\.\d+)?)rpx/gi;
    let fm;
    while ((fm = fontRpxRe.exec(css)) !== null) {
      const size = parseFloat(fm[1]);
      if (size < 24) {
        fontOk = false;
        recordError('小字号违规 (<24rpx)', rPath + ':' + lineNumberAt(css, fm.index) + ' font-size: ' + size + 'rpx');
      }
    }
    const fontPxRe = /font-size\s*:\s*(\d+(?:\.\d+)?)px/gi;
    let fpm;
    while ((fpm = fontPxRe.exec(css)) !== null) {
      const size = parseFloat(fpm[1]);
      if (size < 12) {
        fontOk = false;
        recordError('小字号违规 (<12px)', rPath + ':' + lineNumberAt(css, fpm.index) + ' font-size: ' + size + 'px');
      }
    }
    const textVarRe = /--text-[\w-]+\s*:\s*(\d+(?:\.\d+)?)rpx/gi;
    let tvm;
    while ((tvm = textVarRe.exec(css)) !== null) {
      const size = parseFloat(tvm[1]);
      if (size < 24) {
        fontOk = false;
        recordError('字号设计令牌违规 (<24rpx)', rPath + ':' + lineNumberAt(css, tvm.index) + ' ' + tvm[0]);
      }
    }
  }

  // 4.4 核验所有非 mini <button> 均有 button:not([size='mini']) 宽度/样式覆写
  const appWxss = wxssTextMap['app.wxss'] || '';
  const allTargets = pages.concat(components);
  let btnOverrideOk = true;
  let totalButtonsChecked = 0;

  for (const base of allTargets) {
    const wxmlPath = path.join(ROOT, base + '.wxml');
    if (!fs.existsSync(wxmlPath)) continue;
    const wxml = stripWxmlComments(fs.readFileSync(wxmlPath, 'utf8'));
    const localWxss = wxssTextMap[base + '.wxss'] || '';
    const combinedWxss = appWxss + '\n' + localWxss;

    const btnRe = /<button\b([^>]*)>/gi;
    let bm;
    while ((bm = btnRe.exec(wxml)) !== null) {
      const attrs = bm[1];
      if (/\bsize\s*=\s*["']mini["']/i.test(attrs)) continue;
      totalButtonsChecked++;

      const classM = /\bclass\s*=\s*"([^"]+)"/.exec(attrs) || /\bclass\s*=\s*'([^']+)'/.exec(attrs);
      const rawClass = classM ? classM[1] : '';
      // 提取静态 class 名（剥离 {{...}} 表达式）
      const staticClasses = rawClass
        .replace(/\{\{[\s\S]*?\}\}/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);

      const hasOverride = staticClasses.some((cls) => {
        const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pat = new RegExp('button\\.' + escaped + ':not\\(\\s*\\[size=[\'"]mini[\'"]\\]\\s*\\)');
        return pat.test(combinedWxss);
      });

      if (!hasOverride) {
        btnOverrideOk = false;
        recordError(
          'button:not([size="mini"]) 宽度覆写缺失',
          base + '.wxml:' + lineNumberAt(wxml, bm.index) +
          ' <button class="' + rawClass + '"> 未在 WXSS 中声明 button.<cls>:not([size=\'mini\']) 覆写'
        );
      }
    }
  }

  if (starOk) recordPass('Rule 4.1 WXSS 零 * 通配符选择器', '全部 ' + wxssFiles.length + ' 个 .wxss（含组件）合规');
  if (glowOk) recordPass('Rule 4.2 WXSS 零彩色发光阴影', '全部按钮与卡片遵循纯平 Apple HIG');
  if (fontOk) recordPass('Rule 4.3 WXSS 字号下限检查 (>=24rpx)', '全仓无任何 <24rpx 小字号');
  if (btnOverrideOk) {
    recordPass(
      'Rule 4.4 button:not([size="mini"]) 宽度覆写核验',
      '全仓 ' + totalButtonsChecked + ' 处非 mini <button> 100% 具备 style:v2 宽度覆写'
    );
  }
}

// =========================================================================
// Rule 5: Page + Component WXML ↔ JS 全向绑定与 Prop/Event 契约核验 (EDGE-04)
// =========================================================================
function createEvalSandbox(jsFilePath, captureFns) {
  return Object.assign({
    getApp() {
      return {
        getNavMetrics: () => ({ navTotalHeight: 88, capsuleTop: 50, capsuleHeight: 32, safeBottom: 34 }),
        getModeInfo: () => ({ isCloud: false, isLocal: true, label: '离线本地', watchMode: 'local' }),
        getRepo: () => ({}),
        triggerLightHaptic: () => {}
      };
    },
    wx: {},
    getCurrentPages: () => [{}],
    require(spec) {
      let resolved = path.resolve(path.dirname(jsFilePath), spec);
      if (!fs.existsSync(resolved) && fs.existsSync(resolved + '.js')) resolved += '.js';
      return require(resolved);
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Set,
    Map,
    Promise,
    RegExp,
    Error,
    encodeURIComponent,
    decodeURIComponent
  }, captureFns);
}

function extractPageConfigObject(jsFilePath) {
  const code = fs.readFileSync(jsFilePath, 'utf8');
  let capturedConfig = null;
  const sandbox = createEvalSandbox(jsFilePath, {
    Page(cfg) {
      capturedConfig = cfg;
    }
  });
  vm.runInNewContext(code, sandbox, { filename: rel(jsFilePath) });
  return capturedConfig;
}

function extractComponentConfigObject(jsFilePath) {
  const code = fs.readFileSync(jsFilePath, 'utf8');
  let capturedConfig = null;
  const sandbox = createEvalSandbox(jsFilePath, {
    Component(cfg) {
      capturedConfig = cfg;
    }
  });
  vm.runInNewContext(code, sandbox, { filename: rel(jsFilePath) });
  return capturedConfig;
}

function extractTopLevelIdentifiers(expr) {
  const noStrings = expr
    .replace(/'(?:\\.|[^'\\])*'/g, '""')
    .replace(/"(?:\\.|[^"\\])*"/g, '""');

  const ids = new Set();
  const re = /(?:^|[^.\w$])([A-Za-z_$][\w$]*)/g;
  const keywords = new Set([
    'true', 'false', 'null', 'undefined', 'NaN', 'Infinity',
    'typeof', 'instanceof', 'in', 'new', 'void', 'Math', 'Number', 'String', 'Array'
  ]);
  let m;
  while ((m = re.exec(noStrings)) !== null) {
    const name = m[1];
    if (!keywords.has(name)) {
      ids.add(name);
    }
  }
  return Array.from(ids);
}

/**
 * 平衡花括号解析 this.setData({ ... }) 中的全部顶层静态键名
 */
function extractSetDataTopLevelKeys(jsStripped) {
  const keys = [];
  const callRe = /this\.setData\s*\(\s*\{/g;
  let m;
  while ((m = callRe.exec(jsStripped)) !== null) {
    let i = m.index + m[0].length;
    let depth = 1;
    let expectKey = true;
    const len = jsStripped.length;

    while (i < len && depth > 0) {
      const ch = jsStripped[i];

      // 跳过字符串
      if (ch === '\'' || ch === '"' || ch === '`') {
        const q = ch;
        const strStart = i;
        i++;
        while (i < len) {
          if (jsStripped[i] === '\\') { i += 2; continue; }
          if (jsStripped[i] === q) { i++; break; }
          i++;
        }
        if (depth === 1 && expectKey) {
          const strKey = jsStripped.slice(strStart + 1, i - 1);
          // 跳过路径键如 'matrixRows[0].state'
          if (/^[A-Za-z_$][\w$]*$/.test(strKey)) {
            keys.push({ key: strKey, index: strStart });
          }
          expectKey = false;
        }
        continue;
      }

      if (ch === '{' || ch === '[' || ch === '(') {
        if (depth === 1 && ch === '[' && expectKey) {
          // 动态计算键 [expr]: val
          expectKey = false;
        }
        depth++;
        i++;
        continue;
      }
      if (ch === '}' || ch === ']' || ch === ')') {
        depth--;
        i++;
        continue;
      }

      if (depth === 1) {
        if (ch === ',') {
          expectKey = true;
          i++;
          continue;
        }
        if (expectKey && /[A-Za-z_$]/.test(ch)) {
          const start = i;
          while (i < len && /[\w$]/.test(jsStripped[i])) i++;
          const ident = jsStripped.slice(start, i);
          // 向前跳过空白查看是否为 key: 或 ES6 shorthand (key, / key})
          let j = i;
          while (j < len && /\s/.test(jsStripped[j])) j++;
          if (jsStripped[j] === ':' || jsStripped[j] === ',' || jsStripped[j] === '}') {
            keys.push({ key: ident, index: start });
          }
          expectKey = false;
          continue;
        }
      }
      i++;
    }
  }
  return keys;
}

/**
 * 解析 WXML 中所有自定义组件开始标签及其传入的属性与绑定事件（引号安全）
 */
function parseComponentTagUsages(wxml, tagNameSet) {
  const usages = [];
  const len = wxml.length;
  let i = 0;

  while (i < len) {
    const lt = wxml.indexOf('<', i);
    if (lt === -1) break;
    const afterLt = wxml.slice(lt + 1);
    const nameM = /^([a-zA-Z][\w-]*)(?=[\s/>])/.exec(afterLt);
    if (!nameM || !tagNameSet.has(nameM[1])) {
      i = lt + 1;
      continue;
    }

    const tagName = nameM[1];
    let pos = lt + 1 + tagName.length;
    const attrs = [];

    while (pos < len) {
      while (pos < len && /\s/.test(wxml[pos])) pos++;
      if (pos >= len) break;
      if (wxml[pos] === '>') {
        pos++;
        break;
      }
      if (wxml[pos] === '/' && wxml[pos + 1] === '>') {
        pos += 2;
        break;
      }

      const attrStart = pos;
      while (pos < len && !/[\s=/>]/.test(wxml[pos])) pos++;
      const attrName = wxml.slice(attrStart, pos);
      if (!attrName) {
        pos++;
        continue;
      }

      while (pos < len && /\s/.test(wxml[pos])) pos++;
      let attrVal = '';
      if (wxml[pos] === '=') {
        pos++;
        while (pos < len && /\s/.test(wxml[pos])) pos++;
        if (wxml[pos] === '"' || wxml[pos] === '\'') {
          const q = wxml[pos++];
          const valStart = pos;
          while (pos < len && wxml[pos] !== q) pos++;
          attrVal = wxml.slice(valStart, pos);
          if (wxml[pos] === q) pos++;
        } else {
          const valStart = pos;
          while (pos < len && !/[\s/>]/.test(wxml[pos])) pos++;
          attrVal = wxml.slice(valStart, pos);
        }
      }
      attrs.push({ name: attrName, value: attrVal, index: attrStart });
    }

    usages.push({ tagName, index: lt, attrs });
    i = pos;
  }

  return usages;
}

const WXML_SYSTEM_ATTRS = new Set([
  'id', 'class', 'style', 'slot', 'hidden', 'hover-class', 'hover-stop-propagation',
  'hover-start-time', 'hover-stay-time'
]);

const NATIVE_BUBBLE_EVENTS = new Set([
  'tap', 'longpress', 'longtap', 'touchstart', 'touchmove', 'touchend', 'touchcancel',
  'transitionend', 'animationstart', 'animationiteration', 'animationend'
]);

const UNIVERSAL_EVENT_ATTR_RE = /\b((?:capture-)?(?:mut-)?(?:bind|catch)(?::[A-Za-z_][\w-]*|[A-Za-z_][\w-]*))\s*=\s*"([^"]+)"/gi;
const MUSTACHE_RE = /\{\{([\s\S]*?)\}\}/g;
const FOR_ITEM_RE = /\bwx:for-item\s*=\s*"([^"]+)"/g;
const FOR_INDEX_RE = /\bwx:for-index\s*=\s*"([^"]+)"/g;

function extractEventNameFromAttr(attrName) {
  const m = /^(?:capture-)?(?:mut-)?(?:bind|catch):?([A-Za-z_][\w-]*)$/i.exec(attrName);
  return m ? m[1] : '';
}

function auditPagesAndComponents(pages, components, parsedMap) {
  let pageEventsOk = true;
  let pageDataOk = true;
  let compEventsOk = true;
  let compDataOk = true;
  let contractOk = true;

  let totalPageEvents = 0;
  let totalPageDataRefs = 0;
  let totalCompEvents = 0;
  let totalCompDataRefs = 0;
  let totalPropChecks = 0;
  let totalCustomEventChecks = 0;

  // 1. 加载全部自定义组件元数据（properties, data, methods, triggerEvents）
  const compMetaMap = {};
  for (const compBase of components) {
    const jsPath = path.join(ROOT, compBase + '.js');
    const wxmlPath = path.join(ROOT, compBase + '.wxml');
    const wxmlRaw = stripWxmlComments(fs.readFileSync(wxmlPath, 'utf8'));
    const jsStripped = stripJsComments(fs.readFileSync(jsPath, 'utf8'));

    let compCfg;
    try {
      compCfg = extractComponentConfigObject(jsPath);
    } catch (err) {
      compEventsOk = false;
      compDataOk = false;
      recordError('Component 配置加载失败', compBase + '.js: ' + err.message);
      continue;
    }

    if (!compCfg || typeof compCfg !== 'object') {
      compEventsOk = false;
      compDataOk = false;
      recordError('Component() 缺失', compBase + '.js 未调用 Component({...})');
      continue;
    }

    const methodsObj = (compCfg.methods && typeof compCfg.methods === 'object') ? compCfg.methods : {};
    const propKeys = new Set(Object.keys(compCfg.properties || {}));
    const dataKeys = new Set(Object.keys(compCfg.data || {}));
    const allAccessibleKeys = new Set([...propKeys, ...dataKeys]);

    // 提取组件内部 triggerEvent('xxx') 列表
    const triggeredEvents = new Set();
    const trigRe = /\.triggerEvent\s*\(\s*['"]([^'"]+)['"]/g;
    let tm;
    while ((tm = trigRe.exec(jsStripped)) !== null) {
      triggeredEvents.add(tm[1]);
    }

    compMetaMap[compBase] = {
      propKeys,
      dataKeys,
      methodsObj,
      triggeredEvents
    };

    // 校验组件内部 WXML 全部 bind*/catch* 均在 methods 中存在
    let em;
    UNIVERSAL_EVENT_ATTR_RE.lastIndex = 0;
    while ((em = UNIVERSAL_EVENT_ATTR_RE.exec(wxmlRaw)) !== null) {
      const handlerName = em[2].trim();
      if (!handlerName || handlerName.indexOf('{{') !== -1) continue;
      totalCompEvents++;
      if (typeof methodsObj[handlerName] !== 'function') {
        compEventsOk = false;
        recordError(
          'Component WXML 事件未定义',
          compBase + '.wxml:' + lineNumberAt(wxmlRaw, em.index) +
          ' 绑定了 ' + em[1] + '="' + handlerName + '"，但 methods 中未定义该方法'
        );
      }
    }

    // 校验组件 WXML 全部顶层 {{var}} 在 properties 或 data 中存在
    const localVars = new Set(['item', 'index']);
    let fm;
    FOR_ITEM_RE.lastIndex = 0;
    while ((fm = FOR_ITEM_RE.exec(wxmlRaw)) !== null) localVars.add(fm[1].trim());
    FOR_INDEX_RE.lastIndex = 0;
    while ((fm = FOR_INDEX_RE.exec(wxmlRaw)) !== null) localVars.add(fm[1].trim());

    let mm;
    MUSTACHE_RE.lastIndex = 0;
    while ((mm = MUSTACHE_RE.exec(wxmlRaw)) !== null) {
      const expr = mm[1].trim();
      if (!expr) continue;
      const rootIds = extractTopLevelIdentifiers(expr);
      for (const id of rootIds) {
        if (localVars.has(id)) continue;
        totalCompDataRefs++;
        if (!allAccessibleKeys.has(id)) {
          compDataOk = false;
          recordError(
            'Component WXML 数据字段未定义',
            compBase + '.wxml:' + lineNumberAt(wxmlRaw, mm.index) +
            ' 引用了 {{' + expr + '}} 中的 "' + id + '"，但 properties/data 中不存在'
          );
        }
      }
    }

    // 反向核验组件 JS 中所有 this.setData 顶层键
    const setDataKeys = extractSetDataTopLevelKeys(jsStripped);
    for (const sk of setDataKeys) {
      if (!allAccessibleKeys.has(sk.key)) {
        compDataOk = false;
        recordError(
          'Component setData 写入未声明字段',
          compBase + '.js:' + lineNumberAt(jsStripped, sk.index) +
          ' setData 写入 "' + sk.key + '"，但 data/properties 中未声明'
        );
      }
    }
  }

  // 2. 校验全部 Page WXML ↔ Page JS 双向绑定 + 外层页面向 Component 传参/事件契约对齐
  for (const pagePath of pages) {
    const wxmlPath = path.join(ROOT, pagePath + '.wxml');
    const jsPath = path.join(ROOT, pagePath + '.js');
    const wxmlRaw = stripWxmlComments(fs.readFileSync(wxmlPath, 'utf8'));
    const jsStripped = stripJsComments(fs.readFileSync(jsPath, 'utf8'));

    let pageCfg;
    try {
      pageCfg = extractPageConfigObject(jsPath);
    } catch (err) {
      pageEventsOk = false;
      pageDataOk = false;
      recordError('Page 配置加载失败', pagePath + '.js: ' + err.message);
      continue;
    }

    if (!pageCfg || typeof pageCfg !== 'object') {
      pageEventsOk = false;
      pageDataOk = false;
      recordError('Page() 缺失', pagePath + '.js 未调用 Page({...})');
      continue;
    }

    // 2.1 Page WXML 全部事件（含自定义事件 bind:save / bind:confirm / bind:citychange / bind:close 等）
    let em;
    UNIVERSAL_EVENT_ATTR_RE.lastIndex = 0;
    while ((em = UNIVERSAL_EVENT_ATTR_RE.exec(wxmlRaw)) !== null) {
      const handlerName = em[2].trim();
      if (!handlerName || handlerName.indexOf('{{') !== -1) continue;
      totalPageEvents++;
      if (typeof pageCfg[handlerName] !== 'function') {
        pageEventsOk = false;
        recordError(
          'Page WXML 事件绑定未定义',
          pagePath + '.wxml:' + lineNumberAt(wxmlRaw, em.index) +
          ' 绑定了 ' + em[1] + '="' + handlerName + '"，但 ' + pagePath + '.js 中未定义该方法'
        );
      }
    }

    // 2.2 Page WXML 全部顶层 {{var}} 数据字段
    const localVars = new Set(['item', 'index']);
    let fm;
    FOR_ITEM_RE.lastIndex = 0;
    while ((fm = FOR_ITEM_RE.exec(wxmlRaw)) !== null) localVars.add(fm[1].trim());
    FOR_INDEX_RE.lastIndex = 0;
    while ((fm = FOR_INDEX_RE.exec(wxmlRaw)) !== null) localVars.add(fm[1].trim());

    const dataKeys = new Set(Object.keys(pageCfg.data || {}));

    let mm;
    MUSTACHE_RE.lastIndex = 0;
    while ((mm = MUSTACHE_RE.exec(wxmlRaw)) !== null) {
      const expr = mm[1].trim();
      if (!expr) continue;
      const rootIds = extractTopLevelIdentifiers(expr);
      for (const id of rootIds) {
        if (localVars.has(id)) continue;
        totalPageDataRefs++;
        if (!dataKeys.has(id)) {
          pageDataOk = false;
          recordError(
            'Page WXML 顶层数据字段未定义',
            pagePath + '.wxml:' + lineNumberAt(wxmlRaw, mm.index) +
            ' 引用了 {{' + expr + '}} 中的 "' + id + '"，但 ' + pagePath + '.js 的 data 中不存在'
          );
        }
      }
    }

    // 2.3 反向核验 Page.js 中所有 this.setData 顶层静态键
    const setDataKeys = extractSetDataTopLevelKeys(jsStripped);
    for (const sk of setDataKeys) {
      if (!dataKeys.has(sk.key)) {
        pageDataOk = false;
        recordError(
          'Page setData 写入未声明字段',
          pagePath + '.js:' + lineNumberAt(jsStripped, sk.index) +
          ' setData 写入 "' + sk.key + '"，但 Page.data 中未声明该字段'
        );
      }
    }
  }

  // 3. 核验全部页面及组件的 WXML ↔ 自定义组件 properties & triggerEvent 100% 契约对齐
  const contractOwners = pages.concat(components);
  for (const ownerPath of contractOwners) {
    const ownerJsonRel = ownerPath + '.json';
    const ownerJson = parsedMap[ownerJsonRel];
    const usingMap = ownerJson && ownerJson.usingComponents && typeof ownerJson.usingComponents === 'object'
      ? ownerJson.usingComponents
      : {};
    const tagToCompBase = {};
    for (const tagName of Object.keys(usingMap)) {
      tagToCompBase[tagName] = resolveComponentRefPath(ownerJsonRel, usingMap[tagName]);
    }
    const tagSet = new Set(Object.keys(tagToCompBase));
    if (tagSet.size === 0) continue;

    const wxmlRaw = stripWxmlComments(fs.readFileSync(path.join(ROOT, ownerPath + '.wxml'), 'utf8'));
    const usages = parseComponentTagUsages(wxmlRaw, tagSet);
    for (const u of usages) {
      const compBase = tagToCompBase[u.tagName];
      const meta = compMetaMap[compBase];
      if (!meta) continue;

      for (const attr of u.attrs) {
        const aName = attr.name;
        if (
          WXML_SYSTEM_ATTRS.has(aName) ||
          aName.startsWith('wx:') ||
          aName.startsWith('data-') ||
          aName.startsWith('mark:') ||
          aName.startsWith('aria-') ||
          aName.startsWith('generic:') ||
          aName.startsWith('change:')
        ) {
          continue;
        }

        if (/^(?:capture-)?(?:mut-)?(?:bind|catch)/i.test(aName)) {
          const evName = extractEventNameFromAttr(aName);
          if (evName && !NATIVE_BUBBLE_EVENTS.has(evName.toLowerCase())) {
            totalCustomEventChecks++;
            if (!meta.triggeredEvents.has(evName)) {
              contractOk = false;
              recordError(
                '组件自定义事件契约失配',
                ownerPath + '.wxml:' + lineNumberAt(wxmlRaw, attr.index) +
                ' <' + u.tagName + '> 监听了 "' + aName + '"，但 ' + compBase + '.js 中未调用 triggerEvent(\'' + evName + '\')'
              );
            }
          }
          continue;
        }

        // 普通自定义属性 -> 必须 100% 命中组件 properties
        const propName = kebabToCamel(aName);
        totalPropChecks++;
        if (!meta.propKeys.has(propName)) {
          contractOk = false;
          recordError(
            '组件 Prop 传参拼写失配',
            ownerPath + '.wxml:' + lineNumberAt(wxmlRaw, attr.index) +
            ' 向 <' + u.tagName + '> 传入未声明属性 "' + aName + '" (映射为 ' + propName + ')，' +
            compBase + '.js 的 properties 中仅声明: [' + Array.from(meta.propKeys).join(', ') + ']'
          );
        }
      }
    }
  }

  if (pageEventsOk) {
    recordPass('Rule 5.1 Page WXML ↔ JS 事件绑定（含自定义事件）', '全部 ' + pages.length + ' 页共 ' + totalPageEvents + ' 处事件绑定 100% 命中');
  }
  if (pageDataOk) {
    recordPass('Rule 5.2 Page WXML ↔ JS 数据字段与 setData 核验', '全部 ' + pages.length + ' 页共 ' + totalPageDataRefs + ' 处数据引用及全部 setData 键严丝合缝');
  }
  if (compEventsOk) {
    recordPass('Rule 5.3 Component WXML ↔ JS methods 事件绑定', '全部 ' + components.length + ' 个组件共 ' + totalCompEvents + ' 处事件绑定 100% 命中');
  }
  if (compDataOk) {
    recordPass('Rule 5.4 Component WXML ↔ JS properties/data/setData 核验', '全部 ' + components.length + ' 个组件共 ' + totalCompDataRefs + ' 处数据引用及全部 setData 键严丝合缝');
  }
  if (contractOk) {
    recordPass(
      'Rule 5.5 Page ↔ Component Props & triggerEvent 契约对齐',
      totalPropChecks + ' 处组件 Prop 传参 + ' + totalCustomEventChecks + ' 处自定义事件监听 100% 精确对齐'
    );
  }
}

// =========================================================================
// Rule 6: v2.0 业务与文案红线（零假数据、零“约饭”局限、零技术/算法黑话）
// =========================================================================
function auditV2BusinessAndCopyRedlines(pages, components) {
  // 6.1 零假数据残留（排除注释、tests/*、services/demoData.js）
  const fakePatterns = [
    { label: '小林', re: /小林/g },
    { label: '老许', re: /老许/g },
    { label: 'DEMO_SWITCHABLE_PERSONAS', re: /\bDEMO_SWITCHABLE_PERSONAS\b/g },
    { label: '周末 6 人聚餐', re: /周末\s*6\s*人聚餐/g }
  ];

  const fakeScopeFiles = walkFiles(ROOT, /\.(js|wxml|json)$/i).filter((f) => {
    const r = rel(f);
    if (r === 'services/demoData.js') return false;
    return (
      r === 'app.js' ||
      r.startsWith('pages/') ||
      r.startsWith('components/') ||
      r.startsWith('utils/') ||
      r === 'services/repository.js'
    );
  });

  let fakeOk = true;
  for (const f of fakeScopeFiles) {
    const r = rel(f);
    let content = fs.readFileSync(f, 'utf8');
    if (r.endsWith('.js')) content = stripJsComments(content);
    else if (r.endsWith('.wxml')) content = stripWxmlComments(content);

    for (const pat of fakePatterns) {
      pat.re.lastIndex = 0;
      const m = pat.re.exec(content);
      if (m) {
        fakeOk = false;
        recordError('假数据残留违规', r + ':' + lineNumberAt(content, m.index) + ' 命中禁止假数据: ' + pat.label);
      }
    }
  }
  if (fakeOk) {
    recordPass('Rule 6.1 v2.0 零假数据残留扫描', '覆盖 ' + fakeScopeFiles.length + ' 个业务文件，0 处小林/老许/演示身份/预设聚餐残留');
  }

  // 6.2 零“约饭”局限残留（精准豁免 ui.js LEGACY_SLOT_LABEL_MAP 与 poster.js 旧数据兼容判断）
  const mealPatterns = [
    { label: '按饭点', re: /按饭点/g },
    { label: '午饭', re: /午饭/g },
    { label: '下午茶', re: /下午茶/g },
    { label: '晚饭', re: /晚饭/g },
    { label: '没人忌口', re: /没人忌口/g },
    { label: '想吃', re: /想吃/g },
    { label: '约饭邀请', re: /约饭邀请/g }
  ];

  const mealScopeFiles = walkFiles(ROOT, /\.(js|wxml)$/i).filter((f) => {
    const r = rel(f);
    return (
      r.startsWith('pages/') ||
      r.startsWith('components/') ||
      r === 'utils/ui.js' ||
      r === 'utils/date.js' ||
      r === 'utils/poster.js'
    );
  });

  let mealOk = true;
  for (const f of mealScopeFiles) {
    const r = rel(f);
    let content = fs.readFileSync(f, 'utf8');
    if (r.endsWith('.js')) content = stripJsComments(content);
    else if (r.endsWith('.wxml')) content = stripWxmlComments(content);

    // 精准豁免旧云数据兼容逻辑（保持换行符不变）
    if (r === 'utils/ui.js') {
      content = content.replace(
        /const\s+LEGACY_SLOT_LABEL_MAP\s*=\s*\{[\s\S]*?\};/,
        (blk) => blk.replace(/[^\n]/g, ' ')
      );
    } else if (r === 'utils/poster.js') {
      content = content.replace(
        /secondSpotLine\.indexOf\(\s*['"]没人忌口['"]\s*\)\s*!==\s*-1/g,
        (blk) => blk.replace(/[^\n]/g, ' ')
      );
    }

    for (const pat of mealPatterns) {
      pat.re.lastIndex = 0;
      const m = pat.re.exec(content);
      if (m) {
        mealOk = false;
        recordError('“约饭”局限文案残留', r + ':' + lineNumberAt(content, m.index) + ' 命中受限餐饮词: ' + pat.label);
      }
    }
  }
  if (mealOk) {
    recordPass('Rule 6.2 v2.0 零“约饭”局限词扫描', '覆盖 ' + mealScopeFiles.length + ' 个页面/组件/文案工具文件，全面通用化 0 残留');
  }

  // 6.3 零技术词与算法黑话（扫描全部 Page/Component WXML 与用户可见 JS 字符串）
  const jargonPatterns = [
    { label: '舒尔茨', re: /舒尔茨/ },
    { label: '康多塞', re: /康多塞/ },
    { label: 'CRDT', re: /\bCRDT\b/i },
    { label: '共识度', re: /共识度/ },
    { label: '0排雷 / 0 排雷', re: /0\s*排雷/ },
    { label: '全胜', re: /全胜/ },
    { label: '共识 %', re: /共识\s*\d+%/ },
    { label: '本地演示', re: /本地演示/ },
    { label: '云端同步', re: /云端同步/ },
    { label: '云环境', re: /云环境/ },
    { label: 'config/env', re: /config\/env/i }
  ];

  const uiTargets = pages.concat(components);
  let jargonOk = true;
  for (const base of uiTargets) {
    const wxmlPath = path.join(ROOT, base + '.wxml');
    const jsPath = path.join(ROOT, base + '.js');

    if (fs.existsSync(wxmlPath)) {
      const wxml = stripWxmlComments(fs.readFileSync(wxmlPath, 'utf8'));
      for (const rule of jargonPatterns) {
        const m = rule.re.exec(wxml);
        if (m) {
          jargonOk = false;
          recordError(
            'WXML 残留技术词/算法黑话',
            base + '.wxml:' + lineNumberAt(wxml, m.index) + ' 出现禁止文案: ' + rule.label
          );
        }
      }
    }

    if (fs.existsSync(jsPath)) {
      const jsStripped = stripJsComments(fs.readFileSync(jsPath, 'utf8'));
      const literals = extractStringLiterals(jsStripped);
      for (const lit of literals) {
        if (lit.isRequireArg) continue;
        for (const rule of jargonPatterns) {
          if (rule.re.test(lit.value)) {
            jargonOk = false;
            recordError(
              '页面/组件 JS 用户文案残留技术词/算法黑话',
              base + '.js:' + lineNumberAt(jsStripped, lit.index) +
              ' 字符串 "' + lit.value.slice(0, 40) + '" 命中: ' + rule.label
            );
          }
        }
      }
    }
  }
  if (jargonOk) {
    recordPass('Rule 6.3 全量 Page/Component 零技术词与算法黑话审查', '覆盖全部 5 页 + ' + components.length + ' 个组件，0 处技术术语与算法黑话');
  }
}

// =========================================================================
// Rule 7: 核心真机暗礁专项守卫
// =========================================================================
function auditSpecificRuntimeTraps() {
  // 7.1 room.js onHide + onUnload 双重释放 _watcher
  const roomCfg = extractPageConfigObject(path.join(ROOT, 'pages/room/room.js'));
  const roomSrc = stripJsComments(fs.readFileSync(path.join(ROOT, 'pages/room/room.js'), 'utf8'));
  const onHideSrc = typeof roomCfg.onHide === 'function' ? roomCfg.onHide.toString() : '';
  const onUnloadSrc = typeof roomCfg.onUnload === 'function' ? roomCfg.onUnload.toString() : '';
  const closesInHide = /_closeWatcher|_watcher\.close/.test(onHideSrc);
  const closesInUnload = /_closeWatcher|_watcher\.close/.test(onUnloadSrc);
  const hasWatcherCloseImpl = /this\._watcher\.close\s*\(\s*\)/.test(roomSrc);
  if (closesInHide && closesInUnload && hasWatcherCloseImpl) {
    recordPass('Rule 7.1 room.js _watcher 生命周期双重释放', 'onHide 与 onUnload 均严格释放 _watcher.close()');
  } else {
    recordError('room.js _watcher 释放缺失', '必须在 onHide 和 onUnload 双重关闭 _watcher');
  }

  // 7.2 invite.js onAddToCalendar 同步计算 10 位秒级时间戳并直接调用 wx.addPhoneCalendar（零 await）
  const inviteCfg = extractPageConfigObject(path.join(ROOT, 'pages/invite/invite.js'));
  const addCalFnStr = typeof inviteCfg.onAddToCalendar === 'function' ? inviteCfg.onAddToCalendar.toString() : '';
  const isAsyncCal = /^\s*async\b/.test(addCalFnStr) || /\bawait\b/.test(addCalFnStr);
  const callsAddCal = /wx\.addPhoneCalendar\s*\(/.test(addCalFnStr);
  const checks10Digit = /1000000000/.test(addCalFnStr) && /slotWindowToUnixSeconds/.test(addCalFnStr);
  if (!isAsyncCal && callsAddCal && checks10Digit) {
    recordPass('Rule 7.2 invite.js 日历手势上下文与 10 位秒级时间戳', '同步计算 10 位秒级时间戳直调 wx.addPhoneCalendar（前零 await）');
  } else {
    recordError('invite.js 日历调用不合规', 'onAddToCalendar 必须同步计算 10 位秒级时间戳直接调 wx.addPhoneCalendar，严禁 async/await');
  }

  // 7.3 poster.js arcTo + 纯色背景 + 150ms 缓冲 + dpr=1
  const posterSrc = stripJsComments(fs.readFileSync(path.join(ROOT, 'utils/poster.js'), 'utf8'));
  const hasArcTo = /ctx\.arcTo\s*\(/.test(posterSrc);
  const hasBgFill = /ctx\.fillRect\s*\(\s*0\s*,\s*0\s*,\s*POSTER_WIDTH\s*,\s*finalHeight\s*\)/.test(posterSrc);
  const has150ms = /setTimeout\s*\([\s\S]*?wx\.canvasToTempFilePath[\s\S]*?,\s*150\s*\)/.test(posterSrc);
  const hasDpr1 = /ctx\.setTransform\s*\(\s*1\s*,\s*0\s*,\s*0\s*,\s*1\s*,\s*0\s*,\s*0\s*\)/.test(posterSrc);
  if (hasArcTo && hasBgFill && has150ms && hasDpr1) {
    recordPass('Rule 7.3 poster.js Canvas 2D 跨机型兼容校验', '手写 arcTo 圆角 + 纯色底 + 150ms 渲染缓冲 + dpr=1 保护齐全');
  } else {
    recordError('poster.js 兼容性缺失', JSON.stringify({ hasArcTo, hasBgFill, has150ms, hasDpr1 }));
  }

  // 7.4 fill.js 滚动偏移校正 + touchstart 实时刷新
  const fillSrc = stripJsComments(fs.readFileSync(path.join(ROOT, 'pages/fill/fill.js'), 'utf8'));
  const hasPageScroll = /onPageScroll\s*\(\s*e\s*\)/.test(fillSrc) && /e\.scrollTop/.test(fillSrc);
  const hasViewportOffset = /selectViewport\s*\(\s*\)\s*\.scrollOffset\s*\(\s*\)/.test(fillSrc);
  const hasTouchStartRefresh = /onCellTouchStart\s*\([\s\S]*?this\._measureCellRects\s*\(\s*\)/.test(fillSrc);
  const hasDeltaComp = /_scrollTop\s*-\s*this\._measuredScrollTop/.test(fillSrc);
  if (hasPageScroll && hasViewportOffset && hasTouchStartRefresh && hasDeltaComp) {
    recordPass('Rule 7.4 fill.js 滑动涂抹零漂移校验', 'onPageScroll + 同帧 scrollOffset + touchstart 实时刷新 + 同步差值校正齐全');
  } else {
    recordError('fill.js 涂抹漂移保护不足', JSON.stringify({ hasPageScroll, hasViewportOffset, hasTouchStartRefresh, hasDeltaComp }));
  }

  // 7.5 首页顶部极简纯净校验（无 mode-pill）
  const indexWxml = stripWxmlComments(fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8'));
  if (/mode-pill/.test(indexWxml)) {
    recordError('首页 Apple HIG 偏差', 'pages/index/index.wxml 顶部仍残留 mode-pill 技术状态胶囊');
  } else {
    recordPass('Rule 7.5 首页顶部极简纯净校验', '顶部导航无多余技术胶囊');
  }
}

// =========================================================================
// 执行全套 v2.0 静态审计
// =========================================================================
console.log('============================================================');
console.log(' 《齐了么》微信小程序 v2.0 全仓静态合规与组件契约深度审计');
console.log('============================================================');

const { pages, components, parsedMap } = auditJsonConfigAndSecurity();
const jsFiles = auditJsSyntaxAndDeps();
auditForbiddenApis(jsFiles);
auditWxss(pages, components);
auditPagesAndComponents(pages, components, parsedMap);
auditV2BusinessAndCopyRedlines(pages, components);
auditSpecificRuntimeTraps();

for (const c of checks) {
  if (c.ok) {
    console.log('  [PASS] ' + c.title + (c.detail ? (' — ' + c.detail) : ''));
  } else {
    console.error('  [FAIL] ' + c.title + ' — ' + c.detail);
  }
}

for (const w of warnings) {
  console.warn('  [WARN] ' + w.title + ' — ' + w.detail);
}

console.log('------------------------------------------------------------');
console.log(
  ' 总检查项: ' + checks.length +
  ' | 通过: ' + checks.filter((c) => c.ok).length +
  ' | 失败: ' + errors.length +
  ' | 警告: ' + warnings.length
);
console.log('============================================================');

if (errors.length > 0 || warnings.length > 0) {
  process.exitCode = 1;
}
