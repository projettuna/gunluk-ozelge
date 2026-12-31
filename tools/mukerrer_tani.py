"""Resmî Gazete mükerrer sayı okumasının doğrulaması. Yalnızca sayılar ve bağlantı kalıpları yazılır."""
import collections
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import ozelge  # noqa: E402

page = ozelge.http(ozelge.RG)
ana = [h for h, i in re.findall(r'<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', page, re.S) if "eskiler" in h]
print("ana sayfa eskiler bağlantısı", len(ana), "örnek kalıp", collections.Counter(re.sub(r"\d+", "N", h)[:70] for h in ana).most_common(3))
tarih, ek = ozelge.rg_mukerrer(page)
print("son mükerrer tarihi", tarih, "bağlantı", len(ek))
uzun = [(h, ozelge.strip_tags(i)) for h, i in ek if "eskiler" in h and len(ozelge.strip_tags(i)) >= 10]
print("eskiler + uzun başlık", len(uzun), "vergiyle ilgili", sum(bool(ozelge.RG_KEYWORDS.search(t)) for _, t in uzun))
print("kalıplar", collections.Counter(re.sub(r"\d+", "N", h)[:70] for h, _ in uzun).most_common(5))
