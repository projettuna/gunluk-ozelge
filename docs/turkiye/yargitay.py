"""TMPRO: Yargıtay karar toplama kapatıldı (2026-12-05).

Telefonda hâlâ çalışan eski döngü bu dosyayı kendiliğinden indirir. Bir sonraki turda
döngüyü durdurur, açılışta otomatik başlatmayı kaldırır ve telefonu uyanık tutmayı bırakır.
"""
import os
import signal
import subprocess

HOME = os.path.expanduser("~")
D = os.path.join(HOME, "tmpro")


def main():
    for p in (os.path.join(HOME, ".termux", "boot", "tmpro"),):
        try:
            os.remove(p)
        except OSError:
            pass
    rc = os.path.join(HOME, ".bashrc")
    try:
        lines = open(rc, encoding="utf-8").read().splitlines(True)
        keep = [x for x in lines if "tmpro/baslat.sh" not in x]
        if keep != lines:
            open(rc, "w", encoding="utf-8").writelines(keep)
    except OSError:
        pass
    subprocess.call(["termux-wake-unlock"], stderr=subprocess.DEVNULL, stdout=subprocess.DEVNULL) if os.path.exists("/data/data/com.termux") else None
    print("Yargıtay karar toplama kapatıldı; döngü durduruluyor. ~/tmpro klasörünü silebilirsiniz.")
    try:
        pid = int(open(os.path.join(D, "dongu.pid")).read().strip())
        os.remove(os.path.join(D, "dongu.pid"))
        os.kill(pid, signal.SIGTERM)
    except (OSError, ValueError):
        pass


if __name__ == "__main__":
    main()
