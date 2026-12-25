"""Resmî Gazete alan adının çözümlenmesini dener (yalnızca herkese açık site adresleri ve sayılar yazdırılır)."""
import json
import socket
import ssl
import time
from urllib.request import Request, urlopen

for ad in ("www.resmigazete.gov.tr", "resmigazete.gov.tr", "www.gib.gov.tr", "www.tccb.gov.tr"):
    for deneme in range(3):
        try:
            ips = sorted({a[4][0] for a in socket.getaddrinfo(ad, 443, proto=socket.IPPROTO_TCP)})
            print("sistem", ad, "tamam", ips)
            break
        except Exception as e:  # noqa: BLE001
            print("sistem", ad, "deneme", deneme + 1, type(e).__name__, str(e)[:60])
            time.sleep(2)

ips = []
for doh in ("https://dns.google/resolve?name={}&type=A", "https://cloudflare-dns.com/dns-query?name={}&type=A"):
    for ad in ("www.resmigazete.gov.tr", "resmigazete.gov.tr"):
        try:
            with urlopen(Request(doh.format(ad), headers={"Accept": "application/dns-json"}), timeout=15) as r:
                d = json.loads(r.read())
            a = [x["data"] for x in d.get("Answer", []) if x.get("type") == 1]
            print("doh", doh.split("/")[2], ad, "durum", d.get("Status"), a)
            ips += a
        except Exception as e:  # noqa: BLE001
            print("doh", doh.split("/")[2], ad, type(e).__name__, str(e)[:60])

for ip in sorted(set(ips))[:3]:
    try:
        s = ssl.create_default_context().wrap_socket(socket.create_connection((ip, 443), timeout=15), server_hostname="www.resmigazete.gov.tr")
        s.sendall(b"GET / HTTP/1.1\r\nHost: www.resmigazete.gov.tr\r\nUser-Agent: Mozilla/5.0\r\nConnection: close\r\n\r\n")
        veri = b""
        while True:
            p = s.recv(65536)
            if not p:
                break
            veri += p
        print("ip ile", ip, "uzunluk", len(veri), veri[:15], "eskiler geçişi", veri.count(b"eskiler"))
    except Exception as e:  # noqa: BLE001
        print("ip ile", ip, type(e).__name__, str(e)[:60])
