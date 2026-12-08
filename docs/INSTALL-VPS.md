# Instalación nativa en un VPS (sin Docker)

Manual para instalar **voip-manager completo en un solo servidor Linux sin contenedores**: MariaDB, Asterisk 20
compilado desde fuente con `app_audiofork`, el esquema Realtime con Alembic, la API con el frontend y nginx como
proxy inverso con HTTPS. Es la opción recomendada cuando Asterisk atiende teléfonos o carriers por Internet: el rango
RTP se abre directamente en el firewall del sistema y no hay que publicar miles de puertos UDP en Docker.

Probado sobre **Debian 12** y **Ubuntu 24.04**. Los comandos se ejecutan como root (o con `sudo`).

## 1. Qué se instala y cómo queda

```
Internet ──443──► nginx ──► 127.0.0.1:3000 voip-manager (Node 24, systemd, usuario voipmanager)
                                   │ mysql2                 │ AMI 127.0.0.1:5038
                                   ▼                        ▼
                                MariaDB ◄── ODBC ──── Asterisk 20 (systemd, usuario asterisk)
                              127.0.0.1:3306               │ SIP 5060, RTP 10000-20000 (firewall)
                                                           └── app_audiofork ──► ws://127.0.0.1:3000/ws/audiofork/…
/etc/asterisk            configuración estática, hints BLF y archivos editables desde la web
/var/lib/asterisk/moh    música en espera (subida desde la web)
/var/log/asterisk/full   log que lee la pestaña Logs
```

Los archivos de apoyo de este manual están en `deploy/native/` del repositorio:

| Archivo | Destino en el servidor |
|---|---|
| `voip-manager.env.example` | `/etc/voip-manager/voip-manager.env` |
| `voip-manager.service` | `/etc/systemd/system/voip-manager.service` |
| `asterisk.service` | `/etc/systemd/system/asterisk.service` |
| `nginx-voip-manager.conf` | `/etc/nginx/sites-available/voip-manager` |
| `asterisk-logrotate` | `/etc/logrotate.d/asterisk` |
| `patch-audiofork.sh` | parches para compilar `app_audiofork` |
| `../asterisk-templates/*` | plantillas de `/etc/asterisk` y `/etc/odbc.ini` |

Valores que usarás a lo largo del manual (ajústalos a tu caso):

```bash
export DOMAIN=voip.ejemplo.com          # nombre público del servidor (para nginx y el certificado)
export DB_NAME=asterisk DB_USER=asterisk
export DB_PASSWORD="$(openssl rand -base64 24 | tr -d '/+=')"
export AMI_USER=voipmanager
export AMI_SECRET="$(openssl rand -base64 24 | tr -d '/+=')"
export DB_HOST=127.0.0.1 DB_PORT=3306
echo "DB_PASSWORD=$DB_PASSWORD  AMI_SECRET=$AMI_SECRET"   # guárdalos: los necesitarás en el paso 8
```

Requisitos: 2 vCPU, 4 GB de RAM, 25 GB de disco, IP pública fija y un dominio que apunte a ella (necesario para el
certificado de Let's Encrypt; sin dominio se puede usar un certificado autofirmado, ver 9.3).

## 2. Preparación del sistema

```bash
apt update && apt full-upgrade -y
apt install -y build-essential git curl wget gnupg ca-certificates ufw fail2ban logrotate \
               python3 python3-venv python3-pip ffmpeg
timedatectl set-timezone America/Mexico_City
hostnamectl set-hostname "$DOMAIN"
```

Firewall. Abre solo lo necesario; AMI (5038) y MariaDB (3306) nunca se exponen porque escuchan en localhost.

```bash
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 5060/udp
ufw allow 5060/tcp
ufw allow 10000:20000/udp      # mismo rango que rtp.conf
# ufw allow 8089/tcp           # solo si usarás WebRTC (transporte wss)
ufw enable
```

Si los teléfonos o carriers están en redes conocidas, limita 5060 a ellas (`ufw allow from 203.0.113.0/24 to any port 5060`).
`fail2ban` trae un filtro para Asterisk; se activa en el paso 6.5.

## 3. MariaDB

```bash
apt install -y mariadb-server
mariadb-secure-installation        # contraseña de root, quitar anónimos, deshabilitar root remoto
```

MariaDB en Debian/Ubuntu escucha solo en `127.0.0.1` por defecto; compruébalo en `/etc/mysql/mariadb.conf.d/50-server.cnf`
(`bind-address = 127.0.0.1`). Crea la base y el usuario:

```bash
mariadb <<SQL
CREATE DATABASE IF NOT EXISTS ${DB_NAME} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS '${DB_USER}'@'localhost' IDENTIFIED BY '${DB_PASSWORD}';
GRANT ALL PRIVILEGES ON ${DB_NAME}.* TO '${DB_USER}'@'localhost';
FLUSH PRIVILEGES;
SQL
mariadb -u"$DB_USER" -p"$DB_PASSWORD" -e "SELECT 1" "$DB_NAME"
```

## 4. unixODBC y el conector de MariaDB

Asterisk no habla con MariaDB directamente: lo hace por ODBC (`res_odbc` + `res_config_odbc`). Instala el driver
**antes** de compilar Asterisk, porque `./configure` detecta `unixodbc-dev` para construir esos módulos.

```bash
apt install -y unixodbc unixodbc-dev odbc-mariadb
odbcinst -q -d                     # debe listar [MariaDB Unicode]
```

DSN del sistema a partir de la plantilla del repositorio (la clonamos ahora para tener las plantillas a mano):

```bash
git clone https://github.com/uribes78/voip-manager.git /opt/voip-manager
cd /opt/voip-manager && git checkout "$(git describe --tags --abbrev=0)"   # última versión publicada
apt install -y gettext-base          # envsubst
envsubst '${DB_HOST} ${DB_PORT} ${DB_NAME}' < /opt/voip-manager/deploy/asterisk-templates/odbc.ini > /etc/odbc.ini
isql -v asterisk "$DB_USER" "$DB_PASSWORD" <<< "select 1;"    # "Connected!" confirma ODBC → MariaDB
```

## 5. Asterisk 20 desde el código fuente

### 5.1 Dependencias y descarga

```bash
cd /usr/src
wget https://downloads.asterisk.org/pub/telephony/asterisk/asterisk-20-current.tar.gz
tar xzf asterisk-20-current.tar.gz
cd asterisk-20.*/
contrib/scripts/install_prereq install        # instala todas las dependencias de compilación
```

Asterisk 20 es LTS (soporte hasta 2027). Asterisk 22 LTS también funciona con esta plataforma; cambia `20` por `22`.

### 5.2 Configurar y seleccionar módulos

```bash
./configure --with-jansson-bundled --with-pjproject-bundled
make menuselect.makeopts
menuselect/menuselect \
  --enable res_odbc --enable res_config_odbc --enable cdr_adaptive_odbc --enable func_odbc \
  --enable res_http_websocket --enable res_pjsip --enable app_queue --enable res_musiconhold \
  --enable res_parking --enable func_presencestate --enable app_confbridge \
  --enable CORE-SOUNDS-ES-WAV --enable CORE-SOUNDS-EN-WAV --enable MOH-OPSOUND-WAV \
  --disable chan_sip --disable cdr_csv --disable cdr_custom --disable cel_custom \
  menuselect.makeopts
menuselect/menuselect --list-options menuselect.makeopts | grep -E "res_odbc|res_config_odbc|cdr_adaptive_odbc|res_http_websocket"
```

Los cuatro módulos del último comando deben aparecer marcados con `+`. Si `res_odbc` no aparece, falta `unixodbc-dev`
(paso 4); vuelve a ejecutar `./configure`.

### 5.3 Compilar e instalar

```bash
make -j"$(nproc)"
make install
make samples            # configuración de ejemplo en /etc/asterisk (se sobreescribirá parcialmente en el paso 6)
make install-logrotate  # opcional; usaremos nuestro logrotate en el paso 6.4
ldconfig
```

### 5.4 Usuario, permisos y servicio

```bash
groupadd -f asterisk
useradd -r -d /var/lib/asterisk -g asterisk -s /usr/sbin/nologin asterisk 2>/dev/null || true
chown -R asterisk:asterisk /etc/asterisk /var/lib/asterisk /var/log/asterisk /var/spool/asterisk /var/run/asterisk 2>/dev/null || true
mkdir -p /var/run/asterisk && chown asterisk:asterisk /var/run/asterisk
```

En `/etc/asterisk/asterisk.conf` descomenta y ajusta dentro de `[options]`:

```
runuser = asterisk
rungroup = asterisk
```

Servicio systemd (Asterisk desde fuente no trae uno para Debian):

```bash
cp /opt/voip-manager/deploy/native/asterisk.service /etc/systemd/system/asterisk.service
systemctl daemon-reload
systemctl enable asterisk      # todavía no lo arranques: faltan el esquema y la configuración
```

## 6. Esquema Realtime y archivos de configuración

### 6.1 Esquema con Alembic

Asterisk incluye las migraciones oficiales del esquema Realtime en `contrib/ast-db-manage`. Se ejecutan con Alembic en
un entorno virtual de Python:

```bash
python3 -m venv /opt/ast-db-manage-venv
/opt/ast-db-manage-venv/bin/pip install --upgrade pip "alembic>=1.13" "sqlalchemy>=2" pymysql cryptography
cd /usr/src/asterisk-20.*/contrib/ast-db-manage
for ini in config cdr; do
  sed "s#^sqlalchemy.url.*#sqlalchemy.url = mysql+pymysql://${DB_USER}:${DB_PASSWORD}@127.0.0.1:3306/${DB_NAME}#" \
      "${ini}.ini.sample" > "${ini}.ini"
  /opt/ast-db-manage-venv/bin/alembic -c "${ini}.ini" upgrade head
done
mariadb -u"$DB_USER" -p"$DB_PASSWORD" "$DB_NAME" -e "SHOW TABLES" | grep -E "^(ps_endpoints|queues|extensions|cdr|musiconhold)$"
```

Las cinco tablas deben aparecer. Conserva `config.ini` y `cdr.ini` (con permisos 600): al actualizar Asterisk se vuelve
a ejecutar `alembic upgrade head` con la nueva fuente.

### 6.2 Archivos que no soportan Realtime

Asterisk lee de la base de datos los endpoints PJSIP, colas, dialplan, música en espera y CDR, pero el resto de su
configuración sigue en archivos. El servicio los administra desde la web (**Configuración → Archivos de Asterisk**),
pero el primer juego debe existir antes de arrancar. Las plantillas del repositorio ya traen todo lo necesario:

| Archivo | Para qué |
|---|---|
| `res_odbc.conf` | conexión ODBC `asterisk` hacia MariaDB |
| `extconfig.conf` | qué familias se leen por Realtime (ps_*, queues, extensions, musiconhold) |
| `sorcery.conf` | indica a PJSIP que endpoints, auths, aors, contactos, identify y registros vienen de Realtime |
| `pjsip.conf` | transportes UDP/TCP/WSS y opciones globales |
| `extensions.conf` | contextos con `switch => Realtime/...` y los hints BLF que genera el servicio |
| `cdr.conf`, `cdr_adaptive_odbc.conf` | CDR en la tabla `cdr` |
| `queues.conf`, `musiconhold.conf` | opciones generales; las clases y colas viven en la base |
| `manager.conf` | usuario AMI del servicio, solo desde localhost |
| `modules.conf` | precarga de ODBC y módulos que no se usan |
| `logger.conf`, `rtp.conf` | log `full` y rango RTP 10000-20000 |
| `features.conf`, `res_parking.conf` | códigos de función y parking (se editan desde la web; quedan los de `make samples`) |

```bash
cd /opt/voip-manager/deploy/asterisk-templates
for f in *.conf; do
  envsubst '${DB_HOST} ${DB_PORT} ${DB_NAME} ${DB_USER} ${DB_PASSWORD} ${AMI_USER} ${AMI_SECRET} ${EXTERNAL_ADDRESS} ${LOCAL_NET}' \
    < "$f" > "/etc/asterisk/$f"
done
chown asterisk:asterisk /etc/asterisk/*.conf
chmod 640 /etc/asterisk/res_odbc.conf /etc/asterisk/manager.conf     # contienen contraseñas
```

Revisa dos cosas en `/etc/asterisk/pjsip.conf`:

- Si el VPS tiene su IP pública directamente en la interfaz, no hace falta nada más. Si está detrás de NAT (IP privada
  con NAT 1:1), agrega en `[transport-udp]`: `external_media_address=IP.PUBLICA`, `external_signaling_address=IP.PUBLICA`
  y `local_net=RED.PRIVADA/MASCARA`.
- `manager.conf` de la plantilla escucha en `0.0.0.0` y restringe por `permit`; en un VPS cámbialo a `bindaddr=127.0.0.1`
  y deja solo `permit=127.0.0.1/255.255.255.255`.

### 6.3 Arrancar y verificar

```bash
systemctl start asterisk
sleep 3
asterisk -rx "core show version"
asterisk -rx "odbc show"                      # Connected: Yes
asterisk -rx "pjsip show transports"          # transport-udp 0.0.0.0:5060
asterisk -rx "manager show user $AMI_USER"
asterisk -rx "realtime load ps_endpoints id test" ; true   # sin error de "Failed to load" = Realtime funciona
```

Si `odbc show` no conecta, prueba `isql -v asterisk ...` (paso 4) y revisa `/var/log/asterisk/full`.

### 6.4 Rotación de logs

```bash
cp /opt/voip-manager/deploy/native/asterisk-logrotate /etc/logrotate.d/asterisk
```

### 6.5 fail2ban para SIP

```bash
cat > /etc/fail2ban/jail.d/asterisk.local <<'JAIL'
[asterisk]
enabled  = true
port     = 5060,5061
logpath  = /var/log/asterisk/full
maxretry = 5
bantime  = 1h
JAIL
systemctl restart fail2ban
```

El log `full` de las plantillas incluye el canal `security`, que es el que fail2ban analiza.

## 7. app_audiofork (escucha en vivo)

El módulo reenvía el audio de un canal por WebSocket; el servicio lo usa para la escucha desde el navegador. La fuente
publicada necesita dos parches (los mismos que aplica la imagen Docker del repositorio) y se compila contra el árbol de
fuentes de Asterisk, que ya tienes en `/usr/src`.

```bash
cd /usr/src
git clone https://github.com/hosseinhunta/asterisk-audiofork.git
/opt/voip-manager/deploy/native/patch-audiofork.sh /usr/src/asterisk-audiofork/app_audiofork.c
cd /usr/src/asterisk-audiofork
ASTTOP=$(ls -d /usr/src/asterisk-20.* | head -1)
make ASTTOPDIR="$ASTTOP"
make install ASTTOPDIR="$ASTTOP"
asterisk -rx "module load app_audiofork.so"
asterisk -rx "module show like audiofork"            # Running
asterisk -rx "manager show command AudioFork" | head -3
```

Con `autoload=yes` en `modules.conf` el módulo se carga en cada arranque. Requiere `res_http_websocket`, `codec_ulaw`,
`codec_alaw` y `codec_g722` (incluidos en la selección del paso 5.2).

## 8. Node.js 24 y la aplicación

### 8.1 Node y usuario del servicio

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt install -y nodejs
node -v                         # v24.x
useradd -r -m -d /var/lib/voip-manager -s /usr/sbin/nologin -G asterisk voipmanager
```

El servicio corre como `voipmanager`, miembro del grupo `asterisk`, para poder escribir en `/etc/asterisk` (editor de
archivos, hints BLF) y en la música en espera, y leer el log:

```bash
chmod -R g+rwX /etc/asterisk /var/lib/asterisk/moh
find /etc/asterisk /var/lib/asterisk/moh -type d -exec chmod g+s {} +    # lo nuevo hereda el grupo asterisk
chmod g+rX /var/log/asterisk && chmod g+r /var/log/asterisk/full
```

### 8.2 Compilar

```bash
cd /opt/voip-manager
chown -R voipmanager:asterisk /opt/voip-manager
sudo -u voipmanager -H bash -c 'cd /opt/voip-manager && npm ci && npm run build && npm prune --omit=dev'
```

`npm run build` compila el paquete compartido, la API (`apps/api/dist`) y el frontend (`apps/web/dist`), que la API sirve
desde la misma dirección.

### 8.3 Variables de entorno

```bash
mkdir -p /etc/voip-manager
cp /opt/voip-manager/deploy/native/voip-manager.env.example /etc/voip-manager/voip-manager.env
sed -i "s#^DB_PASSWORD=.*#DB_PASSWORD=${DB_PASSWORD}#; s#^AMI_SECRET=.*#AMI_SECRET=${AMI_SECRET}#; s#^AMI_USER=.*#AMI_USER=${AMI_USER}#; s#^JWT_SECRET=.*#JWT_SECRET=$(openssl rand -base64 48 | tr -d '/+=')#" /etc/voip-manager/voip-manager.env
chown root:voipmanager /etc/voip-manager/voip-manager.env && chmod 640 /etc/voip-manager/voip-manager.env
nano /etc/voip-manager/voip-manager.env     # revisa ALLOWED_IPS (redes de los usuarios de la web)
```

### 8.4 Tablas propias y usuario administrador

```bash
cd /opt/voip-manager/apps/api
sudo -u voipmanager env $(grep -v '^#' /etc/voip-manager/voip-manager.env | xargs) node dist/db/migrate.js
sudo -u voipmanager env $(grep -v '^#' /etc/voip-manager/voip-manager.env | xargs) SEED_ADMIN_PASSWORD='Cambiar.1234' node dist/db/seed.js
```

### 8.5 Servicio systemd

```bash
cp /opt/voip-manager/deploy/native/voip-manager.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now voip-manager
sleep 3
curl -s http://127.0.0.1:3000/api/v1/health
```

La respuesta debe ser `{"status":"ok","db":true,"ami":true,"schema":{"config":true,"cdr":true},...}`. Si `ami` es
`false`, revisa `AMI_SECRET` en `manager.conf` y en el env; si `db` es `false`, `DB_PASSWORD`.

## 9. nginx como proxy inverso con HTTPS

HTTPS no es opcional: la escucha en vivo usa WebAudio y WebSockets, que el navegador solo permite en origen seguro.

### 9.1 Instalar y publicar el sitio

```bash
apt install -y nginx
cp /opt/voip-manager/deploy/native/nginx-voip-manager.conf /etc/nginx/sites-available/voip-manager
sed -i "s/voip.ejemplo.com/${DOMAIN}/g" /etc/nginx/sites-available/voip-manager
ln -sf /etc/nginx/sites-available/voip-manager /etc/nginx/sites-enabled/voip-manager
rm -f /etc/nginx/sites-enabled/default
```

### 9.2 Certificado de Let's Encrypt

El bloque `server` de 443 referencia los certificados, así que primero hay que emitirlos con el sitio de 80 activo:

```bash
apt install -y certbot
# deja temporalmente solo el bloque de 80 activo: comenta el bloque 443 o usa el modo standalone
systemctl stop nginx
certbot certonly --standalone -d "$DOMAIN" --agree-tos -m admin@"$DOMAIN" --non-interactive
systemctl start nginx
nginx -t && systemctl reload nginx
```

Certbot instala un temporizador que renueva solo; nginx debe recargarse tras cada renovación:

```bash
echo 'deploy-hook = systemctl reload nginx' >> /etc/letsencrypt/cli.ini
```

### 9.3 Sin dominio público (certificado autofirmado)

```bash
openssl req -x509 -nodes -days 3650 -newkey rsa:2048 -subj "/CN=${DOMAIN}" \
  -keyout /etc/ssl/private/voip-manager.key -out /etc/ssl/certs/voip-manager.crt
sed -i "s#/etc/letsencrypt/live/${DOMAIN}/fullchain.pem#/etc/ssl/certs/voip-manager.crt#; s#/etc/letsencrypt/live/${DOMAIN}/privkey.pem#/etc/ssl/private/voip-manager.key#" /etc/nginx/sites-available/voip-manager
nginx -t && systemctl reload nginx
```

Los navegadores mostrarán una advertencia la primera vez; impórtalo como confiable en los equipos de los operadores.

### 9.4 Sobre las IPs permitidas

nginx envía `X-Forwarded-For` y la API confía en el proxy (`trustProxy`), así que `ALLOWED_IPS` se evalúa contra la IP
real del usuario, no contra `127.0.0.1`. Si la web debe ser accesible desde cualquier lugar, deja `ALLOWED_IPS` vacío
y protege el acceso con contraseñas fuertes y, si quieres, autenticación básica adicional en nginx.

## 10. Verificación final

```bash
systemctl status mariadb asterisk voip-manager nginx --no-pager | grep -E "●|Active"
asterisk -rx "odbc show" | grep Connected
asterisk -rx "module show like audiofork" | grep Running
curl -sk "https://${DOMAIN}/api/v1/health"
```

Entra a `https://DOMINIO` con `admin` y la contraseña del paso 8.4, cambia la contraseña, crea una extensión y registra
un softphone contra la IP pública del servidor (puerto 5060, usuario y contraseña SIP de la extensión). En el
Dashboard debe aparecer en línea; en **Configuración → Archivos de Asterisk** debes poder guardar `features.conf` y en
**Música en espera** subir un WAV. Una llamada entre dos extensiones debe verse en **Monitor** con la escucha en vivo
disponible.

## 11. Operación

### Actualizar la aplicación

```bash
cd /opt/voip-manager
sudo -u voipmanager -H bash -c 'git fetch --tags && git checkout "$(git describe --tags --abbrev=0 origin/main)" && npm ci && npm run build && npm prune --omit=dev'
cd apps/api && sudo -u voipmanager env $(grep -v '^#' /etc/voip-manager/voip-manager.env | xargs) node dist/db/migrate.js
systemctl restart voip-manager
```

### Actualizar Asterisk

Descarga la nueva fuente en `/usr/src`, repite 5.2 y 5.3 **sin** `make samples`, vuelve a compilar `app_audiofork`
contra el árbol nuevo (paso 7), ejecuta `alembic upgrade head` para `config.ini` y `cdr.ini` (6.1) y reinicia el
servicio `asterisk`.

### Logs

```bash
journalctl -u voip-manager -f          # API
tail -f /var/log/asterisk/full         # Asterisk (también en la pestaña Logs de la web)
asterisk -rvvv                         # consola de Asterisk
```

### Respaldos

```bash
mariadb-dump --single-transaction "$DB_NAME" > /root/backup-$(date +%F).sql
tar czf /root/asterisk-$(date +%F).tgz /etc/asterisk /var/lib/asterisk/moh /etc/voip-manager
```

El servicio guarda copias de cada archivo editado desde la web en `/etc/asterisk/.voip-manager-backups/`.

## 12. Problemas frecuentes

| Síntoma | Causa y solución |
|---|---|
| `odbc show` dice `Connected: No` | `/etc/odbc.ini` o `res_odbc.conf` con credenciales distintas a MariaDB; prueba `isql -v asterisk usuario clave`. |
| `health` responde `ami:false` | `AMI_SECRET` del env no coincide con `manager.conf`, o `bindaddr` no es `127.0.0.1`. `asterisk -rx "manager show user voipmanager"`. |
| La web responde 403 "IP no autorizada" | la IP real del navegador no está en `ALLOWED_IPS`; revisa que nginx envíe `X-Forwarded-For`. |
| Al guardar un archivo: `EACCES` | `voipmanager` no puede escribir en `/etc/asterisk`; repite los `chmod` del paso 8.1. |
| Escuchar en vivo falla con "app_audiofork no cargado" | `asterisk -rx "module load app_audiofork.so"` y revisa que `res_http_websocket` esté cargado. |
| Escuchar conecta pero no se oye nada | la web no está en HTTPS, o `PUBLIC_WS_URL` no apunta a `ws://127.0.0.1:3000`. Revisa `/var/log/asterisk/full` por `[AudioFork]`. |
| Teléfonos registran pero sin audio | rango RTP cerrado en el firewall o NAT sin `external_media_address` en `pjsip.conf`. |
| Los hints BLF no aparecen (`core show hints`) | el contexto de la extensión debe existir en `extensions.conf`; el servicio lo crea al guardar; `dialplan reload`. |
