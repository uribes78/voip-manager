#!/usr/bin/env bash
# Aplica a app_audiofork.c los dos parches que necesita la fuente publicada de
# https://github.com/hosseinhunta/asterisk-audiofork para compilar y no fallar con la opción M (metadatos):
#  1) llave de cierre faltante al final de audiofork_ws_connect()
#  2) json_append_string() espera `struct ast_str **` y se le pasaba `struct ast_str *`
# Uso: ./patch-audiofork.sh /ruta/a/asterisk-audiofork/app_audiofork.c   (usa perl; funciona en Linux y macOS)
set -euo pipefail
f="${1:?Ruta a app_audiofork.c}"
[ -f "$f.orig" ] || cp "$f" "$f.orig"
perl -0pi -e 's/\treturn result;\n\n\/\*\n \* Sleep \(interruptibly\)/\treturn result;\n}\n\n\/*\n * Sleep (interruptibly)/' "$f"
perl -pi -e 's/json_append_string\(buf, /json_append_string(&buf, /g' "$f"
brace=$(perl -0ne 'print scalar(() = /\treturn result;\n}\n\n\/\*\n \* Sleep/g)' "$f")
calls=$(grep -c 'json_append_string(&buf, ' "$f" || true)
if [ "$brace" = "1" ] && [ "$calls" -ge 5 ]; then
  echo "Parches aplicados a $f (llave de cierre: ok, llamadas corregidas: $calls; original en $f.orig)"
else
  echo "Aviso: la fuente no coincide con lo esperado (llave=$brace, llamadas=$calls). Revisa el archivo a mano." >&2
  exit 2
fi
