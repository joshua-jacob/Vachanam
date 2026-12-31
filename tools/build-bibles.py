"""Turns eBible.org USFM zips into the small files the app reads.  python3 -I tools/build-bibles.py <folder of zips> <out folder>"""
import gzip, json, re, sys, zipfile
from pathlib import Path

ORDER = "GEN EXO LEV NUM DEU JOS JDG RUT 1SA 2SA 1KI 2KI 1CH 2CH EZR NEH EST JOB PSA PRO ECC SNG ISA JER LAM EZK DAN HOS JOL AMO OBA JON MIC NAM HAB ZEP HAG ZEC MAL MAT MRK LUK JHN ACT ROM 1CO 2CO GAL EPH PHP COL 1TH 2TH 1TI 2TI TIT PHM HEB JAS 1PE 2PE 1JN 2JN 3JN JUD REV".split()
BIBLES = {"ml": "mal", "hi": "hin2017", "ta": "tam2017", "te": "tel2017", "kn": "kanirv", "mr": "mar", "gu": "guj2017", "bn": "benirv", "pa": "pan", "or": "ory", "as": "asmfb", "ur": "urdoucv", "ne": "npiulb", "sa": "sandev", "kjv": "eng-kjv2006"}
SKIP = re.compile(r"\\(id|ide|h\d?|toc\w*|mt\w*|mte\w*|imt\w*|is\w*|ip\w*|io\w*|ili\w*|ib|ie|im\w*|s\d?|sr|ms\d?|mr|r|d|sp|rem|sts|cl|cp|cd|usfm|periph|qa)\b[^\n]*")

def clean(t):
    t = re.sub(r"\\(f|fe|x|ef|ex)\s.*?\\\1\*", "", t, flags=re.S)
    t = re.sub(r"\\fig.*?\\fig\*", "", t, flags=re.S)
    t = re.sub(r"\\(\+?\w+)\s+([^\\|]*)\|[^\\]*\\\1\*", r"\2", t)
    t = re.sub(r"\\\+?\w+\*?", " ", t)
    return re.sub(r"\s+", " ", t).replace("¶", "").strip()

src, out = Path(sys.argv[1]), Path(sys.argv[2])
for code, name in BIBLES.items():
    books, count = {}, 0
    with zipfile.ZipFile(src / f"{name}.zip") as z:
        for n in z.namelist():
            if not n.endswith(".usfm"): continue
            raw = z.read(n).decode("utf-8-sig")
            bid = re.search(r"\\id\s+(\w{3})", raw).group(1)
            if bid not in ORDER: continue
            h = re.search(r"\\h\s+([^\n]+)", raw) or re.search(r"\\toc2\s+([^\n]+)", raw)
            body = SKIP.sub(" ", re.sub(r"\\(f|fe|x)\s.*?\\\1\*", "", raw, flags=re.S))
            chapters = []
            for c in re.split(r"\\c\s+", body)[1:]:
                num, rest = re.match(r"(\d+)(.*)", c, re.S).groups()
                verses = {}
                for v in re.split(r"\\v\s+", rest)[1:]:
                    m = re.match(r"(\d+)\w?(?:\s*[-,–]\s*(\d+)\w?)?\s*(.*)", v, re.S)
                    text = clean(m.group(3))
                    a, b = int(m.group(1)), int(m.group(2) or m.group(1))
                    if text: verses[a] = (verses.get(a, "") + " " + text).strip()
                    # A joined verse (15-16) is stored once; its other numbers point back to it.
                    for k in range(a + 1, b + 1): verses[k] = f"^{a}"
                while len(chapters) < int(num): chapters.append([])
                chapters[int(num) - 1] = [verses.get(i, "") for i in range(1, max(verses or [0]) + 1)]
                count += len(verses)
            books[bid] = {"name": clean(h.group(1)) if h else bid, "chapters": chapters}
    data = json.dumps({"id": name, "books": {b: books[b] for b in ORDER if b in books}}, ensure_ascii=False, separators=(",", ":"))
    assert "\\" not in data.replace('\\"', ""), f"{name}: leftover markup {re.search(r'.{30}[\\\\].{30}', data)}"
    (out / f"{code}.json.gz").write_bytes(gzip.compress(data.encode(), 9, mtime=0))
    empty = sum(1 for b in books.values() for c in b["chapters"] for v in c if not v)
    print(code, name, len(books), "books", count, "verses", empty, "empty |", books["JHN"]["name"], "|", books["JHN"]["chapters"][0][13][:70])
