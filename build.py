#!/usr/bin/env python3
"""Wrap source.html (page fragment) into a full HTML document at docs/index.html."""
src = open('source.html', encoding='utf8').read()
wrap = ('<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
        '<style>html{color-scheme:light}[hidden]{display:none!important}body{margin:0}</style></head><body>')
open('docs/index.html', 'w', encoding='utf8').write(wrap + src + '</body></html>')
print('built docs/index.html')
