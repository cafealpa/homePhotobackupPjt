"""Build the local gazetteer from GeoNames cities500.zip and optional country extracts."""
import argparse
import gzip
import re
import zipfile
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archives", type=Path, nargs="+")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    places = {}
    for archive in args.archives:
        with zipfile.ZipFile(archive) as source:
            data = next(n for n in source.namelist() if re.fullmatch(r"(cities500|[A-Z]{2})\.txt", n))
            with source.open(data) as rows:
                for row in rows:
                    fields = row.decode("utf-8").split("\t")
                    if data != "cities500.txt" and fields[7] not in {
                        "PPL", "PPLX", "PPLA", "PPLA2", "PPLA3", "PPLA4", "RSTN", "MTRO", "MUS", "PRK"
                    }:
                        continue
                    name = next((n for n in fields[3].split(",") if re.fullmatch(r"[가-힣][가-힣 0-9·-]*", n)), fields[1])
                    places[fields[0]] = (round(float(fields[4]), 5), round(float(fields[5]), 5), name)
    args.output.mkdir(parents=True, exist_ok=True)
    bands = [[] for _ in range(12)]
    for lat, lon, name in sorted(set(places.values())):
        bands[int((lon + 180) // 30) % 12].append(f"{lat}\t{lon}\t{name}\n")
    for i, rows in enumerate(bands):
        with (args.output / f"{i}.tsv.gz").open("wb") as out:
            with gzip.GzipFile(fileobj=out, filename="", mode="wb", mtime=0) as compressed:
                compressed.write("".join(rows).encode("utf-8"))


if __name__ == "__main__":
    main()
