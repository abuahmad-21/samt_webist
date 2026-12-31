#!/usr/bin/env python3
"""Wrap source.html (page fragment) into a full HTML document at docs/index.html."""
import re
src = open('source.html', encoding='utf8').read()
src = re.sub(r'<meta name="claude:viewport-fit-sides"[^>]*>\s*', '', src)
m = re.search(r'<title>(.*?)</title>', src, re.S)
title = (m.group(1).strip() if m else 'سمت')
src = src.replace(m.group(0), '', 1) if m else src
DESC = 'سمت — الحجر الأساس لأي مشروع. فريق عربي متكامل يقدّم كل الخدمات الرقمية: استشارات، تصميم، مونتاج، برمجة، تسويق وهوية بصرية، بسرعة وجودة وشمولية.'
ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='16' fill='%2317191C'/%3E%3Ccircle cx='32' cy='32' r='12' fill='%232d72d9'/%3E%3C/svg%3E"
head = ('<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
        f'<title>{title}</title><meta name="description" content="{DESC}">'
        '<meta name="theme-color" content="#F4F3EE" media="(prefers-color-scheme: light)">'
        '<meta name="theme-color" content="#17191C" media="(prefers-color-scheme: dark)">'
        f'<meta property="og:type" content="website"><meta property="og:title" content="{title} | الحجر الأساس لأي مشروع">'
        f'<meta property="og:description" content="{DESC}"><meta property="og:locale" content="ar_AR">'
        f'<link rel="icon" href="{ICON}">'
        '<style>html{color-scheme:light}[hidden]{display:none!important}body{margin:0}</style></head><body>')
open('docs/index.html', 'w', encoding='utf8', newline='\n').write(head + src + '</body></html>')
print('built docs/index.html')
