"""Altın fiyatı kaynaklarını dener; yalnız durum ve fiyatın okunup okunmadığını yazar."""
import json
import urllib.request

KAYNAK = {
    "gold-api XAU": "https://api.gold-api.com/price/XAU",
    "gold-api XAG": "https://api.gold-api.com/price/XAG",
    "stooq XAU": "https://stooq.com/q/l/?s=xauusd&f=sd2t2ohlcv&h&e=csv",
    "stooq XAG": "https://stooq.com/q/l/?s=xagusd&f=sd2t2ohlcv&h&e=csv",
    "yahoo GC=F": "https://query1.finance.yahoo.com/v8/finance/chart/GC=F?interval=1d&range=1d",
    "tmpro /api/altin": "https://tmpro.tmproapp.workers.dev/api/altin",
}
for ad, u in KAYNAK.items():
    try:
        r = urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0 TMPRO-kur"}), timeout=20)
        body = r.read().decode("utf-8", "replace")
        print(ad, r.status, "uzunluk", len(body), "|", " ".join(body.split())[:160])
    except Exception as e:  # noqa: BLE001
        print(ad, "HATA", type(e).__name__, str(e)[:120])
