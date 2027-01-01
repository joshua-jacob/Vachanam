"""Collects the programs the engine needs on Android.  python3 -I android/pack.py <out>   (makes <out>/lib/arm64-v8a and <out>/assets/engine.zip)"""
import hashlib, io, lzma, os, posixpath, ssl, struct, subprocess, sys, tarfile, urllib.request, zipfile
from pathlib import Path

here = Path(__file__).resolve().parent
root = here.parent
out = Path(sys.argv[1])
parts = here / "parts"
parts.mkdir(exist_ok=True)
files = []
for line in (here / "parts.txt").read_text().splitlines():
    url, sha = line.split()
    f = parts / url.rsplit("/", 1)[1]
    if not f.exists(): f.write_bytes(urllib.request.urlopen(url, timeout=120).read())
    assert hashlib.sha256(f.read_bytes()).hexdigest() == sha, f"{f.name} is not the file that was tested"
    files.append(f)

def debs(path):
    b, p = path.read_bytes(), 8
    while p < len(b):
        name, n = b[p:p + 16].decode().strip().rstrip("/"), int(b[p + 48:p + 58])
        if name.startswith("data.tar"): return tarfile.open(fileobj=io.BytesIO(lzma.decompress(b[p + 60:p + 60 + n])))
        p += 60 + n + (n & 1)

node = {}
for f in files:
    if f.suffix != ".deb": continue
    t = debs(f)
    m = {posixpath.normpath(x.name): x for x in t.getmembers()}
    for k, x in m.items():
        base = k.split("/usr/", 1)[-1]
        if base != "bin/node" and not (base.startswith("lib/") and ".so" in base and base.count("/") == 1): continue
        while x.issym(): x = m[posixpath.normpath(posixpath.join(posixpath.dirname(posixpath.normpath(x.name)), x.linkname))]
        if x.isfile(): node[posixpath.basename(base)] = t.extractfile(x).read()

def unzip(data):
    """name -> bytes, following the links some zips keep."""
    z = zipfile.ZipFile(io.BytesIO(data)); raw = {}; links = {}
    for i in z.infolist():
        if i.is_dir(): continue
        if (i.external_attr >> 16) & 0o170000 == 0o120000: links[i.filename] = posixpath.normpath(posixpath.join(posixpath.dirname(i.filename), z.read(i).decode()))
        else: raw[i.filename] = z.read(i)
    for k, v in links.items():
        while v in links: v = links[v]
        if v in raw: raw[k] = raw[v]
    return raw

aar = {f.name.split("-")[0]: zipfile.ZipFile(f) for f in files if f.suffix == ".aar"}
J = "jni/arm64-v8a/"
ff = {posixpath.basename(k): v for k, v in unzip(aar["ffmpeg"].read(J + "libffmpeg.zip.so")).items() if ".so" in k}
py = unzip(aar["library"].read(J + "libpython.zip.so"))
pylib = {posixpath.basename(k): v for k, v in py.items() if k.startswith("usr/lib/") and k.count("/") == 2 and ".so" in k}
programs = {"libnode.so": node.pop("node"), "libffmpeg.so": aar["ffmpeg"].read(J + "libffmpeg.so"), "libffprobe.so": aar["ffmpeg"].read(J + "libffprobe.so"), "libpython.so": aar["library"].read(J + "libpython.so"), "libqjs.so": aar["library"].read(J + "libqjs.so")}

def needed(d):
    sho, n = struct.unpack_from("<Q", d, 40)[0], struct.unpack_from("<H", d, 60)[0]
    secs = [struct.unpack_from("<IIQQQQIIQQ", d, sho + 64 * i) for i in range(n)]
    for s in secs:
        if s[1] != 6: continue
        names = secs[s[6]][4]
        for o in range(s[4], s[4] + s[5], 16):
            tag, v = struct.unpack_from("<qQ", d, o)
            if tag == 1: yield d[names + v:d.index(b"\0", names + v)].decode()

# Only the libraries something really asks for.
# Where two bring the same one, the newest: older programs run with it, newer ones need it.
have = {**pylib, **ff, **node}
SYSTEM = {"libc.so", "libm.so", "libdl.so", "liblog.so", "libandroid.so", "libz.so", "libEGL.so", "libGLESv2.so", "libjnigraphics.so", "libmediandk.so", "libOpenSLES.so", "libOpenCL.so", "libvulkan.so", "libcamera2ndk.so", "libnativewindow.so", "libstdc++.so", "libGLESv1_CM.so", "libGLESv3.so", "libaaudio.so"}
libs, missing = {}, set()
todo = [n for d in programs.values() for n in needed(d)] + [n for k, d in py.items() if d[:4] == b"\x7fELF" for n in needed(d)]
while todo:
    n = todo.pop()
    if n in libs or n in SYSTEM: continue
    if n not in have: missing.add(n); continue
    libs[n] = have[n]
    todo += needed(have[n])
print(len(libs), "libraries,", sum(map(len, libs.values())) // 10**6, "MB; not found:", sorted(missing))

lib = out / "lib/arm64-v8a"
lib.mkdir(parents=True, exist_ok=True)
for k, v in programs.items(): (lib / k).write_bytes(v)
(out / "assets").mkdir(exist_ok=True)
import urllib.request as _
cert = next((v for k, v in py.items() if k.endswith("etc/tls/cert.pem")), None)
with zipfile.ZipFile(out / "assets/engine.zip", "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    def put(name, data): z.writestr(zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0)), data, zipfile.ZIP_DEFLATED, 9)
    for k, v in sorted(libs.items()): put("lib/" + k, v)
    for k, v in sorted(py.items()):
        if k.startswith("usr/") and not (k.startswith("usr/lib/") and k.count("/") == 2) and "/test" not in k and "__pycache__" not in k: put("python/" + k[4:], v)
    put("cert.pem", cert)
    put("yt-dlp", aar["library"].read("res/raw/ytdlp"))
    put("fonts.conf", "<?xml version=\"1.0\"?><!DOCTYPE fontconfig SYSTEM \"fonts.dtd\"><fontconfig><dir>/system/fonts</dir></fontconfig>")
    for d in ("bibles", "fonts"):
        for f in sorted((root / "assets" / d).iterdir()): put(f"{d}/{f.name}", f.read_bytes())
    put("server.mjs", (out / "server.mjs").read_bytes())
print("engine.zip", (out / "assets/engine.zip").stat().st_size // 10**6, "MB")
