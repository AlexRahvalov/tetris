#!/usr/bin/env bash
set -euo pipefail

# Скрипт синхронизации страниц из docs/wiki/ во вкладку GitHub Wiki репозитория.
# Важно: перед первым запуском создайте любую стартовую страницу один раз в веб-интерфейсе
# https://github.com/AlexRahvalov/tetris/wiki (ограничение GitHub: git-репозиторий *.wiki.git
# инициализируется только после создания первой страницы в браузере).

REPO_WIKI_URL="https://github.com/AlexRahvalov/tetris.wiki.git"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="${ROOT_DIR}/docs/wiki"
TMP_DIR="$(mktemp -d)"

cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

echo "Клонируем ${REPO_WIKI_URL}..."
git clone "${REPO_WIKI_URL}" "${TMP_DIR}"

cp "${SRC_DIR}"/*.md "${TMP_DIR}/"
# В GitHub Wiki внутренние ссылки работают без расширения .md
sed -i 's/(\.\/\([^)]*\)\.md)/(\1)/g' "${TMP_DIR}"/*.md

cd "${TMP_DIR}"
git add -A
if git diff --cached --quiet; then
  echo "В GitHub Wiki уже актуальная версия страниц."
  exit 0
fi

git commit -m "docs(wiki): sync scoring, levels, Elo MMR, and leaderboard wiki pages"
git push origin HEAD
echo "Готово! Вики опубликована: https://github.com/AlexRahvalov/tetris/wiki"
