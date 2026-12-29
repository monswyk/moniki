# Tokens und KI-Zugang

## MCP und API

Öffne die Einstellungen und dann MCP und API. Erstelle ein persönliches Token mit Namen,
Zugriff und optional Ablaufdatum. «Nur lesen» ist vorausgewählt und kann nichts ändern –
«Voller Zugriff» nur, wenn ein Programm wirklich schreiben muss. Das Geheimnis wird genau
einmal angezeigt – kopiere es sofort in Dein Werkzeug; ein Token lässt sich später nur
widerrufen, nie wiederlesen. Mandanten-Admins sehen zusätzlich alle Tokens ihres Mandanten und
können den MCP-Zugang des Mandanten ausschalten; verbundene Clients verlieren ihn sofort.

## Ein MCP-Client verbinden

Moniki spricht MCP (Model Context Protocol). Der Block «Client verbinden» zeigt die Adresse
dieser Instanz mit `/mcp`, den Authorization-Header und einen fertigen Claude-Code-Befehl –
jeweils mit Copy-Button; authentifiziere Dich mit Deinem Token als Bearer-Token. Der Client liest
Inhalte dann wie Du; mit einem Token für vollen Zugriff darf er auch schreiben – ein Token
handelt als Du, darum erstelle eines pro Werkzeug, nimm möglichst nur lesen und widerrufe es,
wenn das Werkzeug wegfällt. Für die normale API funktionieren Tokens auch, wenn MCP
ausgeschaltet ist.

## Claude Desktop verbinden

Claude Desktop verbindet sich über eine Desktop-Erweiterung – ohne Node.js und ohne öffentliche
Adresse. Öffne «MCP und API» in den Einstellungen und lade «Erweiterung herunterladen» (`moniki.mcpb`)
herunter. In Claude Desktop öffnest du Einstellungen > Erweiterungen, fügst die Datei hinzu und
trägst die Adresse deiner Instanz (mit oder ohne `/mcp`) sowie ein Token von der Seite ein. Läuft
Moniki mit einem Zertifikat einer internen Zertifizierungsstelle, zeige in der optionalen
CA-Zertifikats-Einstellung auf die Zertifikatsdatei. Die Erweiterung leitet Anfragen nur weiter –
neue Moniki-Werkzeuge erscheinen ohne neue Erweiterung; mit einem Read-only-Token darf Claude
Desktop nur lesen.

## Vaults verwalten

Öffne die Einstellungen und öffne Vaults, aufgelistet nach Backup; die Seite ist nur für
Tenant-Administratoren sichtbar. Schalte «Vaults im Tenant <name> verwenden» ein – es ist
standardmässig ausgeschaltet. Beim Ausschalten fragt eine kurze Bestätigung: Agents verlieren den
Zugriff, alle Dateien bleiben erhalten. Solange der Schalter aus ist, zeigt die Seite nur den
Schalter und seine Erklärung.

Sind Vaults eingeschaltet, listet die Seite jeden Vault mit Name, Dateianzahl, den Agents mit
Zugriff und der letzten Änderung mit Zeit und Autor. Agents mit Zugriff sind die Benutzer mit einer
Rolle auf dem Vault, Tenant-Administratoren ausgenommen; mehr als drei erscheinen als `+n`. Pro
Vault: Umbenennen, Zugriff verwalten, Exportieren und Löschen – Löschen bestätigt und verschiebt den
Vault in den Vault-Papierkorb, wo du ihn wiederherstellen oder endgültig löschen kannst.

«Neuer Vault» fragt nur nach einem Namen. «Zugriff verwalten» gibt Benutzern und Gruppen die Rolle
admin, editor oder reader und fügt solche Rechte hinzu, ändert und entfernt sie. Wie der Hinweis auf
der Seite sagt: gib jedem Agent einen eigenen Benutzer und ein eigenes Token unter
Einstellungen > MCP und API.

«Ordner importieren» nimmt eine ZIP-Datei oder einen im Browser gewählten Ordner, den der Browser in
ein ZIP verpackt. Das Ziel ist ein neuer oder ein bestehender Vault; zuerst läuft eine Prüfung, dann
wählst du, was mit bestehenden Dateien geschieht: überspringen, ersetzen oder beide behalten. Der
Import zeigt den Fortschritt und endet in einem Bericht.

## Agents und Vaults

Sind Vaults für den Tenant eingeschaltet, arbeitet ein Agent im Vault wie in einem Ordner mit
Dateien. Die Werkzeuge nehmen ein Vault (Name oder Id) und einen Pfad entgegen: `list_vaults`,
`vault_list`, `vault_read`, `vault_write`, `vault_edit`, `vault_append`, `vault_mkdir`, `vault_move`,
`vault_delete` und `vault_restore`, `vault_search`, `vault_backlinks`, `vault_history` und
`vault_read_version`. Jede Ersetzung nennt den Inhalts-Hash des letzten Lesens; ein veralteter Hash
antwortet `version_conflict` mit dem aktuellen, und `vault_edit` ändert nur Text, der genau einmal
vorkommt. Fehler melden ähnliche Pfade und den fehlenden Schritt, damit der Agent weiterarbeiten
kann. Eine einzelne Datei ist auch als Ressource `moniki://vault/<Vault-Id>/<Pfad>` lesbar.
Vault-Rollen und geschützte Ordner gelten wie in der App; mit einem Read-only-Token werden die
ändernden Werkzeuge gar nicht erst angeboten.
