"""Rebuild data/hotel-areas.sqlite with Python 3, pyshp 3 and shapely 2.
Inputs, versions and licenses are in data/hotel-areas.md. No network at runtime.
Usage: python scripts/build-hotel-areas.py NATURAL_EARTH.zip PSGC.zip
"""
import gzip
import hashlib
import json
import re
import sqlite3
import sys
import unicodedata
import zipfile
from pathlib import Path

import shapefile
from shapely.geometry import shape

sources = [Path(p) for p in sys.argv[1:]]
expected = ["efc59726337323058f9446210adc96673179cd344e053666ee3d28cb58ba2b05",
            "ecf499258fd0fb03660af60332a0025aec985fc71076617ea78259715517b974"]
if len(sources) != 2 or [hashlib.sha256(p.read_bytes()).hexdigest() for p in sources] != expected:
    raise SystemExit("Expected the two pinned source archives listed in data/hotel-areas.md")

path = Path(__file__).resolve().parents[1] / "data" / "hotel-areas.sqlite"
db = sqlite3.connect(path.with_suffix(".building"))
db.executescript("""
DROP TABLE IF EXISTS area;
DROP TABLE IF EXISTS names;
CREATE TABLE area(id TEXT PRIMARY KEY, country TEXT, rung TEXT, kind TEXT, title TEXT, parent TEXT,
                  west REAL, south REAL, east REAL, north REAL, lng REAL, lat REAL, geometry BLOB);
CREATE TABLE names(name TEXT, id TEXT, PRIMARY KEY(name,id)) WITHOUT ROWID;
""")

def key(text):
    return " ".join("".join(c for c in unicodedata.normalize("NFKD", text)
                            if not unicodedata.combining(c)).casefold().split())

def add(identity, country, rung, kind, title, parent, geometry, aliases):
    if geometry.is_empty:
        return
    polygons = geometry.geoms if geometry.geom_type == "MultiPolygon" else [geometry]
    rings = [[[[round(x, 5), round(y, 5)] for x, y, *_ in ring.coords]
              for ring in [polygon.exterior, *polygon.interiors]] for polygon in polygons]
    data = json.dumps(rings, separators=(",", ":")).encode()
    point = geometry.representative_point()
    db.execute("INSERT INTO area VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
               (identity, country, rung, kind, title, parent, *geometry.bounds, point.x, point.y,
                gzip.compress(data, compresslevel=6, mtime=0)))
    names = {key(n) for n in [title, *aliases] if isinstance(n, str) and len(n.strip()) >= 2}
    db.executemany("INSERT OR IGNORE INTO names VALUES (?,?)", [(n, identity) for n in sorted(names)])

reader = shapefile.Reader(str(sources[0]))
for record in reader.iterShapeRecords():
    d = record.record.as_dict()
    cc = d["iso_a2"]
    if not re.fullmatch("[A-Z]{2}", cc or "") or cc == "PH":
        continue
    title = d["name_en"] or d["name"]
    aliases = [v for k,v in d.items() if k.startswith("name_") and k not in ("name_len","name_alt")]
    aliases += (d["name_alt"] or "").split("|") + [d["name"], d["iso_3166_2"]]
    geom = shape(record.shape.__geo_interface__).simplify(0.002, preserve_topology=True)
    kind = d["type_en"] or "Region"
    municipal = kind.lower() in {"city", "municipality", "independent city", "metropolitan city",
                                 "capital metropolitan city", "special municipality", "capital city"}
    add("ne:"+d["adm1_code"], cc, "city" if municipal else "province", kind, title, cc, geom, aliases)

labels = {}
with zipfile.ZipFile(sources[1]) as archive:
    for level, folder in enumerate(["country", "regions", "provdists", "municities"], start=1):
        for filename in sorted(archive.namelist()):
            if not filename.startswith("geojson/"+folder+"/") or not filename.endswith(".json"):
                continue
            for feature in json.loads(archive.read(filename))["features"]:
                p = feature["properties"]
                title = p.get(f"adm{level}_en")
                if not title or not feature.get("geometry"):
                    continue
                code = p[f"adm{level}_psgc"]
                parent = ", ".join(labels[p[f"adm{i}_psgc"]] for i in range(level-1,0,-1)
                                   if p.get(f"adm{i}_psgc") in labels)
                labels[code] = title
                kind = {1:"Region", 2:"District" if p["geo_level"]=="Dist" else "Province",
                        3:"City" if p["geo_level"]=="City" else "Municipality",
                        4:"Subdistrict" if p["geo_level"]=="SubMun" else "Barangay"}[level]
                rung = {1:"province", 2:"district" if kind=="District" else "province", 3:"city", 4:"district"}[level]
                base = re.sub(r"\s*\([^()]*\)\s*", " ",title).strip()
                aliases = [base, re.sub(r"^City of | City$", "", base, flags=re.I), re.sub(r"^Barangay ", "", base, flags=re.I)]
                if level == 1:
                    aliases += re.findall(r"\(([^()]*)\)",title)
                add("ph:"+str(code), "PH", rung, kind, title, parent or "PH",
                    shape(feature["geometry"]), aliases)
db.commit()
db.execute("VACUUM")
print(db.execute("SELECT count(*), count(distinct country) FROM area").fetchone())
db.close()
path.with_suffix(".building").replace(path)
