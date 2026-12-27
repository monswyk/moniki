# Tokens und KI-Zugang

## API-Tokens

Öffne die Einstellungen und dann API-Tokens. Erstelle ein persönliches Token, optional mit Ablaufdatum. Das Geheimnis wird genau einmal angezeigt – kopiere es sofort in Dein Werkzeug; ein Token lässt sich später nur widerrufen, nie wiederlesen. Mandanten-Admins sehen zusätzlich alle Tokens ihres Mandanten und können sie widerrufen.

## Ein MCP-Client verbinden

Moniki spricht MCP (Model Context Protocol). Weise Deinem MCP-Client die Adresse dieser Moniki-Instanz mit `/mcp` zu und authentifiziere ihn mit Deinem API-Token als Bearer-Token. Der Client liest und schreibt Inhalte dann wie Du – ein Token handelt als Du, darum erstelle eines pro Werkzeug und widerrufe es, wenn das Werkzeug wegfällt.
