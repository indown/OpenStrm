#!/bin/sh
# 忘了管理密码：docker exec openstrm reset-password
# docker exec 进来的没有 entrypoint 里设的变量，这里补上同样的默认值；设了 PUID 的照旧用那个身份写库
export CONFIG_DIR="${CONFIG_DIR:-/app/config}" LOG_LEVEL=silent
if [ -n "${PUID:-}" ]; then
  exec su-exec "$PUID:${PGID:-$PUID}" node /app/backend/dist/reset-password.js
fi
exec node /app/backend/dist/reset-password.js
