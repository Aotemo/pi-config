#!/usr/bin/env python3
"""Validate main/sub note word counts and wikilinks under PI_NOTE_ROOT."""
import glob
import os
import re
import sys

def collect_all_note_names(note_root):
    return {
        os.path.splitext(os.path.basename(p))[0]
        for p in glob.glob(os.path.join(note_root, "**", "*.md"), recursive=True)
    }


def check_file(path, all_names):
    txt = open(path, encoding="utf-8").read()
    name = os.path.basename(path)
    is_main = txt.startswith("---\n") and "type: 八股主卡" in txt[:200]
    body = re.sub(r"^---\n.*?\n---\n", "", txt, flags=re.S)
    body_no_mermaid = re.sub(r"```mermaid.*?```", "", body, flags=re.S)
    body_no_code = re.sub(r"```.*?```", "", body_no_mermaid, flags=re.S)

    words_all = len(re.findall(r"[\u4e00-\u9fff]|[A-Za-z0-9_]+", body_no_mermaid))
    words_prose = len(re.findall(r"[\u4e00-\u9fff]|[A-Za-z0-9_]+", body_no_code))

    links = re.findall(r"\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]", txt)
    missing = [l for l in links if l not in all_names]

    issues = []
    if is_main:
        if words_prose < 260 or words_prose > 520:
            issues.append(f"主卡字数偏离目标区间(纯正文={words_prose}, 含代码={words_all}, 建议300-500)")
        for sec in ["## 1 ", "## 2 ", "## 3 ", "## 4 ", "## 5 "]:
            if sec not in txt:
                issues.append(f"缺少章节 {sec.strip()}")
    else:
        if "-" in name and not txt.lstrip().startswith("> 上级主卡：[["):
            issues.append("子卡首行缺少 `> 上级主卡：[[...]]`")

    if missing:
        issues.append(f"断链: {missing}")

    status = "OK" if not issues else "WARN"
    kind = "主卡" if is_main else "子卡/其他"
    print(f"[{status}] ({kind}) {name} | 正文={words_prose}字 含代码={words_all}字 链接={len(links)}")
    for i in issues:
        print(f"   - {i}")
    return len(issues)


def main():
    targets = sys.argv[1:]
    if not targets:
        print("Usage: check_note.py <file1.md> [file2.md ...]")
        sys.exit(1)
    note_root = os.path.expanduser(os.environ.get("PI_NOTE_ROOT", ""))
    if not os.path.isdir(note_root):
        sys.exit("Set PI_NOTE_ROOT to the existing directory that contains 21_八股.")
    all_names = collect_all_note_names(note_root)
    total_issues = 0
    for t in targets:
        total_issues += check_file(t, all_names)
    sys.exit(1 if total_issues else 0)


if __name__ == "__main__":
    main()
