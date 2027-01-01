# Sicherung und Wiederherstellung

## Eine Sicherung herunterladen

Öffne die Einstellungen und dann Sicherung. Die Seite listet alle Spaces, die Du sichern darfst – dazu brauchst Du Admin-Rechte auf mindestens einem Space. Wähle einen Space und lade sein Archiv herunter. Das Archiv enthält Struktur, Seiten, Versionen und Anhänge des Space – und, soweit der Space Vaults enthält, deren Ordner, Dateien, Versionen, Anhänge und Rollen. Ein Vault wird auch einzeln aufgelistet: mit Admin-Rechten auf einem Vault lädst Du nur diesen Vault herunter, auch wenn die Vault-Funktion für Deinen Tenant ausgeschaltet ist.

## Vaults im Archiv

Markdown-Dateien liegen lesbar im Archiv: jede Datei steht als `.md`-Datei auf ihrem echten Ordnerpfad, daneben eine `.json`-Datei mit Versionen und Schutzangaben. Ein Archiv, das noch keine Vaults kannte, lässt sich weiter einspielen – und löscht niemals vorhandene Vaults.

## Eine Sicherung einspielen

Lade ein Archiv hoch, prüfe die Vorschau, was ersetzt wird, und bestätige mit dem angezeigten Wort. Bevor etwas ersetzt wird, sichert Moniki den heutigen Stand automatisch als Wiederherstellungs-Sicherung.

## Archive sorgfältig behandeln

Ein Sicherungsarchiv enthält Kontodaten inklusive Passwort-Hashes. Behandle die Datei wie ein Passwort: bewahre sie sicher auf und lösche unnötige Kopien.
