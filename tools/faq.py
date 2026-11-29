#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把「问答文本」转成 faq.json（客服知识库）

用法：
    python3 tools/faq.py 你的问答.txt -o faq.json
    python3 tools/faq.py 你的问答.txt --append        # 追加到现有 faq.json

支持的写法（混着写也行）：

    ### 发货时间
    问：怎么发货
    问：什么时候发货
    答：付款后 24 小时内发出，节假日顺延。

    ---
    问：可以退货吗
    答：支持 7 天无理由退换。
    关键词：退货, 退款
    标签：售后
"""
import json
import re
import sys
import argparse
from pathlib import Path

PUNCT = re.compile(r'[\s,，。！？!?、；;：:"\'“”‘’（）()\[\]【】<>《》~·…—\-_/\\|+*=@#$%^&{}]+')


def slug(text, used):
    base = PUNCT.sub('-', text.strip().lower())[:24].strip('-') or 'item'
    key, i = base, 2
    while key in used:
        key = f'{base}-{i}'
        i += 1
    used.add(key)
    return key


def parse(text):
    """解析成 [{title, qs, a, keywords, tags}]"""
    items, cur = [], None
    tagname, qlist = None, []

    def flush():
        nonlocal cur, tagname, qlist
        if cur and (qlist or cur.get('a')):
            if qlist:
                cur['qs'] = qlist[:12]
            if 'qs' not in cur or not cur['qs']:
                cur['qs'] = [cur.get('title') or cur.get('a', '')[:12]]
            items.append(cur)
        cur, tagname, qlist = None, None, []

    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith('#') or line.startswith('=== ') or set(line) <= set('-=') and len(line) >= 3:
            flush()
            t = line.lstrip('#=-').strip()
            tagname = t or None
            continue

        m = re.match(r'^(问|Q|q)\s*[:：]\s*(.+)$', line)
        if m:
            if cur is None:
                cur = {'title': tagname or m.group(2)[:14], 'a': ''}
            qlist.append(m.group(2).strip())
            continue

        m = re.match(r'^(答|A|a)\s*[:：]\s*(.+)$', line)
        if m:
            if cur is None:
                cur = {'title': tagname or '未命名', 'a': ''}
            cur['a'] = (cur['a'] + '\n' + m.group(2)).strip() if cur.get('a') else m.group(2).strip()
            continue

        m = re.match(r'^(关键词|关键字|key)\s*[:：]\s*(.+)$', line, re.I)
        if m:
            if cur is None:
                cur = {'title': tagname or '未命名', 'a': ''}
            cur['keywords'] = [x.strip() for x in re.split(r'[,，、\s]+', m.group(2)) if x.strip()]
            continue

        m = re.match(r'^(标签|分类|tag)\s*[:：]\s*(.+)$', line, re.I)
        if m:
            if cur is None:
                cur = {'title': tagname or '未命名', 'a': ''}
            cur['tags'] = [x.strip() for x in re.split(r'[,，、\s]+', m.group(2)) if x.strip()]
            continue

        # 兜底：当成答案的续行
        if cur is not None:
            cur['a'] = (cur['a'] + '\n' + line).strip()

    flush()
    return items


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('src')
    ap.add_argument('-o', '--out', default='faq.json')
    ap.add_argument('--append', action='store_true', help='追加到已存在的 faq.json')
    ap.add_argument('--priority', type=int, default=5)
    args = ap.parse_args()

    text = Path(args.src).read_text(encoding='utf-8')
    items = parse(text)

    out = Path(args.out)
    old = []
    if args.append and out.exists():
        old = json.loads(out.read_text(encoding='utf-8'))

    used = {x.get('id') for x in old}
    for it in items:
        it['id'] = slug(it.get('title', ''), used)
        it.setdefault('keywords', [])
        it.setdefault('tags', [])
        it.setdefault('priority', args.priority)
    merged = old + items
    out.write_text(json.dumps(merged, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'解析 {len(items)} 条，写入 {out}（共 {len(merged)} 条）')


if __name__ == '__main__':
    main()
