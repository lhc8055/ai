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
  var T = { threshold: 0.36, context: 0.24 };

  var DATA = [];
  var INDEX = null;   // 预编译的 bigram 集合

  // 同义词组：把常见说法折叠成同一个词，意思相近也能命中
  var SYN = [
    ['域名', '网址', '官网', '站点地址'],
    ['特工', '英雄', '角色', '干员'],
    ['排名', '榜单', '排行', '梯级'],
    ['点位', '站位', '架枪点', '卡点'],
    ['皮肤', '枪皮', '外观', '套装'],
    ['人工', '真人', '客服'],
    ['登录', '登陆', '登入'],
    ['收藏', '星标'],
    ['缓存', 'cache'],
  ];

  function canon(s) {
    for (var i = 0; i < SYN.length; i++) {
      var g = SYN[i], head = g[0];
      for (var k = 1; k < g.length; k++) s = s.split(g[k]).join(head);
    }
    return s;
  }

  function norm(s) {
    return canon(String(s == null ? '' : s).toLowerCase().replace(PUNCT, ''));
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
      var norms = variants.map(norm);
      return {
        entry: e,
        gramsList: norms.map(grams),
        charsList: norms.map(function (v) { return v.split(''); }),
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

      // 单字兜底：只对"用词不同但字面高度重合"的短问句生效，避免"帮我写首诗"这种乱命中
      var qChars = qNorm.split('');
      var qU = new Set(qChars);
      var vU = new Set(item.charsList[i] || []);
      var uh = 0;
      qU.forEach(function (ch) { if (vU.has(ch)) uh++; });
      var ratio = uh / Math.max(1, qU.size);
      if (qU.size <= 10 && ratio >= 0.7 && hit >= 1) {
        s = Math.max(s, ratio * 0.72);
      }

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

    /**
     * 把标准答案改写成「影崽」口吻（事实/数字/路径/口径不变）。
     * 失败或超时 → 原样返回标准答案，保证不会因为改写失败而没答案。
     */
    rewrite: async function (api, answer, question, timeoutMs) {
      if (!api || !answer) return answer;
      var sys = [
        '你是瓦研社（无畏契约手游攻略站）的客服「影崽」，语气是玩家兄弟，带一点猫的口癖（偶尔用「喵」）。',
        '任务：把给你的“标准答案”换一种说法讲出来。',
        '硬性要求：',
        '1) 禁止照抄原句，必须换词换语序；但事实、数字、域名、页面名、QQ 号、时间、口径一个字都不能改。',
        '2) 只能 1~2 句，口语，不加 markdown、不加引号、不解释你在做什么。',
        '3) 不能新增标准答案里没有的信息。',
        '示例：标准答案「页面在点位栏目」→「在「点位」那栏里翻一下就找得到喵～」',
        '只输出改写结果本身。'
      ].join('');
      var ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var tm = setTimeout(function () { if (ac) ac.abort(); }, timeoutMs || 9000);
      try {
        var r = await fetch(api, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ac ? ac.signal : undefined,
          body: JSON.stringify({
            messages: [
              { role: 'system', content: sys },
              { role: 'user', content: '问题：' + question + '\n标准答案：' + answer }
            ],
            model: 'glm-4.5-flash',   // 改写用非思考模型，快且不改事实
            stream: false, temperature: 0.85, max_tokens: 260
          })
        });
        clearTimeout(tm);
        if (!r.ok) return answer;
        var j = await r.json();
        var t = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content || '').trim();
        return t || answer;
      } catch (e) {
        clearTimeout(tm);
        return answer;
      }
    },

    size: function () { return DATA.length; }
  };

  global.KB = KB;
  if (typeof module !== 'undefined' && module.exports) module.exports = KB;
})(typeof window !== 'undefined' ? window : globalThis);
