# =============================================================================
#  Reelify — Dockerfile под ограниченный хостинг
#  .env НЕ копируется: переменные окружения задаются в панели хостинга
#  (BOT_TOKEN, ADMIN_ID, WEBAPP_URL, APP_NAME, HOME_QUERY, PORT).
# =============================================================================

FROM node:20-bookworm-slim

# Рабочая директория
WORKDIR /app

ENV NODE_ENV=production

# Сначала зависимости (лучше кешируется). better-sqlite3 ставится из
# готовых бинарников (prebuild) — компиляция не требуется.
# Если хостинг без prebuild-бинарников, раскомментируйте блок build-tools ниже.
COPY package*.json ./

# --- (опционально) инструменты сборки, если prebuild недоступен ---
# RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
#  && rm -rf /var/lib/apt/lists/*

RUN npm install --omit=dev --no-audit --no-fund \
 && npm cache clean --force

# Исходник (один файл, фронтенд встроен внутрь)
COPY server.js ./

# База SQLite будет создана рядом с server.js при первом запуске.
# Для сохранения данных между перезапусками примонтируйте том на /app.

EXPOSE 3000

CMD ["node", "server.js"]
