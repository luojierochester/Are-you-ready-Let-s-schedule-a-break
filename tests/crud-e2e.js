/**
 * 《齐了么》v2.0 全链路端到端（E2E）CRUD、双机云协同与高德地图对抗测试套件
 * - 零外部依赖（仅使用 Node.js 内置 assert / fs / path / vm / https）
 * - 真实加载并驱动 pages/*、components/*、services/repository.js、utils/amap.js、utils/poster.js
 * - 隔离双机运行环境（独立 storage、独立 wx、独立模块实例、独立定时器追踪）
 * - 严禁空跑 Mock，含真实高德外网 POI API 实测
 * 运行方式：node D:\微信小程序\tests\crud-e2e.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const https = require('https');

const ROOT = path.resolve(__dirname, '..');
const envConfig = require(path.join(ROOT, 'config', 'env.js'));

// =========================================================================
// 通用工具函数
// =========================================================================

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deepClone(obj) {
  if (obj === null || obj === undefined) return obj;
  return JSON.parse(JSON.stringify(obj));
}

/**
 * 严格模仿微信小程序 Page/Component.setData 的路径写入能力（支持 a[0].b[1].c）
 */
function applySetData(target, patch) {
  if (!patch || typeof patch !== 'object') return;
  const keys = Object.keys(patch);
  for (let i = 0; i < keys.length; i++) {
    const rawKey = keys[i];
    const val = patch[rawKey];
    if (rawKey.indexOf('.') === -1 && rawKey.indexOf('[') === -1) {
      target[rawKey] = val;
      continue;
    }
    const tokens = [];
    const re = /([^.[\]]+)|\[(\d+)\]/g;
    let m;
    while ((m = re.exec(rawKey)) !== null) {
      tokens.push(m[2] !== undefined ? Number(m[2]) : m[1]);
    }
    if (tokens.length === 0) continue;
    let cursor = target;
    for (let t = 0; t < tokens.length - 1; t++) {
      const tk = tokens[t];
      if (cursor[tk] === undefined || cursor[tk] === null) {
        cursor[tk] = typeof tokens[t + 1] === 'number' ? [] : {};
      }
      cursor = cursor[tk];
    }
    cursor[tokens[tokens.length - 1]] = val;
  }
}

/**
 * 递归断言任意数据结构中绝不出现「小林」或「老许」遗留演示身份
 */
function assertNoLegacyNames(val, label) {
  const seen = new Set();
  function walk(node, pathStr) {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      assert.strictEqual(
        node.indexOf('小林') === -1,
        true,
        (label || 'data') + ' 发现遗留「小林」于 ' + pathStr + ': ' + node
      );
      assert.strictEqual(
        node.indexOf('老许') === -1,
        true,
        (label || 'data') + ' 发现遗留「老许」于 ' + pathStr + ': ' + node
      );
      return;
    }
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], pathStr + '[' + i + ']');
      }
      return;
    }
    const ks = Object.keys(node);
    for (let i = 0; i < ks.length; i++) {
      walk(node[ks[i]], pathStr + '.' + ks[i]);
    }
  }
  walk(val, '$');
}

/**
 * 真实 Node https GET 请求（桥接 wx.request 实测高德线上 API）
 */
function httpsRequestJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve({ statusCode: res.statusCode, data: parsed });
        } catch (err) {
          resolve({ statusCode: res.statusCode, data: body });
        }
      });
    });
    req.setTimeout(timeoutMs || 8000, () => {
      req.destroy(new Error('request:fail timeout'));
    });
    req.on('error', (err) => reject(err));
  });
}

// =========================================================================
// 共享模拟 CloudBase `pgdoc` 后端（支持多机并发、安全规则与故障注入）
// =========================================================================

function createCloudBasePgdocServer(options) {
  const opts = options || {};
  const collections = {
    [envConfig.COLLECTIONS.GATHERINGS]: new Map(),
    [envConfig.COLLECTIONS.RESPONSES]: new Map()
  };

  let idSeq = 1;

  const state = {
    failWatch: opts.failWatch !== undefined ? Boolean(opts.failWatch) : true,
    failOrderBy: opts.failOrderBy !== undefined ? Boolean(opts.failOrderBy) : true,
    offline: false,
    offlineOpenids: new Set(),
    queryDelayMs: opts.queryDelayMs || 0,
    stats: {
      watchErrorCount: 0,
      orderByErrorCount: 0,
      permissionDeniedCount: 0,
      addCount: 0,
      updateCount: 0,
      removeCount: 0,
      getCount: 0
    }
  };

  function matchesWhere(doc, cond) {
    if (!cond || typeof cond !== 'object') return true;
    const ks = Object.keys(cond);
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i];
      if (doc[k] !== cond[k]) return false;
    }
    return true;
  }

  function ensureOnline(openid) {
    if (state.offline || state.offlineOpenids.has(openid)) {
      const err = new Error('request:fail network disconnected');
      err.errCode = -501001;
      err.errMsg = 'errCode: -501001 | errMsg: network disconnected';
      throw err;
    }
  }

  async function maybeDelay() {
    if (state.queryDelayMs > 0) {
      await sleep(state.queryDelayMs);
    }
  }

  function createClient(clientOpts) {
    const openid = String((clientOpts && clientOpts.openid) || 'openid_anon');

    function makeQuery(colName, querySpec) {
      const spec = Object.assign({ where: null, skipN: 0, limitN: 20, orderField: null, orderDir: null }, querySpec);
      return {
        where(cond) {
          return makeQuery(colName, Object.assign({}, spec, { where: Object.assign({}, spec.where || {}, cond) }));
        },
        skip(n) {
          return makeQuery(colName, Object.assign({}, spec, { skipN: n }));
        },
        limit(n) {
          return makeQuery(colName, Object.assign({}, spec, { limitN: n }));
        },
        orderBy(field, dir) {
          return makeQuery(colName, Object.assign({}, spec, { orderField: field, orderDir: dir || 'asc' }));
        },
        async get() {
          await maybeDelay();
          ensureOnline(openid);
          state.stats.getCount++;
          if (spec.orderField && state.failOrderBy) {
            state.stats.orderByErrorCount++;
            const err = new Error('pgdoc orderBy index missing for ' + spec.orderField);
            err.errCode = -502001;
            err.errMsg = 'errCode: -502001 | errMsg: pgdoc orderBy index missing';
            throw err;
          }
          const colMap = collections[colName];
          if (!colMap) {
            const err = new Error('DATABASE_COLLECTION_NOT_EXIST');
            err.errCode = -502005;
            throw err;
          }
          let list = Array.from(colMap.values())
            .filter((doc) => matchesWhere(doc, spec.where))
            .map((doc) => deepClone(doc));

          if (spec.orderField) {
            const dir = spec.orderDir === 'desc' ? -1 : 1;
            list.sort((a, b) => {
              const av = a[spec.orderField] || 0;
              const bv = b[spec.orderField] || 0;
              return av === bv ? 0 : (av > bv ? dir : -dir);
            });
          }

          const sliced = list.slice(spec.skipN || 0, (spec.skipN || 0) + (spec.limitN || 20));
          return { data: sliced };
        },
        watch(handlers) {
          let closed = false;
          if (state.failWatch) {
            setTimeout(() => {
              if (closed) return;
              state.stats.watchErrorCount++;
              if (handlers && typeof handlers.onError === 'function') {
                handlers.onError({
                  errCode: -501007,
                  errMsg: 'pgdoc realtime watch stream error: change stream unsupported'
                });
              }
            }, 8);
          } else {
            setTimeout(() => {
              if (closed) return;
              const colMap = collections[colName];
              const docs = colMap
                ? Array.from(colMap.values()).filter((d) => matchesWhere(d, spec.where)).map(deepClone)
                : [];
              if (handlers && typeof handlers.onChange === 'function') {
                handlers.onChange({ docs });
              }
            }, 8);
          }
          return {
            close() { closed = true; }
          };
        }
      };
    }

    function collection(colName) {
      const baseQuery = makeQuery(colName, {});
      return Object.assign(baseQuery, {
        async add({ data }) {
          await maybeDelay();
          ensureOnline(openid);
          state.stats.addCount++;
          const colMap = collections[colName];
          const _id = (colName === envConfig.COLLECTIONS.GATHERINGS ? 'cg_' : 'cr_') + (idSeq++) + '_' + Date.now().toString(36);
          const stored = Object.assign({}, deepClone(data), { _id, _openid: openid });
          colMap.set(_id, stored);
          return { _id };
        },
        doc(docId) {
          return {
            async get() {
              await maybeDelay();
              ensureOnline(openid);
              state.stats.getCount++;
              const colMap = collections[colName];
              if (!colMap || !colMap.has(docId)) {
                const err = new Error('document.get:fail document with _id ' + docId + ' does not exist');
                err.errCode = -502001;
                err.errMsg = err.message;
                throw err;
              }
              return { data: deepClone(colMap.get(docId)) };
            },
            async update({ data }) {
              await maybeDelay();
              ensureOnline(openid);
              const colMap = collections[colName];
              if (!colMap || !colMap.has(docId)) {
                const err = new Error('document.update:fail not found');
                err.errCode = -502001;
                throw err;
              }
              const existing = colMap.get(docId);
              if (existing._openid && existing._openid !== openid) {
                state.stats.permissionDeniedCount++;
                const err = new Error('DATABASE_PERMISSION_DENIED');
                err.errCode = -502003;
                err.errMsg = 'errCode: -502003 | errMsg: DATABASE_PERMISSION_DENIED';
                throw err;
              }
              state.stats.updateCount++;
              const updated = Object.assign({}, deepClone(existing), deepClone(data), {
                _id: existing._id,
                _openid: existing._openid
              });
              colMap.set(docId, updated);
              return { stats: { updated: 1 } };
            },
            async remove() {
              await maybeDelay();
              ensureOnline(openid);
              const colMap = collections[colName];
              if (!colMap || !colMap.has(docId)) {
                return { stats: { removed: 0 } };
              }
              const existing = colMap.get(docId);
              if (existing._openid && existing._openid !== openid) {
                state.stats.permissionDeniedCount++;
                const err = new Error('DATABASE_PERMISSION_DENIED');
                err.errCode = -502003;
                err.errMsg = 'errCode: -502003 | errMsg: DATABASE_PERMISSION_DENIED';
                throw err;
              }
              state.stats.removeCount++;
              colMap.delete(docId);
              return { stats: { removed: 1 } };
            },
            watch(handlers) {
              let closed = false;
              if (state.failWatch) {
                setTimeout(() => {
                  if (closed) return;
                  state.stats.watchErrorCount++;
                  if (handlers && typeof handlers.onError === 'function') {
                    handlers.onError({
                      errCode: -501007,
                      errMsg: 'pgdoc doc.watch stream error: change stream unsupported'
                    });
                  }
                }, 8);
              } else {
                setTimeout(() => {
                  if (closed) return;
                  const colMap = collections[colName];
                  const doc = colMap && colMap.has(docId) ? deepClone(colMap.get(docId)) : null;
                  if (handlers && typeof handlers.onChange === 'function') {
                    handlers.onChange({ docs: doc ? [doc] : [] });
                  }
                }, 8);
              }
              return {
                close() { closed = true; }
              };
            }
          };
        }
      });
    }

    return {
      init() {},
      database() {
        return { collection };
      }
    };
  }

  return {
    collections,
    state,
    createClient
  };
}

// =========================================================================
// 真实隔离虚拟手机运行时（完整模拟微信 App / Page / Component / wx 环境）
// =========================================================================

function createVirtualPhone(options) {
  const opts = options || {};
  const name = opts.name || 'Phone';
  const storage = opts.storage || new Map();
  const cloudServer = opts.cloudServer || null;
  const openid = opts.openid || ('openid_' + name);

  const moduleCache = new Map();
  const activeIntervals = new Set();
  const activeTimeouts = new Set();

  let appInstance = null;
  const navStack = [];
  const logs = {
    toasts: [],
    modals: [],
    actionSheets: [],
    navigations: [],
    clipboard: '',
    openLocations: [],
    calendars: [],
    previewImages: [],
    posterCanvases: [],
    requests: []
  };

  // 可由具体场景覆写的交互桩（modal 默认确认、actionSheet 默认选第一项、wx.request 可切真实/Mock）
  const hooks = {
    modalConfirm: () => true,
    actionSheetTapIndex: () => 0,
    requestHandler: opts.requestHandler || null,
    syncCalendarGuard: false, // 用于校验 wx.addPhoneCalendar 是否在同一同步手势调用栈触发
    cellRectsProvider: null
  };

  // 定时器封装：实时追踪每个设备未释放的 setInterval / setTimeout
  function trackedSetInterval(fn, ms, ...args) {
    const id = setInterval(fn, ms, ...args);
    activeIntervals.add(id);
    return id;
  }

  function trackedClearInterval(id) {
    activeIntervals.delete(id);
    clearInterval(id);
  }

  function trackedSetTimeout(fn, ms, ...args) {
    let id;
    id = setTimeout(() => {
      activeTimeouts.delete(id);
      fn(...args);
    }, ms);
    activeTimeouts.add(id);
    return id;
  }

  function trackedClearTimeout(id) {
    activeTimeouts.delete(id);
    clearTimeout(id);
  }

  function forceCleanupTimers() {
    activeIntervals.forEach((id) => clearInterval(id));
    activeIntervals.clear();
    activeTimeouts.forEach((id) => clearTimeout(id));
    activeTimeouts.clear();
  }

  function createMockCanvasNode() {
    const drawTexts = [];
    let arcToCalls = 0;
    let roundRectCalls = 0;
    let fillRectCalls = 0;
    const ctx = {
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      font: '16px sans-serif',
      textAlign: 'left',
      textBaseline: 'top',
      shadowColor: 'transparent',
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      save() {},
      restore() {},
      setTransform() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      arcTo() { arcToCalls++; },
      roundRect() { roundRectCalls++; },
      clip() {},
      fill() {},
      stroke() {},
      setLineDash() {},
      fillRect() { fillRectCalls++; },
      fillText(text, x, y) {
        drawTexts.push({ text: String(text), x, y });
      },
      measureText(str) {
        return { width: Array.from(String(str || '')).length * 26 };
      },
      createLinearGradient() {
        return { addColorStop() {} };
      }
    };
    const canvas = {
      width: 0,
      height: 0,
      getContext(type) {
        return type === '2d' ? ctx : null;
      },
      _debug: () => ({
        width: canvas.width,
        height: canvas.height,
        drawTexts,
        arcToCalls,
        roundRectCalls,
        fillRectCalls
      })
    };
    logs.posterCanvases.push(canvas);
    return canvas;
  }

  let canvasExportSeq = 0;

  const wxObj = {
    getStorageSync(key) {
      return storage.has(key) ? deepClone(storage.get(key)) : '';
    },
    setStorageSync(key, val) {
      storage.set(key, deepClone(val));
    },
    removeStorageSync(key) {
      storage.delete(key);
    },
    getWindowInfo() {
      return {
        windowWidth: 390,
        windowHeight: 844,
        screenHeight: 844,
        pixelRatio: 3,
        statusBarHeight: 47,
        safeArea: { top: 47, bottom: 810, left: 0, right: 390, width: 390, height: 763 }
      };
    },
    getDeviceInfo() {
      return { platform: 'ios', model: 'iPhone 15 Pro' };
    },
    getMenuButtonBoundingClientRect() {
      return { top: 53, height: 32, width: 87, right: 378, left: 291, bottom: 85 };
    },
    vibrateShort() {},
    showToast(opt) {
      logs.toasts.push(Object.assign({}, opt));
      if (opt && typeof opt.success === 'function') opt.success();
    },
    showLoading() {},
    hideLoading() {},
    stopPullDownRefresh() {},
    openSetting() {},
    showModal(opt) {
      logs.modals.push(Object.assign({}, opt));
      const confirmed = Boolean(hooks.modalConfirm(opt));
      if (opt && typeof opt.success === 'function') {
        opt.success({ confirm: confirmed, cancel: !confirmed });
      }
    },
    showActionSheet(opt) {
      logs.actionSheets.push(Object.assign({}, opt));
      const idx = hooks.actionSheetTapIndex(opt);
      if (idx === -1) {
        if (opt && typeof opt.fail === 'function') opt.fail({ errMsg: 'showActionSheet:fail cancel' });
        return;
      }
      if (opt && typeof opt.success === 'function') {
        opt.success({ tapIndex: idx });
      }
    },
    setClipboardData(opt) {
      logs.clipboard = (opt && opt.data) || '';
      if (opt && typeof opt.success === 'function') opt.success();
    },
    getClipboardData(opt) {
      if (opt && typeof opt.success === 'function') {
        opt.success({ data: logs.clipboard });
      }
    },
    navigateTo(opt) {
      logs.navigations.push({ type: 'navigateTo', url: opt.url });
      if (opt && typeof opt.success === 'function') opt.success();
    },
    redirectTo(opt) {
      logs.navigations.push({ type: 'redirectTo', url: opt.url });
      if (opt && typeof opt.success === 'function') opt.success();
    },
    navigateBack() {
      logs.navigations.push({ type: 'navigateBack' });
      if (navStack.length > 1) navStack.pop();
    },
    reLaunch(opt) {
      logs.navigations.push({ type: 'reLaunch', url: opt.url });
      navStack.length = 0;
    },
    openLocation(opt) {
      logs.openLocations.push(Object.assign({}, opt));
      if (opt && typeof opt.success === 'function') opt.success();
    },
    addPhoneCalendar(opt) {
      logs.calendars.push({
        args: Object.assign({}, opt),
        wasSync: Boolean(hooks.syncCalendarGuard)
      });
      if (opt && typeof opt.success === 'function') opt.success();
    },
    createSelectorQuery() {
      const ops = [];
      const q = {
        in() { return q; },
        select(sel) {
          ops.push({ kind: 'select', sel });
          return q;
        },
        selectAll(sel) {
          ops.push({ kind: 'selectAll', sel });
          return q;
        },
        selectViewport() {
          ops.push({ kind: 'viewport' });
          return q;
        },
        fields(f) {
          if (ops.length > 0) ops[ops.length - 1].fields = f;
          return q;
        },
        boundingClientRect() {
          if (ops.length > 0) ops[ops.length - 1].rect = true;
          return q;
        },
        scrollOffset() {
          if (ops.length > 0) ops[ops.length - 1].scroll = true;
          return q;
        },
        exec(cb) {
          const results = ops.map((op) => {
            if (op.kind === 'select' && op.sel && op.sel.indexOf('Canvas') !== -1) {
              return { node: createMockCanvasNode(), width: 750, height: 1200 };
            }
            if (op.kind === 'selectAll' && op.sel === '.js-slot-cell') {
              return hooks.cellRectsProvider ? hooks.cellRectsProvider() : [];
            }
            if (op.scroll) {
              return { scrollTop: 0, scrollLeft: 0 };
            }
            return null;
          });
          if (typeof cb === 'function') cb(results);
        }
      };
      return q;
    },
    canvasToTempFilePath(opt) {
      const tmp = 'wxfile://tmp_poster_' + (++canvasExportSeq) + '.png';
      if (opt && typeof opt.success === 'function') {
        opt.success({ tempFilePath: tmp });
      }
    },
    previewImage(opt) {
      logs.previewImages.push(Object.assign({}, opt));
      if (opt && typeof opt.success === 'function') opt.success();
    },
    request(opt) {
      logs.requests.push({ url: opt.url, method: opt.method || 'GET', at: Date.now() });
      if (typeof hooks.requestHandler === 'function') {
        hooks.requestHandler(opt);
        return;
      }
      httpsRequestJson(opt.url, opt.timeout)
        .then((res) => {
          if (opt && typeof opt.success === 'function') opt.success(res);
        })
        .catch((err) => {
          if (opt && typeof opt.fail === 'function') {
            opt.fail({ errMsg: err.message || 'request:fail' });
          }
        });
    }
  };

  if (cloudServer) {
    wxObj.cloud = cloudServer.createClient({ openid });
  }

  let capturedAppConfig = null;
  let capturedPageConfig = null;
  let capturedComponentConfig = null;

  function AppFn(cfg) {
    capturedAppConfig = cfg;
  }

  function PageFn(cfg) {
    capturedPageConfig = cfg;
  }

  function ComponentFn(cfg) {
    capturedComponentConfig = cfg;
  }

  function getAppFn() {
    return appInstance;
  }

  function getCurrentPagesFn() {
    return navStack.slice();
  }

  function resolveModulePath(fromFile, spec) {
    let resolved = path.resolve(path.dirname(fromFile), spec);
    if (!fs.existsSync(resolved) && fs.existsSync(resolved + '.js')) {
      resolved += '.js';
    } else if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() && fs.existsSync(path.join(resolved, 'index.js'))) {
      resolved = path.join(resolved, 'index.js');
    }
    return resolved;
  }

  function loadModule(absPath, fresh) {
    const norm = path.resolve(absPath);
    if (!fresh && moduleCache.has(norm)) {
      return moduleCache.get(norm).exports;
    }
    const code = fs.readFileSync(norm, 'utf8');
    const mod = { exports: {} };
    if (!fresh) {
      moduleCache.set(norm, mod);
    }

    const wrapped =
      '(function(exports, require, module, __filename, __dirname, wx, App, Page, Component, getApp, getCurrentPages, setInterval, clearInterval, setTimeout, clearTimeout) {\n' +
      code +
      '\n})';

    const fn = vm.runInThisContext(wrapped, { filename: path.relative(ROOT, norm) });
    const localRequire = (spec) => loadModule(resolveModulePath(norm, spec), false);

    fn(
      mod.exports,
      localRequire,
      mod,
      norm,
      path.dirname(norm),
      wxObj,
      AppFn,
      PageFn,
      ComponentFn,
      getAppFn,
      getCurrentPagesFn,
      trackedSetInterval,
      trackedClearInterval,
      trackedSetTimeout,
      trackedClearTimeout
    );

    return mod.exports;
  }

  function launchApp() {
    capturedAppConfig = null;
    loadModule(path.join(ROOT, 'app.js'), true);
    assert.ok(capturedAppConfig, 'app.js 必须调用 App()');
    appInstance = {};
    Object.keys(capturedAppConfig).forEach((k) => {
      const v = capturedAppConfig[k];
      if (typeof v === 'function') {
        appInstance[k] = v.bind(appInstance);
      } else {
        appInstance[k] = deepClone(v);
      }
    });
    if (typeof appInstance.onLaunch === 'function') {
      appInstance.onLaunch();
    }
    return appInstance;
  }

  function mountPage(relPageJs, queryOptions) {
    if (!appInstance) launchApp();
    capturedPageConfig = null;
    loadModule(path.join(ROOT, relPageJs), true);
    assert.ok(capturedPageConfig, relPageJs + ' 必须调用 Page()');

    const inst = {
      route: relPageJs.replace(/\.js$/, '').replace(/\\/g, '/'),
      data: deepClone(capturedPageConfig.data || {}),
      setData(patch, cb) {
        applySetData(this.data, patch);
        if (typeof cb === 'function') cb();
      }
    };

    Object.keys(capturedPageConfig).forEach((k) => {
      if (k === 'data') return;
      const v = capturedPageConfig[k];
      if (typeof v === 'function') {
        inst[k] = v.bind(inst);
      } else {
        inst[k] = deepClone(v);
      }
    });

    navStack.push(inst);
    if (typeof inst.onLoad === 'function') {
      inst.onLoad(queryOptions || {});
    }
    if (typeof inst.onShow === 'function') {
      inst.onShow();
    }
    return inst;
  }

  function mountComponent(relCompJs, initialProps, eventHandlers) {
    if (!appInstance) launchApp();
    capturedComponentConfig = null;
    loadModule(path.join(ROOT, relCompJs), true);
    assert.ok(capturedComponentConfig, relCompJs + ' 必须调用 Component()');

    const cfg = capturedComponentConfig;
    const propsDef = cfg.properties || {};
    const properties = {};
    const data = deepClone(cfg.data || {});

    Object.keys(propsDef).forEach((k) => {
      const def = propsDef[k];
      const defVal = (def && typeof def === 'object' && Object.prototype.hasOwnProperty.call(def, 'value'))
        ? deepClone(def.value)
        : undefined;
      const initVal = (initialProps && Object.prototype.hasOwnProperty.call(initialProps, k))
        ? initialProps[k]
        : defVal;
      properties[k] = initVal;
      data[k] = initVal;
    });

    const emittedEvents = [];
    const handlers = eventHandlers || {};

    const inst = {
      properties,
      data,
      emittedEvents,
      setData(patch, cb) {
        applySetData(this.data, patch);
        if (typeof cb === 'function') cb();
      },
      triggerEvent(evName, detail) {
        const ev = { name: evName, detail: detail !== undefined ? deepClone(detail) : {} };
        emittedEvents.push(ev);
        if (typeof handlers[evName] === 'function') {
          handlers[evName]({ detail: ev.detail });
        }
      },
      setProps(nextProps) {
        const changedKeys = Object.keys(nextProps || {});
        changedKeys.forEach((k) => {
          inst.properties[k] = nextProps[k];
          inst.data[k] = nextProps[k];
        });
        const observers = cfg.observers || {};
        Object.keys(observers).forEach((obsKey) => {
          const fields = obsKey.split(',').map((s) => s.trim()).filter(Boolean);
          const hit = fields.some((f) => changedKeys.indexOf(f) !== -1);
          if (hit && typeof observers[obsKey] === 'function') {
            const args = fields.map((f) => inst.data[f]);
            observers[obsKey].apply(inst, args);
          }
        });
      },
      detach() {
        if (cfg.lifetimes && typeof cfg.lifetimes.detached === 'function') {
          cfg.lifetimes.detached.call(inst);
        }
      }
    };

    const methods = cfg.methods || {};
    Object.keys(methods).forEach((m) => {
      if (typeof methods[m] === 'function') {
        inst[m] = methods[m].bind(inst);
      }
    });

    if (cfg.lifetimes && typeof cfg.lifetimes.attached === 'function') {
      cfg.lifetimes.attached.call(inst);
    }

    return inst;
  }

  function restart(overrideOpts) {
    forceCleanupTimers();
    return createVirtualPhone(Object.assign({}, opts, { storage }, overrideOpts || {}));
  }

  return {
    name,
    openid,
    storage,
    wx: wxObj,
    logs,
    hooks,
    navStack,
    activeIntervals,
    activeTimeouts,
    loadModule: (relPath) => loadModule(path.join(ROOT, relPath), false),
    launchApp,
    mountPage,
    mountComponent,
    getApp: getAppFn,
    forceCleanupTimers,
    restart
  };
}

// =========================================================================
// 测试编排器
// =========================================================================

const scenarios = [];
function scenario(title, fn) {
  scenarios.push({ title, fn });
}

// =========================================================================
// 场景 1 · 全新设备「我的名字」完整 CRUD + 零「小林」校验
// =========================================================================

scenario('场景 1 · 全新设备「我的名字」完整 CRUD + 零「小林」校验', async () => {
  // 1A. 全新空白存储启动 pages/index（本地无云环境下，模拟纯新装设备）
  let phone = createVirtualPhone({ name: 'Phone1_Profile' });
  const app = phone.launchApp();
  const repo = app.getRepo();

  assert.strictEqual(repo.hasUserSetNickname(), false, '新设备尚未设名时 hasUserSetNickname() 必须为 false');
  assert.strictEqual(repo.getActiveProfile().nickname, '', '新设备默认 nickname 必须为空串');
  assertNoLegacyNames(repo.getActiveProfile(), '新设备 profile');

  const idxPage = phone.mountPage('pages/index/index.js');
  await idxPage.refreshList();

  assert.strictEqual(idxPage.data.hasSetNickname, false, '首页 hasSetNickname 应为 false');
  assert.strictEqual(idxPage.data.profileNickname, '', '首页 profileNickname 应为空');
  assert.strictEqual(idxPage.data.profileAvatarChar, '', '未设名时顶部头像字必须为空（显示人物图标，绝非小林）');
  assert.strictEqual(idxPage.data.openList.length, 0, '全新设备首页进行中列表必须为 0（无示例局）');
  assert.strictEqual(idxPage.data.lockedList.length, 0, '全新设备首页约好了列表必须为 0（无示例局）');
  assert.strictEqual(idxPage.data.hasAnyRoom, false, '全新设备首页必须展示空态');
  assertNoLegacyNames(idxPage.data, '新设备首页 data');

  // 1B. 模拟旧版遗留演示局与 demo_u_xiaolin 脏缓存：启动必须自动清零不出现「小林」和示例局
  const dirtyStorage = new Map();
  dirtyStorage.set(envConfig.STORAGE_KEYS.CLIENT_UID, 'demo_u_xiaolin');
  dirtyStorage.set(envConfig.STORAGE_KEYS.USER_PROFILE, {
    clientUid: 'demo_u_xiaolin',
    nickname: '小林',
    hasSetNickname: true,
    avatarColor: '#2B66B3'
  });
  dirtyStorage.set(envConfig.STORAGE_KEYS.LOCAL_GATHERINGS, {
    demo_gathering_weekend_6: { id: 'demo_gathering_weekend_6', title: '周末 6 人聚餐', isDemo: true }
  });
  const cleanedPhone = createVirtualPhone({ name: 'Phone1_DirtyPurge', storage: dirtyStorage });
  const cleanedApp = cleanedPhone.launchApp();
  assert.strictEqual(cleanedApp.getRepo().hasUserSetNickname(), false, '遗留 demo_u_xiaolin 必须被重置');
  assertNoLegacyNames(cleanedApp.getRepo().getActiveProfile(), '清理脏缓存后 profile');
  const cleanedList = await cleanedApp.getRepo().listMyGatherings();
  assert.strictEqual(cleanedList.length, 0, '遗留演示局必须被自动清理');
  cleanedPhone.forceCleanupTimers();

  // 1C. 驱动 components/profile-sheet：空输入拦截 -> iOS 仅 blur 不触发 input -> 选第 4 枚紫色 #66499E -> 保存
  idxPage.openProfileSheet();
  assert.strictEqual(idxPage.data.showProfileSheet, true);

  let savedEvents = 0;
  const sheet = phone.mountComponent(
    'components/profile-sheet/profile-sheet.js',
    {
      visible: true,
      nickname: idxPage.data.profileNickname,
      avatarColor: idxPage.data.profileAvatarColor,
      allowClose: true,
      hintTitle: '我的名字',
      safeBottom: 34
    },
    {
      save: (e) => {
        savedEvents++;
        idxPage.onSaveProfile(e);
      },
      close: () => idxPage.onCloseProfileSheet()
    }
  );

  // 空输入拦截
  sheet.onSaveTap();
  assert.strictEqual(savedEvents, 0, '空输入点保存必须拦截，不触发 save 事件');
  assert.ok(phone.logs.toasts.some((t) => t.title === '先写个名字吧'), '空输入保存应提示先写个名字吧');

  // 纯空格输入拦截
  sheet.onNicknameInput({ detail: { value: '   ' } });
  sheet.onSaveTap();
  assert.strictEqual(savedEvents, 0, '纯空格输入点保存必须拦截');

  // 模拟 iOS 微信原生昵称条场景 1：仅触发 focus + blur（完全不触发 input!），随后选第 4 枚紫色（index=3, #66499E）再保存
  sheet.onNicknameFocus();
  sheet.onNicknameBlur({ detail: { value: '罗钟杰' } });
  assert.strictEqual(sheet.data.draftNickname, '罗钟杰', '仅 blur 必须同步 draftNickname');
  assert.strictEqual(sheet.data.canSave, true, '仅 blur 后 canSave 必须变为 true');
  assert.strictEqual(sheet.data.avatarChar, '罗');

  // 额外验证 iOS 延迟 blur 兜底：空白聚焦态直接点保存 -> 20ms 后 blur 才到达 -> 80ms 兜底保存成功
  let delayedSavedName = '';
  const iosRaceSheet = phone.mountComponent(
    'components/profile-sheet/profile-sheet.js',
    { visible: true, nickname: '', avatarColor: '#2B66B3', allowClose: true },
    { save: (e) => { delayedSavedName = e.detail.nickname; } }
  );
  iosRaceSheet.onNicknameFocus();
  iosRaceSheet.onSaveTap();
  await sleep(20);
  iosRaceSheet.onNicknameBlur({ detail: { value: '延迟昵称' } });
  await sleep(90);
  assert.strictEqual(delayedSavedName, '延迟昵称', 'iOS 点击昵称条后 blur 晚到 20ms 时应由 80ms 兜底保存成功');
  iosRaceSheet.detach();

  sheet.onSelectColor({ currentTarget: { dataset: { index: 3 } } });
  assert.strictEqual(sheet.data.activeIndex, 3);
  assert.strictEqual(sheet.data.activeColor, '#66499E', '第 4 枚紫色必须为 #66499E');

  sheet.onSaveTap();
  assert.strictEqual(savedEvents, 1, '有效昵称保存必须触发 save 事件');
  assert.strictEqual(idxPage.data.showProfileSheet, false, '保存后应关闭 profile-sheet');
  assert.strictEqual(idxPage.data.hasSetNickname, true);
  assert.strictEqual(idxPage.data.profileNickname, '罗钟杰');
  assert.strictEqual(idxPage.data.profileAvatarColor, '#66499E');
  assert.strictEqual(idxPage.data.profileAvatarChar, '罗');

  // 校验持久化到 STORAGE_KEYS.USER_PROFILE
  const persisted = phone.storage.get(envConfig.STORAGE_KEYS.USER_PROFILE);
  assert.ok(persisted && persisted.hasSetNickname === true, 'USER_PROFILE 必须持久化 hasSetNickname=true');
  assert.strictEqual(persisted.nickname, '罗钟杰');
  assert.strictEqual(persisted.avatarColor, '#66499E');

  // 1D. 模拟小程序冷重启，重新构造 Repository 与 pages/index
  sheet.detach();
  phone = phone.restart();
  const restartedApp = phone.launchApp();
  const restartedRepo = restartedApp.getRepo();
  assert.strictEqual(restartedRepo.hasUserSetNickname(), true, '重启后 hasUserSetNickname 必须仍为 true');
  assert.strictEqual(restartedRepo.getActiveProfile().nickname, '罗钟杰', '重启后昵称 100% 持久不丢');
  assert.strictEqual(restartedRepo.getActiveProfile().avatarColor, '#66499E', '重启后头像配色 100% 持久不丢');

  const idxRestarted = phone.mountPage('pages/index/index.js');
  await idxRestarted.refreshList();
  assert.strictEqual(idxRestarted.data.hasSetNickname, true);
  assert.strictEqual(idxRestarted.data.profileNickname, '罗钟杰');
  assert.strictEqual(idxRestarted.data.profileAvatarColor, '#66499E');
  assert.strictEqual(idxRestarted.data.profileAvatarChar, '罗');
  assertNoLegacyNames(idxRestarted.data, '重启后首页 data');

  // 1E. 修改名字 + 退格清空不 blur 直接点保存的边界压测
  idxRestarted.openProfileSheet();
  let editSaveCount = 0;
  const editSheet = phone.mountComponent(
    'components/profile-sheet/profile-sheet.js',
    {
      visible: true,
      nickname: idxRestarted.data.profileNickname,
      avatarColor: idxRestarted.data.profileAvatarColor,
      allowClose: true,
      hintTitle: '我的名字',
      safeBottom: 34
    },
    {
      save: (e) => {
        editSaveCount++;
        idxRestarted.onSaveProfile(e);
      },
      close: () => idxRestarted.onCloseProfileSheet()
    }
  );

  // 对抗边界：已有名字「罗钟杰」，用户退格删空（触发 input=''，未 blur），canSave=false，此时误触保存按钮必须被拦截！
  editSheet.onNicknameFocus();
  editSheet.onNicknameInput({ detail: { value: '' } });
  assert.strictEqual(editSheet.data.canSave, false, '退格删空后 canSave 应为 false');
  editSheet.onSaveTap();
  await sleep(100); // 等待可能触发的 80ms _pendingSaveTimer
  assert.strictEqual(
    editSaveCount,
    0,
    'BUG(profile-sheet.js:298,333): 已有名字退格删空(input="")未blur直接点保存时，误回退读取了旧 this.data.draftNickname 导致放行保存！'
  );

  // 正常修改为新名字「杰哥」
  editSheet.onNicknameInput({ detail: { value: '杰哥' } });
  editSheet.onNicknameBlur({ detail: { value: '杰哥' } });
  editSheet.onSaveTap();
  assert.strictEqual(editSaveCount, 1, '改名保存应成功');
  assert.strictEqual(restartedRepo.getActiveProfile().nickname, '杰哥');

  editSheet.detach();
  phone.forceCleanupTimers();
});

// =========================================================================
// 场景 2 · 发起约局（Create）零预设 + 多人「必须到的人」增删改 + 未设名温和引导
// =========================================================================

scenario('场景 2 · 发起约局（Create）零预设 + 多人「必须到的人」增删改 + 未设名温和引导', async () => {
  const phone = createVirtualPhone({ name: 'Phone2_Create' });
  const app = phone.launchApp();
  const repo = app.getRepo();
  assert.strictEqual(repo.hasUserSetNickname(), false);

  const createPage = phone.mountPage('pages/create/create.js');

  // 2A. 零预设假数据断言
  assert.strictEqual(createPage.data.isEditMode, false);
  assert.strictEqual(createPage.data.title, '', '新建模式标题必须为空串');
  assert.strictEqual(createPage.data.vipEnabled, false, '新建模式必须到的人默认关闭');
  assert.strictEqual(createPage.data.vipList.length, 0, '新建模式 vipList 必须为 0');
  assert.strictEqual(createPage.data.spots.length, 0, '新建模式 spots 必须为 0（零预设店名）');
  assertNoLegacyNames(createPage.data, 'create 页初始 data');

  // 2B. 开启「必须到的人」多人增删改 + 判重 + 10 人上限拦截
  createPage.onToggleVip();
  assert.strictEqual(createPage.data.vipEnabled, true);

  const addVip = (name) => {
    createPage.onVipInput({ detail: { value: name } });
    createPage.onAddVip();
  };

  addVip('阿杰');
  addVip('小陈');
  addVip('周周');
  assert.deepStrictEqual(
    createPage.data.vipList.map((x) => x.name),
    ['阿杰', '小陈', '周周'],
    '应连续添加 3 位必到人'
  );

  // 核验 vipList 展示数据 & create.wxml 无任何“必须到”冗余字样
  createPage.data.vipList.forEach((token) => {
    assert.strictEqual(JSON.stringify(token).indexOf('必须到'), -1, 'vipList token 不得含冗余“必须到”字样');
  });

  // 重名拦截（精确及带空白）
  addVip('阿杰');
  addVip('  阿杰  ');
  assert.strictEqual(createPage.data.vipList.length, 3, '重名阿杰必须被拦截不重复');
  assert.ok(phone.logs.toasts.some((t) => t.title === '已经在名单里了'));

  // 删除「小陈」(index=1) -> 剩 2 人
  createPage.onRemoveVip({ currentTarget: { dataset: { index: 1 } } });
  assert.deepStrictEqual(createPage.data.vipList.map((x) => x.name), ['阿杰', '周周']);

  // 继续添加到 10 人（再加 8 人）
  for (let i = 3; i <= 10; i++) {
    addVip('好友' + i);
  }
  assert.strictEqual(createPage.data.vipList.length, 10, '最多支持添加 10 位必到人');

  // 第 11 人被正确拦截
  addVip('第11位');
  assert.strictEqual(createPage.data.vipList.length, 10, '第 11 人必须被上限拦截');
  assert.ok(phone.logs.toasts.some((t) => t.title.indexOf('最多加 10 位') !== -1));
  // 清空输入框中刚才被拒绝的草稿文本（避免后续缩减后被顺手自动加入）
  createPage.onVipInput({ detail: { value: '' } });

  // 缩回 3 位必到人用于建局测试
  while (createPage.data.vipList.length > 3) {
    createPage.onRemoveVip({ currentTarget: { dataset: { index: createPage.data.vipList.length - 1 } } });
  }
  assert.strictEqual(createPage.data.vipList.length, 3);

  // 2C. 未设名字点击「建好发群」-> 弹出 profile-sheet（不直接匿名创建）-> 保存名字后自动续接创建成功
  createPage.onSubmitCreate();
  assert.strictEqual(createPage.data.showProfileSheet, true, '未设名点击建好发群必须弹出 profile-sheet');
  assert.strictEqual(createPage.data.pendingSubmitAfterProfile, true);
  let listBeforeSave = await repo.listMyGatherings();
  assert.strictEqual(listBeforeSave.length, 0, '未保存名字前绝不可匿名创建约局');

  // 驱动 profile-sheet 保存名字 -> 自动触发 createPage.onProfileSaved -> 自动续接 _executeSubmit()
  const guideSheet = phone.mountComponent(
    'components/profile-sheet/profile-sheet.js',
    {
      visible: true,
      nickname: '',
      avatarColor: createPage.data.profileAvatarColor,
      allowClose: true,
      hintTitle: '我的名字'
    },
    {
      save: (e) => createPage.onProfileSaved(e),
      close: () => createPage.onCloseProfileSheet()
    }
  );
  guideSheet.onNicknameBlur({ detail: { value: '罗钟杰' } });
  guideSheet.onSelectColor({ currentTarget: { dataset: { index: 1 } } });
  guideSheet.onSaveTap();

  // 等待 _executeSubmit 异步建局完成
  await sleep(30);
  const createdList = await repo.listMyGatherings();
  assert.strictEqual(createdList.length, 1, '保存名字后必须自动续接创建 1 场约局');
  assert.strictEqual(createdList[0].title, '好友聚会', '纯空标题应自动兜底为「好友聚会」');
  assert.strictEqual(createdList[0].creatorName, '罗钟杰', '发起人名应为刚设置的「罗钟杰」');
  assert.strictEqual(createdList[0].spots.length, 0, '纯约时间局应有 0 个地点');
  assert.strictEqual(createdList[0].requiredParticipants.length, 3, '应保留 3 位必到人');
  assert.ok(
    phone.logs.navigations.some((n) => n.type === 'redirectTo' && n.url.indexOf('/pages/room/room?id=' + encodeURIComponent(createdList[0].id)) === 0),
    '创建成功后应自动跳转至房间看板'
  );

  guideSheet.detach();
  phone.forceCleanupTimers();
});

// =========================================================================
// 场景 3 · 高德搜地点组件 components/place-picker 完整 E2E（含真实外网实测）
// =========================================================================

scenario('场景 3 · 高德搜地点组件 place-picker 完整 E2E（含真实外网 API 实测 + 边界防御）', async () => {
  const phone = createVirtualPhone({ name: 'Phone3_Amap' });
  phone.launchApp();
  const amap = phone.loadModule('utils/amap.js');
  amap.clearSearchCache();

  // 3A. 真实高德外网 API 实测：搜「融创茂」（南昌）
  // 1) category='all' -> 走 /v3/assistant/inputtips (+ place/text 补充)
  const liveAll = await amap.searchPlaces({
    keyword: '融创茂',
    city: '南昌',
    category: 'all'
  });
  assert.strictEqual(liveAll.ok, true, '真实高德 API (all/inputtips) 必须返回 ok=true，实际 error=' + liveAll.error);
  assert.ok(liveAll.items.length > 0, '真实高德 API 搜「融创茂」必须返回至少 1 条 POI');
  const firstLive = liveAll.items.find((it) => it.hasCoord && it.subAddress) || liveAll.items[0];
  assert.ok(typeof firstLive.subAddress === 'string' && firstLive.subAddress.length > 0, '真实高德 POI 必须生成精简 subAddress');
  assert.ok(
    typeof firstLive.latitude === 'number' && firstLive.latitude > 20 && firstLive.latitude < 40 &&
    typeof firstLive.longitude === 'number' && firstLive.longitude > 100 && firstLive.longitude < 130,
    '真实高德 POI 必须携带南昌合法经纬度，实际: ' + JSON.stringify(firstLive)
  );
  assert.ok(
    phone.logs.requests.some((r) => r.url.indexOf('/v3/assistant/inputtips') !== -1 && r.url.indexOf(envConfig.AMAP_KEY) !== -1),
    '必须真实请求 restapi.amap.com/v3/assistant/inputtips'
  );

  // 2) category='mall' -> 直接走 /v3/place/text
  const liveMall = await amap.searchPlaces({
    keyword: '融创茂',
    city: '南昌',
    category: 'mall'
  });
  assert.strictEqual(liveMall.ok, true, '真实高德 API (mall/place/text) 必须返回 ok=true');
  assert.ok(liveMall.items.length > 0, '真实 place/text 搜「融创茂」应返回真实商圈结果');
  assert.ok(
    phone.logs.requests.some((r) => r.url.indexOf('/v3/place/text') !== -1),
    '必须真实请求 restapi.amap.com/v3/place/text'
  );

  // 3) 命中 10 分钟内存缓存
  const cachedAll = await amap.searchPlaces({ keyword: '融创茂', city: '南昌', category: 'all' });
  assert.strictEqual(cachedAll.fromCache, true, '同参数二次搜索必须命中内存缓存');

  // 3B. 组件交互全测（可控网络桩验证防抖、乱序丢弃、[]空数组免疫、分类、城市、multi/single 模式）
  amap.clearSearchCache();
  const createPage = phone.mountPage('pages/create/create.js');
  createPage.openPlacePicker();
  assert.strictEqual(createPage.data.showPlacePicker, true);

  let cityChangedEvents = [];
  let pickerCloseCount = 0;
  const picker = phone.mountComponent(
    'components/place-picker/place-picker.js',
    {
      visible: true,
      mode: 'multi',
      selectedSpots: createPage.data.spots,
      maxSelect: 12,
      safeBottom: 34
    },
    {
      confirm: (e) => createPage.onPlacePickerConfirm(e),
      citychange: (e) => {
        cityChangedEvents.push(e.detail.city);
        createPage.onPlacePickerCityChange(e);
      },
      close: () => {
        pickerCloseCount++;
        createPage.onClosePlacePicker();
      }
    }
  );

  // 3B-1. 城市切换 + 自定义城市持久化
  picker.onToggleCityPanel();
  assert.strictEqual(picker.data.showCityPanel, true);
  picker.onSelectCity({ currentTarget: { dataset: { city: '南昌' } } });
  assert.strictEqual(picker.data.city, '南昌');
  assert.strictEqual(picker.data.showCityPanel, false);
  assert.strictEqual(amap.getSavedCity(), '南昌', '选择热门城市必须持久化');
  assert.strictEqual(createPage.data.currentCity, '南昌', 'pages/create 必须同步收到 citychange');

  picker.onToggleCityPanel();
  picker.onCustomCityInput({ detail: { value: '大理' } });
  picker.onConfirmCustomCity();
  assert.strictEqual(amap.getSavedCity(), '大理', '自定义手输城市必须持久化');
  // 切回南昌供后续测试
  picker.onSelectCity({ currentTarget: { dataset: { city: '南昌' } } });

  // 3B-2. 400ms 防抖测试（快速连打 3 次，前两次取消，400ms 后只触发 1 次网络请求）
  const mockUrls = [];
  phone.hooks.requestHandler = (opt) => {
    mockUrls.push(opt.url);
    if (opt.url.indexOf('/v3/assistant/inputtips') !== -1) {
      opt.success({
        statusCode: 200,
        data: {
          status: '1',
          tips: [
            {
              id: 'B0EMPTYARR',
              name: '红谷滩商圈',
              district: [], // 模拟高德空数组陷阱
              address: [],  // 模拟高德空数组陷阱
              location: [], // 模拟无坐标商圈
              typecode: '060100'
            },
            {
              id: 'B0WANCHENG',
              name: '万象城',
              district: '江西省南昌市红谷滩区',
              address: '学府大道388号',
              location: '115.8512,28.6721',
              typecode: '060101'
            },
            {
              id: 'B0WAWO',
              name: '蛙喔牛蛙（融创茂店）',
              district: '江西省南昌市红谷滩区',
              address: '南龙蟠街666号融创茂3楼3029B',
              location: '115.802,28.587',
              typecode: '050100'
            },
            {
              id: 'B0CINEMA',
              name: '万象影城',
              district: '江西省南昌市红谷滩区',
              address: '学府大道388号4楼',
              location: '115.8515,28.6725',
              typecode: '080601'
            }
          ]
        }
      });
    } else {
      opt.success({ statusCode: 200, data: { status: '1', pois: [] } });
    }
  };

  picker.onKeywordInput({ detail: { value: '万' } });
  await sleep(80);
  picker.onKeywordInput({ detail: { value: '万象' } });
  await sleep(80);
  picker.onKeywordInput({ detail: { value: '万象城' } });
  assert.strictEqual(mockUrls.length, 0, '400ms 防抖窗口内不得提前发出请求');
  await sleep(460);
  assert.strictEqual(mockUrls.length, 1, '400ms 防抖后应仅发出最后 1 次搜索请求');
  assert.ok(decodeURIComponent(mockUrls[0]).indexOf('keywords=万象城') !== -1);

  // 校验 [] 空数组免疫 + 无坐标商圈 + 精确同名隐藏兜底行
  assert.strictEqual(picker.data.results.length, 4);
  const noCoordItem = picker.data.results.find((r) => r.name === '红谷滩商圈');
  assert.ok(noCoordItem, '空数组字段条目不得崩溃且应保留');
  assert.strictEqual(noCoordItem.district, '');
  assert.strictEqual(noCoordItem.address, '');
  assert.strictEqual(noCoordItem.hasCoord, false);
  assert.strictEqual(noCoordItem.latitude, null);
  assert.strictEqual(noCoordItem.longitude, null);
  assert.strictEqual(picker.data.showFallbackRow, false, '结果中已精确包含「万象城」时必须隐藏「+ 直接添加」兜底行');

  // 3B-3. 4 大分类切换（all / mall / food / fun）校验 types 参数
  amap.clearSearchCache();
  const catReqUrls = [];
  phone.hooks.requestHandler = (opt) => {
    catReqUrls.push(opt.url);
    opt.success({
      statusCode: 200,
      data: {
        status: '1',
        pois: [
          {
            id: 'B0CAT1',
            name: '融创茂美食店',
            pname: '江西省',
            cityname: '南昌市',
            adname: '红谷滩区',
            address: '南龙蟠街666号3楼3029B',
            location: '115.802,28.587',
            typecode: '050100'
          }
        ]
      }
    });
  };
  picker.onSelectCategory({ currentTarget: { dataset: { key: 'mall' } } });
  await sleep(20);
  picker.onSelectCategory({ currentTarget: { dataset: { key: 'food' } } });
  await sleep(20);
  picker.onSelectCategory({ currentTarget: { dataset: { key: 'fun' } } });
  await sleep(20);
  assert.ok(catReqUrls.some((u) => u.indexOf('types=' + encodeURIComponent('060100|060400|120000')) !== -1), 'mall 分类应携带商圈 types');
  assert.ok(catReqUrls.some((u) => u.indexOf('types=050000') !== -1), 'food 分类应携带餐厅 types');
  assert.ok(catReqUrls.some((u) => u.indexOf('types=' + encodeURIComponent('080000|110000')) !== -1), 'fun 分类应携带玩乐 types');

  // 3B-4. 过期 _searchSeq 乱序丢弃测试
  amap.clearSearchCache();
  picker.onSelectCategory({ currentTarget: { dataset: { key: 'all' } } });
  await sleep(10);
  phone.hooks.requestHandler = (opt) => {
    const decoded = decodeURIComponent(opt.url);
    if (decoded.indexOf('keywords=旧查询') !== -1) {
      setTimeout(() => {
        opt.success({
          statusCode: 200,
          data: {
            status: '1',
            tips: [
              { id: 'B0OLD', name: '过期旧结果', district: '南昌市', address: '旧街1号', location: '115.8,28.6' },
              { id: 'B0OLD2', name: '过期旧结果2', district: '南昌市', address: '旧街2号', location: '115.8,28.6' },
              { id: 'B0OLD3', name: '过期旧结果3', district: '南昌市', address: '旧街3号', location: '115.8,28.6' },
              { id: 'B0OLD4', name: '过期旧结果4', district: '南昌市', address: '旧街4号', location: '115.8,28.6' }
            ]
          }
        });
      }, 180);
    } else {
      setTimeout(() => {
        opt.success({
          statusCode: 200,
          data: {
            status: '1',
            tips: [
              { id: 'B0NEW1', name: '蛙喔牛蛙（融创茂店）', district: '江西省南昌市红谷滩区', address: '南龙蟠街666号融创茂3楼3029B', location: '115.802,28.587', typecode: '050100' },
              { id: 'B0NEW2', name: '融创茂商圈', district: '江西省南昌市红谷滩区', address: [], location: [], typecode: '060100' },
              { id: 'B0NEW3', name: '海底捞（融创茂店）', district: '江西省南昌市红谷滩区', address: '南龙蟠街666号4楼', location: '115.803,28.588', typecode: '050100' },
              { id: 'B0NEW4', name: '喜茶（融创茂店）', district: '江西省南昌市红谷滩区', address: '南龙蟠街666号1楼', location: '115.801,28.586', typecode: '050500' }
            ]
          }
        });
      }, 20);
    }
  };

  picker.onKeywordConfirm({ detail: { value: '旧查询' } });
  await sleep(15);
  picker.onKeywordConfirm({ detail: { value: '新查询' } });
  await sleep(230); // 等待慢请求完全回来
  assert.strictEqual(picker.data.results[0].name, '蛙喔牛蛙（融创茂店）', '迟到的过期 _searchSeq 响应必须被丢弃，绝不可覆盖最新结果');
  assert.strictEqual(picker.data.showFallbackRow, true, '非精确同名「新查询」必须保留「+ 直接添加」兜底行');

  // 3B-5. multi 模式选 2 个 POI 确认回传给 pages/create
  picker.onTogglePoi({ currentTarget: { dataset: { index: 0 } } });
  picker.onTogglePoi({ currentTarget: { dataset: { index: 1 } } });
  assert.strictEqual(picker.data.draftCount, 2, 'multi 模式应选中 2 个地点');
  picker.onConfirmMulti();

  assert.strictEqual(createPage.data.showPlacePicker, false, '确认后应关闭 place-picker');
  assert.strictEqual(createPage.data.spots.length, 2, 'pages/create 必须收到 2 个地点');
  assert.strictEqual(createPage.data.spots[0].name, '蛙喔牛蛙（融创茂店）');
  assert.strictEqual(createPage.data.spots[0].latitude, 28.587);
  assert.strictEqual(createPage.data.spots[0].longitude, 115.802);
  assert.ok(createPage.data.spots[0].subAddress.indexOf('红谷滩区') !== -1);
  assert.strictEqual(createPage.data.spots[1].name, '融创茂商圈');
  assert.strictEqual(createPage.data.spots[1].latitude, null, '无坐标商圈应保持 latitude=null');

  // 3B-6. 断网失败降级：保留手输兜底行并可直接添加；同时测试 single 模式选 1 个立即回传关闭
  amap.clearSearchCache();
  phone.hooks.requestHandler = (opt) => {
    opt.fail({ errMsg: 'request:fail net::ERR_INTERNET_DISCONNECTED' });
  };
  let singleConfirmed = null;
  let singleClosed = false;
  const singlePicker = phone.mountComponent(
    'components/place-picker/place-picker.js',
    {
      visible: true,
      mode: 'single',
      selectedSpots: [],
      maxSelect: 1,
      safeBottom: 34
    },
    {
      confirm: (e) => { singleConfirmed = e.detail; },
      close: () => { singleClosed = true; }
    }
  );
  singlePicker.onKeywordConfirm({ detail: { value: '家楼下夜宵摊' } });
  await sleep(30);
  assert.ok(singlePicker.data.errorMsg.length > 0, '断网时应展示友好错误提示');
  assert.strictEqual(singlePicker.data.showFallbackRow, true, '断网失败时必须保留手输兜底行');
  singlePicker.onAddCustomSpot();
  assert.ok(singleConfirmed && singleConfirmed.spots.length === 1, 'single 模式点手输兜底应立即 confirm 1 个地点');
  assert.strictEqual(singleConfirmed.spots[0].name, '家楼下夜宵摊');
  assert.strictEqual(singleConfirmed.spots[0].latitude, null);
  assert.strictEqual(singleClosed, true, 'single 模式确认后必须立即关闭');

  // 再测 single 模式选高德 POI 立即回传关闭
  phone.hooks.requestHandler = (opt) => {
    opt.success({
      statusCode: 200,
      data: {
        status: '1',
        tips: [
          { id: 'B0SINGLE', name: '太二酸菜鱼', district: '江西省南昌市东湖区', address: '中山路100号', location: '115.89,28.68', typecode: '050100' },
          { id: 'B0S2', name: '太二2', district: '南昌市', address: '中山路101号', location: '115.89,28.68' },
          { id: 'B0S3', name: '太二3', district: '南昌市', address: '中山路102号', location: '115.89,28.68' },
          { id: 'B0S4', name: '太二4', district: '南昌市', address: '中山路103号', location: '115.89,28.68' }
        ]
      }
    });
  };
  singleConfirmed = null;
  singleClosed = false;
  singlePicker.setProps({ visible: false });
  singlePicker.setProps({ visible: true });
  singlePicker.onKeywordConfirm({ detail: { value: '太二' } });
  await sleep(30);
  singlePicker.onTogglePoi({ currentTarget: { dataset: { index: 0 } } });
  assert.ok(singleConfirmed && singleConfirmed.spots.length === 1 && singleConfirmed.spots[0].name === '太二酸菜鱼');
  assert.strictEqual(singleConfirmed.spots[0].latitude, 28.68);
  assert.strictEqual(singleClosed, true, 'single 模式选 POI 必须立即回传并关闭');

  picker.detach();
  singlePicker.detach();
  phone.forceCleanupTimers();
});

// =========================================================================
// 场景 4 ~ 8 共享一套完整双机 CloudBase pgdoc 端到端链路（真实连续演进）
// =========================================================================

// 跨场景共享上下文（手机 A 发起人 + 手机 B 朋友 + 共享 pgdoc 云端）
const shared = {
  cloudServer: null,
  phoneA: null,
  phoneB: null,
  gatheringId: '',
  roomCode: '',
  spotAId: '',
  spotBId: ''
};

// =========================================================================
// 场景 4 · 双机 CloudBase pgdoc 实机仿真（终极回归 BUG-01）
// =========================================================================

scenario('场景 4 · 双机 CloudBase pgdoc 实机仿真（BUG-01 回归 + 同秒并发 + 断网提示）', async () => {
  const cloudServer = createCloudBasePgdocServer({
    failWatch: true,   // 必定触发 pgdoc watch() onError
    failOrderBy: true  // 必定触发 pgdoc orderBy() 无索引报错
  });

  const phoneA = createVirtualPhone({ name: 'PhoneA_Host', cloudServer, openid: 'openid_phone_A' });
  const phoneB = createVirtualPhone({ name: 'PhoneB_Friend', cloudServer, openid: 'openid_phone_B' });
  shared.cloudServer = cloudServer;
  shared.phoneA = phoneA;
  shared.phoneB = phoneB;

  const appA = phoneA.launchApp();
  const appB = phoneB.launchApp();
  const repoA = appA.getRepo();
  const repoB = appB.getRepo();

  assert.strictEqual(repoA.mode, 'cloud', 'Phone A 必须初始化为云模式');
  assert.strictEqual(repoA.degraded, false);
  assert.strictEqual(repoB.mode, 'cloud', 'Phone B 必须初始化为云模式');
  assert.strictEqual(repoB.degraded, false);

  // 设置各自名字（独立设备存储）
  repoA.setActiveProfile({ nickname: '罗钟杰', avatarColor: '#2B66B3' });
  repoB.setActiveProfile({ nickname: '阿陈', avatarColor: '#277844' });

  // 4A. 手机 A 在 pages/create 创建 1 场带高德坐标地点（蛙喔牛蛙（融创茂店），28.587, 115.802）+ 2 位必到人的聚会
  const createA = phoneA.mountPage('pages/create/create.js');
  createA.onTitleInput({ detail: { value: '周五融创茂约饭' } });
  createA.onToggleVip();
  createA.onVipInput({ detail: { value: '罗钟杰' } });
  createA.onAddVip();
  createA.onVipInput({ detail: { value: '阿陈' } });
  createA.onAddVip();
  createA.onPlacePickerConfirm({
    detail: {
      city: '南昌',
      spots: [
        {
          id: 'B0WAWO_RCM',
          name: '蛙喔牛蛙（融创茂店）',
          address: '南龙蟠街666号融创茂3楼3029B',
          district: '江西省南昌市红谷滩区',
          subAddress: '红谷滩区 · 南龙蟠街666号融创茂3楼',
          latitude: 28.587,
          longitude: 115.802,
          category: 'food'
        },
        {
          id: 'B0OLD_SPOT',
          name: '季季红火锅',
          address: '丰和中大道100号',
          district: '江西省南昌市红谷滩区',
          subAddress: '红谷滩区 · 丰和中大道100号',
          latitude: 28.691,
          longitude: 115.855,
          category: 'food'
        }
      ]
    }
  });

  createA.onSubmitCreate();
  await sleep(40);

  // 验证 orderBy 报错自动回退客户端排序且绝不降级
  const idxA = phoneA.mountPage('pages/index/index.js');
  await idxA.refreshList();
  assert.ok(cloudServer.state.stats.orderByErrorCount >= 1, '必须真实命中 pgdoc orderBy 报错');
  assert.strictEqual(repoA.mode, 'cloud', 'orderBy 报错后绝不能降级到本地');
  assert.strictEqual(repoA.degraded, false);
  assert.strictEqual(idxA.data.openList.length, 1, '客户端排序回退后应准确查回 1 场聚会');

  const myRoomsA = await repoA.listMyGatherings();
  const createdRoom = myRoomsA[0];
  shared.gatheringId = createdRoom.id;
  shared.roomCode = createdRoom.code;
  shared.spotAId = createdRoom.spots[0].id;
  assert.strictEqual(createdRoom.code.length, 6, '应生成 6 位房间口令');
  assert.strictEqual(createdRoom.spots[0].latitude, 28.587);
  assert.strictEqual(createdRoom.spots[0].longitude, 115.802);

  // 4B. 手机 B 在 pages/index 输入该 6 位口令调用 onConfirmJoin -> 精准查找到该聚会！
  const idxB = phoneB.mountPage('pages/index/index.js');
  idxB.openJoinSheet();
  idxB.onJoinInput({ detail: { value: ' ' + createdRoom.code.toLowerCase() + ' ' } });
  await idxB.onConfirmJoin();

  assert.strictEqual(idxB.data.joinError, '', '手机 B 输口令必须零错误，绝不可出现“没找到这个口令”');
  assert.strictEqual(idxB.data.showJoinSheet, false, '查找到聚会后应关闭口令弹层');
  assert.ok(
    phoneB.logs.navigations.some((n) => n.url === '/pages/room/room?id=' + encodeURIComponent(createdRoom.id)),
    '手机 B 必须准确跳转到房间看板'
  );
  assert.strictEqual(repoA.mode, 'cloud');
  assert.strictEqual(repoA.degraded, false);
  assert.strictEqual(repoB.mode, 'cloud');
  assert.strictEqual(repoB.degraded, false);

  // 同时验证手机 B 通过分享路径 ?id=...&code=... 进入 pages/room 查找成功
  const roomBShare = phoneB.mountPage('pages/room/room.js', {
    id: encodeURIComponent(createdRoom.id),
    code: encodeURIComponent(createdRoom.code)
  });
  await sleep(60);
  assert.strictEqual(roomBShare.data.title, '周五融创茂约饭', '通过分享参数进入房间必须加载成功');
  roomBShare.onUnload();

  // 4C. 手机 A 打开 pages/room 建立 watchGathering -> pgdoc watch onError -> 自动无缝切 cloud_poll
  const roomA = phoneA.mountPage('pages/room/room.js', { id: encodeURIComponent(createdRoom.id) });
  await sleep(60);
  assert.ok(cloudServer.state.stats.watchErrorCount >= 1, '必须真实触发 pgdoc watch() onError');
  assert.strictEqual(repoA.mode, 'cloud', 'watch() 报错后绝不能降级到本地');
  assert.strictEqual(repoA.degraded, false, 'watch() 报错后 degraded 必须仍为 false');
  assert.strictEqual(repoA.watchMode, 'cloud_poll', 'watch() 报错后必须自动切换为 cloud_poll');
  assert.strictEqual(roomA.data.isLocal, false, 'room 页面绝不可把 cloud_poll 误判为 isLocal');
  assert.strictEqual(roomA.data.isHost, true);

  // 4D. 手机 A 与手机 B 同秒并发填档（Phone B 涂抹时间 + 投「想去」+ place-picker 推荐新地点）
  const fillA = phoneA.mountPage('pages/fill/fill.js', { id: encodeURIComponent(createdRoom.id) });
  const fillB = phoneB.mountPage('pages/fill/fill.js', { id: encodeURIComponent(createdRoom.id) });
  await sleep(40);

  // 手机 A 涂抹第 0 天晚上（row=2, col=0, flatIndex=2）& 投蛙喔想去
  fillA.onCellTouchStart({ currentTarget: { dataset: { row: 2, col: 0, index: 2 } } });
  fillA.onGridTouchEnd();
  fillA.onVoteSpot({ currentTarget: { dataset: { id: shared.spotAId, vote: 2 } } });

  // 手机 B 用单指滑动连涂（col=0 row=2 -> col=1 row=2）+ 对蛙喔投「想去」+ 通过 place-picker 推荐 1 个新地点
  phoneB.hooks.cellRectsProvider = () => {
    const rects = [];
    const cols = fillB.data.dateColumns.length;
    const rows = fillB.data.matrixRows.length;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        rects.push({ left: 50 + c * 60, right: 105 + c * 60, top: 100 + r * 50, bottom: 145 + r * 50 });
      }
    }
    return rects;
  };
  fillB.onCellTouchStart({ currentTarget: { dataset: { row: 2, col: 0, index: 2 } } });
  fillB.onGridTouchMove({ touches: [{ clientX: 130, clientY: 220 }] }); // 命中 row=2, col=1 (flatIndex=5)
  fillB.onGridTouchEnd();
  assert.strictEqual(fillB.data.matrixRows[2].cells[0].state, 2, '手机 B 起手格应为有空(2)');
  assert.strictEqual(fillB.data.matrixRows[2].cells[1].state, 2, '手机 B 滑动连涂格应为有空(2)');

  fillB.onVoteSpot({ currentTarget: { dataset: { id: shared.spotAId, vote: 2 } } });
  fillB.onOpenPlacePicker();
  fillB.onPlacePickerConfirm({
    detail: {
      city: '南昌',
      spots: [
        {
          id: 'B0NEW_REC',
          name: '太二酸菜鱼（融创茂店）',
          address: '南龙蟠街666号融创茂2楼',
          district: '江西省南昌市红谷滩区',
          subAddress: '红谷滩区 · 南龙蟠街666号融创茂2楼',
          latitude: 28.5875,
          longitude: 115.8025,
          category: 'food'
        }
      ]
    }
  });
  const recItem = fillB.data.spotItems.find((s) => s.name === '太二酸菜鱼（融创茂店）');
  assert.ok(recItem && recItem.vote === 2, '手机 B 推荐的新地点应自动加入并选中「想去」');
  shared.spotBId = recItem.id;

  // 同秒并发提交！
  await Promise.all([fillA.onSubmitFill(), fillB.onSubmitFill()]);
  await sleep(60);

  // 断言 0 重复计票、0 覆盖
  const afterConcurrent = await repoA.getGatheringById(createdRoom.id);
  assert.strictEqual(afterConcurrent.responses.length, 2, '双机同秒提交必须精确保存 2 份响应，0 覆盖 0 重复');

  // 等待手机 A 的 pages/room 通过真实 2500ms 云端轮询自动刷新最新 2 人热力图与地点排名！
  let syncedOnRoomA = false;
  for (let wait = 0; wait < 35; wait++) {
    if (
      roomA.data.filledSummary === '2人已填' &&
      roomA.data.rankedSpots.some((s) => s.name === '太二酸菜鱼（融创茂店）')
    ) {
      syncedOnRoomA = true;
      break;
    }
    await sleep(100);
  }
  assert.strictEqual(createdRoom.expectedParticipants, 0, '新建约局默认动态人数（0），绝不写死 6 人');
  assert.strictEqual(syncedOnRoomA, true, '手机 A 的 pages/room 必须通过 cloud_poll 自动收到手机 B 的最新响应与推荐地点');
  assert.strictEqual(roomA.data.pendingVipText, '', '2 位必到人均已填完，待填提示应清空');
  assert.strictEqual(roomA.data.rankedSpots[0].name, '蛙喔牛蛙（融创茂店）', '2 人投「想去」的蛙喔牛蛙应排第 1');
  assertNoLegacyNames(roomA.data, '手机 A 看板 data');
  assertNoLegacyNames(fillB.data, '手机 B 填档 data');

  // 4E. 云端断网模拟：手机 B 输口令查不到时，首页准确给出网络错误提示而非误导“输错了口令”
  cloudServer.state.offlineOpenids.add(phoneB.openid);
  idxB.openJoinSheet();
  idxB.onJoinInput({ detail: { value: createdRoom.code } });
  await idxB.onConfirmJoin();
  assert.strictEqual(
    idxB.data.joinError,
    '没连上云端，请检查网络后重试',
    '云端断网查不到时必须提示网络错误，绝不可误导输错口令'
  );
  assert.strictEqual(repoB.mode, 'cloud', '单次断网绝不能将 repoB 永久降级为本地');
  assert.strictEqual(repoB.degraded, false);

  // 恢复网络后输入真实不存在口令 -> 提示检查是不是输错了
  cloudServer.state.offlineOpenids.delete(phoneB.openid);
  await sleep(15);
  idxB.onJoinInput({ detail: { value: 'ZZZZ99' } });
  await idxB.onConfirmJoin();
  assert.strictEqual(
    idxB.data.joinError,
    '没找到这个口令，检查一下是不是输错了',
    '网络正常且真无此口令时应准确提示口令不存在'
  );

  // 切走关闭 roomA watcher 避免干扰后续场景
  roomA.onHide();
});

// =========================================================================
// 场景 5 · 修改约局（Update，pages/create?editId=...）全链路
// =========================================================================

scenario('场景 5 · 修改约局（Update，pages/create?editId=...）全链路 + 过去日期保真 + 权限拒绝', async () => {
  const { cloudServer, phoneA, phoneB, gatheringId } = shared;
  const repoA = phoneA.getApp().getRepo();
  const repoB = phoneB.getApp().getRepo();

  // 在云端原记录注入 1 个已过去的历史日期（2025-12-25），验证编辑回显绝不丢失历史日期！
  const pastDateKey = '2025-12-25';
  const rawDoc = cloudServer.collections[envConfig.COLLECTIONS.GATHERINGS].get(gatheringId);
  rawDoc.dates = [pastDateKey].concat(rawDoc.dates.slice(0, 3));

  // 5A. 手机 A 从 pages/room 触发菜单「修改约局」-> 导航至 pages/create?editId=<id>
  const roomA = phoneA.mountPage('pages/room/room.js', { id: encodeURIComponent(gatheringId) });
  await sleep(60);
  let editNavUrl = '';
  phoneA.hooks.actionSheetTapIndex = (opt) => opt.itemList.indexOf('修改约局');
  roomA.onOpenRoomTools();
  const lastNav = phoneA.logs.navigations[phoneA.logs.navigations.length - 1];
  editNavUrl = lastNav && lastNav.url;
  assert.strictEqual(
    editNavUrl,
    '/pages/create/create?editId=' + encodeURIComponent(gatheringId),
    '看板菜单点修改约局必须跳转到 pages/create?editId=<id>'
  );
  roomA.onHide();

  // 5B. 加载 pages/create?editId=<id>：断言完整回显标题、原日期（含过去日期）、多人 vipList、高德坐标 spots
  const editPage = phoneA.mountPage('pages/create/create.js', { editId: encodeURIComponent(gatheringId) });
  await sleep(40);

  assert.strictEqual(editPage.data.isEditMode, true);
  assert.strictEqual(editPage.data.title, '周五融创茂约饭');
  const pastDateObj = editPage.data.allDates.find((d) => d.key === pastDateKey);
  assert.ok(pastDateObj && pastDateObj.selected === true, '编辑回显必须完整保留原过去日期且为选中状态');
  assert.deepStrictEqual(editPage.data.vipList.map((v) => v.name), ['罗钟杰', '阿陈']);
  assert.strictEqual(editPage.data.spots.length, 2);
  assert.strictEqual(editPage.data.spots[0].latitude, 28.587);
  assert.strictEqual(editPage.data.spots[0].longitude, 115.802);

  // 5C. 修改标题 + 删 1 个必到人（阿陈）并增 1 个必到人（周周）+ place-picker 增 1 新地点 & 删 1 旧地点
  editPage.onTitleInput({ detail: { value: '周五融创茂庆功宴' } });
  editPage.onRemoveVip({ currentTarget: { dataset: { index: 1 } } }); // 删阿陈
  editPage.onVipInput({ detail: { value: '周周' } });
  editPage.onAddVip();

  // 通过 place-picker 新增 1 个高德带坐标地点并删除旧的「季季红火锅」
  const keptSpot = editPage.data.spots[0]; // 蛙喔牛蛙（融创茂店）
  editPage.onPlacePickerConfirm({
    detail: {
      city: '南昌',
      spots: [
        keptSpot,
        {
          id: 'B0OLD_SPOT',
          name: '季季红火锅',
          address: '丰和中大道100号',
          district: '江西省南昌市红谷滩区',
          subAddress: '红谷滩区 · 丰和中大道100号',
          latitude: 28.691,
          longitude: 115.855,
          category: 'food'
        },
        {
          id: 'B0NEW_STAR',
          name: '星巴克臻选（融创茂店）',
          address: '南龙蟠街666号1楼',
          district: '江西省南昌市红谷滩区',
          subAddress: '红谷滩区 · 南龙蟠街666号1楼',
          latitude: 28.5865,
          longitude: 115.8015,
          category: 'food'
        }
      ]
    }
  });
  editPage.onRemoveSpot({ currentTarget: { dataset: { id: 'B0OLD_SPOT' } } });
  assert.deepStrictEqual(
    editPage.data.spots.map((s) => s.name),
    ['蛙喔牛蛙（融创茂店）', '星巴克臻选（融创茂店）']
  );

  editPage.onSubmitCreate();
  await sleep(40);

  // 5D. 非发起人手机 B 尝试调用 updateGathering -> 应用层 & 云端 -502003 双重严格拒绝 FORBIDDEN 且不降级
  const forbidAppRes = await repoB.updateGathering(
    gatheringId,
    { title: '被路人篡改' },
    { operatorUid: repoB.getClientUid() }
  );
  assert.strictEqual(forbidAppRes.ok, false);
  assert.strictEqual(forbidAppRes.code, 'FORBIDDEN', '非发起人传 operatorUid 必须被拒 FORBIDDEN');

  const forbidCloudRes = await repoB.updateGathering(
    gatheringId,
    { title: '绕过前端直调云端篡改' }
  );
  assert.strictEqual(forbidCloudRes.ok, false);
  assert.strictEqual(forbidCloudRes.code, 'FORBIDDEN', '非发起人云端 -502003 必须返回 FORBIDDEN');
  assert.strictEqual(repoB.mode, 'cloud', '权限拒绝绝不可降级到本地');
  assert.strictEqual(repoB.degraded, false);

  // 5E. 手机 A 看板读回最新修改后的标题、必到人、过去日期与地点完整一致
  const roomAAfter = phoneA.mountPage('pages/room/room.js', { id: encodeURIComponent(gatheringId) });
  await sleep(60);
  assert.strictEqual(roomAAfter.data.title, '周五融创茂庆功宴', '看板标题应更新为最新修改值');
  assert.ok(roomAAfter.data.pendingVipText.indexOf('周周') !== -1, '新增未填必到人「周周」应出现在温和提醒中');
  const latestData = await repoA.getGatheringById(gatheringId);
  assert.strictEqual(latestData.gathering.dates[0], pastDateKey, '保存修改后原过去日期绝不可丢失');
  assert.deepStrictEqual(latestData.gathering.requiredParticipants, ['罗钟杰', '周周']);
  assert.deepStrictEqual(
    latestData.gathering.spots.map((s) => s.name),
    ['蛙喔牛蛙（融创茂店）', '星巴克臻选（融创茂店）']
  );
  roomAAfter.onHide();
});

// =========================================================================
// 场景 6 · 填档修改 & 撤回我的填写（Response Update & Delete）
// =========================================================================

scenario('场景 6 · 填档修改 & 撤回我的填写（Response Update & Delete + 锁局拦截）', async () => {
  const { phoneA, phoneB, gatheringId, spotAId } = shared;
  const repoA = phoneA.getApp().getRepo();
  const repoB = phoneB.getApp().getRepo();

  // 6A. 手机 B 再次进入 pages/fill：断言完整回显勾选时间、地点投票、hasSubmittedBefore === true
  const fillB2 = phoneB.mountPage('pages/fill/fill.js', { id: encodeURIComponent(gatheringId) });
  await sleep(40);
  assert.strictEqual(fillB2.data.hasSubmittedBefore, true, '已提交过时 hasSubmittedBefore 必须为 true（显示撤回按钮）');
  assert.strictEqual(fillB2.data.matrixRows[2].cells[0].state, 2, '上次涂抹的第 0 天晚上应完整回显');
  assert.strictEqual(fillB2.data.matrixRows[2].cells[1].state, 2, '上次涂抹的第 1 天晚上应完整回显');

  const spotAItem = fillB2.data.spotItems.find((s) => s.id === spotAId);
  assert.ok(spotAItem && spotAItem.vote === 2, '上次对蛙喔牛蛙投的「想去」(2) 应完整回显');

  // 6B. 手机 B 修改投票为「不去」(-1) + 选择理由「太远」并提交保存 -> 看板更新
  fillB2.onVoteSpot({ currentTarget: { dataset: { id: spotAId, vote: -1 } } });
  fillB2.onPickVetoReason({ currentTarget: { dataset: { id: spotAId, reason: '太远' } } });
  const votedSpot = fillB2.data.spotItems.find((s) => s.id === spotAId);
  assert.strictEqual(votedSpot.vote, -1);
  assert.strictEqual(votedSpot.vetoReason, '太远');

  await fillB2.onSubmitFill();
  await sleep(40);

  const roomACheck = phoneA.mountPage('pages/room/room.js', { id: encodeURIComponent(gatheringId) });
  await sleep(60);
  const wawoOnBoard = roomACheck.data.rankedSpots.find((s) => s.id === spotAId);
  assert.ok(wawoOnBoard && wawoOnBoard.badgeType === 'red' && wawoOnBoard.badgeText.indexOf('太远') !== -1, '修改为不去+太远后看板应实时反映排雷理由');
  roomACheck.onHide();

  // 6C. 手机 B 执行「撤回我的填写」-> 触发 repo.deleteResponse -> 响应数 2 降回 1
  const fillBWithdraw = phoneB.mountPage('pages/fill/fill.js', { id: encodeURIComponent(gatheringId) });
  await sleep(40);
  phoneB.hooks.modalConfirm = () => true;
  fillBWithdraw.onWithdrawFill();
  await sleep(60);

  const afterWithdraw = await repoA.getGatheringById(gatheringId);
  assert.strictEqual(afterWithdraw.responses.length, 1, '撤回后总响应数必须从 2 降回 1');
  assert.strictEqual(afterWithdraw.responses[0].nickname, '罗钟杰');

  // 再次进入 pages/fill：时间格已清空且 hasSubmittedBefore === false
  const fillBAfterWithdraw = phoneB.mountPage('pages/fill/fill.js', { id: encodeURIComponent(gatheringId) });
  await sleep(40);
  assert.strictEqual(fillBAfterWithdraw.data.hasSubmittedBefore, false, '撤回后重进 fill 页面 hasSubmittedBefore 必须为 false');
  fillBAfterWithdraw.data.matrixRows.forEach((row) => {
    row.cells.forEach((cell) => {
      assert.strictEqual(cell.state, 0, '撤回后所有时间格必须已清零');
    });
  });

  // 手机 B 重新填回「蛙喔牛蛙 想去」（便于测试看板菜单撤回 + 场景 7 展示 2 人一起去）
  fillBAfterWithdraw.onCellTouchStart({ currentTarget: { dataset: { row: 2, col: 0, index: 2 } } });
  fillBAfterWithdraw.onGridTouchEnd();
  fillBAfterWithdraw.onVoteSpot({ currentTarget: { dataset: { id: spotAId, vote: 2 } } });
  await fillBAfterWithdraw.onSubmitFill();
  await sleep(40);
  assert.strictEqual((await repoA.getGatheringById(gatheringId)).responses.length, 2);

  // 同步验证：手机 B 通过 pages/room 顶栏菜单「撤回我的填写」也能正常撤回，随后再填回供场景 7 使用
  const roomBMenu = phoneB.mountPage('pages/room/room.js', { id: encodeURIComponent(gatheringId) });
  await sleep(60);
  assert.strictEqual(roomBMenu.data.hasMyResponse, true);
  phoneB.hooks.actionSheetTapIndex = (opt) => opt.itemList.indexOf('撤回我的填写');
  phoneB.hooks.modalConfirm = () => true;
  roomBMenu.onOpenRoomTools();
  await sleep(60);
  assert.strictEqual((await repoA.getGatheringById(gatheringId)).responses.length, 1, '看板菜单撤回填写应将响应数降回 1');
  roomBMenu.onHide();

  const fillBRe = phoneB.mountPage('pages/fill/fill.js', { id: encodeURIComponent(gatheringId) });
  await sleep(40);
  fillBRe.onCellTouchStart({ currentTarget: { dataset: { row: 2, col: 0, index: 2 } } });
  fillBRe.onGridTouchEnd();
  fillBRe.onVoteSpot({ currentTarget: { dataset: { id: spotAId, vote: 2 } } });
  await fillBRe.onSubmitFill();
  await sleep(40);
  assert.strictEqual((await repoA.getGatheringById(gatheringId)).responses.length, 2);

  // 非发起人手机 B 尝试拍板 lockDecision -> 严格拦截 FORBIDDEN 且不降级
  const forbidLock = await repoB.lockDecision(
    gatheringId,
    { timeTitle: '周四 晚上', spotId: spotAId, spotName: '蛙喔牛蛙（融创茂店）' },
    { operatorUid: repoB.getClientUid() }
  );
  assert.strictEqual(forbidLock.ok, false);
  assert.strictEqual(forbidLock.code, 'FORBIDDEN', '非发起人拍板必须被拒 FORBIDDEN');
  assert.strictEqual(repoB.mode, 'cloud');
  assert.strictEqual(repoB.degraded, false);

  // 6D. 锁局后尝试 deleteResponse -> 严格拦截 ROOM_LOCKED（随后解锁交给场景 7 正常走 room 拍板流程）
  const lockTmp = await repoA.lockDecision(
    gatheringId,
    { timeTitle: '周四 晚上', spotId: spotAId, spotName: '蛙喔牛蛙（融创茂店）' },
    { operatorUid: repoA.getClientUid() }
  );
  assert.strictEqual(lockTmp.ok, true);

  const lockedDelRes = await repoB.deleteResponse(gatheringId, repoB.getClientUid());
  assert.strictEqual(lockedDelRes.ok, false);
  assert.strictEqual(lockedDelRes.code, 'ROOM_LOCKED', '锁局后尝试撤回填写必须严格拦截 ROOM_LOCKED');

  const unlockTmp = await repoA.unlockDecision(gatheringId, { operatorUid: repoA.getClientUid() });
  assert.strictEqual(unlockTmp.ok, true);
});

// =========================================================================
// 场景 7 · 定档邀请卡 + 一键导航 wx.openLocation + 系统日历 + Canvas 2D 海报
// =========================================================================

scenario('场景 7 · 定档邀请卡 + 一键导航 wx.openLocation + 同步系统日历 + Canvas 2D 海报', async () => {
  const { phoneA, gatheringId, spotAId } = shared;
  const repoA = phoneA.getApp().getRepo();

  // 7A. 手机 A 在 pages/room 选中蛙喔牛蛙（带坐标高德地点）并拍板锁定 -> 跳转 pages/invite
  const roomA = phoneA.mountPage('pages/room/room.js', { id: encodeURIComponent(gatheringId) });
  await sleep(60);
  roomA.onSelectSpot({ currentTarget: { dataset: { id: spotAId } } });
  roomA.onConfirmLock();
  await sleep(60);

  const inviteNav = phoneA.logs.navigations[phoneA.logs.navigations.length - 1];
  assert.ok(
    inviteNav && inviteNav.url === '/pages/invite/invite?id=' + encodeURIComponent(gatheringId),
    '拍板锁定后必须跳转到 pages/invite'
  );
  roomA.onHide();

  // 7B. 加载 pages/invite：断言展示 spotName、spotAddress、hasSpotLocation === true
  const invitePage = phoneA.mountPage('pages/invite/invite.js', { id: encodeURIComponent(gatheringId) });
  await sleep(40);

  assert.strictEqual(invitePage.data.loaded, true);
  assert.strictEqual(invitePage.data.spotName, '蛙喔牛蛙（融创茂店）');
  assert.strictEqual(invitePage.data.spotAddress, '红谷滩区 · 南龙蟠街666号融创茂3楼');
  assert.strictEqual(invitePage.data.hasSpotLocation, true, '带坐标的高德地点 hasSpotLocation 必须为 true');
  assert.strictEqual(invitePage.data.attendeeCount, 2);
  assertNoLegacyNames(invitePage.data, '邀请卡 data');

  // 7C. 点击导航按钮 -> 断言原生调用 wx.openLocation 参数完全准确
  phoneA.logs.openLocations.length = 0;
  invitePage.onOpenSpotLocation();
  assert.strictEqual(phoneA.logs.openLocations.length, 1, '带坐标地点点击导航必须调用 wx.openLocation');
  const locCall = phoneA.logs.openLocations[0];
  assert.strictEqual(locCall.latitude, 28.587);
  assert.strictEqual(locCall.longitude, 115.802);
  assert.strictEqual(locCall.name, '蛙喔牛蛙（融创茂店）');
  assert.strictEqual(locCall.address, '红谷滩区 · 南龙蟠街666号融创茂3楼');
  assert.strictEqual(locCall.scale, 16);

  // 7D. 点击「记到日历」-> 断言同步调用 wx.addPhoneCalendar（10 位秒级时间戳、location 含地址）
  phoneA.logs.calendars.length = 0;
  phoneA.hooks.syncCalendarGuard = true;
  invitePage.onAddToCalendar();
  phoneA.hooks.syncCalendarGuard = false;

  assert.strictEqual(phoneA.logs.calendars.length, 1, '必须调用 wx.addPhoneCalendar');
  assert.strictEqual(phoneA.logs.calendars[0].wasSync, true, 'wx.addPhoneCalendar 必须在同步点击手势栈内直接调用，严禁前置 await');
  const calArgs = phoneA.logs.calendars[0].args;
  assert.strictEqual(String(calArgs.startTime).length, 10, 'startTime 必须为严格 10 位秒级时间戳');
  assert.strictEqual(String(calArgs.endTime).length, 10, 'endTime 必须为严格 10 位秒级时间戳');
  assert.ok(calArgs.endTime > calArgs.startTime, 'endTime 必须晚于 startTime');
  assert.ok(calArgs.location.indexOf('蛙喔牛蛙（融创茂店）') !== -1 && calArgs.location.indexOf('红谷滩区') !== -1, '日历 location 必须包含店名与地址');

  // 7E. 点击「存图发群」-> 驱动 utils/poster.js Canvas 2D 带地址海报渲染
  phoneA.logs.posterCanvases.length = 0;
  phoneA.logs.previewImages.length = 0;
  await invitePage.onSaveAndSharePoster();
  assert.strictEqual(phoneA.logs.posterCanvases.length, 1, '应初始化 1 个 Canvas 2D 画布');
  const dbg = phoneA.logs.posterCanvases[0]._debug();
  assert.strictEqual(dbg.width, 750, '海报宽必须锁定 750px');
  assert.ok(dbg.height > 0 && dbg.height <= 2400, '海报高必须 <= 2400px');
  assert.ok(dbg.arcToCalls > 0, '必须使用全机型兼容的 arcTo 绘制圆角');
  assert.strictEqual(dbg.roundRectCalls, 0, '严禁调用 ctx.roundRect');
  assert.ok(dbg.drawTexts.some((t) => t.text.indexOf('蛙喔牛蛙') !== -1), '海报应绘制地点名');
  assert.ok(dbg.drawTexts.some((t) => t.text.indexOf('红谷滩区') !== -1), '带地址海报应绘制地点地址');
  assert.strictEqual(phoneA.logs.previewImages.length, 1, '导出海报后必须通过 wx.previewImage 展示');

  // 7F. 无坐标手输地点场景 -> hasSpotLocation === false、不调 wx.openLocation（绝不传 NaN/null）、优雅降级复制 + 无地址海报渲染
  const manualRoom = await repoA.createGathering({
    title: '老友手输地点局',
    creatorUid: repoA.getClientUid(),
    creatorName: '罗钟杰',
    spots: [{ id: 'sp_manual', name: '楼下老王烧烤摊', latitude: null, longitude: null, address: '', subAddress: '' }]
  });
  await repoA.submitResponse(manualRoom.id, {
    clientUid: repoA.getClientUid(),
    nickname: '罗钟杰',
    availability: [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    spotVotes: { sp_manual: 2 }
  });
  await repoA.lockDecision(
    manualRoom.id,
    {
      dateKey: manualRoom.dates[0],
      slotKey: 'lunch',
      startHour: 12,
      endHour: 14,
      timeTitle: '明天 中午',
      timeSub: '12:00 见',
      spotId: 'sp_manual',
      spotName: '楼下老王烧烤摊',
      spotAddress: '',
      spotLatitude: null,
      spotLongitude: null,
      spotSub: '没人反对'
    },
    { operatorUid: repoA.getClientUid() }
  );

  const manualInvite = phoneA.mountPage('pages/invite/invite.js', { id: encodeURIComponent(manualRoom.id) });
  await sleep(40);
  assert.strictEqual(manualInvite.data.hasSpotLocation, false, '无坐标手输地点 hasSpotLocation 必须为 false');
  assert.strictEqual(manualInvite.data.spotAddress, '');

  phoneA.logs.openLocations.length = 0;
  phoneA.logs.clipboard = '';
  manualInvite.onOpenSpotLocation();
  assert.strictEqual(phoneA.logs.openLocations.length, 0, '无坐标地点绝不可调用 wx.openLocation 传 NaN/null');
  assert.strictEqual(phoneA.logs.clipboard, '楼下老王烧烤摊', '无坐标地点点击应优雅降级复制地点名');

  phoneA.logs.posterCanvases.length = 0;
  await manualInvite.onSaveAndSharePoster();
  const manualDbg = phoneA.logs.posterCanvases[0]._debug();
  assert.ok(manualDbg.drawTexts.some((t) => t.text.indexOf('楼下老王烧烤摊') !== -1));
  assert.strictEqual(
    manualDbg.drawTexts.some((t) => /NaN|undefined|null/.test(t.text)),
    false,
    '无地址海报绘制文本绝不可出现 NaN/undefined/null'
  );

  // 把第二场局 ID 暂存给场景 8 做“首页管理删除 + 房间删除”全清空测试
  shared.manualRoomId = manualRoom.id;
});

// =========================================================================
// 场景 8 · 删除约局（Delete）完整闭环 + onNotFound + 定时器零泄漏
// =========================================================================

scenario('场景 8 · 删除约局（Delete）完整闭环 + 重启不复活 + watcher onNotFound + 零定时器泄漏', async () => {
  const { cloudServer, phoneA, phoneB, gatheringId, manualRoomId } = shared;
  const repoA = phoneA.getApp().getRepo();
  const repoB = phoneB.getApp().getRepo();

  // 8A. 手机 B（非发起人）尝试删除 -> 应用层 + 云端 -502003 双重拦截 FORBIDDEN 且绝不降级
  const delForbid1 = await repoB.deleteGathering(gatheringId, { operatorUid: repoB.getClientUid() });
  assert.strictEqual(delForbid1.ok, false);
  assert.strictEqual(delForbid1.code, 'FORBIDDEN', '非发起人删除必须拦截 FORBIDDEN');

  const delForbid2 = await repoB.deleteGathering(gatheringId);
  assert.strictEqual(delForbid2.ok, false);
  assert.strictEqual(delForbid2.code, 'FORBIDDEN', '非发起人云端 -502003 删除必须返回 FORBIDDEN');
  assert.strictEqual(repoB.mode, 'cloud');
  assert.strictEqual(repoB.degraded, false);

  // 8B. 手机 B 在 pages/room 建立云轮询 watcher，随后手机 A 删除该局 -> 手机 B watcher 收到 onNotFound
  let watcherNotFoundTriggered = false;
  const directWatcher = repoB.watchGathering(gatheringId, {
    pollIntervalMs: 120,
    onChange: () => {},
    onNotFound: () => {
      watcherNotFoundTriggered = true;
    }
  });
  await sleep(40);

  // 手机 A 额外建 1 场临时局，用于完整覆盖「首页管理删除 + 首页长按删除 + 房间菜单删除」全部 3 条删除入口
  const longPressRoom = await repoA.createGathering({
    title: '长按删除测试局',
    creatorUid: repoA.getClientUid(),
    creatorName: '罗钟杰'
  });

  // 手机 A 通过首页「管理 -> 删除」删除 manualRoomId
  const idxA = phoneA.mountPage('pages/index/index.js');
  await idxA.refreshList();
  assert.strictEqual(idxA.data.lockedList.length, 2, '此时应有 2 场已定档约局');
  assert.strictEqual(idxA.data.openList.length, 1, '此时应有 1 场进行中约局');

  idxA.onToggleEditList();
  assert.strictEqual(idxA.data.editingList, true);
  phoneA.hooks.modalConfirm = () => true;
  idxA.onTapDeleteCard({ currentTarget: { dataset: { id: manualRoomId, title: '老友手输地点局' } } });
  await sleep(60);
  await idxA.refreshList();
  assert.strictEqual(idxA.data.lockedList.length, 1, '首页管理删除后应剩余 1 场已定档约局');

  // 手机 A 通过首页「长按卡片 -> ActionSheet 删除」删除 longPressRoom
  phoneA.hooks.actionSheetTapIndex = () => 0;
  phoneA.hooks.modalConfirm = () => true;
  idxA.onLongPressCard({ currentTarget: { dataset: { id: longPressRoom.id, title: '长按删除测试局' } } });
  await sleep(60);
  await idxA.refreshList();
  assert.strictEqual(idxA.data.openList.length, 0, '首页长按删除后进行中列表应为 0');

  // 手机 A 在 pages/room 通过顶栏菜单「删除这场约局」删除 gatheringId
  const roomA = phoneA.mountPage('pages/room/room.js', { id: encodeURIComponent(gatheringId) });
  await sleep(60);
  phoneA.hooks.actionSheetTapIndex = (opt) => opt.itemList.indexOf('删除这场约局');
  phoneA.hooks.modalConfirm = () => true;
  roomA.onOpenRoomTools();
  await sleep(60);

  // 等待手机 B 的 watcher 在下一轮询周期收到 onNotFound
  for (let i = 0; i < 20; i++) {
    if (watcherNotFoundTriggered) break;
    await sleep(50);
  }
  directWatcher.close();
  assert.strictEqual(watcherNotFoundTriggered, true, '约局被删除后活跃 watcher 必须收到 onNotFound');

  // 验证首页列表彻底清空
  await idxA.refreshList();
  assert.strictEqual(idxA.data.openList.length, 0);
  assert.strictEqual(idxA.data.lockedList.length, 0);
  assert.strictEqual(idxA.data.hasAnyRoom, false);
  assert.strictEqual(idxA.data.editingList, false, '删光后应自动退出编辑态');

  // 8C. 模拟重启小程序（云端 + 本地双验证）：删光后重启绝不复活任何示例局
  const phoneARestarted = phoneA.restart();
  phoneARestarted.launchApp();
  const idxARestarted = phoneARestarted.mountPage('pages/index/index.js');
  await idxARestarted.refreshList();
  assert.strictEqual(idxARestarted.data.openList.length, 0, '删光重启后绝不可复活进行中示例局');
  assert.strictEqual(idxARestarted.data.lockedList.length, 0, '删光重启后绝不可复活已定档示例局');

  // 8D. 严格校验 onHide / onUnload 释放所有 setInterval 定时器（零泄漏）
  roomA.onHide();
  roomA.onUnload();
  assert.strictEqual(phoneA.activeIntervals.size, 0, 'Phone A 关闭页面后必须 0 个活跃 setInterval');
  assert.strictEqual(phoneB.activeIntervals.size, 0, 'Phone B 关闭页面后必须 0 个活跃 setInterval');

  // 8E. 竞态对抗测试：pages/room 在慢网 _bootRoom() 尚未 resolve 时用户立刻退出触发 onUnload()
  // 真实模拟慢网 50ms 查询期间用户在 10ms 时快速返回
  const raceRoom = await repoA.createGathering({
    title: '竞态退出检测局',
    creatorUid: repoA.getClientUid(),
    creatorName: '罗钟杰'
  });
  cloudServer.state.queryDelayMs = 50;
  const racePhone = createVirtualPhone({ name: 'PhoneRace', cloudServer, openid: 'openid_phone_A' });
  racePhone.launchApp();
  const racePage = racePhone.mountPage('pages/room/room.js', { id: encodeURIComponent(raceRoom.id) });
  await sleep(10); // _bootRoom() 仍在 await getGatheringById() 中
  racePage.onHide();
  racePage.onUnload();
  await sleep(120); // 等 _bootRoom() 与 watch() 回调全部结算
  const leakedIntervals = racePhone.activeIntervals.size;
  racePhone.forceCleanupTimers(); // 防止测试进程挂起，但先记录是否泄漏
  cloudServer.state.queryDelayMs = 0;
  await repoA.deleteGathering(raceRoom.id, { operatorUid: repoA.getClientUid() });

  phoneA.forceCleanupTimers();
  phoneB.forceCleanupTimers();
  phoneARestarted.forceCleanupTimers();

  assert.strictEqual(
    leakedIntervals,
    0,
    'BUG(pages/room/room.js:_bootRoom): onUnload 在异步 getGatheringById 返回前触发时，_bootRoom 仍创建 watcher 并泄漏 ' + leakedIntervals + ' 个 setInterval 定时器！'
  );
});

// =========================================================================
// 场景 9 · 隐私隔离 + 已有填写编辑防错位 + 超长高德店名去重 + 离线码坐标保留
// =========================================================================

scenario('场景 9 · 首页多用户隐私隔离 + 已填约局编辑保护 + 超长高德店名去重 + 离线码坐标保真', async () => {
  const cloudServer = createCloudBasePgdocServer({
    failWatch: true,
    failOrderBy: true
  });

  // 1) P1-2 隐私隔离：Phone A 建局后，陌生用户 Phone C 首页严禁看到 Phone A 的约局
  const phoneA = createVirtualPhone({ name: 'PhoneA_Priv', cloudServer, openid: 'openid_priv_A' });
  const phoneC = createVirtualPhone({ name: 'PhoneC_Stranger', cloudServer, openid: 'openid_priv_C' });
  const appA = phoneA.launchApp();
  const appC = phoneC.launchApp();

  const repoA = appA.getRepo();
  const repoC = appC.getRepo();
  repoA.setActiveProfile({ nickname: '发起人甲' });
  repoC.setActiveProfile({ nickname: '朋友丙' });

  const roomA = await repoA.createGathering({
    title: '私密好友局',
    dates: ['2026-12-30', '2026-12-31'],
    mode: 'meal',
    spots: [
      {
        id: 'sp_rcm_priv',
        name: '融创茂',
        subAddress: '红谷滩区 · 南龙蟠街888号',
        latitude: 28.587,
        longitude: 115.802,
        category: 'mall'
      }
    ]
  });

  const listABefore = await repoA.listMyGatherings();
  assert.strictEqual(listABefore.length, 1, '发起人甲首页应看到自己建的局');
  const listCBefore = await repoC.listMyGatherings();
  assert.strictEqual(listCBefore.length, 0, '陌生设备首页绝不可看到他人创建的私密约局');

  // 朋友丙输口令加入后，首页立刻能看到该约局
  const joinedByC = await repoC.getGatheringByCode(roomA.code);
  assert.ok(joinedByC && joinedByC.gathering.id === roomA.id);
  const listCAfterJoin = await repoC.listMyGatherings();
  assert.strictEqual(listCAfterJoin.length, 1, '朋友丙输口令加入后，首页应自动记住并展示该约局');

  // 2) P1-1 已填约局编辑保护（EDGE-02）
  await repoC.submitResponse(roomA.id, {
    nickname: '朋友丙',
    availability: [2, 2, 0, 1, 2, 0],
    spotVotes: { sp_rcm_priv: 2 }
  });

  const editPage = phoneA.mountPage('pages/create/create.js', { editId: encodeURIComponent(roomA.id) });
  await sleep(40);
  assert.strictEqual(editPage.data.isEditMode, true);
  assert.strictEqual(editPage._existingResponseCount, 1);

  // 尝试切换时段模式 -> 必须被保护拦截
  editPage.onSelectMode({ currentTarget: { dataset: { mode: 'hour' } } });
  assert.strictEqual(editPage.data.mode, 'meal', '已有填档时必须拦截切换时段模式');

  // 尝试取消原有日期 -> 必须被保护拦截
  editPage.onToggleDate({ currentTarget: { dataset: { key: '2026-12-30' } } });
  const stillSelected = editPage.data.allDates.find((d) => d.key === '2026-12-30').selected;
  assert.strictEqual(stillSelected, true, '已有填档时必须拦截取消原有日期');

  // 锁局后调用 updateGathering -> 必须返回 ROOM_LOCKED
  await repoA.lockDecision(roomA.id, { timeTitle: '周四 晚上' }, { operatorUid: repoA.getClientUid() });
  const editLocked = await repoA.updateGathering(roomA.id, { title: '锁后改名' }, { operatorUid: repoA.getClientUid() });
  assert.strictEqual(editLocked.ok, false);
  assert.strictEqual(editLocked.code, 'ROOM_LOCKED');

  // 发起人删除后，朋友丙刷新首页应自动清除已删记录
  await repoA.deleteGathering(roomA.id, { operatorUid: repoA.getClientUid() });
  const listCAfterDelete = await repoC.listMyGatherings();
  assert.strictEqual(listCAfterDelete.length, 0, '发起人删除后，朋友丙首页应自动清理已删约局');

  // 3) P2-1 超 20 字高德店名去重与勾选态匹配
  const longName22 = '海底捞火锅红谷滩万象城购物中心三楼旗舰店甲乙';
  const picker = phoneA.mountComponent(
    'components/place-picker/place-picker.js',
    {
      visible: true,
      mode: 'multi',
      selectedSpots: [{ id: 'spot_u_1', name: longName22 }],
      maxSelect: 12,
      safeBottom: 34
    },
    {}
  );
  const decoratedLong = picker._decorateResults(
    [
      {
        id: 'amap_tip_0_long',
        name: longName22,
        subAddress: '红谷滩区 · 学府大道388号',
        latitude: 28.66,
        longitude: 115.81,
        category: 'food'
      }
    ],
    picker.data.draftSpots
  );
  assert.strictEqual(decoratedLong[0].isSelected, true, '超过 20 字的高德 POI 必须与已选列表精准去重高亮 ✓');
  picker.detach();

  // 4) P2-5 离线短口令往返完整保留高德地点坐标与 subAddress
  const codec = phoneA.loadModule('utils/codec.js');
  const encoded = codec.encodeResponseCode({
    gatheringId: 'g_offline_geo',
    roomCode: 'GEO123',
    clientUid: 'u_geo_1',
    nickname: '小陈',
    availability: [2, 1, 0],
    newSpots: [
      {
        id: 'sp_geo_1',
        name: '蛙喔牛蛙(融创茂店)',
        district: '江西省南昌市红谷滩区',
        address: '南龙蟠街666号',
        subAddress: '红谷滩区 · 融创茂3楼',
        latitude: 28.5871,
        longitude: 115.8021,
        category: 'food'
      }
    ]
  });
  const decoded = codec.decodeResponseCode(encoded);
  assert.strictEqual(decoded.ok, true);
  assert.strictEqual(decoded.data.newSpots[0].subAddress, '红谷滩区 · 融创茂3楼');
  assert.strictEqual(decoded.data.newSpots[0].latitude, 28.5871);
  assert.strictEqual(decoded.data.newSpots[0].longitude, 115.8021);
  assert.strictEqual(decoded.data.newSpots[0].category, 'food');

  phoneA.forceCleanupTimers();
  phoneC.forceCleanupTimers();
});

// =========================================================================
// 执行全部 9 大端到端场景
// =========================================================================

async function main() {
  console.log('============================================================');
  console.log(' 《齐了么》v2.0 端到端全链路（E2E）CRUD 与双机协同自动化测试');
  console.log('============================================================');

  let passed = 0;
  let failed = 0;
  const failures = [];
  const startAll = Date.now();

  for (let i = 0; i < scenarios.length; i++) {
    const sc = scenarios[i];
    const t0 = Date.now();
    try {
      await sc.fn();
      const dt = Date.now() - t0;
      passed++;
      console.log('  [PASS] ' + sc.title + ' (' + dt + 'ms)');
    } catch (err) {
      const dt = Date.now() - t0;
      failed++;
      failures.push({ title: sc.title, err });
      console.error('  [FAIL] ' + sc.title + ' (' + dt + 'ms)');
      console.error('         ' + (err && err.message ? err.message : String(err)));
    }
  }

  // 兜底确保异常失败路径也不遗留游离定时器
  if (shared.phoneA) shared.phoneA.forceCleanupTimers();
  if (shared.phoneB) shared.phoneB.forceCleanupTimers();

  const totalMs = Date.now() - startAll;
  console.log('------------------------------------------------------------');
  console.log(' 总场景: ' + scenarios.length + ' | 通过: ' + passed + ' | 失败: ' + failed + ' | 总耗时: ' + totalMs + 'ms');
  console.log('============================================================');

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('未捕获测试运行器异常:', err);
  process.exitCode = 1;
});
