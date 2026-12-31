# Seiten schreiben

## Direkt bearbeiten

Als Redaktor oder Admin schreibst Du in jeder Seite sofort: Klicke in den Text und tippe. Es gibt keinen Bearbeitungsmodus und keinen Fertig-Knopf; Deine Änderungen werden automatisch gespeichert und mit den Kolleginnen geteilt. Lesende sehen die Seite nur.

## Das Slash-Menü

Drücke auf einer freien Zeile `/`. Ein Raster mit allen Blocktypen öffnet sich; Tippen filtert, Enter fügt den markierten Block ein. Dasselbe Menü bietet auch Formatierungsbefehle für eine Auswahl.

## Blocktypen

Der Editor bietet unter anderem: Überschriften in vier Stufen, Absätze, Aufzählungen, nummerierte Listen und Checklisten, Zitate, Codeblöcke, Tabellen, Bilder, Dateianhänge, Info-Panels in vier Arten, ein- und ausklappbare Abschnitte, Status-Badges, ein Inhaltsverzeichnis-Block, Trennlinien, zweispaltige Blöcke, Mermaid-Flussdiagramme und BPMN-Prozessdiagramme.

## Zwei Spalten

Der Zweispalten-Block teilt die Seite fest je zur Hälfte links und rechts. Jede Hälfte enthält eigene Blöcke und folgt denselben Bearbeitungsregeln wie der Rest der Seite.

## Titel

Der Seitentitel steht über dem Inhalt und wird wie der Text darunter direkt bearbeitet.

## Vault-Dateien

Eine Markdown-Datei im Vault öffnet sich wie eine Wiki-Seite: Der Editor zeigt den Text als Blöcke und lässt die Datei selbst Markdown. Beginnt die Datei mit einer Überschrift der ersten Stufe, ist sie der Titel; sonst zeigt der Titel den Dateinamen, und er wird nie in die Datei geschrieben. Änderungen speichern automatisch etwa anderthalb Sekunden nach der letzten Eingabe und erneut beim Verlassen der Seite; eine Datei nur zu öffnen und zu schliessen, ändert nichts. "Markdown ansehen" zeigt den gespeicherten Text unverändert in Monospace-Schrift, mit Kopieren; ein erneuter Klick führt zurück. Die Frontmatter am Anfang der Datei zeigt eine Properties-Zeile: einfache Werte (Text, Zahl, Datum, Liste) stehen als Chips in der Schreibweise der Datei, ein Klick bearbeitet einen, „+“ fügt einen hinzu und das Menü am Chip entfernt ihn — beim Speichern wird nur die Zeile dieses Properties umgeschrieben, jeder andere Byte der Datei bleibt, wie er war. Zu komplexes YAML zeigt als Text und wird als Text bearbeitet. Ohne Frontmatter ist die Zeile ausgeblendet; der Slash-Menüeintrag „Properties“ erzeugt eine. Wiki-Links wie `[[Thema]]` und eingebettete Bilder erscheinen im Text und überstehen Bearbeitungen darum herum; ein Klick öffnet die Zieldatei. Wer `[[` tippt, bekommt Dateien des Vaults nach Name und Pfad vorgeschlagen (Pfeiltasten oder Maus), und die kürzeste eindeutige Form wird geschrieben; ein Link ohne Ziel ist markiert, und ein Klick bietet an, die Datei anzulegen. Eingefügte oder abgelegte Bilder werden Anhang im selben Ordner und als `![[name]]` geschrieben — bei einem Namenskonflikt nimmt der Upload einfach einen freien Namen; andere Dateien kommen als Link. Der Knopf „Versionen“ in der Seitenleiste zählt die gespeicherten Versionen: Das Panel listet sie mit Autor und Quelle, zeigt den Zeilen-Diff zwischen zwei ausgewählten Versionen, und „Wiederherstellen“ schreibt eine ältere Version als neue Version zurück — nichts geht verloren. Am Ende des Dokuments listet der eingeklappte Abschnitt „Backlinks“ die Dateien, die hierher verlinken — nur wenn es welche gibt. Leser und Dateien in geschützten Ordnern öffnen schreibgeschützt, ohne Werkzeugleiste. Hat zwischenzeitlich jemand anderes gespeichert, geht nichts verloren: Du kannst den aktuellen Stand neu laden oder Deinen eigenen Text kopieren, bevor Du entscheidest. Vaults sind live: Ändert jemand anderes (oder ein Agent) die Datei, während Du sie offen hast, erscheint die Änderung sofort: Der neue Text wird geladen, die geänderten Blöcke werden kurz hervorgehoben und der Seitenbalken nennt den neuen Autor; der Baum erhält neue, umbenannte, verschobene und gelöschte Einträge ohne Neuladen. Hast Du eigene ungespeicherte Änderungen, verschmilzt Moniki blockweise: Blockst Du nichts, wird automatisch verschmolzen und gespeichert; haben beide denselben Block geändert, bleibt der gespeicherte Text stehen und Deiner erscheint darüber als markierter Block mit „Use mine“ und „Discard“. Wurde die Datei gelöscht, während Du sie offen hast, bietet die Meldung „Restore“ (wenn erlaubt) und „Copy my text“.
