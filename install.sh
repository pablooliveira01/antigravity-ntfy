#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GEMINI_CFG_DIR="$HOME/.gemini/config"
LOCAL_BIN_DIR="$HOME/.local/bin"
USER_CFG_DIR="$HOME/.config/antigravity-ntfy"
USER_ENV_FILE="$USER_CFG_DIR/.env"
HOOKS_FILE="$GEMINI_CFG_DIR/hooks.json"

mkdir -p "$GEMINI_CFG_DIR" "$LOCAL_BIN_DIR" "$USER_CFG_DIR"
chmod 700 "$USER_CFG_DIR"
chmod +x "$REPO_DIR/bin/agy-notify" "$REPO_DIR/install.sh"

link_idempotent() {
  local src="$1"
  local dst="$2"
  if [ -L "$dst" ] && [ "$(readlink -f "$dst")" = "$(readlink -f "$src")" ]; then
    echo "[ok] symlink ja aponta corretamente: $dst -> $src"
    return 0
  fi
  if [ -e "$dst" ] && [ ! -L "$dst" ]; then
    local backup="${dst}.bak.$(date +%Y%m%d_%H%M%S)"
    mv "$dst" "$backup"
    echo "[backup] arquivo anterior salvo em: $backup"
  fi
  ln -sfn "$src" "$dst"
  echo "[link] $dst -> $src"
}

# 1. Symlinks principais (preserva caminhos esperados pelos hooks e pelo PATH)
link_idempotent "$REPO_DIR/notify-agy.mjs" "$GEMINI_CFG_DIR/notify-agy.mjs"
link_idempotent "$REPO_DIR/bin/agy-notify" "$LOCAL_BIN_DIR/agy-notify"

# 2. Configuracao privada (.env fora do Git)
if [ ! -f "$USER_ENV_FILE" ]; then
  if [ -f "$REPO_DIR/.env" ]; then
    cp "$REPO_DIR/.env" "$USER_ENV_FILE"
    chmod 600 "$USER_ENV_FILE"
    echo "[env] copiado de .env local para $USER_ENV_FILE (chmod 600)"
  else
    cp "$REPO_DIR/.env.example" "$USER_ENV_FILE"
    chmod 600 "$USER_ENV_FILE"
    echo "[env] template criado em $USER_ENV_FILE — edite NTFY_TOPIC antes de testar!"
  fi
else
  echo "[ok] configuracao privada preservada em $USER_ENV_FILE"
fi

# 3. Hooks do Antigravity CLI (~/.gemini/config/hooks.json)
if [ ! -f "$HOOKS_FILE" ]; then
  sed "s|__NOTIFY_AGY_PATH__|$GEMINI_CFG_DIR/notify-agy.mjs|g" \
    "$REPO_DIR/config/hooks.example.json" > "$HOOKS_FILE"
  echo "[hooks] criado $HOOKS_FILE"
elif grep -q "notify-agy.mjs" "$HOOKS_FILE"; then
  echo "[ok] $HOOKS_FILE ja configurado para notify-agy.mjs"
else
  echo "[aviso] $HOOKS_FILE ja existe sem notify-agy.mjs — mescle manualmente usando config/hooks.example.json"
fi

echo ""
echo "Instalacao concluida. Para testar a notificacao no celular/smartwatch:"
echo "  agy-notify done \"Teste de notificacao\" \"antigravity-ntfy\""
