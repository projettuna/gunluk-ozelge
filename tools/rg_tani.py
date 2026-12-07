"""Resmî Gazete ana sayfasının bağlantı yapısını sayılarla özetler (içerik yazdırmaz)."""
import collections
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import ozelge

page = ozelge.http(ozelge.RG)
links = re.findall(r'<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', page, re.S)
print("sayfa uzunluğu", len(page), "bağlantı", len(links))
sekil = collections.Counter()
for href, inner in links:
    kalip = re.sub(r"\d+", "N", href.split("?")[0])
    kalip = re.sub(r"https?://[^/]+", "", kalip)
    sekil[(kalip[:60], len(ozelge.strip_tags(inner)) >= 10)] += 1
for (kalip, uzun), n in sekil.most_common(40):
    print(n, "uzun-başlık" if uzun else "kısa", kalip)
for anahtar in ("eskiler", "html-content", "fihrist", "iframe", "data-", ".htm", ".pdf", "api/", "ajax", "fetch("):
    print("geçiş sayısı", anahtar, page.count(anahtar))
