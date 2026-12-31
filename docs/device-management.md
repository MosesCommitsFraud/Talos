# Geräteverwaltung am Spark

## Persönlicher Zugang für den Hauptadmin

Für einen persönlichen Dateimanager und ein Terminal mit denselben Unix-Rechten `DEVICE_SHELL_USER` auf das Gerätekonto setzen. Nur der unter `TALOS_ADMIN_USER` eingetragene Hauptadmin sieht die Geräteverwaltung. Dateimanager und Terminal verbinden sich beim Öffnen über die bestehende Talos-Sitzung. Im Dateimanager führt der erste Schrägstrich in der Pfadleiste zu `/`. Die Unix-Berechtigungen gelten auch hier. Der Stift öffnet UTF-8-Textdateien bis 1 MiB. Hat sich der Inhalt seit dem Öffnen geändert, lehnt Talos das Speichern ab. Der Editor schreibt direkt in die Datei. Für wichtige Änderungen vorher eine Kopie sichern.

Für die Anmeldung mit dem Talos-Passwort `DEVICE_ADMIN_KEY=/run/device/admin_ed25519` setzen. Auf dem Host in `DEVICE_CONFIG_DIR` einen eigenen Ed25519-Schlüssel mit `ssh-keygen -t ed25519 -f admin_ed25519` erzeugen und als Passphrase das aktuelle Passwort des Talos-Hauptadmins eingeben. Den privaten Schlüssel ausschließlich für den Dienst lesbar machen. Den öffentlichen Schlüssel beim Unix-Konto in `authorized_keys` mit `from="<Docker-Subnetz>",restrict,pty` auf die benötigte Quelle beschränken. Docker vergibt das Subnetz neu, wenn das Netz von Talos neu angelegt wird, etwa nach `docker compose down`. Passt es nicht mehr, lehnt das Gerät den Schlüssel ab, und Talos meldet das beim Verbinden. Das aktuelle Subnetz zeigt `docker network inspect app_default --format '{{(index .IPAM.Config 0).Subnet}}'` (`app` steht für den Projektnamen). `from="172.16.0.0/12"` deckt die üblichen Docker-Netze ab und hält auch danach. Die Datei `known_hosts` wie unten beschrieben einrichten. Das Talos-Passwort entsperrt den Schlüssel im Backend und wird nicht an den SSH-Server gesendet. Der Schlüssel wird beim normalen Login entsperrt und bleibt nur im Arbeitsspeicher der Sitzung. Nach dem Abmelden oder einem Neustart ist eine neue Talos-Anmeldung erforderlich. Ohne `DEVICE_ADMIN_KEY` ist der persönliche Zugang deaktiviert.

Bei einer Änderung des Talos-Passworts auch die Passphrase mit `ssh-keygen -p -f admin_ed25519` auf dem Host anpassen. Ein Passwort-Reset in Talos allein entsperrt keinen bestehenden Schlüssel. Ist die alte Passphrase verloren, den bisherigen öffentlichen Schlüssel entfernen und ein neues Schlüsselpaar einrichten. Bei Verwendung von `sudo` im Terminal gelten weiterhin die Anmelderegeln des Geräts.

Für ausschließlich persönlichen Zugriff `DEVICE_FILE_USER` leer lassen. Dann entfällt die Einrichtung des gemeinsamen Dateikontos. Die Sitzung gehört zum geöffneten Tab und benötigt während der gesamten Dauer eine WebSocket-Verbindung. Bei mehreren Backend-Prozessen müssen die Anfragen einer Sitzung beim selben Prozess ankommen.

## Optionale gemeinsame Freigabe

Unter **Administration → Betrieb → Geräteverwaltung** (`#/admin/device`) verwaltet ausschließlich der angemeldete Hauptadmin die freigegebenen Unix-Verzeichnisse. Die Ansicht zeigt den freien Platz des aktuellen Dateisystems. Die Suche filtert den geöffneten Ordner. Sortieren nach Größe zeigt große Dateien zuerst. Uploads ersetzen keine vorhandenen Dateien. Löschen ist endgültig und auf einzelne Dateien und leere Ordner beschränkt. Spezialdateien und symbolische Links sind in der Liste inaktiv.

Die Geräteverwaltung ist ohne Konfiguration deaktiviert. Sie benötigt Talos mit Anmeldung und HTTPS. Das Gerät muss vom Talos-Backend aus per SSH erreichbar sein. Eine Einbindung des gesamten Host-Dateisystems ist nicht erforderlich.

## Zugriff auf dem Gerät vorbereiten

1. Für die Dateien ein eigenes Unix-Konto wie `talos-files` mit einem eigenen Ed25519-Schlüsselpaar einrichten. Nur der öffentliche Schlüssel kommt in die vom SSH-Server verwendete Schlüsseldatei. Das Konto darf ausschließlich SFTP innerhalb einer Chroot-Umgebung verwenden. Den privaten Schlüssel außerhalb des Projekts unter `/etc/talos/device/id_ed25519` auf dem Docker-Host ablegen, nur für den Talos-Dienst lesbar.
2. Den Server-Schlüssel am Gerät verifizieren. Unter `/etc/talos/device/known_hosts` den Hostnamen aus `DEVICE_HOST` und den öffentlichen Server-Schlüssel eintragen, etwa `host.docker.internal ssh-ed25519 <Base64-Schlüssel>`. Für abweichende Ports lautet das erste Feld `[host.docker.internal]:2222`.
3. Dem Dateikonto nur die vorgesehenen Datenordner freigeben. Ein Beispiel für OpenSSH folgt unten. Die Chroot und alle übergeordneten Verzeichnisse gehören root und sind nur für root beschreibbar. Unterordner wie `/srv/talos-files/exports` können freigegebene Daten per Bind-Mount enthalten. Die Unix-Rechte bestimmen die möglichen Aktionen. Konfiguration, Schlüssel, ausführbare Programme, laufende Datenbanken und die Home-Verzeichnisse von Administratoren außerhalb der Freigabe halten. Vor dem Neuladen die SSH-Konfiguration mit `sshd -t` prüfen und einen bestehenden Verwaltungszugang offenhalten.
4. Für den persönlichen Zugang ein Unix-Konto mit interaktiver Shell und dem oben beschriebenen SSH-Schlüssel einrichten. Für eine reine Ordnerfreigabe `DEVICE_SHELL_USER` und `DEVICE_ADMIN_KEY` leer lassen.

```text
Match User talos-files
    ChrootDirectory /srv/talos-files
    ForceCommand internal-sftp -d /
    AuthenticationMethods publickey
    DisableForwarding yes
    PermitTTY no
Match all
```

## Talos konfigurieren

Beispiel für die Umgebungsvariablen im Compose-Betrieb mit dem HTTPS-Overlay

```dotenv
AUTH_ENABLED=true
SECURE_COOKIES=true
TALOS_HTTPS_HOST=talos.example.org
TALOS_ADMIN_USER=admin
DEVICE_ORIGIN=https://talos.example.org
DEVICE_HOST=host.docker.internal
DEVICE_PORT=22
DEVICE_CONFIG_DIR=/etc/talos/device
DEVICE_FILE_USER=talos-files
DEVICE_SHELL_USER=operator
DEVICE_ADMIN_KEY=/run/device/admin_ed25519
```

`DEVICE_ORIGIN` muss exakt der Browser-Origin entsprechen, inklusive eines abweichenden Ports und ohne abschließenden Schrägstrich. `TALOS_ADMIN_USER` auf den tatsächlichen Benutzernamen des Hauptadmins setzen. Nach einer Umbenennung die Einstellung aktualisieren. Nur dieses Konto kann mit einer aktiven Talos-Admin-Sitzung das Terminal öffnen.

Ein Image mit der Geräteverwaltung verwenden und die bisherigen Compose-Optionen um das Geräte-Overlay ergänzen.

```sh
docker compose -f docker-compose.yml -f docker-compose.https.yml -f docker-compose.device.yml up -d
```

Damit die Geräteverwaltung bei jedem Neustart dabei ist, die Dateien in der `.env` als `COMPOSE_FILE=docker-compose.yml:docker-compose.https.yml:docker-compose.device.yml` eintragen. Danach genügt `docker compose up -d` ohne `-f`. `scripts/update.sh` ergänzt den Eintrag selbst, wenn `DEVICE_ORIGIN` in der `.env` steht und der Ordner `DEVICE_CONFIG_DIR` vorhanden ist.

Bei einer nativen Installation `DEVICE_HOST=127.0.0.1` und die passenden absoluten Pfade in `DEVICE_FILE_KEY` und `DEVICE_KNOWN_HOSTS` setzen. Den Eintrag in der Hostschlüsseldatei anpassen. Ein vorgeschalteter Proxy muss WebSockets unter `/api/admin/device/terminal` und `/api/admin/device/sftp` unterstützen.

Mit dem HTTPS-Overlay stellt Caddy das Zertifikat selbst aus. Browser merken sich eine bestätigte Ausnahme für genau dieses Zertifikat. Nach einem Wechsel öffnen sie aus einer schon geladenen Seite keine WebSockets mehr, und im Protokoll von Talos steht dazu nichts. Dann die Seite neu laden und die Warnung bestätigen. Das Zertifikat gilt deshalb ein Jahr. Ganz ohne Warnung geht es, wenn das Stammzertifikat aus `docker cp talos-caddy:/data/caddy/pki/authorities/local/root.crt .` auf den Rechnern als vertrauenswürdig eingetragen ist.

Zum Prüfen eine Testdatei hochladen, herunterladen und wieder löschen. Bei anderen Admins darf die Geräteverwaltung weder im Menü noch in der Suche erscheinen. Direktzugriffe werden abgewiesen. Das Terminal trennt beim Seitenwechsel, nach zehn Minuten ohne Eingabe oder bei Verlust der Admin-Sitzung. Talos protokolliert Dateiänderungen, Downloads und Terminalöffnungen ohne Terminalinhalt.
