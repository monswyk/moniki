# Struktur und Baum

## Die Ebenen

Moniki ordnet Inhalte in festen Ebenen: Mandant, Space, Projekt, Buch, Kapitel, Seite und Unterseite. Bücher können auch direkt unter einem Mandanten liegen. Jede Ebene erscheint im Navigationsbaum, so siehst Du stets die ganze Struktur Deines Mandanten.

Spaces halten das Wiki für Menschen. Vaults (falls aktiviert) halten die Dateien für KI-Agenten.

## Die Bereiche SPACES und VAULTS

Wenn Vaults für den Tenant aktiviert sind, teilt sich der Baum in zwei einklappbare Bereiche mit einer Linie dazwischen: oben SPACES, darunter VAULTS. Die Bereichsnamen bleiben in jeder Sprache englisch. Jeder Bereichskopf hat ein `+`: neuer Space bzw. (für Tenant-Admins) neuer Vault. Ohne Vaults sieht der Baum genau aus wie vorher. In Vaults stehen Ordner über den Dateien, beide nach Name sortiert; Markdown-Dateien erscheinen ohne Endung `.md`. Ein Klick auf eine Vault-Datei öffnet sie als Wiki-Seite zum Lesen und – mit Schreibrecht – zum Bearbeiten (siehe Hilfe-Abschnitt Vault-Dateien beim Thema Bearbeiten); Leser und geschützte Ordner öffnen sie schreibgeschützt. Bilder öffnen in einem Betrachter, andere Anhänge laden sich herunter.

## Der Navigationsbaum

Der Baum ist auf jeder Seite Deines Mandanten sichtbar. Zeilen klappen auf und zu, und der Baum merkt sich, was Du geöffnet hattest. Die aktuelle Zeile ist hervorgehoben und wird sichtbar scrollt. Das Symbol am rechten Rand des Baumkopfs blendet den ganzen Baum aus; dann steht ein schmaler Streifen mit einem Aufklapp-Symbol am linken Rand, und ein Klick irgendwo darauf bringt den Baum zurück. Auf kleinen Bildschirmen öffnet der Streifen den Baum als Overlay, und dasselbe Symbol schliesst ihn wieder.

## Etwas erstellen

Fahre über eine Zeile und klicke das `+`, das erscheint. Sind mehrere Typen erlaubt, zeigt ein kleines Popup die Typen als Symbole. Die neue Zeile erscheint an Ort mit vorbereiteten Namen: Enter (oder Wegklicken) speichert, Esc verwirft. Der Baumkopf hat ein `+` für einen neuen Space. Der Name ist das einzige Feld; Adressen werden daraus erzeugt.

## Umbenennen

Doppelklicke eine Bezeichnung im Baum, oder wähle die Zeile und drücke F2. Enter speichert, Esc bricht ab.

## Verschieben per Ziehen und Ablegen

Ziehe eine Zeile und lasse sie frei, wo sie hin soll:

- Eine gestrichelte Umrandung markiert jede zulässige Zielzeile.
- Eine durchgezogene Umrandung mit getöntem Hintergrund heisst: inside ablegen.
- Eine kurze Linie zwischen zwei Zeilen heisst: davor oder danach ablegen.
- Unzulässige Zeilen verblassen. Ein zugeklappter Knoten öffnet sich von selbst, wenn Du kurz darüber bleibst, und der Baum scrollt an den Rändern mit.

## Kopieren und Verschieben zwischen Spaces und Vaults

Eine Zeile darf auch über den Trenner: Ziehe eine Zeile für Seite, Kapitel oder Buch auf eine Vault-Zeile oder eine Vault-Datei auf eine Zeile für Space, Projekt, Buch oder Kapitel – Vault-Ordner wandern nicht ins Wiki. Zulässige Ziele bekommen die gestrichelte Umrandung, die Zeile unter dem Zeiger wird hervorgehoben, und ein kleines Feld mit Symbol und Name folgt der Maus. Beim Ablegen öffnet sich ein Dialog: „Kopieren“ (vorausgewählt, Enter bestätigt) oder „Verschieben“, Abbrechen mit Esc. „Verschieben“ erscheint nur, wenn Du die Quelle löschen darfst, und der Dialog listet in wenigen Zeilen, was der Transfer nicht mitnimmt – zum Beispiel Inline-Kommentare, zweispaltige Blöcke oder verbundene Tabellenzellen. Eine Datei im Wiki wird eine Seite als Entwurf, betitelt von der ersten Überschrift oder dem Dateinamen; eine Seite wird eine `.md`-Datei im Vault, und ihre Unterseiten können in einem Ordner mit dem Seitennamen mitziehen. Nach dem Transfer öffnet sich das neue Objekt und ist ausgewählt, und ein Toast bietet zehn Sekunden lang „Undo“ an. Ohne Maus: Der Punkt „Kopieren oder verschieben nach …“ im Zeilenmenü öffnet eine Auswahl mit denselben Zielen und demselben Dialog.

## Löschen

Öffne das Zeilenmenü (Rechtsklick oder `...` in der Zeile), wähle Löschen und bestätige. Ein Löschen erfasst alles unterhalb der Zeile.

## Übersichtsseiten

Space, Projekt, Buch oder Kapitel zeigen ihren Inhalt als Liste oder Kacheln. Diese Übersichten dienen nur der Navigation – erstellen und verschiebst Du im Baum, nicht in der Übersicht.
