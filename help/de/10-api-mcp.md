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
