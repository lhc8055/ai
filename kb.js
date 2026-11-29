/**
 * kb.js —— 客服知识库（本地检索 + AI 兜底）
 *
 * 用法：
 *   <script src="./kb.js"></script>
 *   await KB.load('./faq.json');
 *   KB.best('怎么发货')        → {entry, score} | null
 *   KB.context('怎么发货', 3)  → 拼好的参考资料字符串（喂给 AI）
 *
 * faq.json 每条格式：
 *   {
 *     "id": "ship",                       // 唯一标识
 *     "title": "发货时间",                 // 小标题（展示用）
 *     "qs": ["怎么发货", "什么时候发货"],    // 常见问法（越多越准）
 *     "a": "下单后 24 小时内发出…",          // 标准答案（会原样发给用户）
 *     "keywords": ["发货", "物流", "快递"], // 关键词（强命中）
 *     "tags": ["售后"],                    // 分组
 *     "priority": 5                        // 同分时优先（越大越优先）
 *   }
 */
(function (global) {
  'use strict';

  var PUNCT = /[\s,，。！？!?、；;：:"'“”‘’（）()\[\]【】<>《》~·…—\-_/\\|+*=@#$%^&{}]/g;
  var T = { threshold: 0.45, context: 0.24 };

  var DATA = [];
  var INDEX = null;   // 预编译的 bigram 集合

  function norm(s) {
    return String(s == null ? '' : s).toLowerCase().replace(PUNCT, '');
  }

  function grams(s) {
    var out = new Set();
    var n = s.length >= 2 ? 2 : 1;
    for (var i = 0; i + n <= s.length; i++) out.add(s.slice(i, i + n));
    if (!out.size && s) out.add(s);
    return out;
  }

  function buildIndex() {
    INDEX = DATA.map(function (e) {
      var variants = (e.qs || []).concat(e.title ? [e.title] : []);
      return {
        entry: e,
        gramsList: variants.map(function (v) { return grams(norm(v)); }),
        keywords: (e.keywords || []).map(norm).filter(Boolean)
      };
    });
  }

  /** 单条打分：0~1 */
  function score(qNorm, qGrams, item) {
    var best = 0;
    // 1) 问法相似度（双向覆盖率加权，短问句更看“含不含”）
    for (var i = 0; i < item.gramsList.length; i++) {
      var vg = item.gramsList[i];
      var hit = 0;
      qGrams.forEach(function (g) { if (vg.has(g)) hit++; });
      var s1 = hit / Math.max(1, qGrams.size);   // 问句被覆盖多少
      var s2 = hit / Math.max(1, vg.size);       // 样例被覆盖多少
      var s = s1 * 0.72 + s2 * 0.28;
      if (s > best) best = s;
    }
    // 2) 手工关键词强命中
    for (var k = 0; k < item.keywords.length; k++) {
      var kw = item.keywords[k];
      if (kw && qNorm.indexOf(kw) >= 0) {
        var boost = 0.55 + Math.min(0.4, kw.length / 12);
        if (boost > best) best = boost;
      }
    }
    // 3) 完全相同
    if (item.entry.qs && item.entry.qs.some(function (v) { return norm(v) === qNorm; })) best = 1;

    return Math.min(1, best);
  }

  var KB = {
    THRESHOLD: T.threshold,
    DATA: DATA,

    load: function (url) {
      return fetch(url, { cache: 'no-cache' })
        .then(function (r) { return r.json(); })
        .then(function (arr) {
          KB.set(arr);
          return arr.length;
        });
    },

    set: function (arr) {
      DATA = Array.isArray(arr) ? arr.slice() : [];
      KB.DATA = DATA;
      buildIndex();
      return DATA.length;
    },

    /** 返回按分数排序的候选 */
    rank: function (query) {
      var qNorm = norm(query);
      if (!qNorm) return [];
      var qGrams = grams(qNorm);
      var out = INDEX.map(function (item) {
        return { entry: item.entry, score: score(qNorm, qGrams, item) };
      }).filter(function (x) { return x.score > 0; });
      out.sort(function (a, b) {
        if (b.score !== a.score) return b.score - a.score;
        return (b.entry.priority || 0) - (a.entry.priority || 0);
      });
      return out;
    },

    /** 最高分那一条 */
    best: function (query) {
      var r = KB.rank(query);
      return r.length ? r[0] : null;
    },

    /** 是否可以直接用知识库回答（高置信） */
    hit: function (query) {
      var b = KB.best(query);
      return b && b.score >= KB.THRESHOLD ? b : null;
    },

    /** 把相关条目拼成给 AI 的参考资料 */
    context: function (query, topN) {
      var list = KB.rank(query).filter(function (x) { return x.score >= T.context; }).slice(0, topN || 3);
      if (!list.length) return '';
      return list.map(function (x, i) {
        var e = x.entry;
        return (i + 1) + '. ' + (e.title ? '【' + e.title + '】' : '') + '\n问：' + (e.qs && e.qs[0] || '') + '\n答：' + e.a;
      }).join('\n\n');
    },

    size: function () { return DATA.length; }
  };

  global.KB = KB;
  if (typeof module !== 'undefined' && module.exports) module.exports = KB;
})(typeof window !== 'undefined' ? window : globalThis);
