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
