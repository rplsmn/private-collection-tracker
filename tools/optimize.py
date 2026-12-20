#!/usr/bin/env python3
"""Optimise un build statique en vue d'un transfert pair-à-pair.

Convertit les images PNG/JPEG en WebP (largeur max 500 px par défaut),
copie les autres fichiers tels quels et réécrit les références dans les
fichiers HTML. Stdlib + Pillow (pip install pillow).

Usage :
    python3 tools/optimize.py chemin/vers/dist dist-optimise
    python3 tools/optimize.py dist dist-web --largeur 500 --qualite 82
"""
import argparse
import shutil
import sys
from pathlib import Path

try:
    from PIL import Image
except ImportError:
    sys.exit("Pillow est requis : pip install pillow")

IMAGE_EXTS = {".png", ".jpg", ".jpeg"}
HTML_EXTS = {".html", ".htm"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Dossier du build statique d'origine")
    parser.add_argument("sortie", type=Path, help="Dossier de sortie optimisé")
    parser.add_argument("--largeur", type=int, default=500, help="Largeur max des images")
    parser.add_argument("--qualite", type=int, default=82, help="Qualité WebP (0-100)")
    args = parser.parse_args()

    source = args.source.resolve()
    sortie = args.sortie.resolve()
    if not source.is_dir():
        sys.exit(f"Source introuvable : {source}")
    if sortie == source or source in sortie.parents:
        sys.exit("La sortie doit être en dehors du dossier source.")
    if sortie.exists():
        shutil.rmtree(sortie)

    renamed = {}
    total_before = 0
    total_after = 0

    for path in sorted(source.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(source)
        dest = sortie / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        before = path.stat().st_size
        total_before += before

        if path.suffix.lower() in IMAGE_EXTS:
            dest = dest.with_suffix(".webp")
            with Image.open(path) as img:
                img = img.convert("RGBA") if "A" in img.getbands() else img.convert("RGB")
                if img.width > args.largeur:
                    ratio = args.largeur / img.width
                    img = img.resize(
                        (args.largeur, round(img.height * ratio)),
                        Image.LANCZOS,
                    )
                img.save(dest, "WEBP", quality=args.qualite, method=6)
            renamed[rel.as_posix()] = dest.relative_to(sortie).as_posix()
        else:
            shutil.copy2(path, dest)

        after = dest.stat().st_size
        total_after += after
        if before != after or dest.suffix == ".webp":
            print(f"{rel.as_posix()} : {before // 1024} Ko -> {after // 1024} Ko")

    if renamed:
        for html in sortie.rglob("*"):
            if html.suffix.lower() not in HTML_EXTS:
                continue
            text = html.read_text(encoding="utf-8")
            for old, new in renamed.items():
                text = text.replace(old, new)
            html.write_text(text, encoding="utf-8")
        print(f"\n{len(renamed)} référence(s) réécrite(s) dans les fichiers HTML.")

    print(f"\nTotal : {total_before / 1024 / 1024:.2f} Mo -> {total_after / 1024 / 1024:.2f} Mo")
    print(f"Payload optimisé prêt à envoyer : {sortie}")


if __name__ == "__main__":
    main()
