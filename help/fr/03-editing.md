# Écrire des pages

## Éditer directement

Comme éditeur ou administrateur, tu écris dans chaque page immédiatement : clique dans le texte et tape. Il n'y a pas de mode édition ni de bouton Terminer ; tes modifications sont enregistrées et partagées avec tes collègues automatiquement. En lecture seule, on lit.

## Le menu slash

Sur une ligne vide, appuie sur `/`. Une grille de tous les types de blocs s'ouvre ; taper filtre, Entrée insère le bloc surligné. Le même menu propose des commandes de formatage pour la sélection.

## Types de blocs

L'éditeur propose entre autres : titres en quatre niveaux, paragraphes, listes à puces, listes numérotées et cases à cocher, citations, blocs de code, tableaux, images, fichiers joints, panneaux d'information en quatre variantes, sections dépliables, badges d'état, un bloc de table des matières, filets, blocs à deux colonnes, diagrammes de flux Mermaid et diagrammes de processus BPMN.

## Deux colonnes

Le bloc à deux colonnes partage la page en deux moitiés, gauche et droite, dans un partage fixe 50/50. Chaque moitié contient ses propres blocs et suit les mêmes règles d'édition que le reste de la page.

## Titres

Le titre de la page se trouve au-dessus du contenu et s'édite sur place, comme le texte en dessous.

## Fichiers de vault

Un fichier Markdown d'un vault s'ouvre comme une page wiki : l'éditeur montre le texte en blocs et le fichier reste du Markdown. Si le fichier commence par un titre de premier niveau, ce titre fait office de titre ; sinon le nom du fichier sert de titre et n'est jamais écrit dans le fichier. Les modifications s'enregistrent automatiquement environ une seconde et demie après la dernière frappe et de nouveau quand on quitte la page ; ouvrir puis fermer un fichier ne change rien. "Voir le Markdown" affiche le texte enregistré tel quel en police monospace, avec Copier ; un nouveau clic ramène à l'éditeur. La frontmatter en tête du fichier affiche une ligne de propriétés : les valeurs simples (texte, nombre, date, liste) apparaissent en puces, dans l'orthographe écrite dans le fichier ; un clic en édite une, « + » en ajoute une et le menu de la puce la supprime — l'enregistrement ne réécrit que la ligne de cette propriété, tous les autres octets du fichier restent inchangés. Le YAML trop complexe pour une puce s'affiche et s'édite comme du texte. Sans frontmatter, la ligne est masquée ; l'entrée « Propriétés » du menu slash en crée une. Les liens wiki comme `[[sujet]]` et les images intégrées apparaissent dans le texte et survivent aux éditions autour ; un clic ouvre le fichier cible. En tapant `[[`, l'éditeur suggère les fichiers du vault par nom et chemin (flèches ou souris) et écrit la forme la plus courte qui reste unique ; un lien dont la cible a disparu est marqué, et un clic propose de créer le fichier. Une image collée ou déposée devient une pièce jointe dans le même dossier et s'écrit `![[nom]]` — en cas de conflit de nom, l'envoi prend simplement un nom libre ; les autres fichiers sont insérés comme lien. Le bouton « Versions » de la barre de page compte les versions enregistrées : le panneau les liste avec auteur et source, affiche le diff de lignes entre deux versions sélectionnées, et « Restaurer » réécrit une ancienne version comme nouvelle version — rien n'est perdu. À la fin du document, une section repliée « Backlinks » liste les fichiers qui pointent ici, seulement s'il y en a. Les lecteurs et les fichiers des dossiers protégés s'ouvrent en lecture seule, sans barre d'outils. Si quelqu'un d'autre a enregistré entre-temps, rien n'est perdu : on peut recharger l'état actuel ou copier son propre texte avant de décider. Les vaults sont en direct : si quelqu’un d’autre (ou un agent) modifie le fichier pendant que vous l’avez ouvert, le changement apparaît immédiatement : le nouveau texte se charge, les blocs modifiés clignotent brièvement et la barre de page nomme le nouvel auteur ; l’arborescence affiche les entrées nouvelles, renommées, déplacées et supprimées sans rechargement. Avec vos propres modifications non enregistrées, Moniki fusionne bloc par bloc : les blocs que vous n’avez pas touchés se fusionnent et s’enregistrent seuls ; si vous avez modifié le même bloc à la fois, le texte enregistré reste en place et le vôtre apparaît au-dessus comme un bloc marqué avec « Use mine » et « Discard ». Si le fichier a été supprimé pendant qu’il était ouvert, le message propose « Restore » (si autorisé) et « Copy my text ».
