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

from urllib.parse import urljoin
for href in sorted({h for h, _ in links if "eskiler" in h}):
    kalip = re.sub(r"https?://[^/]+", "", href)
    if not href.split("?")[0].endswith(".htm"):
        print("atlanan", kalip)
        continue
    try:
        alt = ozelge.http(urljoin(ozelge.RG, href))
    except Exception as e:
        print("alt sayfa alınamadı", kalip, type(e).__name__)
        continue
    al = re.findall(r'<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', alt, re.S)
    uzun = [h for h, i in al if len(ozelge.strip_tags(i)) >= 10]
    print("alt sayfa", kalip, "uzunluk", len(alt), "bağlantı", len(al), "uzun-başlıklı", len(uzun),
          "eskiler içeren", sum("eskiler" in h for h in uzun), "göreli .htm", sum(h.endswith(".htm") and "/" not in h for h in uzun))

# Sitenin kendi (herkese açık) betiğindeki veri uçları ve günün başlıkları
for m in re.finditer(r"ajax|\$\.get|\$\.post|url\s*:", page):
    print("uç", " ".join(page[max(0, m.start() - 60):m.start() + 160].split())[:220])
for href, inner in links:
    if "eskiler" in href:
        print("başlık", ozelge.strip_tags(inner)[:150])

# Günün tam fihristi ayrı bir sayfada mı? Aday adresleri say.
import datetime
for geri in (0, 1, 2):
    g = datetime.datetime.utcnow() + datetime.timedelta(hours=3) - datetime.timedelta(days=geri)
    for aday in (f"eskiler/{g:%Y}/{g:%m}/{g:%Y%m%d}.htm", f"fihrist?tarih={g:%Y-%m-%d}"):
        try:
            alt = ozelge.http(ozelge.RG + aday)
        except Exception as e:
            print("aday alınamadı", aday, type(e).__name__, str(e)[:60])
            continue
        al = re.findall(r'<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', alt, re.S)
        print("aday", aday, "uzunluk", len(alt), "bağlantı", len(al),
              "uzun-başlıklı", sum(len(ozelge.strip_tags(i)) >= 10 for _, i in al),
              "eskiler geçişi", alt.count("eskiler"), ".htm geçişi", alt.count(".htm"))
for m in re.finditer(r"fihrist", page):
    print("fihrist bağlamı", " ".join(page[max(0, m.start() - 80):m.start() + 120].split())[:200])
